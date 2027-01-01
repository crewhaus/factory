/**
 * GitHub through the API (#522): the integrations area's `github.*` operations and a
 * person's own `me.links.github.start`. Reads fold the connection records and the
 * harnesses' bindings and write nothing; never a key or secret, only whether the store
 * holds one. Every change is a receipted command whose effect is control-service's.
 *
 * The three operations that start a flow answer a path on Home, which opens once and only in
 * this browser; the address on GitHub it leads to holds the flow's state and is never
 * answered. GitHub sends the person back to the address an app was created at, so a flow
 * starts only in a browser that has Home open at the address Home calls its own, and from an
 * app that exists only when that is the address GitHub sends people back to. Anywhere else it
 * is refused before its receipt, with the address to open.
 */
import { homeAddressOf } from "@crewhaus/access-control";
import {
  type GithubAppStartRequest,
  type GithubFlowResult,
  isId,
} from "@crewhaus/control-contract";
import {
  type ConnectionBindingsRead,
  readConnectionBindings,
  readHomeInstallationBindings,
} from "@crewhaus/control-records";
import {
  type GithubCommandHome,
  type GithubPage,
  type ProjectCommandRefusal,
  type ProjectPlan,
  githubCommands,
} from "@crewhaus/control-service";
import {
  type FlowBinding,
  type IssuedToken,
  appSecretName,
  configuredOf,
  connectionsById,
  flowCookie,
  installationPageOf,
  lackingPermissions,
  pendingConversions,
  presetPermissions,
  readIssued,
  settingsPageOf,
  subjectOfCon,
} from "@crewhaus/github-app";
import { unbindCommand } from "@crewhaus/harness-registry";
import { leaseProblem, readLease } from "@crewhaus/tool-codehost/credentials";
import { type GithubServing, hearsWebhooks, webhookAddress } from "../github";
import { webhookAddressProblem } from "../ingress-health";
import { atLeast09, readCompiledWith } from "./compiler";
import type { CapabilityProvider, V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import { harnessOf, liveDirOf, liveDirOr409 } from "./resolve";
import { acceptedAnswer, replayedCommand, submitCommand } from "./submit";
import { refusalError } from "./work-shared";

/** What Home lends the GitHub operations; absent, they answer 501. */
export type GithubDeps = GithubServing & {
  /** Keep a page that takes a browser to GitHub; answers its path on Home. */
  readonly issuePage: (page: GithubPage) => string;
  /**
   * What one way back from GitHub came to, for the person who started it (`principal`), or,
   * without one, on a Home nobody signs in to.
   */
  readonly flowResult: (ref: string, principal: string | undefined) => GithubFlowResult | undefined;
};

const BOUND_CAP = 200;

/** Home's own address: the owner's, when they set one, or the one this request came to. */
const homeOriginOf = (ctx: V1Context): string => ctx.deps.baseUrl ?? ctx.url.origin;

/**
 * Refuse to start a flow unless the browser has Home open at the address Home calls its own:
 * GitHub sends the person back there, the browser keeps the flow's cookie for the address it
 * is on, and the way back checks the Host. `Origin` is where the browser is; `Host` is what
 * a proxy between them passed on.
 */
function startedAtHome(ctx: V1Context): void {
  const home = new URL(homeOriginOf(ctx));
  const origin = ctx.req.headers.get("origin");
  const host = (ctx.req.headers.get("host") ?? ctx.url.host).toLowerCase();
  if (host === home.host && (origin === null || origin === home.origin)) return;
  // An address Home could be told is its own, when the owner set none.
  const at = ctx.deps.baseUrl === undefined ? homeAddressOf(origin) : undefined;
  const [message, remedy] =
    origin === home.origin
      ? [
          `Home is open at ${home.origin}, and the proxy in front of it asks Home for ${host} instead. Have the proxy pass on the Host it was asked for, then try again.`,
          "Have the proxy pass on the Host",
        ]
      : at !== undefined
        ? [
            `This browser has Home open at ${at}, and GitHub would send you back to ${home.origin}. Set links.baseUrl to ${at} in Home's settings.json, start Home again, then try again.`,
            `Set links.baseUrl to ${at}`,
          ]
        : [
            `GitHub sends you back to Home at ${home.origin}. Open Home there to do this.`,
            `Open ${home.origin}`,
          ];
  throw new V1Error({
    status: 412,
    code: "precondition_failed",
    reason: "other_address",
    message,
    remedy,
  });
}

function servingOf(ctx: V1Context): GithubDeps {
  const github = ctx.deps.github;
  if (github === undefined) {
    throw new V1Error({
      status: 501,
      code: "unsupported",
      reason: "not_served",
      message: "This Home does not serve GitHub.",
    });
  }
  return github;
}

async function homeOf(ctx: V1Context): Promise<GithubCommandHome> {
  const github = servingOf(ctx);
  const publicUrl = github.publicUrl?.();
  const harnesses = () =>
    ctx.deps.registry
      .list()
      .filter((e) => e.archived === undefined)
      .flatMap((e) => {
        const dir = liveDirOf(e);
        return dir === undefined ? [] : [{ id: e.id, dir }];
      });
  return {
    hangarRoot: ctx.deps.hangarRoot,
    secrets: await github.secrets(),
    ports: github.ports,
    now: ctx.deps.now,
    harnesses,
    registered: () =>
      ctx.deps.registry.list().flatMap((e) => {
        const dir = liveDirOf(e);
        return dir === undefined ? [] : [{ id: e.id, dir }];
      }),
    listUnreadable: () => ctx.deps.registry.unreadable(),
    paths: ctx.access.authorize("home.registry.manage").allow,
    homeOrigin: homeOriginOf(ctx),
    addressIsSet: ctx.deps.baseUrl !== undefined,
    ...(ctx.sessionRef !== undefined ? { session: ctx.sessionRef } : {}),
    ...(publicUrl !== undefined ? { publicUrl } : {}),
    issuePage: github.issuePage,
  };
}

/** Plan, submit and answer one command, replays first. */
async function receipted(
  ctx: V1Context,
  command: {
    readonly target?: string;
    readonly ledger: "workspace" | { readonly harness: string };
  },
  plan: () => ProjectPlan | Promise<ProjectPlan>,
) {
  const replay = await replayedCommand(ctx, command);
  if (replay !== undefined) return acceptedAnswer(replay, {});
  const planned = await plan();
  if (!planned.ok) throw refusalError(planned.refusal as ProjectCommandRefusal as never);
  const effect = planned.effect;
  const submitted = await submitCommand<Record<string, unknown>>(ctx, {
    ...(command.target !== undefined ? { target: command.target } : {}),
    ledger: command.ledger,
    effect: async (receipt) => effect(receipt),
  });
  const value = submitted.value ?? {};
  const extra: Record<string, unknown> = {};
  for (const key of ["connection", "problem", "formUrl", "url", "next"]) {
    if (typeof value[key] === "string") extra[key] = value[key];
  }
  const answer = acceptedAnswer(submitted, extra);
  // A flow GitHub sends the person back from is tied to this browser by a cookie, never
  // by anything in the body.
  const flow = value["browserBinding"] as FlowBinding | undefined;
  if (flow === undefined) return answer;
  const secure = new URL(homeOriginOf(ctx)).protocol === "https:";
  return {
    ...answer,
    headers: { ...(answer.headers ?? {}), "set-cookie": flowCookie(flow, secure) },
  };
}

/** A command that starts a flow GitHub sends the person back from: {@link startedAtHome}. */
const startsFlow = (
  ctx: V1Context,
  command: { readonly target?: string },
  plan: () => ProjectPlan | Promise<ProjectPlan>,
) =>
  receipted(ctx, { ...command, ledger: "workspace" }, () => {
    startedAtHome(ctx);
    return plan();
  });

const conParam = (ctx: V1Context) => {
  const con = ctx.params["con"] ?? "";
  if (!isId("con", con)) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "invalid_field",
      message: "A connection is named con_….",
    });
  }
  return con;
};

