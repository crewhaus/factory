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
  foldConnections,
  readSubjects,
} from "@crewhaus/control-records";
import type { Secrets } from "@crewhaus/secrets-manager";
import {
  type ConvertedApp,
  type GithubPorts,
  type InstallationInfo,
  listInstallationRepositories,
  listInstallations,
  mintInstallationToken,
  revokeInstallationToken,
} from "./api";
import { finishFlow, pendingConversions } from "./flows";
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

/**
 * Finish what a conversion left undone once its secrets were stored: the app's record is
 * completed, or, when the app was disconnected meanwhile, the secrets are deleted. Answers
 * why one is still open, if it is.
 */
export async function settleConversions(
  home: GithubHome,
): Promise<readonly { readonly connection: string; readonly why: string }[]> {
  const open: { connection: string; why: string }[] = [];
  for (const { flow, digest } of pendingConversions(home.hangarRoot)) {
    const { connection, converted } = flow;
    if (connection === undefined || converted === undefined) continue;
    const completed = await completeConversion(home, connection, converted);
    if (completed.ok) {
      finishFlow(home.hangarRoot, digest);
      continue;
    }
    const byId = connectionsById(home.hangarRoot);
    if (typeof byId !== "string" && byId.get(connection)?.state === "removed") {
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
 * Bring an app's installations and their repositories up to date with GitHub: one
 * installations list, and per connected installation one repository list read with a
 * short-lived, metadata-only token that is revoked at once. GitHub is asked first; what it
 * answered is then compared with the records as they are, held, so two syncs at once record
 * a new installation or repository once. Only a record there before GitHub was asked is
 * judged gone from its answer. Tokens under an installation that is gone are ended;
 * `harnesses` are the folders their lease files go from.
 */
export async function syncApp(
  home: GithubHome,
  appCon: string,
  cmd?: string,
  harnesses: readonly LeaseHarness[] = [],
): Promise<SyncAnswer> {
  const not = (problem: string): SyncAnswer => ({
    installations: 0,
    repositories: 0,
    problem,
    left: [],
  });
  const before = connectionsById(home.hangarRoot);
  if (typeof before === "string") return not(before);
  const app = before.get(appCon);
  if (
    app === undefined ||
    app.kind !== "github-app" ||
    app.state === "removed" ||
    app.appId === undefined
  ) {
    return not("No connected app has that id.");
  }
  const pem = await readAppSecret(home.secrets, app.appId, "pem");
  if (pem === undefined) return not("The app's key is not in Home's secret store.");
  const host = subjectOfCon(home.hangarRoot, appCon)?.host ?? "github.com";
  const server = serverFor(home, host);
  const now = home.now ?? home.ports.now ?? Date.now;
  let installed: readonly InstallationInfo[];
  try {
    installed = await listInstallations(
      home.ports,
      server,
      await appJwt({ iss: app.appId, pkcs1Pem: pem, now }),
    );
  } catch (err) {
    return not((err as Error).message);
  }
  const fresh = new Map<number, Fresh>();
  for (const info of installed) {
    fresh.set(info.id, {
      con: mintId("con"),
      digest: await connectionSubjectDigest(home.hangarRoot, "github", `installation:${info.id}`),
    });
  }
  const when = at(home);
  const recorded = await changeConnections(home.hangarRoot, (held) => {
    if (held.records.get(appCon)?.state !== "connected") return undefined;
    const cons = new Map<number, string>();
    for (const info of installed) {
      const con = recordInstallation(held, app, info, host, when, fresh.get(info.id) as Fresh, cmd);
      if (con !== undefined) cons.set(info.id, con);
    }
    const gone = new Set<string>();
    for (const record of before.values()) {
      if (record.kind !== "github-installation" || record.app !== appCon) continue;
      if (record.installationId === undefined) continue;
      if (installed.some((i) => i.id === record.installationId)) continue;
      for (const repo of removeInstallation(held, record.id, when, cmd)) gone.add(repo);
    }
    return { cons, gone };
  });
  if (!recorded.ok) return not(recorded.reason);
  if (recorded.value === undefined) return not("No connected app has that id.");
  const { cons, gone } = recorded.value;
  const over =
    gone.size > 0 ? await endLeases(home, { connections: gone }, harnesses) : { left: [] };
  let repositories = 0;
  let problem: string | undefined;
  for (const info of installed) {
    const con = cons.get(info.id);
    if (info.suspended || con === undefined) continue;
    const answer = await syncRepositories(home, app, con, info.id, server, pem, cmd);
    repositories += answer.repositories;
    problem ??= answer.problem;
  }
  return {
    installations: installed.length,
    repositories,
    ...(problem !== undefined ? { problem } : {}),
    left: over.left,
  };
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
 * The repositories one installation covers, recorded in one step: a new one is added, one
 * that left is `unreachable`, one that came back is `connected` again, and a renamed one
 * takes its name.
 */
async function syncRepositories(
  home: GithubHome,
  app: ConnectionRecord,
  installationCon: string,
  installationId: number,
  server: GithubServer,
  pem: string,
  cmd: string | undefined,
): Promise<{ readonly repositories: number; readonly problem?: string }> {
  const now = home.now ?? home.ports.now ?? Date.now;
  const before = connectionsById(home.hangarRoot);
  if (typeof before === "string") return { repositories: 0, problem: before };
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
    return { repositories: 0 };
  }
  const host = subjectOfCon(home.hangarRoot, app.id)?.host ?? "github.com";
  const isMine = (c: ConnectionRecord): boolean =>
    c.kind === "repository" && c.installation === installationCon && c.state !== "removed";
  const known = new Set([...before.values()].filter(isMine).map((c) => c.repoId));
  const fresh = new Map<number, Fresh>();
  for (const repo of repos) {
    if (known.has(repo.id)) continue;
    fresh.set(repo.id, {
      con: mintId("con"),
      digest: await connectionSubjectDigest(
        home.hangarRoot,
        "github",
        repositorySubject(repo.fullName, apiBaseOf(host)),
      ),
    });
  }
  const when = at(home);
  const listed = new Set(repos.map((r) => r.id));
  const done = await changeConnections(home.hangarRoot, (held) => {
    if (held.records.get(installationCon)?.state !== "connected") return;
    const mine = new Map(
      [...held.records.values()].filter(isMine).map((c) => [c.repoId as number, c]),
    );
    for (const repo of repos) {
      const existing = mine.get(repo.id);
      const subject = { label: repo.fullName, repo: repo.fullName, host };
      if (existing !== undefined) {
        if (existing.state === "unreachable") {
          held.append(moveLine(existing, "connected", when, cmd));
        }
        if (held.subjects.get(existing.id)?.repo !== repo.fullName) held.name(existing.id, subject);
        continue;
      }
      const made = fresh.get(repo.id);
      if (made === undefined) continue;
      const wrote = held.append({
        v: 1,
        at: when,
        id: made.con,
        event: "added",
        state: "pending",
        kind: "repository",
        provider: "github",
        owner: app.owner,
        ...(cmd !== undefined ? { cmd } : {}),
        subjectDigest: made.digest,
        credentialRef: { kind: "installation", connection: installationCon, repoId: repo.id },
        installation: installationCon,
        repoId: repo.id,
      });
      if (wrote.ok) held.name(made.con, subject);
    }
    for (const stale of mine.values()) {
      const id = stale.repoId as number;
      if (stale.state === "unreachable" || listed.has(id) || !known.has(id)) continue;
      held.append(moveLine(stale, "unreachable", when, cmd));
    }
  });
  return {
    repositories: repos.length,
    ...(done.ok ? {} : { problem: done.reason }),
  };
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
