import { readdirSync } from "node:fs";
import { join } from "node:path";
/**
 * Repository connections and the project record through the API (#515, module briefs 324
 * and 336): the creation area's `connections.*` and `project.*` operations. Reads fold the
 * records and write nothing; every change is a receipted command whose effect is
 * control-service's, the same one the CLI runs, with this head's ports over
 * `@crewhaus/tool-project`.
 *
 * - A connection's folder path reaches only a caller who manages Home's registry.
 * - A source's title, reference and excerpts, and a report's text and sections, need
 *   `h.read.content`. A usage file's path reaches only a caller who may change it.
 * - A report is read from what the harness stored, never made here. When there is none, the
 *   answer names the command that shows what it would say.
 * - A hosted repository is synced and read with the credential its connection names,
 *   resolved from the harness's own environment files, never Home's own environment.
 * - Every answer is masked at the router's exit.
 */
import {
  type ConnectionAddRequest,
  type ConnectionBindRequest,
  ISO_WEEK_RE,
  type ProjectOutcome,
  type ProjectUsageConnectRequest,
  isId,
} from "@crewhaus/control-contract";
import {
  foldConnections,
  projectDirOf,
  readConnectionBindings,
  readProjectUsage,
  readSubjects,
} from "@crewhaus/control-records";
import {
  type ConnectionCaller,
  type ConnectionHome,
  type ProjectCommandRefusal,
  type ProjectCommandValue,
  type ProjectHead,
  type ProjectPlan,
  type ProjectPorts,
  hasAccessOnRecord,
  projectCommands,
} from "@crewhaus/control-service";
import { HARNESS_ID_RE, type HangarHarnessEntry } from "@crewhaus/harness-registry";
import { loadEnvChain } from "@crewhaus/harness-supervisor";
import { otherServerOf } from "@crewhaus/tool-codehost/credentials";
import {
  bindingNextStep,
  discoverProject,
  projectStore,
  syncBinding,
  usageNextStep,
  usageNote,
  weekBounds,
} from "@crewhaus/tool-project/repo-discovery";
import { readOutcomes } from "@crewhaus/tool-work/work-items";
import { activeBindingsIfReadable, activeBindingsOrProblem } from "@crewhaus/tool-work/workspace";
import { visibleToRequest } from "../access";
import type { RefResolver, V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import { fleetSnapshot, snapshotCursor } from "./lists";
import { entryOf, harnessOf, liveDirOf, liveDirOr409 } from "./resolve";
import { acceptedAnswer, replayedCommand, submitCommand } from "./submit";
import { humanOnly, refusalError } from "./work-shared";

const LIST_CAP = 200;

/**
 * The head's ports: discovery, syncing and exclusion over this harness's own records. Home's
 * own root decides whether a binding's connection still stands, never the harness's files.
 */
function portsFor(dir: string, hangarRoot: string): ProjectPorts {
  const env = () => loadEnvChain(dir).vars;
  return {
    sync: async (head, name, cmd) => {
      const answer = await syncBinding(head.harnessDir, name, {
        build: activeBindingsOrProblem(head.harnessDir),
        env: env(),
        hangarRoot,
        actor: { by: "sys:home", via: "home", role: "system" },
        cmd,
      });
      return answer.ok ? { ok: true } : { ok: false, code: answer.code, message: answer.message };
    },
    discover: async (head, opts) => {
      const answer = await discoverProject(head.harnessDir, {
        build: activeBindingsOrProblem(head.harnessDir),
        env: env(),
        hangarRoot,
        actor: { by: opts.by, cmd: opts.cmd },
        issues: opts.issues,
      });
      return answer.ok
        ? {
            ok: true,
            counts: { included: answer.included, omitted: answer.omitted, sources: answer.sources },
          }
        : { ok: false, code: answer.code, message: answer.message };
    },
    exclude: async (head, src, excluded, actor) => {
      const answer = await projectStore(head.harnessDir).exclude(src, excluded, actor);
      return answer.ok ? { ok: true } : { ok: false, code: answer.code, message: answer.reason };
    },
  };
}

/** GitHub and Home's secret store, for the tokens a change to a binding ends. */
function githubPorts(ctx: V1Context): ProjectPorts {
  const github = ctx.deps.github;
  return github !== undefined ? { github: { secrets: github.secrets, ports: github.ports } } : {};
}

function homeOf(ctx: V1Context): ConnectionHome {
  return {
    hangarRoot: ctx.deps.hangarRoot,
    harnessDirs: () =>
      ctx.deps.registry
        .list()
        .filter((e) => e.archived === undefined)
        .map((e) => liveDirOf(e))
        .filter((d): d is string => d !== undefined),
    // As Home lists them, there or not: what is missing is the commands' to see.
    registeredDirs: () => ctx.deps.registry.list().map((e) => ({ id: e.id, dir: e.dir })),
    homes: () => ctx.deps.registry.homes(),
    sees: visibleToRequest,
    paths: callerOf(ctx).managesRegistry,
    listUnreadable: () => ctx.deps.registry.unreadable(),
    now: ctx.deps.now,
    onWarn: ctx.deps.onWarn,
  };
}

function callerOf(ctx: V1Context): ConnectionCaller {
  return {
    by: ctx.actor ?? "",
    managesRegistry: ctx.access.authorize("home.registry.manage").allow,
  };
}

function headFor(ctx: V1Context, entry: HangarHarnessEntry, dir: string): ProjectHead {
  return { harnessDir: dir, harness: entry.id, now: ctx.deps.now, onWarn: ctx.deps.onWarn };
}

function asError(refusal: ProjectCommandRefusal): V1Error {
  return refusalError(refusal as never);
}

/** Plan, submit and answer one command, replays first. */
async function receipted(
  ctx: V1Context,
  command: {
    readonly target?: string;
    readonly ledger: "workspace" | { readonly harness: string };
    readonly onHarness?: string;
    readonly scrubDir?: string;
  },
  plan: () => ProjectPlan | Promise<ProjectPlan>,
) {
  const replay = await replayedCommand(ctx, command);
  if (replay !== undefined) return acceptedAnswer(replay, {}, command.scrubDir);
  const planned = await plan();
  if (!planned.ok) throw asError(planned.refusal);
  const effect = planned.effect;
  const submitted = await submitCommand<ProjectCommandValue>(ctx, {
    ...(command.target !== undefined ? { target: command.target } : {}),
    ledger: command.ledger,
    ...(command.onHarness !== undefined ? { onHarness: command.onHarness } : {}),
    effect: async (receipt) => effect(receipt),
  });
  const value = submitted.value;
  return acceptedAnswer(
    submitted,
    {
      ...(value?.connection !== undefined ? { connection: value.connection } : {}),
      ...(value?.problem !== undefined ? { problem: value.problem } : {}),
      ...(value?.did !== undefined ? { did: value.did } : {}),
      // For the person who asked, and not kept: a repeated request answers the receipt alone.
      ...(value?.stands !== undefined ? { stands: value.stands } : {}),
    },
    command.scrubDir,
  );
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

function connectionViews(ctx: V1Context) {
  const fold = foldConnections(ctx.deps.hangarRoot, { cap: LIST_CAP });
  if (!fold.ok) {
    throw new V1Error({
      status: 503,
      code: "unavailable",
      reason: "log_unreadable",
      message: fold.reason,
    });
  }
  const subjects = readSubjects(ctx.deps.hangarRoot);
  const named = subjects.state === "present" ? subjects.subjects : {};
  const seesPath = ctx.access.authorize("home.registry.manage").allow;
  const views = fold.connections.map((c) => {
    const subject = named[c.id];
    const server = subject !== undefined ? otherServerOf(subject) : undefined;
    return {
      id: c.id,
      kind: "repository" as const,
      provider: c.provider,
      state: c.state,
      label: subject?.label ?? "(unnamed)",
      ...(subject?.repo !== undefined ? { repo: subject.repo } : {}),
      ...(server !== undefined ? { server } : {}),
      ...(subject?.path !== undefined && seesPath ? { path: subject.path } : {}),
      ...(c.credentialRef !== undefined ? { credentialRef: c.credentialRef } : {}),
      owner: c.owner,
      at: c.at,
      ...(subject?.path !== undefined && !seesPath ? { hidden: ["path" as const] } : {}),
    };
  });
  return { views, truncated: fold.truncated };
}

const connectionsList: V1Handler = async (ctx) => {
  const { views, truncated } = connectionViews(ctx);
  return {
    status: 200,
    body: {
      items: views,
      snapshotAt: fleetSnapshot(0),
      ...(truncated
        ? { truncated: { reason: `the first ${LIST_CAP} connections`, verb: "crewhaus repo list" } }
        : {}),
      ...(views.length === 0
        ? {
            empty: {
              reason: "no-data",
              remedy: "No repository is connected yet: crewhaus repo add <owner/name>",
            },
          }
        : {}),
    },
  };
};

const connectionsGet: V1Handler = async (ctx) => {
  const con = ctx.params["con"] ?? "";
  const found = connectionViews(ctx).views.find((v) => v.id === con);
  if (found === undefined) {
    throw new V1Error({
      status: 404,
      code: "not_found",
      reason: "connection_unknown",
      message: "No connection has that id.",
    });
  }
  return { status: 200, body: { connection: found } };
};

const connectionsAdd: V1Handler = async (ctx) =>
  receipted(ctx, { ledger: "workspace" }, () =>
    projectCommands().add(homeOf(ctx), callerOf(ctx), ctx.body as unknown as ConnectionAddRequest),
  );

const connectionsRemove: V1Handler = async (ctx) =>
  receipted(
    ctx,
    { target: `home/connection/${ctx.params["con"] ?? ""}`, ledger: "workspace" },
    () =>
      projectCommands(githubPorts(ctx)).remove(homeOf(ctx), callerOf(ctx), ctx.params["con"] ?? ""),
  );

function onHarness(ctx: V1Context) {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  return {
    entry,
    dir,
    target: `home/harness/${entry.id}`,
    ledger: { harness: dir } as const,
    scrubDir: dir,
  };
}

/**
 * A change to a harness's bindings, whose receipt is in Home's ledger: the harness can hold
 * its own, and ending its access may not wait for that. Nor may it wait for the harness's
 * folder: it is the one Home lists, there or not, and the command says what needs it.
 */
function onBinding(ctx: V1Context) {
  const entry = harnessOf(ctx);
  return {
    entry,
    dir: entry.dir,
    target: `home/harness/${entry.id}`,
    ledger: "workspace" as const,
    onHarness: entry.dir,
    scrubDir: entry.dir,
  };
}

const connectionsBind: V1Handler = async (ctx) => {
  const h = onBinding(ctx);
  return receipted(ctx, h, () =>
    projectCommands(githubPorts(ctx)).bind(
      homeOf(ctx),
      headFor(ctx, h.entry, h.dir),
      callerOf(ctx),
      ctx.body as unknown as ConnectionBindRequest,
    ),
  );
};

const connectionsUnbind: V1Handler = async (ctx) => {
  const { h: id } = ctx.params;
  // Access Home has on record for an id it does not list is ended by that id, by whoever
  // manages Home's registry: no harness's own permissions are left to ask about it.
  if (
    HARNESS_ID_RE.test(id ?? "") &&
    entryOf(ctx.deps, id) === undefined &&
    callerOf(ctx).managesRegistry
  ) {
    const command = { target: `home/harness/${id}`, ledger: "workspace" as const };
    // The first of two equal requests ended the access, so a repeat is looked for before that.
    if (
      (await replayedCommand(ctx, command)) !== undefined ||
      hasAccessOnRecord(homeOf(ctx), id as string)
    ) {
      return receipted(ctx, command, () =>
        projectCommands(githubPorts(ctx)).unbind(
          homeOf(ctx),
          { harness: id as string },
          ctx.params["name"] ?? "",
        ),
      );
    }
  }
  const h = onBinding(ctx);
  return receipted(ctx, h, () =>
    projectCommands(githubPorts(ctx)).unbind(
      homeOf(ctx),
      headFor(ctx, h.entry, h.dir),
      ctx.params["name"] ?? "",
    ),
  );
};

/** `connections.grant` and `connections.ungrant`: who else may bind a connection. */
function connectionsGrantOf(granted: boolean): V1Handler {
  return async (ctx) =>
    receipted(
      ctx,
      { target: `home/connection/${ctx.params["con"] ?? ""}`, ledger: "workspace" },
      () =>
        projectCommands().grant(
          homeOf(ctx),
          callerOf(ctx),
          ctx.params["con"] ?? "",
          ctx.params["prn"] ?? "",
          granted,
        ),
    );
}

const connectionsSync: V1Handler = async (ctx) => {
  const h = onHarness(ctx);
  return receipted(ctx, h, () =>
    projectCommands(portsFor(h.dir, ctx.deps.hangarRoot)).sync(
      homeOf(ctx),
      headFor(ctx, h.entry, h.dir),
      ctx.params["name"] ?? "",
    ),
  );
};

// ---------------------------------------------------------------------------
// The project record
// ---------------------------------------------------------------------------

const projectDiscover: V1Handler = async (ctx) => {
  const h = onHarness(ctx);
  const issues = (ctx.body as { issues?: readonly string[] }).issues;
  return receipted(ctx, h, () =>
    projectCommands(portsFor(h.dir, ctx.deps.hangarRoot)).discover(
      headFor(ctx, h.entry, h.dir),
      issues,
    ),
  );
};

const projectExclude: V1Handler = async (ctx) => {
  const h = onHarness(ctx);
  const excluded = (ctx.body as { excluded?: boolean }).excluded === true;
  return receipted(ctx, h, () =>
    projectCommands(portsFor(h.dir, ctx.deps.hangarRoot)).exclude(
      headFor(ctx, h.entry, h.dir),
      ctx.params["src"] ?? "",
      excluded,
    ),
  );
};

function bindingViews(dir: string, harness: string) {
  const read = readConnectionBindings(dir);
  if (read.state !== "present") return [];
  const build = activeBindingsIfReadable(dir);
  return Object.entries(read.file.bindings)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, b]) => {
      const step = bindingNextStep(build, name, b, ` --harness ${harness}`);
      return {
        name,
        connection: b.connection,
        provider: b.provider,
        scope: b.scope,
        ...(b.repo !== undefined ? { repo: b.repo } : {}),
        ...(b.base !== undefined ? { base: b.base } : {}),
        boundAt: b.boundAt,
        ...(b.syncedAt !== undefined ? { syncedAt: b.syncedAt } : {}),
        ...(b.headSha !== undefined ? { headSha: b.headSha } : {}),
        ...(b.sync !== undefined ? { sync: b.sync } : {}),
        ...(b.why !== undefined ? { why: b.why } : {}),
        lastOkAt: b.okAt ?? null,
        ...(step !== undefined ? { nextStep: step } : {}),
      };
    });
}

