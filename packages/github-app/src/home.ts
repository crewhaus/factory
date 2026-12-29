/**
 * Home's side of an app's life: creating its record, completing a conversion, syncing its
 * installations and their repositories, and disconnecting it. Each reads and writes Home's
 * connection records (`@crewhaus/control-records`) and talks only to the app's own server.
 */
import { GITHUB_PERMISSION_KEYS, type GithubAccess, mintId } from "@crewhaus/control-contract";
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
  warnTrouble,
} from "@crewhaus/control-records";
import type { Secrets } from "@crewhaus/secrets-manager";
import { maskCredentialTokens } from "@crewhaus/spec-patch";
import {
  type ConvertedApp,
  type GithubPorts,
  type InstallationInfo,
  type InstalledRepository,
  LIST_LIMIT,
  getAppHomepage,
  listInstallationRepositories,
  listInstallations,
  mintInstallationToken,
  revokeInstallationToken,
} from "./api";
import { FLOW_TTL_MS, finishFlow, pendingConversions } from "./flows";
import { appJwt } from "./jwt";
import { type LeaseHarness, type LeasesEnded, endLeases, noHost, noKey } from "./leases";
import {
  APP_NAME_MAX,
  type GithubServer,
  type Permissions,
  apiBaseOf,
  appSettingsUrl,
  installationSettingsUrl,
  repositorySubject,
  serverFor,
} from "./manifest";
import { appHasRemains, clearApp, markCleared, unclearedApps } from "./remains";
import {
  type AppSecretKind,
  appSecretName,
  deleteAppSecrets,
  readAppSecret,
  storeAppSecrets,
} from "./secrets";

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

/** Change Home's connections, and give the raw text of why not to Home's own log. */
async function change<T>(home: GithubHome, step: (held: HeldConnections) => T) {
  const done = await changeConnections(home.hangarRoot, step);
  if (!done.ok) warnTrouble(done, home.ports.onWarn);
  return done;
}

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

/**
 * The host of the GitHub server an app is on, as Home recorded it; `undefined` when the name
 * cannot be read. Nothing of an app's is sent to a server guessed for it.
 */
export function hostOfApp(hangarRoot: string, con: string): string | undefined {
  return subjectOfCon(hangarRoot, con)?.host;
}

/**
 * The app's name on GitHub, as Home proposes it: a long account's name is cut. Disconnecting
 * asks for the name as Home shows it, so an account whose name reads as a credential, which
 * Home's answers cover, is left out of it.
 */
export function appNameFor(account: string | undefined): string {
  const plain = "CrewHaus Home";
  if (account === undefined) return plain;
  const name = `CrewHaus for ${account}`.slice(0, APP_NAME_MAX).replace(/-+$/, "");
  return maskCredentialTokens(name) === name ? name : plain;
}

/** The app's settings page on GitHub, when Home knows where it is and can answer it whole. */
export function settingsPageOf(
  app: Pick<ConnectionRecord, "accountType">,
  subject: ConnectionSubject | undefined,
): string | undefined {
  if (subject?.host === undefined || subject.slug === undefined) return undefined;
  const { host, slug, login } = subject;
  if (app.accountType !== "organization") return appSettingsUrl({ host, slug });
  return login === undefined ? undefined : appSettingsUrl({ host, slug, org: login });
}

/**
 * An installation's settings page on GitHub, when Home knows where it is and can answer it
 * whole. GitHub installs an app that is not public only on the account that owns it, so the
 * app says whether that is an organization, and on which server.
 */
export function installationPageOf(
  app: Pick<ConnectionRecord, "accountType">,
  subject: ConnectionSubject | undefined,
  installation: Pick<ConnectionRecord, "installationId">,
  login: string | undefined,
): string | undefined {
  const { installationId } = installation;
  if (subject?.host === undefined || installationId === undefined) return undefined;
  const at = { host: subject.host, installationId };
  if (app.accountType !== "organization") return installationSettingsUrl(at);
  return login === undefined ? undefined : installationSettingsUrl({ ...at, org: login });
}

