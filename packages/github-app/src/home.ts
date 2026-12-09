/**
 * Home's side of an app's life: creating its record, completing a conversion, syncing its
 * installations and their repositories, and disconnecting it. Each reads and writes Home's
 * connection records (`@crewhaus/control-records`) and talks only to the app's own server.
 */
import { type GithubAccess, mintId } from "@crewhaus/control-contract";
import {
  type ConnectionLine,
  type ConnectionRecord,
  type ConnectionSubject,
  appendConnection,
  connectionLineFrom,
  connectionSubjectDigest,
  foldConnections,
  readConnectionBindings,
  readSubjects,
  writeSubjects,
} from "@crewhaus/control-records";
import type { Secrets } from "@crewhaus/secrets-manager";
import {
  type ConvertedApp,
  type GithubPorts,
  listInstallationRepositories,
  listInstallations,
  mintInstallationToken,
  revokeInstallationToken,
} from "./api";
import { appJwt } from "./jwt";
import { type LeaseHarness, releaseLease } from "./leases";
import { type GithubServer, appSettingsUrl, serverOf } from "./manifest";
import { deleteAppSecrets, readAppSecret, storeAppSecrets } from "./secrets";

/** What Home's GitHub work is done with. */
export type GithubHome = {
  readonly hangarRoot: string;
  readonly secrets: Secrets;
  readonly ports: GithubPorts & {
    /** The server for a host; GitHub's own or an Enterprise Server's by default. */
    readonly serverFor?: (host: string) => GithubServer;
  };
  readonly now?: () => number;
};

const ALL = ["repository", "github-installation", "github-app"] as const;

function at(home: GithubHome): string {
  return new Date((home.now ?? home.ports.now ?? Date.now)()).toISOString();
}

export function serverFor(home: GithubHome, host: string): GithubServer {
  return home.ports.serverFor?.(host) ?? serverOf(host);
}

/** Every connection, every kind, removed included, by id. */
export function connectionsById(hangarRoot: string): Map<string, ConnectionRecord> | string {
  const fold = foldConnections(hangarRoot, {
    cap: Number.MAX_SAFE_INTEGER,
    withRemoved: true,
    kinds: ALL,
  });
  return fold.ok ? new Map(fold.connections.map((c) => [c.id, c])) : fold.reason;
}

export function subjectOfCon(hangarRoot: string, con: string): ConnectionSubject | undefined {
  const read = readSubjects(hangarRoot);
  return read.state === "present" ? read.subjects[con] : undefined;
}

async function setSubject(
  hangarRoot: string,
  con: string,
  subject: ConnectionSubject | null,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = readSubjects(hangarRoot);
    if (read.state === "unreadable") return;
    const rev = read.state === "present" ? read.rev : 0;
    const wrote = await writeSubjects(hangarRoot, { con, subject }, rev);
    if (wrote.ok || wrote.code !== "conflict") return;
  }
}

/** The app's name on GitHub, as Home proposes it. */
export function appNameFor(account: string | undefined): string {
  return account === undefined ? "CrewHaus Home" : `CrewHaus for ${account}`;
}

/** Start an app's record: `creating`, with its owner's choices and where it lives. */
export async function createAppRecord(
  home: GithubHome,
  opts: {
    readonly owner: string;
    readonly host: string;
    readonly org?: string;
    readonly access: GithubAccess;
    readonly issuesWrite: boolean;
    readonly webhooks: boolean;
    readonly cmd?: string;
  },
): Promise<
  | { readonly ok: true; readonly con: string; readonly name: string }
  | { readonly ok: false; readonly reason: string }
> {
  const con = mintId("con");
  const name = appNameFor(opts.org);
  const wrote = await appendConnection(home.hangarRoot, {
    v: 1,
    at: at(home),
    id: con,
    event: "added",
    state: "creating",
    kind: "github-app",
    provider: "github",
    owner: opts.owner,
    ...(opts.cmd !== undefined ? { cmd: opts.cmd } : {}),
    subjectDigest: await connectionSubjectDigest(home.hangarRoot, "github", `app:${con}`),
    access: opts.access,
    issuesWrite: opts.issuesWrite,
    webhooks: opts.webhooks,
  });
  if (!wrote.ok) return { ok: false, reason: wrote.reason };
  await setSubject(home.hangarRoot, con, {
    label: name,
    host: opts.host,
    ...(opts.org !== undefined ? { login: opts.org } : {}),
  });
  return { ok: true, con, name };
}