function sourceView(
  dir: string,
  line: ReturnType<ReturnType<typeof projectStore>["sources"]>["rows"][number],
  content: boolean,
  duplicates: ReadonlyMap<string, string>,
) {
  const body = content ? projectStore(dir).body(line.id) : undefined;
  return {
    id: line.id,
    kind: line.kind,
    ...(line.binding !== undefined ? { binding: line.binding } : {}),
    state: line.state,
    ...(line.reason !== undefined ? { reason: line.reason } : {}),
    ...(line.happenedAt !== undefined ? { happenedAt: line.happenedAt } : {}),
    seenAt: line.seenAt,
    chunks: line.chunks,
    suspicious: line.suspicious,
    sameAs: duplicates.get(line.id) ?? null,
    ...(body !== undefined ? { title: body.title, ref: body.ref } : {}),
    ...(!content ? { hidden: ["content" as const] } : {}),
  };
}

const sourcesList: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOf(entry);
  if (dir === undefined) {
    return {
      status: 200,
      body: {
        items: [],
        snapshotAt: snapshotCursor("rows", []),
        bindings: [],
        unread: [],
        present: false,
        note: "The harness folder is missing.",
        verb: null,
        usage: { present: false, note: "Usage unknown: the harness folder is missing" },
        readAt: null,
        empty: { reason: "unreachable", remedy: "The harness folder is missing." },
      },
    };
  }
  const bindings = bindingViews(dir, entry.id);
  const store = projectStore(dir);
  const read = store.sources({ cap: LIST_CAP });
  const duplicates = store.duplicates();
  const content = ctx.access.canReadContent(entry.id);
  // When it was last read: a project can have been read and hold no source.
  const readAt = store.manifest()?.at ?? null;
  const note =
    bindings.length === 0 && read.total === 0 && readProjectUsage(dir).state !== "present"
      ? {
          present: false,
          note: "No repository is connected to this harness",
          verb: "crewhaus repo bind",
        }
      : read.total === 0
        ? {
            present: false,
            note:
              readAt === null
                ? "The project has not been read yet"
                : "The last time it was read, no source was kept",
            verb: `crewhaus project discover --harness ${entry.id}`,
          }
        : { present: true, note: null, verb: null };
  return {
    status: 200,
    body: {
      items: read.rows.map((line) => sourceView(dir, line, content, duplicates)),
      snapshotAt: snapshotCursor("rows", []),
      bindings,
      unread: store.unread(),
      ...note,
      usage: usageNote(dir),
      readAt,
      ...(read.truncated
        ? {
            truncated: {
              reason: `${LIST_CAP} of ${read.total} sources, the kept ones first`,
              verb: "crewhaus project sources",
            },
          }
        : {}),
      ...(read.rows.length === 0
        ? { empty: { reason: "no-data", remedy: note.note ?? "Nothing yet." } }
        : {}),
    },
    scrubDir: dir,
  };
};

