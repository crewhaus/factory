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
  type HeldConnections,
  changeConnections,
  connectionLineFrom,
  connectionSubjectDigest,
  connectionsWouldChange,
  foldConnections,
  readSubjects,
} from "@crewhaus/control-records";
import type { Secrets } from "@crewhaus/secrets-manager";
import {
  type ConvertedApp,
  type GithubPorts,
  type InstallationInfo,
  type InstalledRepository,
  listInstallationRepositories,
  listInstallations,
  mintInstallationToken,
  revokeInstallationToken,
} from "./api";
import { FLOW_TTL_MS, finishFlow, pendingConversions } from "./flows";
import { appJwt } from "./jwt";
import { type LeaseHarness, type LeasesEnded, endLeases } from "./leases";
import {
  type GithubServer,
  apiBaseOf,
  appSettingsUrl,
  repositorySubject,
  serverFor,
} from "./manifest";
import { type AppSecretKind, deleteAppSecrets, readAppSecret, storeAppSecrets } from "./secrets";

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
  const first: ConnectionLine = {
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
  };
  const wrote = await changeConnections(home.hangarRoot, (held) => {
    held.name(con, {
      label: name,
      host: opts.host,
      ...(opts.org !== undefined ? { login: opts.org } : {}),
    });
    return held.append(first);
  });
  const reason = !wrote.ok ? wrote.reason : !wrote.value.ok ? wrote.value.reason : undefined;
  return reason !== undefined ? { ok: false, reason } : { ok: true, con, name };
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
  const when = at(home);
  const done = await changeConnections(
    home.hangarRoot,
    (held): { readonly ok: boolean; readonly reason?: string } => {
      const record = held.records.get(con);
      if (record === undefined || record.kind !== "github-app")
        return { ok: false, reason: "No app has that id." };
      if (record.state === "connected" && record.appId === app.id) return { ok: true };
      if (record.state !== "creating") return { ok: false, reason: `The app is ${record.state}.` };
      const wrote = held.append(
        moveLine(record, "connected", when, cmd, {
          appId: app.id,
          ...(app.ownerId !== undefined ? { accountId: app.ownerId } : {}),
          accountType: app.ownerType === "Organization" ? "organization" : "personal",
        }),
      );
      if (!wrote.ok) return { ok: false, reason: wrote.reason };
      const subject = held.subjects.get(con);
      held.name(con, {
        label: subject?.label ?? appNameFor(app.ownerLogin),
        host: subject?.host ?? "github.com",
        ...(app.slug !== undefined ? { slug: app.slug } : {}),
        ...(app.ownerLogin !== undefined ? { login: app.ownerLogin } : {}),
      });
      return { ok: true };
    },
  );
  return done.ok ? done.value : { ok: false, reason: done.reason };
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

/** Long enough for any flow to be over, one whose callback is at work included. */
const UNCREATED_AFTER_MS = 2 * FLOW_TTL_MS;

/**
 * Apps still `creating` that nothing can create any more: their flow is long over, and no
 * conversion stored their secrets ({@link settleConversions} finishes one that did). Reads
 * only.
 */
export function uncreatedApps(hangarRoot: string, now: number): readonly string[] {
  const byId = connectionsById(hangarRoot);
  if (typeof byId === "string") return [];
  const stored = new Set(pendingConversions(hangarRoot).map(({ flow }) => flow.connection));
  return [...byId.values()].flatMap((c) =>
    c.kind === "github-app" &&
    c.state === "creating" &&
    !stored.has(c.id) &&
    Date.parse(c.at) + UNCREATED_AFTER_MS <= now
      ? [c.id]
      : [],
  );
}

/** Remove an app's record that is still `creating`: GitHub gave Home no app for it. */
export async function endUncreatedApp(
  home: GithubHome,
  con: string,
  cmd?: string,
): Promise<{ readonly ok: boolean; readonly reason?: string }> {
  const done = await changeConnections(home.hangarRoot, (held) => {
    const record = held.records.get(con);
    return record?.kind === "github-app" && record.state === "creating"
      ? held.append(moveLine(record, "removed", at(home), cmd))
      : { ok: true as const };
  });
  if (!done.ok) return { ok: false, reason: done.reason };
  return done.value.ok ? { ok: true } : { ok: false, reason: done.value.reason };
}