/**
 * Finish a conversion whose secrets are stored: the app's line moves to `connected` with
 * GitHub's numbers, and its subject learns the slug and owner. Safe to run twice.
 */
export async function completeConversion(
  home: GithubHome,
  con: string,
  app: {
    readonly id: number;
    readonly slug?: string;
    readonly ownerId?: number;
    readonly ownerLogin?: string;
    readonly ownerType?: string;
  },
  cmd?: string,
): Promise<{ readonly ok: boolean; readonly reason?: string }> {
  const byId = connectionsById(home.hangarRoot);
  if (typeof byId === "string") return { ok: false, reason: byId };
  const record = byId.get(con);
  if (record === undefined || record.kind !== "github-app")
    return { ok: false, reason: "No app has that id." };
  if (record.state === "connected" && record.appId === app.id) return { ok: true };
  if (record.state !== "creating") return { ok: false, reason: `The app is ${record.state}.` };
  const wrote = await appendConnection(
    home.hangarRoot,
    connectionLineFrom(record, {
      event: "state",
      state: "connected",
      at: at(home),
      ...(cmd !== undefined ? { cmd } : {}),
      patch: {
        appId: app.id,
        ...(app.ownerId !== undefined ? { accountId: app.ownerId } : {}),
        accountType: app.ownerType === "Organization" ? "organization" : "personal",
      },
    }),
  );
  if (!wrote.ok) return { ok: false, reason: wrote.reason };
  const subject = subjectOfCon(home.hangarRoot, con);
  await setSubject(home.hangarRoot, con, {
    label: subject?.label ?? appNameFor(app.ownerLogin),
    host: subject?.host ?? "github.com",
    ...(app.slug !== undefined ? { slug: app.slug } : {}),
    ...(app.ownerLogin !== undefined ? { login: app.ownerLogin } : {}),
  });
  return { ok: true };
}

/** Store a converted app's key and secrets: the first thing done with GitHub's answer. */
export async function storeConverted(home: GithubHome, app: ConvertedApp): Promise<void> {
  await storeAppSecrets(home.secrets, app.id, {
    pem: app.pem,
    webhook: app.webhookSecret,
    clientId: app.clientId,
    clientSecret: app.clientSecret,
  });
}

function moveLine(
  record: ConnectionRecord,
  state: ConnectionRecord["state"],
  when: string,
  cmd?: string,
  patch?: Parameters<typeof connectionLineFrom>[1]["patch"],
): ConnectionLine {
  return connectionLineFrom(record, {
    event: state === "removed" ? "removed" : "state",
    state,
    at: when,
    ...(cmd !== undefined ? { cmd } : {}),
    ...(patch !== undefined ? { patch } : {}),
  });
}

/** Record a requested installation that waits for an owner's approval. */
export async function recordWaiting(
  home: GithubHome,
  appCon: string,
  owner: string,
  cmd?: string,
): Promise<string | undefined> {
  const byId = connectionsById(home.hangarRoot);
  if (typeof byId === "string") return undefined;
  const existing = [...byId.values()].find(
    (c) => c.kind === "github-installation" && c.app === appCon && c.state === "waiting",
  );
  if (existing !== undefined) return existing.id;
  const con = mintId("con");
  const first: ConnectionLine = {
    v: 1,
    at: at(home),
    id: con,
    event: "added",
    state: "pending",
    kind: "github-installation",
    provider: "github",
    owner,
    ...(cmd !== undefined ? { cmd } : {}),
    subjectDigest: await connectionSubjectDigest(home.hangarRoot, "github", `installation:${con}`),
    app: appCon,
    selection: "selected",
    permissions: {},
  };
  if (!(await appendConnection(home.hangarRoot, first)).ok) return undefined;
  await appendConnection(home.hangarRoot, { ...first, event: "state", state: "waiting" });
  return con;
}

export type SyncAnswer = {
  readonly installations: number;
  readonly repositories: number;
  readonly problem?: string;
};

/**
 * Bring an app's installations and their repositories up to date with GitHub: one
 * installations list, and per connected installation one repository list read with a
 * short-lived, metadata-only token that is revoked at once.
 */