/** Where GitHub sends people back to from an app, against the address Home is at now. */
export type WayBack =
  /** Here. `moved`: Home's record says otherwise, and the app itself now names this address. */
  | { readonly here: true; readonly moved: boolean }
  /** Elsewhere, at `address` when Home knows it; `settings` is where its owner changes it. */
  | { readonly here: false; readonly address?: string; readonly settings?: string };

/**
 * Whether a flow started at `homeOrigin` can come back from this app. GitHub keeps the
 * address an app was created at, and so does Home's record of it. When that is another
 * address, the app's own homepage is asked for once: its owner moves the app by changing its
 * addresses on GitHub. Writes nothing.
 */
export async function wayBackOf(
  home: GithubHome,
  app: ConnectionRecord,
  homeOrigin: string,
): Promise<WayBack> {
  const subject = subjectOfCon(home.hangarRoot, app.id);
  if (subject?.homeOrigin === homeOrigin) return { here: true, moved: false };
  if ((await homepageOriginOf(home, app, subject?.host)) === homeOrigin) {
    return { here: true, moved: true };
  }
  const settings = settingsPageOf(app, subject);
  return {
    here: false,
    ...(subject?.homeOrigin !== undefined ? { address: subject.homeOrigin } : {}),
    ...(settings !== undefined ? { settings } : {}),
  };
}

/** The origin of the homepage GitHub holds for an app; `undefined` when it cannot be read. */
async function homepageOriginOf(
  home: GithubHome,
  app: ConnectionRecord,
  host: string | undefined,
): Promise<string | undefined> {
  if (app.appId === undefined || host === undefined) return undefined;
  const pem = await readAppSecret(home.secrets, app.id, "pem");
  if (pem === undefined) return undefined;
  try {
    const now = home.now ?? home.ports.now ?? Date.now;
    const jwt = await appJwt({ iss: app.appId, pkcs1Pem: pem, now });
    return new URL((await getAppHomepage(home.ports, serverFor(home, host), jwt)) ?? "").origin;
  } catch {
    return undefined;
  }
}

/** Record where GitHub sends people back to from an app, once its owner moved it there. */
export async function recordWayBack(
  home: GithubHome,
  con: string,
  homeOrigin: string,
): Promise<{ readonly ok: boolean; readonly reason?: string }> {
  const done = await change(home, (held) => {
    const subject = held.subjects.get(con);
    if (subject === undefined || held.records.get(con)?.state === "removed") return false;
    held.name(con, { ...subject, homeOrigin });
    return true;
  });
  if (!done.ok) return { ok: false, reason: done.reason };
  return done.value ? { ok: true } : { ok: false, reason: NO_APP };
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
    /** The address the app is created at: GitHub sends people back there, and nowhere else. */
    readonly homeOrigin: string;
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
  const wrote = await change(home, (held) => {
    held.name(con, {
      label: name,
      host: opts.host,
      homeOrigin: new URL(opts.homeOrigin).origin,
      ...(opts.org !== undefined ? { login: opts.org } : {}),
    });
    return held.append(first);
  });
  const reason = !wrote.ok ? wrote.reason : !wrote.value.ok ? wrote.value.reason : undefined;
  return reason !== undefined ? { ok: false, reason } : { ok: true, con, name };
}

/**
 * Finish a conversion whose secrets are stored: the app's line moves to `connected` with
 * GitHub's numbers, and its subject learns the slug and owner. A subject with no server gets
 * none: the app then says its server cannot be read. Safe to run twice.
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
  const done = await change(home, (held): { readonly ok: boolean; readonly reason?: string } => {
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
      ...subject,
      label: subject?.label ?? appNameFor(app.ownerLogin),
      ...(app.slug !== undefined ? { slug: app.slug } : {}),
      ...(app.ownerLogin !== undefined ? { login: app.ownerLogin } : {}),
    });
    return { ok: true };
  });
  return done.ok ? done.value : { ok: false, reason: done.reason };
}

/**
 * Store the key and secrets GitHub handed over for the app whose connection is `con`: the
 * first thing done with its answer.
 */