/**
 * Finish what a conversion left undone once its secrets were stored: the app's record is
 * completed, or, when the app was disconnected meanwhile, the secrets are deleted. Answers
 * why one is still open, if it is. `command` runs the change to each app's record, and gives
 * it the id of the command it is recorded under.
 */
export async function settleConversions(
  home: GithubHome,
  command: (
    connection: string,
    complete: (cmd?: string) => ReturnType<typeof completeConversion>,
  ) => ReturnType<typeof completeConversion> = (_connection, complete) => complete(),
): Promise<readonly { readonly connection: string; readonly why: string }[]> {
  const open: { connection: string; why: string }[] = [];
  for (const { flow, digest } of pendingConversions(home.hangarRoot)) {
    const { connection, converted } = flow;
    if (connection === undefined || converted === undefined) continue;
    const byId = connectionsById(home.hangarRoot);
    const state = typeof byId === "string" ? undefined : byId.get(connection)?.state;
    // Only an app still `creating` has anything left to record.
    const completed =
      state === "creating"
        ? await command(connection, (cmd) => completeConversion(home, connection, converted, cmd))
        : await completeConversion(home, connection, converted);
    if (completed.ok) {
      finishFlow(home.hangarRoot, digest);
      continue;
    }
    if (state === "removed") {
      const left = await deleteAppSecrets(home.secrets, converted.id);
      if (left.length === 0) finishFlow(home.hangarRoot, digest);
      else open.push({ connection, why: secretsLeftWords(left) });
      continue;
    }
    open.push({ connection, why: completed.reason ?? "not completed" });
  }
  return open;
}

const SECRET_WORDS: Readonly<Record<AppSecretKind, string>> = {
  pem: "key",
  webhook: "webhook secret",
  client: "client secret",
};

/** Which of an app's secrets the store would not delete, in words. */
export function secretsLeftWords(left: readonly AppSecretKind[]): string {
  return `Home's secret store did not delete the app's ${left.map((k) => SECRET_WORDS[k]).join(", ")}.`;
}

/** Record a requested installation that waits for an owner's approval. */
export async function recordWaiting(
  home: GithubHome,
  appCon: string,
  owner: string,
  cmd?: string,
): Promise<string | undefined> {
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
  const done = await changeConnections(home.hangarRoot, (held) => {
    const existing = [...held.records.values()].find(
      (c) => c.kind === "github-installation" && c.app === appCon && c.state === "waiting",
    );
    if (existing !== undefined) return existing.id;
    const wrote =
      held.append(first).ok && held.append({ ...first, event: "state", state: "waiting" }).ok;
    return wrote ? con : undefined;
  });
  return done.ok ? done.value : undefined;
}

export type SyncAnswer = {
  readonly installations: number;
  readonly repositories: number;
  readonly problem?: string;
  /** Tokens under an installation that is gone, which GitHub did not confirm are over. */
  readonly left: LeasesEnded["left"];
};

/** A new connection's id and its subject's digest, made before the records are held. */
type Fresh = { readonly con: string; readonly digest: string };

/**
 * What GitHub says an app reaches, and the records as they were before GitHub was asked:
 * what {@link recordApp} compares with the records as they are when it holds them.
 */
export type AppSeen = {
  readonly app: ConnectionRecord;
  readonly host: string;
  readonly at: string;
  readonly before: ReadonlyMap<string, ConnectionRecord>;
  readonly installed: readonly InstallationInfo[];
  /** By installation id; none for one that is suspended, or whose list could not be read. */
  readonly repositories: ReadonlyMap<number, readonly InstalledRepository[]>;
  /** A new installation's record, by its GitHub id. */
  readonly freshInstallations: ReadonlyMap<number, Fresh>;
  /** A new repository's record, by its GitHub id. */
  readonly freshRepositories: ReadonlyMap<number, Fresh>;
};

/**
 * Ask GitHub what an app reaches: one installations list, and per installation that is not
 * suspended one repository list, read with a short-lived, metadata-only token that is
 * revoked at once. Writes nothing.
 */