export async function syncApp(home: GithubHome, appCon: string, cmd?: string): Promise<SyncAnswer> {
  const byId = connectionsById(home.hangarRoot);
  if (typeof byId === "string") return { installations: 0, repositories: 0, problem: byId };
  const app = byId.get(appCon);
  if (
    app === undefined ||
    app.kind !== "github-app" ||
    app.state === "removed" ||
    app.appId === undefined
  ) {
    return { installations: 0, repositories: 0, problem: "No connected app has that id." };
  }
  const pem = await readAppSecret(home.secrets, app.appId, "pem");
  if (pem === undefined) {
    return {
      installations: 0,
      repositories: 0,
      problem: "The app's key is not in Home's secret store.",
    };
  }
  const host = subjectOfCon(home.hangarRoot, appCon)?.host ?? "github.com";
  const server = serverFor(home, host);
  const now = home.now ?? home.ports.now ?? Date.now;
  const when = at(home);
  let installed: Awaited<ReturnType<typeof listInstallations>>;
  try {
    installed = await listInstallations(
      home.ports,
      server,
      await appJwt({ iss: app.appId, pkcs1Pem: pem, now }),
    );
  } catch (err) {
    return { installations: 0, repositories: 0, problem: (err as Error).message };
  }
  const mine = [...byId.values()].filter(
    (c) => c.kind === "github-installation" && c.app === appCon,
  );
  let repositories = 0;
  for (const info of installed) {
    let record = mine.find((c) => c.installationId === info.id && c.state !== "removed");
    const state = info.suspended ? "suspended" : "connected";
    const patch = {
      installationId: info.id,
      accountId: info.account.id > 0 ? info.account.id : undefined,
      selection: info.selection,
      permissions: info.permissions,
    };
    const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    if (record === undefined) {
      const waiting = mine.find((c) => c.state === "waiting" && c.installationId === undefined);
      if (waiting !== undefined) {
        await appendConnection(home.hangarRoot, moveLine(waiting, state, when, cmd, clean));
        record = { ...waiting, ...clean, state } as ConnectionRecord;
      } else {
        const con = mintId("con");
        const first: ConnectionLine = {
          v: 1,
          at: when,
          id: con,
          event: "added",
          state: "pending",
          kind: "github-installation",
          provider: "github",
          owner: app.owner,
          ...(cmd !== undefined ? { cmd } : {}),
          subjectDigest: await connectionSubjectDigest(
            home.hangarRoot,
            "github",
            `installation:${info.id}`,
          ),
          app: appCon,
          ...clean,
        } as ConnectionLine;
        if (!(await appendConnection(home.hangarRoot, first)).ok) continue;
        await appendConnection(home.hangarRoot, { ...first, event: "state", state });
        record = { ...(first as unknown as ConnectionRecord), state };
      }
      await setSubject(home.hangarRoot, record.id, {
        label: info.account.login,
        host,
        login: info.account.login,
      });
    } else if (
      record.state !== state ||
      JSON.stringify(record.permissions) !== JSON.stringify(info.permissions)
    ) {
      await appendConnection(home.hangarRoot, moveLine(record, state, when, cmd, clean));
    }
    if (state !== "connected") continue;
    repositories += await syncRepositories(home, app, record.id, info.id, server, pem, cmd);
  }
  for (const gone of mine) {
    if (gone.state === "removed" || gone.installationId === undefined) continue;
    if (installed.some((i) => i.id === gone.installationId)) continue;
    await removeInstallation(home, gone, [], cmd);
  }
  return { installations: installed.length, repositories };
}

async function syncRepositories(
  home: GithubHome,
  app: ConnectionRecord,
  installationCon: string,
  installationId: number,
  server: GithubServer,
  pem: string,
  cmd: string | undefined,
): Promise<number> {
  const now = home.now ?? home.ports.now ?? Date.now;
  let repos: Awaited<ReturnType<typeof listInstallationRepositories>>;
  try {
    const jwt = await appJwt({ iss: app.appId as number, pkcs1Pem: pem, now });
    const minted = await mintInstallationToken(home.ports, server, jwt, {
      installationId,
      permissions: { metadata: "read" },
    });
    try {
      repos = await listInstallationRepositories(home.ports, server, minted.token);
    } finally {
      await revokeInstallationToken(home.ports, server, minted.token);
    }
  } catch {
    return 0;
  }
  const byId = connectionsById(home.hangarRoot);
  if (typeof byId === "string") return 0;
  const host = subjectOfCon(home.hangarRoot, app.id)?.host ?? "github.com";
  const backed = [...byId.values()].filter(
    (c) => c.kind === "repository" && c.installation === installationCon,
  );
  for (const repo of repos) {
    const existing = backed.find((c) => c.repoId === repo.id && c.state !== "removed");
    if (existing !== undefined) continue;
    const con = mintId("con");
    const wrote = await appendConnection(home.hangarRoot, {
      v: 1,
      at: at(home),
      id: con,
      event: "added",
      state: "pending",
      kind: "repository",
      provider: "github",
      owner: app.owner,
      ...(cmd !== undefined ? { cmd } : {}),
      subjectDigest: await connectionSubjectDigest(home.hangarRoot, "github", repo.fullName),
      credentialRef: { kind: "installation", connection: installationCon, repoId: repo.id },
      installation: installationCon,
      repoId: repo.id,
    });
    if (wrote.ok)
      await setSubject(home.hangarRoot, con, { label: repo.fullName, repo: repo.fullName, host });
  }
  for (const stale of backed) {
    if (stale.state === "removed" || stale.state === "unreachable") continue;
    if (repos.some((r) => r.id === stale.repoId)) continue;
    await appendConnection(home.hangarRoot, moveLine(stale, "unreachable", at(home), cmd));
  }
  return repos.length;
}