/**
 * The result of the way back the query names, when it names one: for the person who started
 * the flow alone, and `null` for anyone else and for a ref Home holds nothing of.
 */
function flowOf(ctx: V1Context): { readonly flow?: GithubFlowResult | null } {
  const ref = ctx.query["flow"];
  if (ref === undefined) return {};
  if (!isId("cmd", ref)) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "invalid_field",
      message: "A flow is named by its receipt, cmd_….",
    });
  }
  const { caller } = ctx.access;
  const read = ctx.deps.home.signIn.snapshot();
  const owner = read.state === "present" ? read.snapshot.owner : undefined;
  // Home's own key acts as the owner; with sign-in turned off, nobody is told apart.
  const principal = caller.actor === null ? (owner ?? caller.principal) : caller.principal;
  const asked = caller.via === "no-auth" ? undefined : principal;
  return { flow: ctx.deps.github?.flowResult(ref, asked) ?? null };
}

/** Until when the access Home issued stands: the last of its tokens GitHub may still take. */
const standsUntil = (tokens: readonly IssuedToken[]): string | null =>
  tokens
    .map((t) => new Date(t.expiresAt).toISOString())
    .sort()
    .at(-1) ?? null;

/** Whether the harness's own file names the binding as Home's record does, in words when not. */
function ownFileNote(
  read: ConnectionBindingsRead,
  name: string,
  connection: string,
  repo: string,
): string | null {
  if (read.state === "unreadable") {
    return "The harness's own list of its repositories can't be read.";
  }
  const own = read.state === "present" ? read.file.bindings[name] : undefined;
  if (own === undefined) return "The harness's own list of its repositories does not name it.";
  return own.connection === connection && own.repo === repo
    ? null
    : "The harness's own list of its repositories names another one.";
}