export async function seeApp(
  home: GithubHome,
  appCon: string,
): Promise<{ readonly seen: AppSeen } | { readonly problem: string }> {
  const before = connectionsById(home.hangarRoot);
  if (typeof before === "string") return { problem: before };
  const app = before.get(appCon);
  if (
    app === undefined ||
    app.kind !== "github-app" ||
    app.state === "removed" ||
    app.appId === undefined
  ) {
    return { problem: NO_APP };
  }
  const pem = await readAppSecret(home.secrets, app.appId, "pem");
  if (pem === undefined) return { problem: "The app's key is not in Home's secret store." };
  const host = subjectOfCon(home.hangarRoot, appCon)?.host ?? "github.com";
  const server = serverFor(home, host);
  const now = home.now ?? home.ports.now ?? Date.now;
  const appId = app.appId;
  const jwt = () => appJwt({ iss: appId, pkcs1Pem: pem, now });
  let installed: readonly InstallationInfo[];
  try {
    installed = await listInstallations(home.ports, server, await jwt());
  } catch (err) {
    return { problem: (err as Error).message };
  }
  const fresh = async (subject: string): Promise<Fresh> => ({
    con: mintId("con"),
    digest: await connectionSubjectDigest(home.hangarRoot, "github", subject),
  });
  const freshInstallations = new Map<number, Fresh>();
  const freshRepositories = new Map<number, Fresh>();
  const repositories = new Map<number, readonly InstalledRepository[]>();
  const known = new Set(
    [...before.values()]
      .filter((c) => c.kind === "repository" && c.state !== "removed")
      .map((c) => `${c.installation}:${c.repoId}`),
  );
  for (const info of installed) {
    freshInstallations.set(info.id, await fresh(`installation:${info.id}`));
    if (info.suspended) continue;
    let repos: readonly InstalledRepository[];
    try {
      const minted = await mintInstallationToken(home.ports, server, await jwt(), {
        installationId: info.id,
        permissions: { metadata: "read" },
      });
      try {
        repos = await listInstallationRepositories(home.ports, server, minted.token);
      } finally {
        await revokeInstallationToken(home.ports, server, minted.token);
      }
    } catch {
      // Not read this time: what is recorded of them stays as it is.
      continue;
    }
    repositories.set(info.id, repos);
    const con = [...before.values()].find(
      (c) => c.kind === "github-installation" && c.installationId === info.id,
    )?.id;
    for (const repo of repos) {
      if (con !== undefined && known.has(`${con}:${repo.id}`)) continue;
      freshRepositories.set(
        repo.id,
        await fresh(repositorySubject(repo.fullName, apiBaseOf(host))),
      );
    }
  }
  return {
    seen: {
      app,
      host,
      at: at(home),
      before,
      installed,
      repositories,
      freshInstallations,
      freshRepositories,
    },
  };
}

const NO_APP = "No connected app has that id.";

/**
 * Bring held records up to date with what GitHub said. Only a record there before GitHub was
 * asked is judged gone from its answer. Answers the repository connections that went with an
 * installation, or `undefined` when the app is not connected any more.
 */
function applySeen(
  held: HeldConnections,
  seen: AppSeen,
  cmd: string | undefined,
): ReadonlySet<string> | undefined {
  const { app, before, installed, host } = seen;
  if (held.records.get(app.id)?.state !== "connected") return undefined;
  const cons = new Map<number, string>();
  for (const info of installed) {
    const con = recordInstallation(
      held,
      app,
      info,
      host,
      seen.at,
      seen.freshInstallations.get(info.id) as Fresh,
      cmd,
    );
    if (con !== undefined) cons.set(info.id, con);
  }
  const gone = new Set<string>();
  for (const record of before.values()) {
    if (record.kind !== "github-installation" || record.app !== app.id) continue;
    if (record.installationId === undefined) continue;
    if (installed.some((i) => i.id === record.installationId)) continue;
    for (const repo of removeInstallation(held, record.id, seen.at, cmd)) gone.add(repo);
  }
  for (const [installationId, repos] of seen.repositories) {
    const con = cons.get(installationId);
    if (con !== undefined) applyRepositories(held, seen, con, repos, cmd);
  }
  return gone;
}

/** Whether {@link recordApp} would change Home's records as they are now. Writes nothing. */
export function seenIsNew(home: GithubHome, seen: AppSeen): boolean {
  // Records that cannot be read are reported by the write itself.
  return (
    connectionsWouldChange(home.hangarRoot, (held) => applySeen(held, seen, undefined)) ?? true
  );
}

/**
 * Record what {@link seeApp} answered, compared with the records as they are, held, so two
 * syncs at once record a new installation or repository once. Tokens under an installation
 * that is gone are ended; `harnesses` are the folders their lease files go from.
 */