export async function storeConverted(
  home: GithubHome,
  con: string,
  app: ConvertedApp,
): Promise<void> {
  // Off the list of cleared apps first: whatever becomes of the app, its key is found again.
  await markCleared(home.hangarRoot, con, false);
  await storeAppSecrets(home.secrets, con, {
    pem: app.pem,
    webhook: app.webhookSecret,
    clientId: app.clientId,
    clientSecret: app.clientSecret,
  });
}

/**
 * Keep a new key for an app, in the old one's place. An app that was disconnected meanwhile
 * has nothing to keep one for: the key is deleted again, and the answer says so.
 */
export async function replaceAppKey(
  home: GithubHome,
  con: string,
  pem: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  await home.secrets.rotate(appSecretName(con, "pem"), { newValue: pem });
  const byId = connectionsById(home.hangarRoot);
  if (typeof byId === "string") {
    // The app may be gone: then Home's sweep deletes the key once the records can be read.
    await markCleared(home.hangarRoot, con, false);
    return {
      ok: false,
      reason: `Home stored the key, and could not read whether the app is still connected: ${byId}`,
    };
  }
  if (byId.get(con)?.state !== "removed") return { ok: true };
  const left = await clearApp(home, con);
  return {
    ok: false,
    reason: `This app was disconnected before its key was replaced, so Home keeps no key for it.${left.length > 0 ? ` ${secretsLeftWords(left)} Home tries again while it runs.` : ""}`,
  };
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
  const done = await change(home, (held) => {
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
      const left = await deleteAppSecrets(home.secrets, connection);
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

/**
 * Delete the secrets of every removed app the store still has any of: what a disconnect that
 * stopped part-way, or a store that refused, left. Answers why some are still there.
 */
export async function clearRemovedApps(
  home: GithubHome,
): Promise<readonly { readonly connection: string; readonly why: string }[]> {
  const byId = connectionsById(home.hangarRoot);
  if (typeof byId === "string") return [];
  const open: { connection: string; why: string }[] = [];
  for (const app of unclearedApps(home.hangarRoot, byId)) {
    const left = await clearApp(home, app.id);
    if (left.length > 0) open.push({ connection: app.id, why: secretsLeftWords(left) });
  }
  return open;
}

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
  const done = await change(home, (held) => {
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
  /** What could not be read, recorded or ended. The rest of the sync is done. */
  readonly problem?: string;
  /** Set when asking again answers the same: `problem` names what a person does first. */
  readonly stuck?: true;
  /** GitHub lists more than Home reads: what was left out, and the way out of it. */
  readonly cut?: string;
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
  /** The lists GitHub has more of than Home read: nothing missing from one is judged gone. */
  readonly cut: {
    readonly installations: boolean;
    /** By installation id. */
    readonly repositories: ReadonlySet<number>;
  };
  /** Why an installation's repositories could not be read, by its id, in words. */
  readonly unread: ReadonlyMap<number, string>;
  /** A new installation's record, by its GitHub id. */
  readonly freshInstallations: ReadonlyMap<number, Fresh>;
  /** A new repository's record, by its GitHub id. */
  readonly freshRepositories: ReadonlyMap<number, Fresh>;
};

/**
 * Ask GitHub what an app reaches: the installations list, and per installation that is not
 * suspended one repository list, read with a short-lived, metadata-only token that is
 * revoked at once. Writes nothing.
 */
export async function seeApp(
  home: GithubHome,
  appCon: string,
): Promise<{ readonly seen: AppSeen } | { readonly problem: string; readonly stuck?: true }> {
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
  const pem = await readAppSecret(home.secrets, app.id, "pem");
  if (pem === undefined) return { problem: noKey(home.hangarRoot, appCon), stuck: true };
  const host = hostOfApp(home.hangarRoot, appCon);
  if (host === undefined) return { problem: noHost(home.hangarRoot, appCon), stuck: true };
  const server = serverFor(home, host);
  const now = home.now ?? home.ports.now ?? Date.now;
  const appId = app.appId;
  const jwt = () => appJwt({ iss: appId, pkcs1Pem: pem, now });
  let installed: Awaited<ReturnType<typeof listInstallations>>;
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
  const cutRepositories = new Set<number>();
  const unread = new Map<number, string>();
  for (const info of installed.items) {
    freshInstallations.set(info.id, await fresh(`installation:${host}:${info.id}`));
    if (info.suspended) continue;
    let repos: readonly InstalledRepository[];
    try {
      const minted = await mintInstallationToken(home.ports, server, await jwt(), {
        installationId: info.id,
        permissions: { metadata: "read" },
      });
      try {
        const listed = await listInstallationRepositories(home.ports, server, minted.token);
        repos = listed.items;
        if (listed.cut) cutRepositories.add(info.id);
      } finally {
        await revokeInstallationToken(home.ports, server, minted.token);
      }
    } catch (err) {
      // Not read this time: what is recorded of them stays as it is, and the sync says so.
      unread.set(info.id, notListedWords(info, (err as Error).message));
      continue;
    }
    repositories.set(info.id, repos);
    // GitHub's number for an installation is unique only on the app's own server.
    const con = [...before.values()].find(
      (c) => c.kind === "github-installation" && c.app === appCon && c.installationId === info.id,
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
      installed: installed.items,
      repositories,
      cut: { installations: installed.cut, repositories: cutRepositories },
      unread,
      freshInstallations,
      freshRepositories,
    },
  };
}

const NO_APP = "No connected app has that id.";

/** Why an installation's repositories are not in a sync. A name that is not a login is left out. */
function notListedWords(info: InstallationInfo, reason: string): string {
  const { login } = info.account;
  const whose = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(login) ? login : `installation ${info.id}`;
  return `GitHub did not list the repositories of ${whose}: ${reason.replace(/\.$/, "")}. Run the sync again.`;
}

/** Why Home's own record may still bind a harness to a connection that is removed, in words. */
const bindingsLeftWords = (change: { readonly bindingsLeft?: string }): string | undefined =>
  change.bindingsLeft === undefined
    ? undefined
    : `Home may still have bindings to what was removed: ${change.bindingsLeft.replace(/\.$/, "")}.`;

/** What a change to held records could not record, in words. */
type Refused = string[];

/** Take one line; a refused one is said. `what` names it without a name GitHub supplies. */
function take(held: HeldConnections, line: ConnectionLine, what: string, refused: Refused) {
  const wrote = held.append(line);
  if (!wrote.ok) refused.push(`Home did not record ${what}: ${wrote.reason}`);
  return wrote.ok;
}

/**
 * Remove every installation there before GitHub was asked that its answer does not list, and
 * the repositories each backs. Answers what went, or `undefined` when the app is not
 * connected any more. A change of its own: it only removes, so nothing holds it up.
 */
function applyGone(
  held: HeldConnections,
  seen: AppSeen,
  cmd: string | undefined,
  refused: Refused,
): ReadonlySet<string> | undefined {
  if (held.records.get(seen.app.id)?.state !== "connected") return undefined;
  const gone = new Set<string>();
  if (seen.cut.installations) return gone;
  for (const record of seen.before.values()) {
    if (record.kind !== "github-installation" || record.app !== seen.app.id) continue;
    if (record.installationId === undefined || record.state === "removed") continue;
    if (seen.installed.some((i) => i.id === record.installationId)) continue;
    for (const con of removeInstallation(held, record.id, seen.at, cmd, refused)) gone.add(con);
  }
  return gone;
}

/** Bring held records up to date with the installations and repositories GitHub listed. */
function applySeen(
  held: HeldConnections,
  seen: AppSeen,
  cmd: string | undefined,
  refused: Refused,
): void {
  if (held.records.get(seen.app.id)?.state !== "connected") return;
  const cons = new Map<number, string>();
  for (const info of seen.installed) {
    const con = recordInstallation(held, seen, info, cmd, refused);
    if (con !== undefined) cons.set(info.id, con);
  }
  for (const [installationId, repos] of seen.repositories) {
    const con = cons.get(installationId);
    if (con !== undefined) applyRepositories(held, seen, installationId, con, repos, cmd, refused);
  }
}

/** Every reason once, the first few, as one text. */
const saidOf = (reasons: readonly (string | undefined)[]): string | undefined => {
  const all = [...new Set(reasons.filter((r): r is string => r !== undefined))];
  if (all.length === 0) return undefined;
  const more = all.length - 3;
  return [...all.slice(0, 3), ...(more > 0 ? [`And ${more} more.`] : [])].join(" ");
};

/**
 * What {@link recordApp} would do with Home's records as they are now: whether it would
 * change them, and what it could not record. Writes nothing.
 */
export function whatIsNew(
  home: GithubHome,
  seen: AppSeen,
): { readonly changes: boolean; readonly problem?: string } {
  const refused: Refused = [];
  const changes = connectionsWouldChange(home.hangarRoot, (held) => {
    applyGone(held, seen, undefined, refused);
    applySeen(held, seen, undefined, refused);
  });
  const problem = saidOf([...refused, ...seen.unread.values()]);
  // Records that cannot be read are reported by the write itself.
  return { changes: changes ?? true, ...(problem !== undefined ? { problem } : {}) };
}

/** What a sync left out, and the way out of it. */
function cutWords(seen: AppSeen): string | undefined {
  return saidOf([
    seen.cut.installations
      ? `GitHub lists more than ${LIST_LIMIT} installations of this app, and Home reads the first ${LIST_LIMIT}. None is taken for uninstalled. Uninstall the app from the accounts that do not need it.`
      : undefined,
    seen.cut.repositories.size > 0
      ? `GitHub lists more than ${LIST_LIMIT} repositories for this app, and Home reads the first ${LIST_LIMIT}. None is marked unreachable. On GitHub, let the app see only the repositories you need.`
      : undefined,
  ]);
}

/**
 * Record what {@link seeApp} answered, compared with the records as they are, held, so two
 * syncs at once record a new installation or repository once. Installations that are gone
 * are removed first, in a change of their own, and every token under one is ended, whatever
 * becomes of the rest; `harnesses` are the folders their lease files go from.
 */
export async function recordApp(
  home: GithubHome,
  seen: AppSeen,
  cmd?: string,
  harnesses: readonly LeaseHarness[] = [],
): Promise<SyncAnswer> {
  const refused: Refused = [];
  const removed = await change(home, (held) => applyGone(held, seen, cmd, refused));
  if (removed.ok && removed.value === undefined) return notSynced(NO_APP);
  const gone = removed.ok ? removed.value : undefined;
  const over: Awaited<ReturnType<typeof endLeases>> =
    gone !== undefined && gone.size > 0
      ? await endLeases(home, { under: gone, all: true }, harnesses)
      : { ended: [], left: [] };
  const recorded = await change(home, (held) => applySeen(held, seen, cmd, refused));
  const problem = saidOf([
    removed.ok ? bindingsLeftWords(removed) : removed.reason,
    recorded.ok ? bindingsLeftWords(recorded) : recorded.reason,
    ...refused,
    ...seen.unread.values(),
    over.problem,
  ]);
  const cut = cutWords(seen);
  let repositories = 0;
  for (const repos of seen.repositories.values()) repositories += repos.length;
  return {
    installations: seen.installed.length,
    repositories,
    ...(problem !== undefined ? { problem } : {}),
    ...(cut !== undefined ? { cut } : {}),
    left: over.left,
  };
}

const notSynced = (problem: string, stuck?: true): SyncAnswer => ({
  installations: 0,
  repositories: 0,
  problem,
  ...(stuck !== undefined ? { stuck } : {}),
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
    ? notSynced(asked.problem, asked.stuck)
    : recordApp(home, asked.seen, cmd, harnesses);
}

/** The permissions Home records of what an installation holds, in one order. */
const recordedPermissions = (held: Permissions): Permissions =>
  Object.fromEntries(
    GITHUB_PERMISSION_KEYS.flatMap((key) => {
      const level = held[key];
      return level === undefined ? [] : [[key, level]];
    }),
  );

/** One installation GitHub lists: recorded when it is new, moved when it changed. */
function recordInstallation(
  held: HeldConnections,
  seen: AppSeen,
  info: InstallationInfo,
  cmd: string | undefined,
  refused: Refused,
): string | undefined {
  const { app, host, at: when } = seen;
  const fresh = seen.freshInstallations.get(info.id) as Fresh;
  const what = `installation ${info.id}`;
  const mine = [...held.records.values()].filter(
    (c) => c.kind === "github-installation" && c.app === app.id && c.state !== "removed",
  );
  const state = info.suspended ? "suspended" : "connected";
  const patch = {
    installationId: info.id,
    ...(info.account.id > 0 ? { accountId: info.account.id } : {}),
    selection: info.selection,
    permissions: recordedPermissions(info.permissions),
  };
  const known = mine.find((c) => c.installationId === info.id);
  if (known !== undefined) {
    const same =
      known.state === state &&
      known.selection === patch.selection &&
      JSON.stringify(recordedPermissions((known.permissions ?? {}) as Permissions)) ===
        JSON.stringify(patch.permissions);
    if (!same) take(held, moveLine(known, state, when, cmd, patch), what, refused);
    return known.id;
  }
  const waiting = mine.find((c) => c.state === "waiting" && c.installationId === undefined);
  let con: string;
  if (waiting !== undefined) {
    con = waiting.id;
    // A waiting installation is approved first; one suspended since then moves on from there.
    const moved = moveLine(waiting, "connected", when, cmd, patch);
    if (!take(held, moved, what, refused)) return undefined;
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
    if (!take(held, first, what, refused)) return undefined;
    const second: ConnectionLine = { ...first, event: "state", state: "connected" };
    if (!take(held, second, what, refused)) return undefined;
  }
  const record = held.records.get(con);
  if (info.suspended && record !== undefined) {
    take(held, moveLine(record, state, when, cmd), what, refused);
  }
  held.name(con, { label: info.account.login, host, login: info.account.login });
  return con;
}

/**
 * The repositories one installation covers: a new one is added, one that left is
 * `unreachable`, one that came back is `connected` again, and a renamed one takes its name.
 * A list GitHub has more of than Home read marks nothing `unreachable`.
 */
function applyRepositories(
  held: HeldConnections,
  seen: AppSeen,
  installationId: number,
  installationCon: string,
  repos: readonly InstalledRepository[],
  cmd: string | undefined,
  refused: Refused,
): void {
  if (held.records.get(installationCon)?.state !== "connected") return;
  const isMine = (c: ConnectionRecord): boolean =>
    c.kind === "repository" && c.installation === installationCon && c.state !== "removed";
  const known = new Set([...seen.before.values()].filter(isMine).map((c) => c.repoId));
  const mine = new Map(
    [...held.records.values()].filter(isMine).map((c) => [c.repoId as number, c]),
  );
  const whatOf = (id: number): string => `repository ${id}`;
  for (const repo of repos) {
    const existing = mine.get(repo.id);
    const subject = { label: repo.fullName, repo: repo.fullName, host: seen.host };
    if (existing !== undefined) {
      if (existing.state === "unreachable") {
        take(held, moveLine(existing, "connected", seen.at, cmd), whatOf(repo.id), refused);
      }
      if (held.subjects.get(existing.id)?.repo !== repo.fullName) held.name(existing.id, subject);
      continue;
    }
    const made = seen.freshRepositories.get(repo.id);
    if (made === undefined) continue;
    const first: ConnectionLine = {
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
    };
    if (take(held, first, whatOf(repo.id), refused)) held.name(made.con, subject);
  }
  if (seen.cut.repositories.has(installationId)) return;
  const listed = new Set(repos.map((r) => r.id));
  for (const stale of mine.values()) {
    const id = stale.repoId as number;
    if (stale.state === "unreachable" || listed.has(id) || !known.has(id)) continue;
    take(held, moveLine(stale, "unreachable", seen.at, cmd), whatOf(id), refused);
  }
}

/**
 * An installation and every repository it backs, removed while the records are held.
 * Answers its id and theirs: what the tokens the caller then ends were issued under.
 */
function removeInstallation(
  held: HeldConnections,
  installation: string,
  when: string,
  cmd: string | undefined,
  refused: Refused,
): readonly string[] {
  const under = [...held.records.values()].filter(
    (c) => c.kind === "repository" && c.installation === installation,
  );
  const record = held.records.get(installation);
  for (const c of [...under, ...(record !== undefined ? [record] : [])]) {
    if (c.state === "removed") continue;
    take(held, moveLine(c, "removed", when, cmd), `that ${c.id} is removed`, refused);
  }
  return [installation, ...under.map((c) => c.id)];
}

export type DisconnectAnswer = {
  readonly ok: boolean;
  readonly reason?: string;
  readonly settingsUrl?: string;
  /** Whether GitHub made the app, so there is one to remove there too. */
  readonly onGithub?: boolean;
  /** Every harness token under the app: those GitHub confirmed are over, and the rest. */
  readonly leases: LeasesEnded;
  /** Secrets Home's store would not delete, in words. */
  readonly secretsLeft?: string;
};

/**
 * Disconnect an app. Its records go first, its installations, the repositories they back and
 * every binding to one with it, so nothing more is minted under it; then its secrets are
 * deleted, those of a conversion that stored them and did not finish included; then every token
 * Home issued under it is ended, whatever Home's other records say or cannot say, and its lease file deleted
 * across `harnesses` (archived entries included). GitHub keeps the app itself.
 *
 * A removed app is taken again while anything is left of it ({@link appHasRemains}), so a
 * disconnect that stopped part-way is finished by running it again.
 */
export async function disconnectApp(
  home: GithubHome,
  appCon: string,
  harnesses: readonly LeaseHarness[],
  cmd?: string,
): Promise<DisconnectAnswer> {
  const nothing: LeasesEnded = { ended: [], left: [] };
  const refused: Refused = [];
  const when = at(home);
  const removed = await change(home, (held) => {
    const app = held.records.get(appCon);
    if (
      app === undefined ||
      app.kind !== "github-app" ||
      (app.state === "removed" && !appHasRemains(home.hangarRoot, held.records, appCon))
    ) {
      return { reason: "No app has that id." };
    }
    // Its name goes with it, and the answer still says where its page on GitHub is.
    const subject = held.subjects.get(appCon);
    if (app.state !== "removed") {
      const wrote = held.append(moveLine(app, "removed", when, cmd));
      if (!wrote.ok) return { reason: wrote.reason };
    }
    const under = new Set([appCon]);
    for (const c of [...held.records.values()]) {
      if (c.kind !== "github-installation" || c.app !== appCon) continue;
      for (const con of removeInstallation(held, c.id, when, cmd, refused)) under.add(con);
    }
    return { app, under, subject };
  });
  if (!removed.ok) return { ok: false, reason: removed.reason, leases: nothing };
  const { app, under, subject, reason } = removed.value;
  if (app === undefined || under === undefined) {
    return { ok: false, ...(reason !== undefined ? { reason } : {}), leases: nothing };
  }
  // Read before the secrets go: a conversion that stores its own after that stays for the sweep.
  const stored = pendingConversions(home.hangarRoot).filter(
    ({ flow }) => flow.connection === appCon && flow.converted !== undefined,
  );
  const onGithub = app.appId !== undefined || stored.length > 0;
  // An app with no number may still have a key: one whose conversion stored it and stopped.
  const left = await clearApp(home, appCon);
  // What the store would not delete stays on the flow, so Home's sweep tries again.
  if (left.length === 0) for (const { digest } of stored) finishFlow(home.hangarRoot, digest);
  const { problem: unended, ...leases } = await endLeases(home, { under, all: true }, harnesses);
  const problem = saidOf([unended, ...refused, bindingsLeftWords(removed)]);
  const settingsUrl = settingsPageOf(app, subject);
  return {
    ok: true,
    ...(problem !== undefined ? { reason: problem } : {}),
    ...(settingsUrl !== undefined ? { settingsUrl } : {}),
    ...(onGithub ? { onGithub } : {}),
    leases,
    ...(left.length > 0 ? { secretsLeft: secretsLeftWords(left) } : {}),
  };
}