/**
 * Which harness reaches which repository, and until when: Home's record of what a person
 * bound, and its record of the tokens it issued. A harness can write what is in its own
 * folder, so its files only add why it cannot use its access, or that they say otherwise: a
 * row never goes away, or changes its repository or its time, by what a harness writes.
 */
function boundOf(ctx: V1Context): {
  readonly bound: readonly Record<string, unknown>[];
  readonly truncated: boolean;
  readonly note: string | null;
} {
  const now = ctx.deps.now();
  const recorded = readHomeInstallationBindings(ctx.deps.hangarRoot);
  const issued = readIssued(ctx.deps.hangarRoot);
  const entries = new Map(ctx.deps.registry.list().map((e) => [e.id, e]));
  const listWhole = ctx.deps.registry.unreadable() === undefined;
  type Access = {
    readonly harness: string;
    readonly binding: string;
    readonly repo: string;
    readonly repoId: number;
    /** The connection it is bound to; absent for a token no binding on record is for. */
    readonly connection?: string;
    readonly tokens: IssuedToken[];
  };
  const all = new Map<string, Access>();
  if (recorded.state === "present") {
    for (const [harness, named] of Object.entries(recorded.bindings)) {
      for (const [binding, { connection, repo, repoId }] of Object.entries(named)) {
        all.set(`${harness}/${binding}`, {
          harness,
          binding,
          repo,
          repoId,
          connection,
          tokens: [],
        });
      }
    }
  }
  for (const token of issued.state === "read" ? issued.tokens : []) {
    if (token.over === true || Date.parse(token.expiresAt) <= now) continue;
    const { harness, binding, repo, repoId } = token;
    const at = `${harness}/${binding}`;
    const bound = all.get(at);
    // Each GitHub server numbers its own repositories, so the number alone names none.
    if (bound?.connection === token.connection && bound.repoId === repoId) {
      bound.tokens.push(token);
    } else {
      // Its binding has ended, or names another repository now: it stands all the same.
      const was = `${at}/${token.connection}/${repoId}`;
      const old = all.get(was) ?? { harness, binding, repo, repoId, tokens: [] };
      old.tokens.push(token);
      all.set(was, old);
    }
  }
  /** Each harness's own list, read once however many rows it has. */
  const lists = new Map<string, ConnectionBindingsRead>();
  const ownList = (dir: string): ConnectionBindingsRead => {
    const read = lists.get(dir) ?? readConnectionBindings(dir);
    lists.set(dir, read);
    return read;
  };
  // Cut before a harness's files are read: only what is answered is looked at.
  const rows = [...all.values()].slice(0, BOUND_CAP).map((access) => {
    const { harness, binding, repo, connection, tokens } = access;
    const entry = entries.get(harness);
    const dir = entry === undefined ? undefined : liveDirOf(entry);
    const leaseUntil = standsUntil(tokens);
    const problem = dir === undefined ? undefined : leaseProblem(readLease(dir, binding), now);
    // A file that says there is access Home never issued is no access.
    const none = leaseUntil === null && issued.state === "read";
    const gone =
      entry === undefined
        ? listWhole
          ? "It is not on Home's list of harnesses."
          : "Home cannot read its whole list of harnesses, so it may be a harness that is there."
        : entry.archived !== undefined
          ? "This harness is retired."
          : dir === undefined
            ? "This harness's folder is missing."
            : undefined;
    const bound = connection !== undefined;
    const ended = !bound && recorded.state !== "unreadable";
    const why = problem?.why ?? (none || dir === undefined ? "absent" : null);
    return {
      harness,
      binding,
      repo,
      leaseUntil,
      why,
      note: ended
        ? "It is no longer bound, and GitHub has not confirmed that this access is over."
        : (gone ?? (bound ? ownFileNote(ownList(dir as string), binding, connection, repo) : null)),
      // Access is renewed where the harness is; anywhere else a person ends it by its id, once
      // Home's whole list says that no harness there has it.
      verb:
        !bound || (entry === undefined && !listWhole)
          ? null
          : gone !== undefined
            ? unbindCommand(binding, harness)
            : why !== null
              ? `crewhaus github refresh --harness ${harness}`
              : null,
    };
  });
  const note =
    recorded.state === "unreadable"
      ? "Home cannot read its record of which harnesses use a GitHub App, so harnesses may be missing here."
      : issued.state === "unreadable"
        ? "Home cannot read its record of the GitHub access it issued, so how long each lasts is not known."
        : null;
  return { bound: rows, truncated: all.size > BOUND_CAP, note };
}