export async function recordApp(
  home: GithubHome,
  seen: AppSeen,
  cmd?: string,
  harnesses: readonly LeaseHarness[] = [],
): Promise<SyncAnswer> {
  const recorded = await changeConnections(home.hangarRoot, (held) => applySeen(held, seen, cmd));
  if (!recorded.ok) return notSynced(recorded.reason);
  const gone = recorded.value;
  if (gone === undefined) return notSynced(NO_APP);
  const over =
    gone.size > 0 ? await endLeases(home, { connections: gone }, harnesses) : { left: [] };
  let repositories = 0;
  for (const repos of seen.repositories.values()) repositories += repos.length;
  return { installations: seen.installed.length, repositories, left: over.left };
}

const notSynced = (problem: string): SyncAnswer => ({
  installations: 0,
  repositories: 0,
  problem,
  left: [],
});

/** Bring an app's installations and their repositories up to date: {@link seeApp}, then {@link recordApp}. */
export async function syncApp(
  home: GithubHome,
  appCon: string,
  cmd?: string,
  harnesses: readonly LeaseHarness[] = [],
): Promise<SyncAnswer> {
  const asked = await seeApp(home, appCon);
  return "problem" in asked
    ? notSynced(asked.problem)
    : recordApp(home, asked.seen, cmd, harnesses);
}

/** One installation GitHub lists: recorded when it is new, moved when it changed. */
function recordInstallation(
  held: HeldConnections,
  app: ConnectionRecord,
  info: InstallationInfo,
  host: string,
  when: string,
  fresh: Fresh,
  cmd: string | undefined,
): string | undefined {
  const mine = [...held.records.values()].filter(
    (c) => c.kind === "github-installation" && c.app === app.id && c.state !== "removed",
  );
  const state = info.suspended ? "suspended" : "connected";
  const patch = {
    installationId: info.id,
    ...(info.account.id > 0 ? { accountId: info.account.id } : {}),
    selection: info.selection,
    permissions: info.permissions,
  };
  const known = mine.find((c) => c.installationId === info.id);
  if (known !== undefined) {
    const same =
      known.state === state &&
      known.selection === info.selection &&
      JSON.stringify(known.permissions) === JSON.stringify(info.permissions);
    if (!same) held.append(moveLine(known, state, when, cmd, patch));
    return known.id;
  }
  const waiting = mine.find((c) => c.state === "waiting" && c.installationId === undefined);
  let con: string;
  if (waiting !== undefined) {
    con = waiting.id;
    // A waiting installation is approved first; one suspended since then moves on from there.
    if (!held.append(moveLine(waiting, "connected", when, cmd, patch)).ok) return undefined;
  } else {
    con = fresh.con;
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
      subjectDigest: fresh.digest,
      app: app.id,
      ...patch,
    };
    if (!held.append(first).ok) return undefined;
    if (!held.append({ ...first, event: "state", state: "connected" }).ok) return undefined;
  }
  const record = held.records.get(con);
  if (info.suspended && record !== undefined) held.append(moveLine(record, state, when, cmd));
  held.name(con, { label: info.account.login, host, login: info.account.login });
  return con;
}

/**
 * The repositories one installation covers: a new one is added, one that left is
 * `unreachable`, one that came back is `connected` again, and a renamed one takes its name.
 */
function applyRepositories(
  held: HeldConnections,
  seen: AppSeen,
  installationCon: string,
  repos: readonly InstalledRepository[],
  cmd: string | undefined,
): void {
  if (held.records.get(installationCon)?.state !== "connected") return;
  const isMine = (c: ConnectionRecord): boolean =>
    c.kind === "repository" && c.installation === installationCon && c.state !== "removed";
  const known = new Set([...seen.before.values()].filter(isMine).map((c) => c.repoId));
  const mine = new Map(
    [...held.records.values()].filter(isMine).map((c) => [c.repoId as number, c]),
  );
  for (const repo of repos) {
    const existing = mine.get(repo.id);
    const subject = { label: repo.fullName, repo: repo.fullName, host: seen.host };
    if (existing !== undefined) {
      if (existing.state === "unreachable") {
        held.append(moveLine(existing, "connected", seen.at, cmd));
      }
      if (held.subjects.get(existing.id)?.repo !== repo.fullName) held.name(existing.id, subject);
      continue;
    }
    const made = seen.freshRepositories.get(repo.id);
    if (made === undefined) continue;
    const wrote = held.append({
      v: 1,
      at: seen.at,
      id: made.con,
      event: "added",
      state: "pending",
      kind: "repository",
      provider: "github",
      owner: seen.app.owner,
      ...(cmd !== undefined ? { cmd } : {}),
      subjectDigest: made.digest,
      credentialRef: { kind: "installation", connection: installationCon, repoId: repo.id },
      installation: installationCon,
      repoId: repo.id,
    });
    if (wrote.ok) held.name(made.con, subject);
  }
  const listed = new Set(repos.map((r) => r.id));
  for (const stale of mine.values()) {
    const id = stale.repoId as number;
    if (stale.state === "unreachable" || listed.has(id) || !known.has(id)) continue;
    held.append(moveLine(stale, "unreachable", seen.at, cmd));
  }
}

