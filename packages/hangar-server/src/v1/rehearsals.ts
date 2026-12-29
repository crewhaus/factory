/**
 * The rehearsals of a harness's builds through the API: the list, one of them with what it
 * showed, and starting one. What it showed (its answer, the calls it recorded instead of doing,
 * the change its pull request would have held) is content: only a caller who may read the
 * harness's content gets it, and anyone else is told which permission shows it.
 */
import type {
  RehearsalAnswer,
  RehearsalCallView,
  RehearsalHeldBack,
  RehearsalShown,
} from "@crewhaus/control-contract";
import { REHEARSAL_HELD_BACK } from "@crewhaus/control-contract";
import {
  type RehearsalEvidence,
  type RehearsedCall,
  readDeployments,
  readRehearsalEvidence,
  readRehearsals,
  rehearsalOf,
  rehearsalsLedger,
  standingRehearsal,
} from "@crewhaus/control-records";
import { pageObjects } from "@crewhaus/control-service";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import type { RefResolver, V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import type { EnvelopeFields, StreamSourceDecl } from "./event-map";
import { rehearseAskOf, startRehearsal, submitHarnessJob } from "./harness-jobs";
import { emptyOf, nextCursor, pagingOf, snapshotCursor } from "./lists";
import { entryOf, harnessOf, liveDirOf, liveDirOr409 } from "./resolve";

type Row = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A rehearsal's row as served: who ran it and the digest of what it was asked are left out, and
 * one whose process is gone is one that was interrupted.
 */
function servedRehearsal(record: Row, entry: HangarHarnessEntry): Row {
  const known = rehearsalOf(record as Parameters<typeof rehearsalOf>[0]);
  const standing: Row = known === undefined ? record : standingRehearsal(known);
  const { claim: _c, gen: _g, holder: _h, cmd: _cmd, input, ...row } = standing;
  const { kind, ref } = isObject(input) ? input : {};
  return {
    ...row,
    harness: entry.id,
    input: { kind, ...(ref !== undefined ? { ref } : {}) },
  };
}

const list: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOf(entry);
  const paging = pagingOf(ctx.query, "rehearsals");
  if (dir === undefined) {
    return {
      status: 200,
      body: {
        items: [],
        snapshotAt: snapshotCursor("rehearsals", []),
        sandbox: false,
        empty: { reason: "unreachable", remedy: "The harness folder is missing." },
      },
    };
  }
  const page = pageObjects(rehearsalsLedger(dir), {
    limit: paging.limit,
    ...(paging.before !== undefined ? { before: paging.before } : {}),
    entry: ["running"],
    view: (record) => servedRehearsal(record, entry),
  });
  return {
    status: 200,
    body: {
      items: page.items,
      ...(page.next !== undefined ? { next: nextCursor("rehearsals", page.next) } : {}),
      snapshotAt: snapshotCursor("rehearsals", page.snapshotAt),
      sandbox: ctx.deps.sandboxFor?.(dir) === true,
      ...(page.gaps.length > 0
        ? {
            truncated: {
              reason: "unreadable_lines",
              verb: `crewhaus rehearse list --harness ${entry.id}`,
            },
          }
        : {}),
      ...emptyOf(
        page.items,
        "no-data",
        "No build was rehearsed here yet: `crewhaus rehearse run`.",
      ),
    },
    scrubDir: dir,
  };
};

const heldBack = (why: string | undefined): why is RehearsalHeldBack =>
  (REHEARSAL_HELD_BACK as readonly unknown[]).includes(why);

const callView = ({ tool, preview, why }: RehearsedCall): RehearsalCallView => ({
  tool,
  preview,
  ...(heldBack(why) ? { why } : {}),
});

/** What a rehearsal's folder shows, or `null` when it kept nothing. */
function shownOf({ result, effects, asks, diff }: RehearsalEvidence): RehearsalShown | null {
  if (result === undefined) return null;
  const sources = Array.isArray(result["sources"]) ? result["sources"] : [];
  const job = result["job"];
  return {
    ...(isObject(job) && typeof job["text"] === "string" ? { job: job["text"] } : {}),
    answer: typeof result["answer"] === "string" ? result["answer"] : "",
    effects: effects.map(callView),
    asked: asks.map(callView),
    sources: sources
      .filter(isObject)
      .map(({ tool, what }) => ({ tool: String(tool ?? ""), what: String(what ?? "") })),
    diff: diff ?? null,
  };
}

function estimateOf(result: Row | undefined): RehearsalAnswer["estimate"] {
  const estimate = result?.["estimate"];
  if (!isObject(estimate)) return null;
  const { jobsPerWeek, from, usdMicrosPerWeek: week } = estimate;
  if (typeof jobsPerWeek !== "number") return null;
  return {
    jobsPerWeek,
    from: from === "given" || from === "schedule" ? from : "default",
    usdMicrosPerWeek: typeof week === "number" ? week : null,
  };
}

