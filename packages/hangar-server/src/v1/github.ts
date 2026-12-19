/**
 * GitHub through the API (#522): the integrations area's `github.*` operations and a
 * person's own `me.links.github.start`. Reads fold the connection records and the
 * harnesses' bindings and write nothing; never a key or secret, only whether the store
 * holds one. Every change is a receipted command whose effect is control-service's.
 *
 * The three operations that start a flow answer a path on Home, which opens once and only in
 * this browser; the address on GitHub it leads to holds the flow's state and is never
 * answered. GitHub sends the person back to the address Home calls its own, so a flow starts
 * only there.
 */
import { type GithubAppStartRequest, isId } from "@crewhaus/control-contract";
import { readConnectionBindings } from "@crewhaus/control-records";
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
  appSettingsUrl,
  configuredOf,
  connectionsById,
  flowCookie,
  subjectOfCon,
} from "@crewhaus/github-app";
import { leaseProblem, readLease } from "@crewhaus/tool-codehost/credentials";
import type { GithubServing } from "../github";
import type { V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import { harnessOf, liveDirOf, liveDirOr409 } from "./resolve";
import { acceptedAnswer, replayedCommand, submitCommand } from "./submit";
import { refusalError } from "./work-shared";

/** What Home lends the GitHub operations; absent, they answer 501. */
export type GithubDeps = GithubServing & {
  /** Keep a page that takes a browser to GitHub; answers its path on Home. */
  readonly issuePage: (page: GithubPage) => string;
};

const BOUND_CAP = 200;

/** Home's own address: the owner's, when they set one, or the one this request came to. */
const homeOriginOf = (ctx: V1Context): string => ctx.deps.baseUrl ?? ctx.url.origin;

/**
 * Refuse to start a flow from another address than the one GitHub sends the person back to:
 * the browser keeps the flow's cookie for the address it is on, so the way back could not
 * finish.
 */
function startedAtHome(ctx: V1Context): void {
  const { baseUrl } = ctx.deps;
  if (baseUrl === undefined) return;
  const home = new URL(baseUrl);
  const host = (ctx.req.headers.get("host") ?? ctx.url.host).toLowerCase();
  const origin = ctx.req.headers.get("origin");
  if (host === home.host && (origin === null || origin === home.origin)) return;
  throw new V1Error({
    status: 409,
    code: "precondition_failed",
    reason: "other_address",
    message: `GitHub sends you back to Home at ${home.origin}. Open Home there to do this.`,
    remedy: `Open ${home.origin}`,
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
    homeOrigin: homeOriginOf(ctx),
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

const status: V1Handler = async (ctx) => {
  const github = ctx.deps.github;
  const empty = {
    present: false,
    // Connecting needs a browser sign-in on a page this version of Home does not have, and
    // no command does it, so the empty state names no verb.
    note: "GitHub is not connected. Connecting it needs Home's GitHub page, which this version of Home does not have.",
    verb: null,
    store: null,
    apps: [],
    bound: [],
    truncated: false,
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
  const all = [...byId.values()].filter((c) => c.state !== "removed");
  const appRecords = all.filter((c) => c.kind === "github-app");
  if (appRecords.length === 0) return { status: 200, body: empty };
  const secrets = await github.secrets();
  const apps = [];
  // The weaker place is said when any app's key is kept there.
  let store: "keychain" | "file" | null = null;
  for (const app of appRecords) {
    const subject = subjectOfCon(ctx.deps.hangarRoot, app.id);
    const host = subject?.host ?? "github.com";
    if (app.appId !== undefined && store !== "file") {
      store = (await secrets.storeOf(appSecretName(app.appId, "pem"))) ?? store;
    }
    apps.push({
      connection: app.id,
      state: app.state,
      name: subject?.label ?? app.id,
      host,
      account: subject?.login ?? "",
      accountType: app.accountType ?? "personal",
      access: app.access ?? "read",
      issuesWrite: app.issuesWrite === true,
      updates: app.webhooks === true ? "webhooks" : "polling",
      configured: await configuredOf(secrets, app.appId),
      settingsUrl:
        subject?.slug !== undefined
          ? appSettingsUrl({
              host,
              slug: subject.slug,
              ...(app.accountType === "organization" && subject.login !== undefined
                ? { org: subject.login }
                : {}),
            })
          : null,
      installations: all
        .filter((i) => i.kind === "github-installation" && i.app === app.id)
        .map((i) => ({
          connection: i.id,
          state: i.state,
          account: subjectOfCon(ctx.deps.hangarRoot, i.id)?.login ?? "",
          selection: i.selection ?? "selected",
          repositories: all.filter(
            (r) =>
              r.kind === "repository" &&
              r.credentialRef?.kind === "installation" &&
              r.credentialRef.connection === i.id,
          ).length,
          permissions: { ...(i.permissions ?? {}) },
        })),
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
    },
  };
};

const appsStart: V1Handler = async (ctx) => {
  const home = await homeOf(ctx);
  return startsFlow(ctx, {}, () =>
    githubCommands().start(home, ctx.actor ?? "", ctx.body as unknown as GithubAppStartRequest),
  );
};

const installationsStart: V1Handler = async (ctx) => {
  const con = conParam(ctx);
  const home = await homeOf(ctx);
  return startsFlow(ctx, { target: `home/connection/${con}` }, () =>
    githubCommands().installStart(home, ctx.actor ?? "", con),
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
  return startsFlow(ctx, {}, () => githubCommands().linkStart(home, ctx.actor ?? "", app));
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
