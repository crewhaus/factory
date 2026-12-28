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
import { readConnectionBindings, readHomeInstallationBindings } from "@crewhaus/control-records";
import {
  type GithubCommandHome,
  type GithubPage,
  type ProjectCommandRefusal,
  type ProjectPlan,
  githubCommands,
} from "@crewhaus/control-service";
import {
  type FlowBinding,
  appSecretName,
  configuredOf,
  connectionsById,
  flowCookie,
  installationPageOf,
  lackingPermissions,
  presetPermissions,
  settingsPageOf,
  subjectOfCon,
} from "@crewhaus/github-app";
import { leaseProblem, readLease } from "@crewhaus/tool-codehost/credentials";
import type { GithubServing } from "../github";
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
    ...(github.publicUrl !== undefined ? { publicUrl: github.publicUrl } : {}),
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

const status: V1Handler = async (ctx) => {
  const github = ctx.deps.github;
  const empty = {
    present: false,
    note: "GitHub is not connected yet. Connect it on Home's GitHub page (Connections, GitHub).",
    verb: "crewhaus github connect",
    store: null,
    apps: [],
    bound: [],
    truncated: false,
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
  if (appRecords.length === 0) return { status: 200, body: empty };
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
      updates: app.webhooks === true ? "webhooks" : "polling",
      configured: await configuredOf(secrets, app.id),
      settingsUrl: settingsPageOf(app, subject) ?? null,
      uninstalled:
        installations.length === 0 &&
        recorded.some((i) => i.kind === "github-installation" && i.app === app.id),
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
  const canSee = ctx.access.authorize("home.registry.manage").allow;
  const bound: Record<string, unknown>[] = [];
  let truncated = false;
  for (const entry of canSee
    ? ctx.deps.registry.list().filter((e) => e.archived === undefined)
    : []) {
    const dir = liveDirOf(entry);
    if (dir === undefined) continue;
    const read = readConnectionBindings(dir);
    if (read.state !== "present") continue;
    for (const [name, b] of Object.entries(read.file.bindings)) {
      if (b.credentialRef?.kind !== "installation") continue;
      if (bound.length >= BOUND_CAP) {
        truncated = true;
        break;
      }
      const lease = readLease(dir, name);
      const problem = leaseProblem(lease, ctx.deps.now());
      bound.push({
        harness: entry.id,
        binding: name,
        repo: b.repo ?? "",
        leaseUntil: lease.state === "present" ? lease.lease.expiresAt : null,
        why: problem?.why ?? null,
        verb: problem === undefined ? null : `crewhaus github refresh --harness ${entry.id}`,
      });
    }
  }
  return {
    status: 200,
    body: {
      present: true,
      note: canSee
        ? null
        : "You need permission to manage Home's registry to see which harnesses use this.",
      verb: null,
      store,
      apps,
      bound,
      truncated,
      ...flowOf(ctx),
    },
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