const sourcesGet: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const src = ctx.params["src"] ?? "";
  const store = projectStore(dir);
  const line = isId("src", src) ? store.source(src) : undefined;
  if (line === undefined) {
    throw new V1Error({
      status: 404,
      code: "not_found",
      reason: "source_unknown",
      message: "No source has that id.",
    });
  }
  const content = ctx.access.canReadContent(entry.id);
  const body = content ? store.body(src) : undefined;
  return {
    status: 200,
    body: {
      source: {
        ...sourceView(dir, line, content, store.duplicates()),
        ...(body !== undefined
          ? {
              body: body.chunks.map((c) => ({
                span: [...c.span],
                text: c.text,
                verdict: c.verdict,
              })),
            }
          : {}),
      },
    },
    scrubDir: dir,
  };
};

const usageGet: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const record = readProjectUsage(dir);
  const file = record.state === "present" ? record.file : undefined;
  const mayChange = ctx.access.authorize("h.settings.write", { harness: entry.id }).allow;
  const step = usageNextStep(file?.read, ` --harness ${entry.id}`);
  return {
    status: 200,
    body: {
      harness: entry.id,
      ...usageNote(dir),
      verb:
        file === undefined
          ? `crewhaus project usage --harness ${entry.id}`
          : file.read?.state === "ok"
            ? null
            : `crewhaus project discover --harness ${entry.id}`,
      ...(file !== undefined
        ? {
            format: file.format,
            boundAt: file.boundAt,
            ...(mayChange ? { path: file.path } : { hidden: ["path" as const] }),
            ...(file.read !== undefined ? { read: file.read } : {}),
            ...(step !== undefined ? { nextStep: step } : {}),
          }
        : {}),
    },
    scrubDir: dir,
  };
};