const status: V1Handler = async (ctx) => {
  const github = ctx.deps.github;
  const address = github === undefined ? null : webhookAddress(github);
  const problem = github === undefined ? undefined : webhookAddressProblem(github.hangarRoot);
  const webhooks = { address, ...(problem !== undefined ? { addressNote: problem } : {}) };
  const empty = {
    present: false,
    note: "GitHub is not connected yet. Connect it on Home's GitHub page (Connections, GitHub).",
    verb: "crewhaus github connect",
    store: null,
    apps: [],
    bound: [],
    truncated: false,
    ...webhooks,
    ...flowOf(ctx),
  };
  if (github === undefined)
    return {
      status: 200,
      body: { ...empty, note: "This Home does not serve GitHub.", verb: null },
    };
  const byId = connectionsById(ctx.deps.hangarRoot);
  if (typeof byId === "string") {
    throw new V1Error({
      status: 503,
      code: "unavailable",
      reason: "log_unreadable",
      message: byId,
    });
  }
  const recorded = [...byId.values()];
  const all = recorded.filter((c) => c.state !== "removed");
  const appRecords = all.filter((c) => c.kind === "github-app");
  const canSee = ctx.access.authorize("home.registry.manage").allow;
  const { note: unread, ...reach } = canSee
    ? boundOf(ctx)
    : { bound: [], truncated: false, note: null };
  if (appRecords.length === 0) {
    // Access may outlive the last app, so a record that cannot be read is said here too.
    const boundNote = unread === null ? {} : { boundNote: unread };
    return { status: 200, body: { ...empty, ...reach, ...boundNote } };
  }
  const note = canSee
    ? unread
    : "Ask an owner of this Home to see which harnesses use these repositories.";
  // Apps GitHub made whose key is kept: Home's sweep finishes their records.
  const recording = new Set(
    pendingConversions(ctx.deps.hangarRoot).map(({ flow }) => flow.connection),
  );
  const secrets = await github.secrets();
  const apps = [];
  // The weaker place is said when any app's key is kept there.
  let store: "keychain" | "file" | null = null;
  for (const app of appRecords) {
    const subject = subjectOfCon(ctx.deps.hangarRoot, app.id);
    if (app.appId !== undefined && store !== "file") {
      store = (await secrets.storeOf(appSecretName(app.id, "pem"))) ?? store;
    }
    const asks = presetPermissions(app.access ?? "read", app.issuesWrite === true);
    const installations = all.filter((i) => i.kind === "github-installation" && i.app === app.id);
    apps.push({
      connection: app.id,
      state: app.state,
      name: subject?.label ?? app.id,
      host: subject?.host ?? null,
      account: subject?.login ?? "",
      accountType: app.accountType ?? "personal",
      access: app.access ?? "read",
      issuesWrite: app.issuesWrite === true,
      updates: hearsWebhooks(app, address) ? "webhooks" : "polling",
      configured: await configuredOf(secrets, app.id),
      settingsUrl: settingsPageOf(app, subject) ?? null,
      uninstalled:
        installations.length === 0 &&
        recorded.some((i) => i.kind === "github-installation" && i.app === app.id),
      recording: app.state === "creating" && recording.has(app.id),
      installations: installations.map((i) => {
        const login = subjectOfCon(ctx.deps.hangarRoot, i.id)?.login;
        return {
          connection: i.id,
          state: i.state,
          account: login ?? "",
          selection: i.selection ?? "selected",
          repositories: all.filter(
            (r) =>
              r.kind === "repository" &&
              // One taken off the installation on GitHub stays on record, out of reach.
              r.state !== "unreachable" &&
              r.credentialRef?.kind === "installation" &&
              r.credentialRef.connection === i.id,
          ).length,
          permissions: { ...(i.permissions ?? {}) },
          lacks: i.state === "waiting" ? [] : lackingPermissions(asks, i.permissions ?? {}),
          settingsUrl: installationPageOf(app, subject, i, login) ?? null,
        };
      }),
    });
  }
  return {
    status: 200,
    body: { present: true, note, verb: null, store, apps, ...reach, ...webhooks, ...flowOf(ctx) },
  };
};

