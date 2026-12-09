/**
 * Leases: a binding's one-hour installation token, for one repository, narrowed to the
 * binding's scope. Home writes them under the harness (`0700` directories, a `0600` file,
 * atomic, never through a link); the bundle reads them through
 * `@crewhaus/tool-codehost/credentials`. Minting happens only when a lease is absent or has
 * under twenty minutes left, never on a read.
 */
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  type ConnectionRecord,
  type ConnectionSubject,
  foldConnections,
  readConnectionBindings,
  readHomeInstallationBindings,
  readSubjects,
} from "@crewhaus/control-records";
import type { Secrets } from "@crewhaus/secrets-manager";
import {
  type CodehostLease,
  LEASE_DIR,
  leasePathOf,
  readLease,
} from "@crewhaus/tool-codehost/credentials";
import { writeFileSafe } from "@crewhaus/tool-safety/fs";
import { type GithubPorts, mintInstallationToken, revokeInstallationToken } from "./api";
import { appJwt } from "./jwt";
import { type GithubServer, type Permissions, serverOf } from "./manifest";
import { readAppSecret } from "./secrets";

/** A lease with less than this left is minted again. */
export const LEASE_REFRESH_MS = 20 * 60 * 1000;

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

/**
 * Revoke and delete `binding`'s lease. `revoked` is GitHub's confirmation (`undefined` when
 * there was no lease); the file is deleted either way.
 */
export async function releaseLease(
  harnessDir: string,
  binding: string,
  ports: GithubPorts & { readonly server?: GithubServer },
): Promise<{ readonly revoked: boolean | undefined; readonly deleted: boolean }> {
  const read = readLease(harnessDir, binding);
  let revoked: boolean | undefined;
  if (read.state === "present") {
    const server = ports.server ?? serverOf(read.lease.host);
    revoked = await revokeInstallationToken(
      ports,
      { ...server, api: read.lease.apiBase },
      read.lease.token,
    );
  }
  return { revoked, deleted: deleteLease(harnessDir, binding) };
}

/** One harness Home knows, as the registry lists it. */
export type LeaseHarness = { readonly id: string; readonly dir: string };

export type RefreshAnswer = {
  readonly minted: number;
  readonly fresh: number;
  readonly failed: readonly {
    readonly harness: string;
    readonly binding: string;
    readonly why: string;
  }[];
};

/** The app and installation behind a repository connection, with the server they are on. */
export type InstallationChain = {
  readonly repository: ConnectionRecord;
  readonly installation: ConnectionRecord;
  readonly app: ConnectionRecord;
  readonly host: string;
};

/** Resolve a repository connection's installation and app from Home's log. */
export function installationChain(hangarRoot: string, con: string): InstallationChain | string {
  const fold = foldConnections(hangarRoot, {
    cap: Number.MAX_SAFE_INTEGER,
    kinds: ["repository", "github-installation", "github-app"],
  });
  if (!fold.ok) return fold.reason;
  const byId = new Map(fold.connections.map((c) => [c.id, c]));
  const repository = byId.get(con);
  if (repository === undefined || repository.installation === undefined) {
    return "This repository's connection is not through a GitHub App.";
  }
  const installation = byId.get(repository.installation);
  if (installation === undefined || installation.app === undefined) {
    return "This repository's installation was removed.";
  }
  if (installation.state !== "connected") return `The installation is ${installation.state}.`;
  const app = byId.get(installation.app);
  if (app === undefined || app.appId === undefined) return "This repository's app was removed.";
  const subjects = readSubjects(hangarRoot);
  const subject: ConnectionSubject | undefined =
    subjects.state === "present" ? subjects.subjects[app.id] : undefined;
  return { repository, installation, app, host: subject?.host ?? "github.com" };
}

/**
 * Mint `binding`'s lease now: an App JWT from the app's key, a token for the one repository
 * with the binding's permissions, written as the lease. Home's records decide: the binding
 * must be one Home recorded for this harness (`harness`, its `hrn_` id) when a person bound
 * it, the repository and its id come from the repository connection's own record, and the
 * scope from Home's record. The harness's own file is its copy: when it says anything else,
 * nothing is minted. Answers the lease or why not.
 */
export async function mintLease(opts: {
  readonly hangarRoot: string;
  readonly harness: string;
  readonly harnessDir: string;
  readonly binding: string;
  readonly secrets: Secrets;
  readonly ports: GithubPorts & { readonly server?: GithubServer };
}): Promise<
  | { readonly ok: true; readonly lease: CodehostLease }
  | { readonly ok: false; readonly why: string }