const usageConnect: V1Handler = async (ctx) => {
  humanOnly(ctx, "Connecting a usage file");
  const h = onHarness(ctx);
  return receipted(ctx, h, () =>
    projectCommands().connectUsage(
      headFor(ctx, h.entry, h.dir),
      callerOf(ctx),
      ctx.body as unknown as ProjectUsageConnectRequest,
    ),
  );
};

const usageDisconnect: V1Handler = async (ctx) => {
  humanOnly(ctx, "Disconnecting the usage file");
  const h = onHarness(ctx);
  return receipted(ctx, h, () => projectCommands().disconnectUsage(headFor(ctx, h.entry, h.dir)));
};

const outcomesList: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const counts: Record<ProjectOutcome, number> = {
    open: 0,
    merged: 0,
    "merged-with-changes": 0,
    declined: 0,
    reverted: 0,
  };
  const items: { work: string; pr: number; outcome: ProjectOutcome; at: string }[] = [];
  for (const [wi, o] of [...readOutcomes(dir)].sort(([a], [b]) => (a < b ? 1 : -1))) {
    const outcome: ProjectOutcome =
      o.state === "reverted"
        ? "reverted"
        : o.state === "merged"
          ? o.changed === true
            ? "merged-with-changes"
            : "merged"
          : o.state === "closed"
            ? "declined"
            : "open";
    counts[outcome] += 1;
    items.push({ work: wi, pr: o.pr, outcome, at: o.at });
  }
  return {
    status: 200,
    body: {
      harness: entry.id,
      present: items.length > 0,
      note: items.length > 0 ? null : "No pull request delivered yet",
      verb: items.length > 0 ? null : "crewhaus work publish",
      counts,
      items: items.slice(0, LIST_CAP),
      truncated: items.length > LIST_CAP,
    },
    scrubDir: dir,
  };
};