const appsStart: V1Handler = async (ctx) => {
  const home = await homeOf(ctx);
  return startsFlow(ctx, {}, () =>
    githubCommands().start(home, ctx.body as unknown as GithubAppStartRequest),
  );
};

const installationsStart: V1Handler = async (ctx) => {
  const con = conParam(ctx);
  const home = await homeOf(ctx);
  return startsFlow(ctx, { target: `home/connection/${con}` }, () =>
    githubCommands().installStart(home, con),
  );
};

const installationsSync: V1Handler = async (ctx) => {
  const con = conParam(ctx);
  const home = await homeOf(ctx);
  return receipted(ctx, { target: `home/connection/${con}`, ledger: "workspace" }, () =>
    githubCommands().sync(home, con),
  );
};

const leasesRefresh: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const home = await homeOf(ctx);
  return receipted(ctx, { target: `home/harness/${entry.id}`, ledger: { harness: dir } }, () =>
    githubCommands().refresh(home, { id: entry.id, dir }),
  );
};

const keyReplace: V1Handler = async (ctx) => {
  const con = conParam(ctx);
  const home = await homeOf(ctx);
  return receipted(ctx, { target: `home/connection/${con}`, ledger: "workspace" }, () =>
    githubCommands().replaceKey(home, con, String(ctx.body["privateKey"] ?? "")),
  );
};

const disconnect: V1Handler = async (ctx) => {
  const con = conParam(ctx);
  const home = await homeOf(ctx);
  return receipted(ctx, { target: `home/connection/${con}`, ledger: "workspace" }, () =>
    githubCommands().disconnect(home, con, String(ctx.body["confirmName"] ?? "")),
  );
};

const linkStart: V1Handler = async (ctx) => {
  const home = await homeOf(ctx);
  const app = typeof ctx.body["app"] === "string" ? (ctx.body["app"] as string) : undefined;
  return startsFlow(ctx, {}, () => githubCommands().linkStart(home, app, ctx.actor));
};

export const GITHUB_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "github.status": status,
  "github.apps.start": appsStart,
  "github.installations.start": installationsStart,
  "github.installations.sync": installationsSync,
  "github.leases.refresh": leasesRefresh,
  "github.apps.key.replace": keyReplace,
  "github.disconnect": disconnect,
  "me.links.github.start": linkStart,
};

/**
 * `codehost.installation`: whether this harness reaches its repositories through a GitHub
 * App right now. Its build, Home's record of its bindings and the access files under it say
 * so, in that order; GitHub is asked nothing. A reason names no binding and no repository.
 */
const INSTALLATION: CapabilityProvider = {
  key: "codehost.installation",
  answer: async (entry, ctx) => {
    if (entry.missingSince !== null) {
      return { supported: "unknown", reason: "This harness's folder is missing." };
    }
    // A cli harness runs from its spec, so it has no build to ask about.
    const built = entry.target === "cli" ? true : atLeast09(readCompiledWith(entry));
    if (built === undefined) {
      return {
        supported: "unknown",
        reason:
          "This harness has no build to read, so whether it can use GitHub App access is unknown.",
        verb: "crewhaus compile",
      };
    }
    if (!built) {
      return {
        supported: false,
        reason: "This build is older than GitHub App access. Compile it again to use it.",
        verb: "crewhaus compile",
      };
    }
    const recorded = readHomeInstallationBindings(ctx.deps.hangarRoot);
    if (recorded.state === "unreadable") {
      return {
        supported: "unknown",
        reason: "Home cannot read its record of which harnesses use a GitHub App.",
      };
    }
    const names = Object.keys(
      recorded.state === "present" ? (recorded.bindings[entry.id] ?? {}) : {},
    );
    if (names.length === 0) {
      return {
        supported: false,
        reason: "No repository of this harness is bound through a GitHub App.",
        verb: "crewhaus repo bind",
      };
    }
    const now = ctx.deps.now();
    return names.some((name) => leaseProblem(readLease(entry.dir, name), now) !== undefined)
      ? {
          supported: false,
          reason: "GitHub access has run out or was not issued yet.",
          verb: `crewhaus github refresh --harness ${entry.id}`,
        }
      : { supported: true };
  },
};

export const GITHUB_CAPABILITIES: readonly CapabilityProvider[] = [INSTALLATION];