/** Every binding of `repoCons` across `harnesses`: its lease revoked and deleted. */
async function releaseUnder(
  home: GithubHome,
  repoCons: ReadonlySet<string>,
  harnesses: readonly LeaseHarness[],
): Promise<{ released: number; failed: number }> {
  let released = 0;
  let failed = 0;
  for (const harness of harnesses) {
    const read = readConnectionBindings(harness.dir);
    if (read.state !== "present") continue;
    for (const [name, bound] of Object.entries(read.file.bindings)) {
      if (!repoCons.has(bound.connection)) continue;
      const got = await releaseLease(harness.dir, name, home.ports);
      if (got.revoked === false) failed += 1;
      else if (got.deleted) released += 1;
    }
  }
  return { released, failed };
}

/** An installation and every repository it backs, removed; their leases released. */
export async function removeInstallation(
  home: GithubHome,
  installation: ConnectionRecord,
  harnesses: readonly LeaseHarness[],
  cmd?: string,
): Promise<number> {
  const byId = connectionsById(home.hangarRoot);
  if (typeof byId === "string") return 0;
  const backed = [...byId.values()].filter(
    (c) => c.kind === "repository" && c.installation === installation.id && c.state !== "removed",
  );
  await releaseUnder(home, new Set(backed.map((c) => c.id)), harnesses);
  for (const repo of backed)
    await appendConnection(home.hangarRoot, moveLine(repo, "removed", at(home), cmd));
  if (installation.state !== "removed") {
    await appendConnection(home.hangarRoot, moveLine(installation, "removed", at(home), cmd));
  }
  return backed.length;
}

/**
 * Disconnect an app: its installations and the repository connections they back are
 * removed, every lease under them is revoked and deleted across `harnesses` (archived
 * entries included), and its three secrets are deleted. GitHub keeps the app itself.
 */
export async function disconnectApp(
  home: GithubHome,
  appCon: string,
  harnesses: readonly LeaseHarness[],
  cmd?: string,
): Promise<{
  readonly ok: boolean;
  readonly reason?: string;
  readonly settingsUrl?: string;
  readonly leasesFailed: number;
}> {
  const byId = connectionsById(home.hangarRoot);
  if (typeof byId === "string") return { ok: false, reason: byId, leasesFailed: 0 };
  const app = byId.get(appCon);
  if (app === undefined || app.kind !== "github-app" || app.state === "removed") {
    return { ok: false, reason: "No app has that id.", leasesFailed: 0 };
  }
  const installations = [...byId.values()].filter(
    (c) => c.kind === "github-installation" && c.app === appCon,
  );
  const repoCons = new Set(
    [...byId.values()]
      .filter((c) => c.kind === "repository" && installations.some((i) => i.id === c.installation))
      .map((c) => c.id),
  );
  const released = await releaseUnder(home, repoCons, harnesses);
  for (const installation of installations) await removeInstallation(home, installation, [], cmd);
  const wrote = await appendConnection(home.hangarRoot, moveLine(app, "removed", at(home), cmd));
  if (app.appId !== undefined) await deleteAppSecrets(home.secrets, app.appId);
  const subject = subjectOfCon(home.hangarRoot, appCon);
  const settingsUrl =
    subject?.slug !== undefined
      ? appSettingsUrl({
          host: subject.host ?? "github.com",
          slug: subject.slug,
          ...(app.accountType === "organization" && subject.login !== undefined
            ? { org: subject.login }
            : {}),
        })
      : undefined;
  return {
    ok: wrote.ok,
    ...(wrote.ok ? {} : { reason: wrote.reason }),
    ...(settingsUrl !== undefined ? { settingsUrl } : {}),
    leasesFailed: released.failed,
  };
}