const reportsList: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  let names: string[] = [];
  try {
    names = readdirSync(join(dir, projectDirOf(dir), "reports"))
      .filter((n) => n.endsWith(".md") && ISO_WEEK_RE.test(n.slice(0, -3)))
      .sort()
      .reverse();
  } catch {
    names = [];
  }
  const items = names.map((n) => ({ week: n.slice(0, -3), at: weekStart(n.slice(0, -3)) }));
  return {
    status: 200,
    body: {
      harness: entry.id,
      present: items.length > 0,
      note:
        items.length > 0
          ? null
          : "No report written yet. This command shows what this week's would say.",
      verb: items.length > 0 ? null : previewVerb(entry.id),
      items,
    },
    scrubDir: dir,
  };
};

/** The command that prints the report without storing it, for one week or the current one. */
function previewVerb(harness: string, week?: string): string {
  return week === undefined
    ? `crewhaus project report --preview --harness ${harness}`
    : `crewhaus project report --week ${week} --preview --harness ${harness}`;
}

function weekStart(week: string): string {
  return new Date(weekBounds(week).from).toISOString();
}

const reportsGet: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const week = ctx.params["week"] ?? "";
  const content = ctx.access.canReadContent(entry.id);
  const store = projectStore(dir);
  const text = store.report(week);
  const usage = usageNote(dir);
  if (text === undefined) {
    return {
      status: 200,
      body: {
        harness: entry.id,
        week,
        present: false,
        ...(ISO_WEEK_RE.test(week)
          ? {
              note: "No report for that week. The harness has not written one. This command shows what it would say.",
              verb: previewVerb(entry.id, week),
            }
          : { note: "A week is named like 2026-W48.", verb: null }),
        usage,
      },
      scrubDir: dir,
    };
  }
  return {
    status: 200,
    body: {
      harness: entry.id,
      week,
      present: true,
      note: null,
      verb: null,
      ...(content
        ? { text, sections: store.reportModel(week)?.sections ?? null }
        : { hidden: ["content" as const] }),
      usage,
    },
    scrubDir: dir,
  };
};

