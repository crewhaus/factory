/**
 * Leases: a binding's one-hour installation token, for one repository, narrowed to the
 * binding's scope. Home writes them under the harness (`0700` directories, a `0600` file,
 * atomic, never through a link); the bundle reads them through
 * `@crewhaus/tool-codehost/credentials`.
 *
 * Home decides everything about a lease from its own records: who may have one and what it
 * may do from its connection log and its record of installation bindings, and which tokens
 * are out from its record of the ones it minted (`./issued`). One rule holds throughout: a
 * token stands only while those records say exactly what it was minted for. A bind, an
 * unbind, a retire, a disconnect or an uninstall changes the records, and {@link endLeases}
 * then ends every token they no longer bear out. A token counts as ended only once GitHub
 * confirmed it; until then it stays on record, and Home's sweep asks again.
 */
import { chmodSync, lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { CONNECTION_KINDS } from "@crewhaus/control-contract";
import {
  type ConnectionRecord,
  type ConnectionSubject,
  type HomeInstallationBinding,
  foldConnections,
  readConnectionBindings,
  readHomeInstallationBindings,
  readSubjects,
} from "@crewhaus/control-records";
import type { Secrets } from "@crewhaus/secrets-manager";
import {
  type CodehostLease,
  LEASE_BINDING_RE,
  LEASE_DIR,
  leasePathOf,
  readLease,
} from "@crewhaus/tool-codehost/credentials";
import { writeFileSafe } from "@crewhaus/tool-safety/fs";
import { type GithubPorts, mintInstallationToken, revokeInstallationToken } from "./api";
import {
  type IssuedToken,
  forgetToken,
  keepToken,
  keptToken,
  leaseOfIssued,
  newIssuedId,
  proofOf,
  readIssued,
  storeIssued,
  whileHeld,
} from "./issued";
import { appJwt } from "./jwt";
import { type GithubServer, type Permissions, serverFor } from "./manifest";
import { readAppSecret } from "./secrets";

/** A lease with less than this left is minted again. */
export const LEASE_REFRESH_MS = 20 * 60 * 1000;

/** What Home's lease work is done with. */
export type LeaseHome = {
  readonly hangarRoot: string;
  /** Home's secret store, or how to open it: it is opened only when a token is needed. */
  readonly secrets: Secrets | (() => Promise<Secrets>);
  readonly ports: GithubPorts & {
    /** The server for a host; GitHub's own or an Enterprise Server's by default. */
    readonly serverFor?: (host: string) => GithubServer;
  };
};

/**
 * What a binding's token may do: the installation's permissions, capped at `read` for a
 * binding bound to read, so a read binding on a propose app gets no write.
 */
export function leasePermissions(
  scope: "read" | "propose",
  installation: Readonly<Partial<Record<string, "read" | "write">>>,
): Permissions {
  const out: Record<string, "read" | "write"> = {};
  for (const [key, level] of Object.entries(installation)) {
    if (level === undefined) continue;
    out[key] = scope === "propose" ? level : "read";
  }
  return out;
}

/** Write `binding`'s lease under `harnessDir`: 0600, atomic, never through a link. */
export function writeLease(harnessDir: string, binding: string, lease: CodehostLease): boolean {
  const rel = leasePathOf(binding);
  const wrote = writeFileSafe(harnessDir, rel, `${JSON.stringify(lease)}\n`, {
    overwrite: true,
    createParents: true,
    mode: 0o600,
  });
  if (!wrote.ok) return false;
  // The key directories are the harness's own and nobody else's.
  for (const dir of [".crewhaus/run/control/keys", LEASE_DIR]) {
    try {
      const path = join(harnessDir, dir);
      if (lstatSync(path).isDirectory()) chmodSync(path, 0o700);
    } catch {
      // A directory that cannot be tightened keeps the file's own 0600.
    }
  }
  try {
    chmodSync(wrote.real, 0o600);
  } catch {
    // writeFileSafe made it 0600 already for a new file.
  }
  return true;
}

/** Delete `binding`'s lease file, when it is a regular file. `true` when one was removed. */
export function deleteLease(harnessDir: string, binding: string): boolean {
  const path = join(harnessDir, leasePathOf(binding));
  try {
    if (!lstatSync(path).isFile()) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/** The bindings a harness's folder holds a lease file for, whoever wrote it. */
export function leasedBindings(harnessDir: string): readonly string[] {
  try {
    return readdirSync(join(harnessDir, LEASE_DIR))
      .filter((n) => n.endsWith(".json"))
      .map((n) => n.slice(0, -".json".length))
      .filter((n) => LEASE_BINDING_RE.test(n))
      .sort();
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// What Home's records bear out
// ---------------------------------------------------------------------------

/** What a binding's token may be, from Home's records alone. */
type Right =
  | {
      readonly state: "right";
      readonly recorded: HomeInstallationBinding;
      readonly installation: ConnectionRecord;
      readonly app: ConnectionRecord;
      readonly host: string;
      readonly permissions: Permissions;
    }
  /** The records hold no such binding, or not for this repository: no token stands. */
  | { readonly state: "none"; readonly why: string }
  /** A record cannot be read, so nothing is decided from it. */
  | { readonly state: "unknown"; readonly why: string };

type HomeRecords = (harness: string, binding: string) => Right;

/** The command that binds a repository again, to the connection it had when one is known. */
const rebind = (binding: string, con = "<connection>"): string =>
  `Bind it again: crewhaus repo bind ${binding} ${con}`;

/** Home's records, read once, and what they say of any binding. */
function homeRecords(hangarRoot: string): HomeRecords {
  const bindings = readHomeInstallationBindings(hangarRoot);
  const fold = foldConnections(hangarRoot, {
    cap: Number.MAX_SAFE_INTEGER,
    withRemoved: true,
    kinds: CONNECTION_KINDS,
  });
  const byId = new Map(fold.ok ? fold.connections.map((c) => [c.id, c]) : []);
  const subjects = readSubjects(hangarRoot);
  const subjectOf = (con: string): ConnectionSubject | undefined =>
    subjects.state === "present" ? subjects.subjects[con] : undefined;
  return (harness, binding) => {
    const none = (why: string): Right => ({ state: "none", why });
    const unknown = (why: string): Right => ({ state: "unknown", why });
    if (bindings.state === "unreadable") return unknown(bindings.reason);
    const recorded =
      bindings.state === "present" ? bindings.bindings[harness]?.[binding] : undefined;
    if (recorded === undefined) {
      return none(`Home has no record of this binding for this harness. ${rebind(binding)}`);
    }
    if (!fold.ok) return unknown(fold.reason);
    if (subjects.state === "unreadable") return unknown(subjects.reason);
    const repository = byId.get(recorded.connection);
    if (
      repository === undefined ||
      repository.state === "removed" ||
      repository.installation === undefined
    ) {
      return none(`This repository's connection was removed. ${rebind(binding)}`);
    }
    const installation = byId.get(repository.installation);
    if (
      installation === undefined ||
      installation.state === "removed" ||
      installation.app === undefined ||
      installation.installationId === undefined
    ) {
      return none("This repository's installation was removed.");
    }
    const app = byId.get(installation.app);
    if (app === undefined || app.state === "removed" || app.appId === undefined) {
      return none("This repository's app was removed.");
    }
    if (installation.state !== "connected") {
      return none(`The installation is ${installation.state}.`);
    }
    if (
      repository.repoId !== recorded.repoId ||
      subjectOf(repository.id)?.repo !== recorded.repo ||
      repository.credentialRef?.kind !== "installation" ||
      repository.credentialRef.connection !== installation.id ||
      repository.credentialRef.repoId !== recorded.repoId
    ) {
      return none(
        `This repository's connection does not match what was bound. ${rebind(binding, recorded.connection)}`,
      );
    }
    return {
      state: "right",
      recorded,
      installation,
      app,
      host: subjectOf(app.id)?.host ?? "github.com",
      permissions: leasePermissions(recorded.scope, installation.permissions ?? {}),
    };
  };
}

const sameLevels = (a: Permissions, b: Permissions): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
};

/** Whether `token` is exactly what Home's records say its binding's token is. */
function stands(token: IssuedToken, right: Right): boolean {
  return (
    right.state === "right" &&
    token.ending !== true &&
    token.connection === right.recorded.connection &&
    token.repoId === right.recorded.repoId &&
    token.repo === right.recorded.repo &&
    token.installation === right.installation.id &&
    token.app === right.app.id &&
    token.host === right.host &&
    sameLevels(token.asked, right.permissions)
  );
}

/** Why the harness's own copy of a binding is not what Home recorded, or `undefined`. */
function copyProblem(
  harnessDir: string,
  binding: string,
  recorded: HomeInstallationBinding,
): string | undefined {
  const read = readConnectionBindings(harnessDir);
  const copy = read.state === "present" ? read.file.bindings[binding] : undefined;
  return copy?.credentialRef?.kind === "installation" &&
    copy.connection === recorded.connection &&
    copy.credentialRef.repoId === recorded.repoId &&
    copy.repo === recorded.repo &&
    copy.scope === recorded.scope
    ? undefined
    : `This harness's copy of the binding does not match Home's record, so nothing is minted. ${rebind(binding, recorded.connection)}`;
}

// ---------------------------------------------------------------------------
// Ending tokens
// ---------------------------------------------------------------------------

/** One harness Home knows, as the registry lists it. */
export type LeaseHarness = { readonly id: string; readonly dir: string };

/** A token a step was to end: whose it is, and when GitHub lets it run out by itself. */
export type EndedLease = {
  readonly harness: string;
  readonly binding: string;
  readonly repo: string;
  readonly until: string;
};

export type LeasesEnded = {
  /** GitHub confirmed these are over. */
  readonly ended: readonly EndedLease[];
  /** GitHub did not confirm these: each is valid until its `until`. Home asks again. */
  readonly left: readonly EndedLease[];
};

/** Which of Home's tokens a step looks at. */
export type LeaseScope = {
  readonly harness?: string;
  readonly binding?: string;
  /** Tokens for these repository connections. */
  readonly connections?: ReadonlySet<string>;
  /** End them whatever the records say: a harness that is retired keeps none. */
  readonly all?: boolean;
};

const endedOf = (t: IssuedToken): EndedLease => ({
  harness: t.harness,
  binding: t.binding,
  repo: t.repo,
  until: t.expiresAt,
});

const expiredAt = (t: IssuedToken, now: number): boolean => Date.parse(t.expiresAt) <= now;

async function openSecrets(home: LeaseHome): Promise<Secrets | undefined> {
  if (typeof home.secrets !== "function") return home.secrets;
  try {
    return await home.secrets();
  } catch {
    return undefined;
  }
}

/** The server a token is revoked at: the one Home's own record of its app names. */
function serverOfApp(home: LeaseHome, token: IssuedToken): GithubServer {
  const subjects = readSubjects(home.hangarRoot);
  const host = subjects.state === "present" ? subjects.subjects[token.app]?.host : undefined;
  return serverFor(home, host ?? token.host);
}

/**
 * End every token in `scope` that Home's records no longer bear out: the lease file goes
 * from each harness in `harnesses`, and GitHub is shown the token to revoke it. Works from
 * Home's record of what it minted, so a harness's own files change nothing about which
 * tokens end, or where. Expired tokens are dropped from the record on the way. `secrets` is
 * not opened when there is nothing to end.
 */
export async function endLeases(
  home: LeaseHome,
  scope: LeaseScope,
  harnesses: readonly LeaseHarness[],
): Promise<LeasesEnded & { readonly problem?: string }> {
  const now = (home.ports.now ?? Date.now)();
  const inScope = (t: IssuedToken): boolean =>
    (scope.harness === undefined || t.harness === scope.harness) &&
    (scope.binding === undefined || t.binding === scope.binding) &&
    (scope.connections === undefined || scope.connections.has(t.connection));
  const dirOf = (id: string): string | undefined => harnesses.find((h) => h.id === id)?.dir;

  // Decide and mark, with the records held: a mint under way sees the same records.
  type Marked = {
    readonly expired: readonly IssuedToken[];
    readonly ending: readonly IssuedToken[];
    readonly problem?: string;
  };
  const marked = await whileHeld(home.hangarRoot, (): Marked => {
    const read = readIssued(home.hangarRoot);
    if (read.state === "unreadable") return { expired: [], ending: [], problem: read.reason };
    if (read.tokens.length === 0) return { expired: [], ending: [] };
    const records = homeRecords(home.hangarRoot);
    const rights = new Map<string, Right>();
    const rightOf = (t: IssuedToken): Right => {
      const key = `${t.harness} ${t.binding}`;
      const right = rights.get(key) ?? records(t.harness, t.binding);
      rights.set(key, right);
      return right;
    };
    const ends = (t: IssuedToken): boolean => {
      if (t.ending === true || scope.all === true) return true;
      const right = rightOf(t);
      return right.state !== "unknown" && !stands(t, right);
    };
    const expired = read.tokens.filter((t) => expiredAt(t, now));
    const ending = read.tokens.filter((t) => !expiredAt(t, now) && inScope(t) && ends(t));
    const kept = read.tokens
      .filter((t) => !expiredAt(t, now))
      .map((t): IssuedToken => (ending.includes(t) ? { ...t, ending: true } : t));
    const changed = expired.length > 0 || ending.some((t) => t.ending !== true);
    const stored = !changed || storeIssued(home.hangarRoot, kept);
    for (const t of ending) {
      const dir = dirOf(t.harness);
      const held = kept.some(
        (k) => k.ending !== true && k.harness === t.harness && k.binding === t.binding,
      );
      if (dir !== undefined && !held) deleteLease(dir, t.binding);
    }
    return {
      expired: stored ? expired : [],
      ending,
      ...(stored ? {} : { problem: "Home's record of its GitHub tokens cannot be written." }),
    };
  });
  if (!marked.ok) return { ended: [], left: [], problem: marked.why };
  const { ending, expired, problem } = marked.value;
  const said = problem !== undefined ? { problem } : {};
  if (ending.length === 0 && expired.length === 0) return { ended: [], left: [], ...said };

  const secrets = await openSecrets(home);
  const over = new Set<string>();
  for (const t of ending) {
    const token = secrets === undefined ? undefined : await keptToken(secrets, t);
    if (token === undefined) continue;
    if (await revokeInstallationToken(home.ports, serverOfApp(home, t), token)) over.add(t.id);
  }
  if (ending.length > 0) {
    await whileHeld(home.hangarRoot, () => {
      const read = readIssued(home.hangarRoot);
      if (read.state === "unreadable") return;
      // A token another step ended meanwhile is off the record already: GitHub confirmed it.
      if (problem === undefined) {
        for (const t of ending) if (!read.tokens.some((r) => r.id === t.id)) over.add(t.id);
      }
      const kept = read.tokens.filter((t) => !over.has(t.id));
      if (kept.length !== read.tokens.length) storeIssued(home.hangarRoot, kept);
    });
  }
  if (secrets !== undefined) {
    for (const id of [...over, ...expired.map((t) => t.id)]) await forgetToken(secrets, id);
  }
  return {
    ended: ending.filter((t) => over.has(t.id)).map(endedOf),
    left: ending.filter((t) => !over.has(t.id)).map(endedOf),
    ...said,
  };
}

/**
 * Whether Home has any lease work at all: a token on record, or a recorded installation
 * binding. A record that cannot be read counts, so the work that follows says so.
 */
export function hasLeaseWork(hangarRoot: string): boolean {
  const issued = readIssued(hangarRoot);
  if (issued.state === "unreadable" || issued.tokens.length > 0) return true;
  const bindings = readHomeInstallationBindings(hangarRoot);
  return (
    bindings.state === "unreadable" ||
    (bindings.state === "present" && Object.keys(bindings.bindings).length > 0)
  );
}

// ---------------------------------------------------------------------------
// Minting
// ---------------------------------------------------------------------------

export type MintOptions = LeaseHome & {
  /** The harness's `hrn_` id, as Home's registry lists it. */
  readonly harness: string;
  readonly harnessDir: string;
  readonly binding: string;
};

export type MintAnswer =
  | {
      readonly ok: true;
      readonly lease: CodehostLease;
      /** Tokens it replaced that GitHub did not confirm are over. */
      readonly left: readonly EndedLease[];
    }
  | { readonly ok: false; readonly why: string };

/**
 * Mint `binding`'s lease now: an App JWT from the app's key, a token for the one repository
 * with the binding's permissions, recorded as Home's and then written as the lease. Home's
 * records decide: the binding is one Home recorded for this harness when a person bound it,
 * and the repository, its id and the scope come from there. When the harness's own copy
 * says anything else, nothing is minted.
 *
 * The records are read again, held, once GitHub has answered: a token whose binding ended
 * or changed meanwhile, or that cannot be recorded or written, is revoked and never reaches
 * the harness. The tokens it replaces are ended.
 */
export async function mintLease(opts: MintOptions): Promise<MintAnswer> {
  const { hangarRoot, harness, harnessDir, binding, ports } = opts;
  const right = homeRecords(hangarRoot)(harness, binding);
  if (right.state !== "right") return { ok: false, why: right.why };
  const differs = copyProblem(harnessDir, binding, right.recorded);
  if (differs !== undefined) return { ok: false, why: differs };
  const secrets = await openSecrets(opts);
  if (secrets === undefined) return { ok: false, why: "Home's secret store cannot be opened." };
  const appId = right.app.appId as number;
  const pem = await readAppSecret(secrets, appId, "pem");
  if (pem === undefined) return { ok: false, why: "The app's key is not in Home's secret store." };
  const now = ports.now ?? Date.now;
  const server = serverFor(opts, right.host);
  let minted: Awaited<ReturnType<typeof mintInstallationToken>>;
  try {
    minted = await mintInstallationToken(
      ports,
      server,
      await appJwt({ iss: appId, pkcs1Pem: pem, now }),
      {
        installationId: right.installation.installationId as number,
        repositoryIds: [right.recorded.repoId],
        permissions: right.permissions,
      },
    );
  } catch (err) {
    return { ok: false, why: (err as Error).message };
  }
  const issued: IssuedToken = {
    id: newIssuedId(),
    harness,
    binding,
    connection: right.recorded.connection,
    repo: right.recorded.repo,
    repoId: right.recorded.repoId,
    installation: right.installation.id,
    app: right.app.id,
    host: right.host,
    apiBase: server.api,
    asked: right.permissions,
    permissions: minted.permissions,
    issuedAt: new Date(now()).toISOString(),
    expiresAt: minted.expiresAt,
    proof: proofOf(minted.token),
  };
  const lease = leaseOfIssued(issued, minted.token);
  const kept = await keepToken(secrets, issued.id, minted.token);
  const placed = kept
    ? await whileHeld(hangarRoot, (): string | undefined => {
        const again = homeRecords(hangarRoot)(harness, binding);
        if (again.state !== "right") return again.why;
        if (!stands(issued, again)) return "The binding changed while its access was being issued.";
        const changed = copyProblem(harnessDir, binding, again.recorded);
        if (changed !== undefined) return changed;
        const read = readIssued(hangarRoot);
        if (read.state === "unreadable") return read.reason;
        const others = read.tokens.map((t): IssuedToken => {
          return t.harness === harness && t.binding === binding ? { ...t, ending: true } : t;
        });
        if (!storeIssued(hangarRoot, [...others, issued])) {
          return "Home's record of its GitHub tokens cannot be written.";
        }
        if (writeLease(harnessDir, binding, lease)) return undefined;
        storeIssued(hangarRoot, read.tokens);
        return "The lease could not be written under the harness.";
      })
    : { ok: true as const, value: "Home's secret store did not take the token." };
  const why = placed.ok ? placed.value : placed.why;
  if (why === undefined) {
    const replaced = await endLeases(opts, { harness, binding }, [
      { id: harness, dir: harnessDir },
    ]);
    return { ok: true, lease, left: replaced.left };
  }
  if (await revokeInstallationToken(ports, server, minted.token)) {
    await forgetToken(secrets, issued.id);
    return { ok: false, why };
  }
  // GitHub did not confirm: the token stays on record, so Home's sweep asks again.
  if (kept) {
    await whileHeld(hangarRoot, () => {
      const read = readIssued(hangarRoot);
      if (read.state === "read" && !read.tokens.some((t) => t.id === issued.id)) {
        storeIssued(hangarRoot, [...read.tokens, { ...issued, ending: true }]);
      }
    });
  }
  return {
    ok: false,
    why: `${why} GitHub did not confirm that the token it had just issued is over; it is valid until ${issued.expiresAt}.`,
  };
}

export type RefreshAnswer = {
  readonly minted: number;
  readonly fresh: number;
  readonly failed: readonly {
    readonly harness: string;
    readonly binding: string;
    readonly why: string;
  }[];
  /** Tokens that were to end and GitHub has not confirmed: each is valid until its `until`. */
  readonly left: readonly EndedLease[];
};

/** Whether the harness's lease file is, whole, the lease Home issued. */
function holdsLease(harnessDir: string, issued: IssuedToken): boolean {
  const read = readLease(harnessDir, issued.binding);
  return (
    read.state === "present" &&
    proofOf(read.lease.token) === issued.proof &&
    JSON.stringify(read.lease) === JSON.stringify(leaseOfIssued(issued, read.lease.token))
  );
}

/**
 * Put Home's lease back under the harness, when the token on record still stands: the
 * records are held while it is written. `false` when a new one has to be minted.
 */
async function restoreLease(
  home: LeaseHome,
  harness: LeaseHarness,
  issued: IssuedToken,
): Promise<boolean> {
  const secrets = await openSecrets(home);
  const token = secrets === undefined ? undefined : await keptToken(secrets, issued);
  if (token === undefined) return false;
  const wrote = await whileHeld(home.hangarRoot, () => {
    const read = readIssued(home.hangarRoot);
    const current = read.state === "read" ? read.tokens.find((t) => t.id === issued.id) : undefined;
    return (
      current !== undefined &&
      stands(current, homeRecords(home.hangarRoot)(issued.harness, issued.binding)) &&
      writeLease(harness.dir, issued.binding, leaseOfIssued(issued, token))
    );
  });
  return wrote.ok && wrote.value;
}

/**
 * Bring each harness's leases in step with Home's records. Tokens the records no longer
 * bear out are ended first. Then, for every installation binding Home recorded, the token
 * on record is kept while it stands and has over twenty minutes left, its file put back when
 * the harness's copy is gone or differs, and otherwise a new one is minted. A failed mint
 * leaves a standing token and its lease as they are.
 */
export async function refreshLeases(
  opts: LeaseHome & {
    readonly harnesses: readonly LeaseHarness[];
    /** Mint whatever the lease's age (an owner's "Refresh now"). */
    readonly force?: boolean;
  },
): Promise<RefreshAnswer> {
  const now = (opts.ports.now ?? Date.now)();
  let minted = 0;
  let fresh = 0;
  const failed: { harness: string; binding: string; why: string }[] = [];
  const left: EndedLease[] = [];
  for (const harness of opts.harnesses) {
    const over = await endLeases(opts, { harness: harness.id }, [harness]);
    left.push(...over.left);
    const homes = readHomeInstallationBindings(opts.hangarRoot);
    const copies = readConnectionBindings(harness.dir);
    const names = new Set([
      ...(homes.state === "present" ? Object.keys(homes.bindings[harness.id] ?? {}) : []),
      ...(copies.state === "present"
        ? Object.entries(copies.file.bindings)
            .filter(([, b]) => b.credentialRef?.kind === "installation")
            .map(([name]) => name)
        : []),
    ]);
    for (const binding of [...names].sort()) {
      const right = homeRecords(opts.hangarRoot)(harness.id, binding);
      const issued = readIssued(opts.hangarRoot);
      const held =
        issued.state === "read"
          ? issued.tokens.find(
              (t) =>
                t.harness === harness.id &&
                t.binding === binding &&
                Date.parse(t.expiresAt) - now > LEASE_REFRESH_MS &&
                stands(t, right),
            )
          : undefined;
      if (opts.force !== true && held !== undefined) {
        if (holdsLease(harness.dir, held) || (await restoreLease(opts, harness, held))) {
          fresh += 1;
          continue;
        }
      }
      const got = await mintLease({
        hangarRoot: opts.hangarRoot,
        secrets: opts.secrets,
        ports: opts.ports,
        harness: harness.id,
        harnessDir: harness.dir,
        binding,
      });
      if (got.ok) {
        minted += 1;
        left.push(...got.left);
      } else failed.push({ harness: harness.id, binding, why: got.why });
    }
  }
  return { minted, fresh, failed, left };
}