/**
 * An installation and every repository it backs, removed while the records are held.
 * Answers the repository connections under it, whose tokens the caller then ends.
 */
function removeInstallation(
  held: HeldConnections,
  installation: string,
  when: string,
  cmd?: string,
): readonly string[] {
  const under = [...held.records.values()].filter(
    (c) => c.kind === "repository" && c.installation === installation,
  );
  const record = held.records.get(installation);
  for (const c of [...under, ...(record !== undefined ? [record] : [])]) {
    if (c.state !== "removed") held.append(moveLine(c, "removed", when, cmd));
  }
  return under.map((c) => c.id);
}

export type DisconnectAnswer = {
  readonly ok: boolean;
  readonly reason?: string;
  readonly settingsUrl?: string;
  /** Every harness token under the app: those GitHub confirmed are over, and the rest. */
  readonly leases: LeasesEnded;
  /** Secrets Home's store would not delete, in words. */
  readonly secretsLeft?: string;
};

/**
 * Disconnect an app. Its records go first, its installations and the repositories they back
 * with it, so nothing more is minted under it; then every token Home issued under it is
 * ended and its lease file deleted across `harnesses` (archived entries included); then its
 * secrets are deleted, those of a conversion that stored them and did not finish included.
 * GitHub keeps the app itself.
 */
export async function disconnectApp(
  home: GithubHome,
  appCon: string,
  harnesses: readonly LeaseHarness[],
  cmd?: string,
): Promise<DisconnectAnswer> {
  const nothing: LeasesEnded = { ended: [], left: [] };
  const when = at(home);
  const removed = await changeConnections(home.hangarRoot, (held) => {
    const app = held.records.get(appCon);
    if (app === undefined || app.kind !== "github-app" || app.state === "removed") {
      return { reason: "No app has that id." };
    }
    const wrote = held.append(moveLine(app, "removed", when, cmd));
    if (!wrote.ok) return { reason: wrote.reason };
    const repos = new Set<string>();
    for (const c of [...held.records.values()]) {
      if (c.kind !== "github-installation" || c.app !== appCon) continue;
      for (const repo of removeInstallation(held, c.id, when, cmd)) repos.add(repo);
    }
    return { app, repos, subject: held.subjects.get(appCon) };
  });
  if (!removed.ok) return { ok: false, reason: removed.reason, leases: nothing };
  const { app, repos, subject, reason } = removed.value;
  if (app === undefined || repos === undefined) {
    return { ok: false, ...(reason !== undefined ? { reason } : {}), leases: nothing };
  }
  const { problem, ...leases } = await endLeases(home, { connections: repos }, harnesses);
  const left = new Set<AppSecretKind>(
    app.appId !== undefined ? await deleteAppSecrets(home.secrets, app.appId) : [],
  );
  for (const { flow, digest } of pendingConversions(home.hangarRoot)) {
    if (flow.connection !== appCon || flow.converted === undefined) continue;
    const kept = await deleteAppSecrets(home.secrets, flow.converted.id);
    // What the store would not delete stays on the flow, so Home's sweep tries again.
    if (kept.length === 0) finishFlow(home.hangarRoot, digest);
    for (const kind of kept) left.add(kind);
  }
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
    ok: true,
    ...(problem !== undefined ? { reason: problem } : {}),
    ...(settingsUrl !== undefined ? { settingsUrl } : {}),
    leases,
    ...(left.size > 0 ? { secretsLeft: secretsLeftWords([...left]) } : {}),
  };
}