/** `<harness>/source/<src>`: its kind, state and times; its title only with content access. */
const resolveSource: RefResolver = async (ctx, ref) => {
  const entry = entryOf(ctx.deps, ref.scope);
  const dir = entry === undefined ? undefined : liveDirOf(entry);
  const line =
    dir === undefined || !isId("src", ref.id) ? undefined : projectStore(dir).source(ref.id);
  if (entry === undefined || dir === undefined || line === undefined) {
    throw new V1Error({
      status: 404,
      code: "not_found",
      reason: "ref_unknown",
      message: "This Home has no source by that ref.",
    });
  }
  const title = ctx.access.canReadContent(entry.id)
    ? projectStore(dir).body(ref.id)?.title
    : undefined;
  return {
    status: 200,
    body: {
      kind: "source",
      href: `/#/h/${entry.id}/work/sources/${ref.id}`,
      rev: line.contentDigest.slice(0, 16),
      summary: `A ${line.kind} source, ${line.state}${title !== undefined ? `: ${title}` : ""}`,
    },
    scrubDir: dir,
  };
};

export const PROJECT_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "connections.list": connectionsList,
  "connections.get": connectionsGet,
  "connections.repositories.add": connectionsAdd,
  "connections.remove": connectionsRemove,
  "connections.bind": connectionsBind,
  "connections.unbind": connectionsUnbind,
  "connections.grant": connectionsGrantOf(true),
  "connections.ungrant": connectionsGrantOf(false),
  "connections.sync": connectionsSync,
  "project.discover": projectDiscover,
  "project.sources.list": sourcesList,
  "project.sources.get": sourcesGet,
  "project.sources.exclude": projectExclude,
  "project.outcomes.list": outcomesList,
  "project.reports.list": reportsList,
  "project.reports.get": reportsGet,
  "project.usage.get": usageGet,
  "project.usage.connect": usageConnect,
  "project.usage.disconnect": usageDisconnect,
};

export const PROJECT_REF_RESOLVERS: Readonly<Record<string, RefResolver>> = {
  source: resolveSource,
};