const UNKNOWN = (entry: HangarHarnessEntry) =>
  new V1Error({
    status: 404,
    code: "not_found",
    reason: "rehearsal_unknown",
    message: "This harness has no rehearsal by that id.",
    verb: `crewhaus rehearse list --harness ${entry.id}`,
  });

const get: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const read = readRehearsals(dir);
  if (read.state === "unreadable") {
    throw new V1Error({
      status: 503,
      code: "unavailable",
      reason: "rehearsals_unreadable",
      message: "The rehearsals of this harness can't be read now.",
    });
  }
  const id = ctx.params["rh"] ?? "";
  const found = read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
  if (found === undefined) throw UNKNOWN(entry);
  const row = standingRehearsal(found);
  const evidence = readRehearsalEvidence(dir, id);
  const notes = evidence.result?.["notes"];
  const mayRead = ctx.access.authorize("h.read.content", { harness: entry.id }).allow;
  const shown = mayRead ? shownOf(evidence) : null;
  const note = !mayRead
    ? "What it showed needs the permission to read this harness's content."
    : shown !== null
      ? null
      : row.state === "running"
        ? "It is still running."
        : row.state === "skipped"
          ? "It was skipped, so it shows nothing."
          : "What it showed is not kept any more.";
  return {
    status: 200,
    body: {
      rehearsal: servedRehearsal(row, entry),
      notes: Array.isArray(notes) ? notes.map(String) : [],
      estimate: estimateOf(evidence.result),
      shown,
      note,
      ...(mayRead ? {} : { needs: "h.read.content" }),
    },
    scrubDir: dir,
  };
};

const create: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOr409(entry);
  const deployment = String(ctx.body["deployment"]);
  const builds = readDeployments(dir);
  if (builds.state !== "present" || !builds.records.some((row) => row["id"] === deployment)) {
    throw new V1Error({
      status: 404,
      code: "not_found",
      reason: "deployment_unknown",
      message: "This harness has no build by that id.",
      verb: `crewhaus deploy list --harness ${entry.id}`,
    });
  }
  const { deployment: _build, ...ask } = rehearseAskOf(ctx, dir) as Row &
    ReturnType<typeof rehearseAskOf>;
  return submitHarnessJob(ctx, entry, dir, (receipt) =>
    startRehearsal(ctx, entry, dir, deployment, ask, receipt),
  );
};

export const REHEARSAL_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "rehearsals.list": list,
  "rehearsals.get": get,
  "rehearsals.create": create,
};

/** What `refs.resolve` answers for `<harness>/rehearsal/<rh>`: its place on the harness's page. */
const resolveRehearsal: RefResolver = async (ctx: V1Context, ref) => {
  const entry = entryOf(ctx.deps, ref.scope);
  const dir = entry === undefined ? undefined : liveDirOf(entry);
  const read = dir === undefined ? undefined : readRehearsals(dir);
  const found = read?.state === "present" ? read.rows.find((r) => r.id === ref.id) : undefined;
  const row = found === undefined ? undefined : standingRehearsal(found);
  if (entry === undefined || row === undefined) {
    throw new V1Error({
      status: 404,
      code: "not_found",
      reason: "rehearsal_unknown",
      message: "No rehearsal has that id here.",
    });
  }
  return {
    status: 200,
    body: {
      kind: "rehearsal",
      href: `/#/h/${entry.id}/setup/deployment?rehearsal=${row.id}`,
      rev: row.state,
      summary: `A rehearsal, ${row.state}`,
    },
  };
};

export const REHEARSAL_REF_RESOLVERS: Readonly<Record<string, RefResolver>> = {
  rehearsal: resolveRehearsal,
};

/** Each state of a rehearsal as its event. One that was stopped did not complete. */
const STATE_EVENTS = {
  running: "rehearsal.started",
  completed: "rehearsal.completed",
  failed: "rehearsal.failed",
  cancelled: "rehearsal.failed",
  skipped: "rehearsal.skipped",
} as const;

/** A rehearsal's row as its event, for `harness`: ids, a state and a closed reason. */
export function rehearsalRowEvent(record: Row, harness: string): EnvelopeFields | undefined {
  const { id, state, deployment, reason, startedAt, endedAt } = record;
  if (typeof id !== "string" || typeof state !== "string") return undefined;
  if (!Object.hasOwn(STATE_EVENTS, state)) return undefined;
  const at = new Date(String(endedAt ?? startedAt));
  if (Number.isNaN(at.getTime())) return undefined;
  return {
    type: STATE_EVENTS[state as keyof typeof STATE_EVENTS],
    at: at.toISOString(),
    ingestedAt: at.toISOString(),
    harness,
    sensitivity: "internal",
    payload: {
      rehearsal: id,
      state,
      ...(typeof deployment === "string" ? { deployment } : {}),
      ...(typeof reason === "string" ? { reason } : {}),
    },
  };
}

export const REHEARSAL_STREAM_SOURCE: StreamSourceDecl = {
  name: "rehearsals",
  source: rehearsalsLedger,
  eventOf: rehearsalRowEvent,
};