> {
  const read = readConnectionBindings(opts.harnessDir);
  const bound = read.state === "present" ? read.file.bindings[opts.binding] : undefined;
  if (
    bound === undefined ||
    bound.credentialRef?.kind !== "installation" ||
    bound.repo === undefined
  ) {
    return { ok: false, why: "This binding is not through a GitHub App installation." };
  }
  const rebind = `Bind it again: crewhaus repo bind ${opts.binding} <connection>`;
  const homeRead = readHomeInstallationBindings(opts.hangarRoot);
  if (homeRead.state === "unreadable") return { ok: false, why: homeRead.reason };
  const recorded =
    homeRead.state === "present" ? homeRead.bindings[opts.harness]?.[opts.binding] : undefined;
  if (recorded === undefined) {
    return { ok: false, why: `Home has no record of this binding for this harness. ${rebind}` };
  }
  if (
    bound.connection !== recorded.connection ||
    bound.credentialRef.repoId !== recorded.repoId ||
    bound.repo !== recorded.repo ||
    bound.scope !== recorded.scope
  ) {
    return {
      ok: false,
      why: `This harness's copy of the binding does not match Home's record, so nothing is minted. ${rebind}`,
    };
  }
  const chain = installationChain(opts.hangarRoot, recorded.connection);
  if (typeof chain === "string") return { ok: false, why: chain };
  const { repository, app, installation, host } = chain;
  const subjects = readSubjects(opts.hangarRoot);
  const repoName =
    subjects.state === "present" ? subjects.subjects[repository.id]?.repo : undefined;
  if (
    repository.state === "unreachable" ||
    repository.repoId === undefined ||
    repository.repoId !== recorded.repoId ||
    repoName !== recorded.repo ||
    repository.credentialRef?.kind !== "installation" ||
    repository.credentialRef.connection !== installation.id
  ) {
    return {
      ok: false,
      why: `This repository's connection does not match what was bound. ${rebind}`,
    };
  }
  const pem = await readAppSecret(opts.secrets, app.appId as number, "pem");
  if (pem === undefined) return { ok: false, why: "The app's key is not in Home's secret store." };
  const now = opts.ports.now ?? Date.now;
  const server = opts.ports.server ?? serverOf(host);
  try {
    const jwt = await appJwt({ iss: app.appId as number, pkcs1Pem: pem, now });
    const permissions = leasePermissions(recorded.scope, installation.permissions ?? {});
    const minted = await mintInstallationToken(opts.ports, server, jwt, {
      installationId: installation.installationId as number,
      repositoryIds: [repository.repoId],
      permissions,
    });
    const lease: CodehostLease = {
      v: 1,
      binding: opts.binding,
      connection: recorded.connection,
      repo: recorded.repo,
      repoId: repository.repoId,
      installation: installation.id,
      host,
      apiBase: server.api,
      permissions: minted.permissions,
      issuedAt: new Date(now()).toISOString(),
      expiresAt: minted.expiresAt,
      token: minted.token,
    };
    return writeLease(opts.harnessDir, opts.binding, lease)
      ? { ok: true, lease }
      : { ok: false, why: "The lease could not be written under the harness." };
  } catch (err) {
    return { ok: false, why: (err as Error).message };
  }
}

/**
 * For every installation binding of every harness, mint a lease when it is absent or has
 * under twenty minutes left, each through {@link mintLease}'s checks against Home's records.
 * A failed mint keeps the old lease. Answers counts and failures.
 */
export async function refreshLeases(opts: {
  readonly hangarRoot: string;
  readonly harnesses: readonly LeaseHarness[];
  readonly secrets: Secrets;
  readonly ports: GithubPorts & { readonly server?: GithubServer };
  /** Mint whatever the lease's age (an owner's "Refresh now"). */
  readonly force?: boolean;
}): Promise<RefreshAnswer> {
  const now = (opts.ports.now ?? Date.now)();
  let minted = 0;
  let fresh = 0;
  const failed: { harness: string; binding: string; why: string }[] = [];
  for (const harness of opts.harnesses) {
    const read = readConnectionBindings(harness.dir);
    if (read.state !== "present") continue;
    for (const [binding, bound] of Object.entries(read.file.bindings).sort(([a], [b]) =>
      a < b ? -1 : 1,
    )) {
      if (bound.credentialRef?.kind !== "installation") continue;
      const lease = readLease(harness.dir, binding);
      if (
        opts.force !== true &&
        lease.state === "present" &&
        Date.parse(lease.lease.expiresAt) - now > LEASE_REFRESH_MS
      ) {
        fresh += 1;
        continue;
      }
      const got = await mintLease({
        hangarRoot: opts.hangarRoot,
        harness: harness.id,
        harnessDir: harness.dir,
        binding,
        secrets: opts.secrets,
        ports: opts.ports,
      });
      if (got.ok) minted += 1;
      else failed.push({ harness: harness.id, binding, why: got.why });
    }
  }
  return { minted, fresh, failed };
}
