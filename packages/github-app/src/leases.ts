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
 * confirmed it; until then it stays on record, and Home's sweep asks again. A token passed
 * over because a record cannot be read is named, with how long it stays valid.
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
  shellWord,
} from "@crewhaus/tool-codehost/credentials";
import { writeFileSafe } from "@crewhaus/tool-safety/fs";
import { type GithubPorts, mintInstallationToken, revokeInstallationToken } from "./api";
import {
  type IssuedToken,
  forgetToken,
  isPlacing,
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

type HomeRecords = {
  /** What Home's records say of one binding. */
  readonly right: (harness: string, binding: string) => Right;
  /** Whether Home's log holds `con` as removed. A log that cannot be read says so of none. */
  readonly removed: (con: string) => boolean;
};

/** The command that binds a repository again, to the connection it had when one is known. */
const rebind = (binding: string, con = "<connection>"): string =>
  `Bind it again: crewhaus repo bind ${binding} ${con}`;

/** Why nothing is asked of an app's server when Home's record of it names none. */
export const NO_HOST = "Home cannot read which GitHub server this app is on.";

/** Why nothing that needs a connection's name is done, and what to do: the file is repaired, and no app is given up for it. */
export const namesUnreadable = (reason: string): string =>
  `Home cannot read the names of its connections: ${reason}. Repair that file, or put back a copy of it.`;

/** Why {@link NO_HOST}: the names cannot be read at all, or this app's holds no server. */
export function noServer(hangarRoot: string): string {
  const names = readSubjects(hangarRoot);
  return names.state === "unreadable" ? namesUnreadable(names.reason) : NO_HOST;
}

/**
 * The command that disconnects the app `con`, whole: it asks for the app's name, or for its
 * id when Home holds no name for it.
 */
export function disconnectVerb(hangarRoot: string, con: string): string {
  const names = readSubjects(hangarRoot);
  const name = names.state === "present" ? names.subjects[con]?.label : undefined;
  return `crewhaus github disconnect ${con} --confirm ${shellWord(name ?? con)}`;
}

/** `problem`, with the way out that starts over. While the names cannot be read, that is not it. */
function startOver(hangarRoot: string, con: string, problem: string): string {
  const names = readSubjects(hangarRoot);
  return names.state === "unreadable"
    ? `${problem} ${namesUnreadable(names.reason)}`
    : `${problem} To connect GitHub again, disconnect this app first: ${disconnectVerb(hangarRoot, con)}`;
}

/** {@link noServer} for the app whose connection is `con`, with the way out of it. */
export function noHost(hangarRoot: string, con: string): string {
  const why = noServer(hangarRoot);
  return why === NO_HOST ? startOver(hangarRoot, con, why) : why;
}

/** The app's private key is gone from Home's store, with both ways out of it. */
export const noKey = (hangarRoot: string, con: string): string =>
  startOver(
    hangarRoot,
    con,
    "The app's key is not in Home's secret store. Make a new one in the app's settings on GitHub and give it to Home, then sync GitHub.",
  );

/** The app's client secret is gone from Home's store, with the way out of it. */
export const noClient = (hangarRoot: string, con: string): string =>
  startOver(hangarRoot, con, "The app's client secret is not in Home's secret store.");

/**
 * Home's records, as they are now. The log and the names are read once, the first time a
 * binding Home recorded needs them: a name Home has no record of costs neither.
 */
function homeRecords(hangarRoot: string): HomeRecords {
  const bindings = readHomeInstallationBindings(hangarRoot);
  let read: ReturnType<typeof readLog> | undefined;
  const log = () => {
    read ??= readLog(hangarRoot);
    return read;
  };
  const right: HomeRecords["right"] = (harness, binding) => {
    const none = (why: string): Right => ({ state: "none", why });
    const unknown = (why: string): Right => ({ state: "unknown", why });
    if (bindings.state === "unreadable") return unknown(bindings.reason);
    const recorded =
      bindings.state === "present" ? bindings.bindings[harness]?.[binding] : undefined;
    if (recorded === undefined) {
      return none(`Home has no record of this binding for this harness. ${rebind(binding)}`);
    }
    const { fold, byId, subjects } = log();
    if (!fold.ok) return unknown(fold.reason);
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
    if (subjects.state === "unreadable") return unknown(namesUnreadable(subjects.reason));
    const subjectOf = (con: string): ConnectionSubject | undefined =>
      subjects.state === "present" ? subjects.subjects[con] : undefined;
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
    // No server is guessed for an app: nothing is minted for it, and nothing it has ends.
    const host = subjectOf(app.id)?.host;
    if (host === undefined) return unknown(noHost(hangarRoot, app.id));
    return {
      state: "right",
      recorded,
      installation,
      app,
      host,
      permissions: leasePermissions(recorded.scope, installation.permissions ?? {}),
    };
  };
  return { right, removed: (con) => log().byId.get(con)?.state === "removed" };
}

/** Every connection by id, removed ones included, and what each names. */
function readLog(hangarRoot: string) {
  const fold = foldConnections(hangarRoot, {
    cap: Number.MAX_SAFE_INTEGER,
    withRemoved: true,
    kinds: CONNECTION_KINDS,
  });
  return {
    fold,
    byId: new Map<string, ConnectionRecord>(fold.ok ? fold.connections.map((c) => [c.id, c]) : []),
    subjects: readSubjects(hangarRoot),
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
  /** Why Home passed it over, when it did: a record it decides from cannot be read. */
  readonly why?: string;
};

export type LeasesEnded = {
  /** GitHub confirmed these are over. */
  readonly ended: readonly EndedLease[];
  /**
   * Each is valid until its `until`: GitHub did not confirm that it is over, or Home passed
   * it over (`why`). Home asks again.
   */
  readonly left: readonly EndedLease[];
};

/** Which of Home's tokens a step looks at. */
export type LeaseScope = {
  readonly harness?: string;
  readonly binding?: string;
  /** Tokens for, or issued through, one of these connections, whatever kind each is. */
  readonly under?: ReadonlySet<string>;
  /**
   * End them without looking up whether they stand: what they stood on was just removed, or
   * the harness is retired.
   */
  readonly all?: boolean;
};

const endedOf = (t: IssuedToken, why?: string): EndedLease => ({
  harness: t.harness,
  binding: t.binding,
  repo: t.repo,
  until: t.expiresAt,
  ...(why !== undefined ? { why } : {}),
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

/** What a step does with each token on record. */
type Decided = {
  /** Run out, or confirmed over: only the stored value is left to delete. */
  readonly spent: readonly IssuedToken[];
  readonly ending: readonly IssuedToken[];
  /** Kept though nothing could be decided about them, each with why. */
  readonly passed: readonly EndedLease[];
};

/**
 * Sort `tokens` by what Home's records say of each. A token whose connection, installation
 * or app Home's log holds as removed has nothing left to stand on, so it ends whatever the
 * other records say or cannot say.
 */
function decide(
  tokens: readonly IssuedToken[],
  scope: LeaseScope,
  hangarRoot: string,
  now: number,
): Decided {
  const spent: IssuedToken[] = [];
  const ending: IssuedToken[] = [];
  const passed: EndedLease[] = [];
  let records: HomeRecords | undefined;
  const rights = new Map<string, Right>();
  for (const t of tokens) {
    if (t.over === true || expiredAt(t, now)) {
      spent.push(t);
      continue;
    }
    // A mint under way reads the records again before its token reaches the harness.
    if (isPlacing(t, now)) continue;
    const inScope =
      (scope.harness === undefined || t.harness === scope.harness) &&
      (scope.binding === undefined || t.binding === scope.binding) &&
      (scope.under === undefined ||
        [t.connection, t.installation, t.app].some((con) => scope.under?.has(con)));
    if (!inScope) continue;
    if (t.ending === true || scope.all === true) {
      ending.push(t);
      continue;
    }
    records ??= homeRecords(hangarRoot);
    const { removed } = records;
    if ([t.connection, t.installation, t.app].some(removed)) {
      ending.push(t);
      continue;
    }
    const key = `${t.harness} ${t.binding}`;
    const right = rights.get(key) ?? records.right(t.harness, t.binding);
    rights.set(key, right);
    if (right.state === "unknown") passed.push(endedOf(t, right.why));
    else if (!stands(t, right)) ending.push(t);
  }
  return { spent, ending, passed };
}

/**
 * End every token in `scope` that Home's records no longer bear out: the lease file goes
 * from each harness in `harnesses`, and GitHub is shown the token to revoke it. Works from
 * Home's record of what it minted, so a harness's own files change nothing about which
 * tokens end, or where. A token that ran out leaves the record once its stored value is
 * deleted. `secrets` is not opened when there is nothing to end or delete.
 *
 * Every token in scope that stays valid is answered in `left`: one GitHub did not confirm,
 * and one passed over because a record cannot be read.
 */
export async function endLeases(
  home: LeaseHome,
  scope: LeaseScope,
  harnesses: readonly LeaseHarness[],
): Promise<LeasesEnded & { readonly problem?: string }> {
  const { hangarRoot } = home;
  const now = (home.ports.now ?? Date.now)();
  const dirOf = (id: string): string | undefined => harnesses.find((h) => h.id === id)?.dir;

  // Decide and mark, with the records held: a mint under way sees the same records.
  const marked = await whileHeld(
    hangarRoot,
    (): Decided & { readonly problem?: string } => {
      const read = readIssued(hangarRoot);
      if (read.state === "unreadable") {
        return { spent: [], ending: [], passed: [], problem: read.reason };
      }
      const decided = decide(read.tokens, scope, hangarRoot, now);
      const ends = new Set(decided.ending.map((t) => t.id));
      const kept = read.tokens.map((t) => (ends.has(t.id) ? { ...t, ending: true as const } : t));
      const changed = decided.ending.some((t) => t.ending !== true);
      const stored = !changed || storeIssued(hangarRoot, kept);
      for (const t of decided.ending) {
        const dir = dirOf(t.harness);
        const held = kept.some(
          (k) => k.ending !== true && k.harness === t.harness && k.binding === t.binding,
        );
        if (dir !== undefined && !held) deleteLease(dir, t.binding);
      }
      return {
        ...decided,
        ...(stored ? {} : { problem: "Home's record of its GitHub tokens cannot be written." }),
      };
    },
    home.ports.onWarn,
  );
  if (!marked.ok) {
    // Nothing was decided with the records held, so each token that was to end still stands.
    const read = readIssued(hangarRoot);
    const seen = read.state === "read" ? decide(read.tokens, scope, hangarRoot, now) : undefined;
    return {
      ended: [],
      left: [...(seen?.ending ?? []).map((t) => endedOf(t, marked.why)), ...(seen?.passed ?? [])],
      problem: marked.why,
    };
  }
  const { ending, spent, passed, problem } = marked.value;
  const said = problem !== undefined ? { problem } : {};
  if (ending.length === 0 && spent.length === 0) return { ended: [], left: passed, ...said };

  const secrets = await openSecrets(home);
  const over = new Set<string>();
  for (const t of ending) {
    const token = secrets === undefined ? undefined : await keptToken(secrets, t);
    if (token === undefined) continue;
    if (await revokeInstallationToken(home.ports, serverOfApp(home, t), token)) over.add(t.id);
  }
  const forgotten = new Set<string>();
  if (secrets !== undefined) {
    for (const id of [...over, ...spent.map((t) => t.id)]) {
      if (await forgetToken(secrets, id)) forgotten.add(id);
    }
  }
  if (over.size > 0 || forgotten.size > 0 || ending.length > 0) {
    await whileHeld(
      hangarRoot,
      () => {
        const read = readIssued(hangarRoot);
        if (read.state === "unreadable") return;
        // A token another step ended meanwhile is off the record already: GitHub confirmed it.
        if (problem === undefined) {
          for (const t of ending) if (!read.tokens.some((r) => r.id === t.id)) over.add(t.id);
        }
        if (over.size === 0 && forgotten.size === 0) return;
        storeIssued(
          hangarRoot,
          read.tokens
            .filter((t) => !forgotten.has(t.id))
            .map((t) =>
              over.has(t.id) ? { ...t, ending: true as const, over: true as const } : t,
            ),
        );
      },
      home.ports.onWarn,
    );
  }
  return {
    ended: ending.filter((t) => over.has(t.id)).map((t) => endedOf(t)),
    left: [...ending.filter((t) => !over.has(t.id)).map((t) => endedOf(t)), ...passed],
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
 * The token is on record, as one that is to end, before its value is stored anywhere, so a
 * mint that stops half-way leaves nothing Home does not know of. The records are read again,
 * held, when the lease is placed, and only that takes the mark away: a token whose binding
 * ended or changed meanwhile, or whose lease cannot be written, is revoked and never reaches
 * the harness. The tokens it replaces are ended.
 */
export async function mintLease(opts: MintOptions): Promise<MintAnswer> {
  const { hangarRoot, harness, harnessDir, binding, ports } = opts;
  const right = homeRecords(hangarRoot).right(harness, binding);
  if (right.state !== "right") return { ok: false, why: right.why };
  const differs = copyProblem(harnessDir, binding, right.recorded);
  if (differs !== undefined) return { ok: false, why: differs };
  const secrets = await openSecrets(opts);
  if (secrets === undefined) return { ok: false, why: "Home's secret store cannot be opened." };
  const appId = right.app.appId as number;
  const pem = await readAppSecret(secrets, right.app.id, "pem");
  if (pem === undefined) return { ok: false, why: noKey(hangarRoot, right.app.id) };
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
  const placing: IssuedToken = { ...issued, ending: true, placing: true };
  const UNWRITTEN = "Home's record of its GitHub tokens cannot be written.";
  const step = async (work: () => string | undefined): Promise<string | undefined> => {
    const held = await whileHeld(hangarRoot, work, ports.onWarn);
    return held.ok ? held.value : held.why;
  };
  let why = await step(() => {
    const read = readIssued(hangarRoot);
    if (read.state === "unreadable") return read.reason;
    return storeIssued(hangarRoot, [...read.tokens, placing]) ? undefined : UNWRITTEN;
  });
  const recorded = why === undefined;
  if (recorded && !(await keepToken(secrets, issued.id, minted.token))) {
    why = "Home's secret store did not take the token.";
  }
  why ??= await step(() => {
    const again = homeRecords(hangarRoot).right(harness, binding);
    if (again.state !== "right") return again.why;
    if (!stands(issued, again)) return "The binding changed while its access was being issued.";
    const changed = copyProblem(harnessDir, binding, again.recorded);
    if (changed !== undefined) return changed;
    const read = readIssued(hangarRoot);
    if (read.state === "unreadable") return read.reason;
    if (!read.tokens.some((t) => t.id === issued.id && t.over !== true)) {
      return "Home ended this token before it could be used.";
    }
    const tokens = read.tokens.map((t): IssuedToken => {
      if (t.id === issued.id) return issued;
      return t.harness === harness && t.binding === binding ? { ...t, ending: true } : t;
    });
    if (!storeIssued(hangarRoot, tokens)) return UNWRITTEN;
    if (writeLease(harnessDir, binding, lease)) return undefined;
    storeIssued(hangarRoot, read.tokens);
    return "The lease could not be written under the harness.";
  });
  if (why === undefined) {
    const replaced = await endLeases(opts, { harness, binding }, [
      { id: harness, dir: harnessDir },
    ]);
    return { ok: true, lease, left: replaced.left };
  }
  // What GitHub or the store does not confirm stays on record, so Home's sweep asks again.
  const over = await revokeInstallationToken(ports, server, minted.token);
  const forgotten = over && (await forgetToken(secrets, issued.id));
  if (recorded || !over) {
    await step(() => {
      const read = readIssued(hangarRoot);
      if (read.state === "unreadable") return read.reason;
      const rest = read.tokens.filter((t) => t.id !== issued.id);
      const mark: IssuedToken = { ...issued, ending: true, ...(over ? { over: true } : {}) };
      return storeIssued(hangarRoot, forgotten ? rest : [...rest, mark]) ? undefined : UNWRITTEN;
    });
  }
  return {
    ok: false,
    why: over
      ? why
      : `${why} GitHub did not confirm that the token it had just issued is over; it is valid until ${issued.expiresAt}.`,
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
  /** Tokens that were to end, or were passed over: each is valid until its `until`. */
  readonly left: readonly EndedLease[];
  /** Why Home's record of its tokens could not be read or written, when it could not. */
  readonly problem?: string;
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
  const wrote = await whileHeld(
    home.hangarRoot,
    () => {
      const read = readIssued(home.hangarRoot);
      const current =
        read.state === "read" ? read.tokens.find((t) => t.id === issued.id) : undefined;
      return (
        current !== undefined &&
        stands(current, homeRecords(home.hangarRoot).right(issued.harness, issued.binding)) &&
        writeLease(harness.dir, issued.binding, leaseOfIssued(issued, token))
      );
    },
    home.ports.onWarn,
  );
  return wrote.ok && wrote.value;
}

/** At most this many names are written out in one failure. */
const NAMED = 5;

/**
 * The installation bindings only the harness's own file holds, as one failure: Home records
 * the bindings it issues access for, so nothing is asked of GitHub for any of these.
 */
function strayBindings(
  harness: string,
  names: readonly string[],
  why: string | undefined,
): RefreshAnswer["failed"] {
  const [first, ...more] = names;
  if (first === undefined) return [];
  const rest = names.length - NAMED;
  return [
    {
      harness,
      binding: `${names.slice(0, NAMED).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`,
      why:
        why ??
        (more.length === 0
          ? `Home has no record of this binding for this harness. ${rebind(first)}`
          : "Home has no record of these bindings for this harness. Bind each again: crewhaus repo bind <name> <connection>"),
    },
  ];
}

/**
 * Bring each harness's leases in step with Home's records. Tokens the records no longer
 * bear out are ended first. Then, for every installation binding Home recorded, the token
 * on record is kept while it stands and has over twenty minutes left, its file put back when
 * the harness's copy is gone or differs, and otherwise a new one is minted. A failed mint
 * leaves a standing token and its lease as they are. Home's records are read once for each
 * harness; a mint reads them again for itself.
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
  let problem: string | undefined;
  for (const harness of opts.harnesses) {
    const over = await endLeases(opts, { harness: harness.id }, [harness]);
    left.push(...over.left);
    problem ??= over.problem;
    const homes = readHomeInstallationBindings(opts.hangarRoot);
    const copies = readConnectionBindings(harness.dir);
    const names = homes.state === "present" ? Object.keys(homes.bindings[harness.id] ?? {}) : [];
    const strays =
      copies.state === "present"
        ? Object.entries(copies.file.bindings)
            .filter(
              ([name, b]) => b.credentialRef?.kind === "installation" && !names.includes(name),
            )
            .map(([name]) => name)
            .sort()
        : [];
    failed.push(
      ...strayBindings(harness.id, strays, homes.state === "unreadable" ? homes.reason : undefined),
    );
    const records = homeRecords(opts.hangarRoot);
    for (const binding of [...names].sort()) {
      const right = records.right(harness.id, binding);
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
  return { minted, fresh, failed, left, ...(problem !== undefined ? { problem } : {}) };
}
