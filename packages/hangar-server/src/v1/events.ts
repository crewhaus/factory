/**
 * The versioned API's event streams (#507, #513): a run's (`runs.events`), a harness's
 * (`events.harness`) and Home's (`events.fleet`). Each resumes from a cursor, from
 * `Last-Event-ID` or `?after=` (both, and different, is refused), and says when something
 * was missed (`stream.gap`), when its records were replaced (`stream.reset`) and when it
 * stopped at a cap (`stream.pause`). Every frame's `id` is the cursor just past it.
 *
 * - A run stream follows the run's rows and the trace of the newest execution its rows name
 *   (or its session's events), through a view (`RUN_STREAM_VIEWS`): `lifecycle` sends the
 *   rows and the trace kinds that hold no free text, and says once, first, that it reads
 *   the rest past; `trace` sends every frame and needs `h.read.content`. A content reader
 *   gets `trace` by default, any other reader `lifecycle`.
 *   When a later row names another execution, the stream pauses, and the reconnect reads
 *   the new trace. It ends once the run has ended and its trace is read. A supervisor's
 *   execution (`run_<16 hex>`) streams its own ledger lines and trace.
 * - A harness stream follows the registered sources (the core's: runs, commands,
 *   deployments, decisions, approvals) from now, or from its cursor.
 * - Home's stream follows the fleet's change log, delivering a frame about a harness only
 *   to a caller who may read that harness, and a frame of a family with an audience only to
 *   a caller who holds it, as the access records stand at that batch. A line is sent only
 *   when it is an envelope: a known type, a harness id or none, and only the envelope's
 *   own fields, each of its type.
 * - Every frame read from a record line carries the line's event id (`eid`), the same in
 *   each stream and after the read models are rebuilt. A run's, an execution's and a
 *   harness's stream ids are sealed (`stream-cursor.ts`); a forged, altered or foreign one,
 *   and a plain one, is refused before any record is read.
 *
 * Reads only: no stream creates or writes a file.
 */
import { join } from "node:path";
import {
  type Cursor,
  type CursorSource,
  type CursorSources,
  EVENT_ID_RE,
  EVENT_TAXONOMY,
  EXECUTION_RUN_ID_RE,
  type EventEnvelope,
  type EventSensitivity,
  HARNESS_ID_RE,
  RUN_STREAM_VIEWS,
  type RunStreamViewDecl,
  SESSION_ID_RE,
  audienceOf,
  decodeCursor,
  encodeCursor,
  isEventType,
  moreSensitive,
  runSensitivityOf,
} from "@crewhaus/control-contract";
import {
  type LedgerRecord,
  type RecordSource,
  type ResumeCaps,
  type ResumeItem,
  type ResumeSources,
  advanceVector,
  eventIdOf,
  fleetChangesLedger,
  readFleetState,
  readPage,
  resume,
  runsLedger,
  snapshotAt,
  sourcePathOf,
} from "@crewhaus/control-records";
import type { RequestAccess } from "../access";
import {
  LIVE_MARKS_REFRESH_MS,
  type PeopleMarks,
  executionMarksOf,
  peopleMarksOf,
} from "../people-marks";
import { reachableSessionRoot } from "../sessions";
import type { V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import {
  type EnvelopeFields,
  type StreamSourceDecl,
  TERMINAL_RUN_STATES,
  executionLineEnds,
  executionLineEvent,
  runRowEvent,
  timeOf,
  traceLineEvent,
} from "./event-map";
import { harnessOf, liveDirOf } from "./resolve";
import {
  RUN_LOOKUP_LINES,
  executionRowsIn,
  findExecution,
  findRun,
  modelMarksOf,
  supervisorLedgerOf,
} from "./runs";
import { type StreamBatch, type StreamFrame, type StreamPlan, streamEnvelope } from "./stream";
import { type CursorSealer, cursorSealer, harnessStreamAad, runStreamAad } from "./stream-cursor";

/** What one batch of a stream reads per source. */
export const STREAM_CAPS: ResumeCaps = { maxLines: 256, maxBytes: 1024 * 1024 };

function cursorRefused(message: string): V1Error {
  return new V1Error({ status: 400, code: "invalid", reason: "cursor", message });
}

/** The cursor text a stream resumes from: `Last-Event-ID`, else `?after=`; both and different is refused. */
function cursorTextOf(ctx: V1Context): string | undefined {
  const header = ctx.req.headers.get("last-event-id") ?? undefined;
  const after = ctx.query["after"];
  if (header !== undefined && after !== undefined && header !== after) {
    throw cursorRefused("Last-Event-ID and ?after= name different places; send one.");
  }
  return header ?? after;
}

/**
 * The cursor Home's stream resumes from: a plain fleet cursor. One that does not decode,
 * or is of another kind, is refused.
 */
export function resumeCursor(ctx: V1Context, kind: "fleet"): Cursor | undefined {
  const text = cursorTextOf(ctx);
  if (text === undefined) return undefined;
  const decoded = decodeCursor(text);
  if (!decoded.ok || decoded.cursor.kind !== kind) {
    throw cursorRefused("That cursor does not belong to this stream. Open it without one.");
  }
  return decoded.cursor;
}

/**
 * The sealer of a vector stream, under Home's stream cursor key. A Home whose key is absent
 * or cannot be read refuses the stream: it never sends a plain cursor.
 */
async function sealerOf(ctx: V1Context, aad: string): Promise<CursorSealer> {
  const key = await ctx.deps.streamCursorKey?.();
  if (key === undefined) {
    throw new V1Error({
      status: 503,
      code: "unavailable",
      reason: "stream_cursor_key",
      message: "This Home cannot seal stream cursors: its stream cursor key cannot be read.",
      remedy: "Check the access/keys folder under Home's root, then restart Home.",
    });
  }
  return cursorSealer(key, aad);
}

/**
 * The place a vector stream resumes from: a sealed cursor of this stream, opened before
 * any record is read. A plain cursor, or one that is forged, altered, of another stream
 * or cannot be opened, is refused.
 */
function resumeSealed(ctx: V1Context, sealer: CursorSealer): CursorSources | undefined {
  const text = cursorTextOf(ctx);
  if (text === undefined) return undefined;
  const opened = sealer.open(text);
  if (opened === undefined) {
    throw cursorRefused("That cursor does not belong to this stream. Open it without one.");
  }
  return opened;
}

/** The view a run stream is opened with: `?view=`, else `trace` for a content reader. */
function viewOf(ctx: V1Context, harness: string): RunStreamViewDecl {
  const asked = ctx.query["view"];
  const content = ctx.access.canReadContent(harness);
  const name = asked ?? (content ? "trace" : "lifecycle");
  const view = RUN_STREAM_VIEWS.find((row) => row.name === name);
  if (view === undefined) {
    throw new V1Error({
      status: 400,
      code: "invalid",
      reason: "view",
      message: `A run stream's view is one of: ${RUN_STREAM_VIEWS.map((v) => v.name).join(", ")}.`,
    });
  }
  // The stream's own permission is `h.read`, decided before the handler.
  const held =
    view.permission === "h.read"
      ? true
      : view.permission === "h.read.content"
        ? content
        : ctx.access.authorize(view.permission, { harness }).allow;
  if (!held) {
    throw new V1Error({
      status: 403,
      code: "forbidden",
      reason: "permission",
      needs: view.permission,
      message: `The ${view.name} view of a run's stream needs ${view.permission} on this harness.`,
    });
  }
  return view;
}

/**
 * Whether a frame of this class is read past on this view, for this caller now: a class
 * the view hides, and a restricted frame for a caller who may no longer read content.
 */
function hiddenBy(
  view: RunStreamViewDecl,
  sensitivity: EventSensitivity,
  access: RequestAccess,
  harness: string,
): boolean {
  if (view.hides.includes(sensitivity)) return true;
  return sensitivity === "restricted" && !access.canReadContent(harness);
}

/** The stream's own abort signal, end and per-batch check, from Home, or the client's alone. */
function signalOf(ctx: V1Context): {
  signal: AbortSignal | undefined;
  dispose: () => void;
  check?: () => "auth.revoked" | "auth.expired" | undefined;
} {
  return ctx.deps.streamSignal?.(ctx.req) ?? { signal: ctx.req.signal, dispose: () => undefined };
}

/** A run stream's place before its first frame: the start of its rows. */
const OPENING: CursorSources = { rows: [{ seg: 0, off: 0, tail: "" }] };

/** A vector as this stream's sealed cursor, or `undefined` for an empty one. */
const sealedOf =
  (sealer: CursorSealer) =>
  (sources: CursorSources): string | undefined =>
    Object.keys(sources).length === 0 ? undefined : sealer.seal(sources);

// ---------------------------------------------------------------------------
// Vector streams: a run's and a harness's
// ---------------------------------------------------------------------------

/** One source a vector stream reads, and what each of its lines sends. */
type LineSource = {
  readonly name: CursorSource;
  readonly source: RecordSource;
  /** The event a line is in this stream, or `undefined` to read past it. */
  readonly eventOf: (
    record: Readonly<Record<string, unknown>>,
    access: RequestAccess,
  ) => EnvelopeFields | undefined;
};

type VectorRead = {
  readonly frames: StreamFrame[];
  readonly vector: CursorSources;
  readonly more: boolean;
  /** Items each source yielded and this batch read: lines, gaps and resets. */
  readonly yielded: ReadonlyMap<CursorSource, number>;
  /** The line `holdAt` held its source at, when it held one. */
  readonly heldAt?: ResumeItem & { kind: "line" };
  /** A source was reset: it is read again from where it now starts on the next batch. */
  readonly reset: boolean;
};

/** What a vector stream's ids are: sealed vectors, and each line's event id in its scope. */
type ReaderScope = {
  readonly encode: (sources: CursorSources) => string | undefined;
  /** The harness id the stream's event ids are scoped to. */
  readonly scope: string;
  /** The folder its sources' paths are relative to: the harness's. */
  readonly scopeRoot: string;
};

/**
 * A reader over several sources from one vector. Each item moves the vector past it, and
 * each frame's id is the vector just past its item, sealed. Each frame read from a line
 * carries that line's event id, made once, for a frame that is sent. A gap that does not
 * move the vector (a file that cannot be opened) is sent once per stream, not once per poll.
 *
 * `holdAt` can hold a source at one of its lines: that line and every later line of the
 * same source are neither sent nor read past, so the next batch meets that line again,
 * while the other sources go on.
 */
function vectorReader(
  sources: readonly LineSource[],
  start: CursorSources | undefined,
  ids: ReaderScope,
) {
  const map: Record<string, RecordSource> = {};
  for (const s of sources) map[s.name] = s.source;
  const byName = new Map(sources.map((s) => [s.name, s] as const));
  const paths = new Map(sources.map((s) => [s.name, sourcePathOf(s.source, ids.scopeRoot)]));
  const encodeVector = ids.encode;
  let vector: CursorSources = start ?? {};
  let given: CursorSources | undefined = start;
  const stuck = new Set<string>();

  const frameOf = (
    fields: EnvelopeFields,
    id: string,
    item: ResumeItem & { kind: "line" },
  ): StreamFrame => {
    const eid = eventIdOf({
      scope: ids.scope,
      source: paths.get(item.source) ?? item.source,
      seg: item.seg,
      off: item.off,
      digest: item.digest,
    });
    return { id, event: fields.type, data: { v: 1, id, eid, ...fields } as EventEnvelope };
  };

  return {
    vector: () => vector,
    encode: encodeVector,
    /** The frame a line sends with `id`, or `undefined` when it sends none. */
    frameAt(
      item: ResumeItem & { kind: "line" },
      access: RequestAccess,
      id: string,
    ): StreamFrame | undefined {
      const fields = byName.get(item.source)?.eventOf(item.record, access);
      return fields === undefined ? undefined : frameOf(fields, id, item);
    },
    read(
      access: RequestAccess,
      holdAt?: (item: ResumeItem & { kind: "line" }) => boolean,
    ): VectorRead {
      const answer = resume(map as ResumeSources, given, STREAM_CAPS);
      const frames: StreamFrame[] = [];
      const yielded = new Map<CursorSource, number>();
      const at = new Date().toISOString();
      const held = new Set<CursorSource>();
      let heldAt: (ResumeItem & { kind: "line" }) | undefined;
      let reset = false;
      for (const item of answer.items) {
        if (held.has(item.source)) continue;
        if (item.kind === "line" && holdAt?.(item) === true) {
          held.add(item.source);
          heldAt ??= item;
          continue;
        }
        const before = vector;
        vector = advanceVector(vector, item);
        const moved = JSON.stringify(before[item.source]) !== JSON.stringify(vector[item.source]);
        // A gap that does not move the vector is not progress: it never counts as read.
        if (item.kind !== "gap" || moved) {
          yielded.set(item.source, (yielded.get(item.source) ?? 0) + 1);
        }
        if (item.kind === "line") {
          const fields = byName.get(item.source)?.eventOf(item.record, access);
          if (fields === undefined) continue;
          const id = encodeVector(vector) ?? encodeVector(answer.next);
          if (id !== undefined) frames.push(frameOf(fields, id, item));
        } else if (item.kind === "gap") {
          const key = `${item.source}:${item.after.seg}:${item.after.off}:${item.reason}`;
          if (!moved && stuck.has(key)) continue;
          const id = encodeVector(vector) ?? encodeVector(answer.next);
          if (id === undefined) continue;
          stuck.add(key);
          frames.push(
            streamEnvelope("stream.gap", id, at, { reason: item.reason, source: item.source }),
          );
        } else {
          const id = encodeVector(vector) ?? encodeVector(answer.next);
          if (id === undefined) continue;
          reset = true;
          const earliest =
            item.earliest === undefined
              ? undefined
              : encodeVector({ [item.source]: [item.earliest] } as CursorSources);
          frames.push(
            streamEnvelope("stream.reset", id, at, {
              reason: "diverged",
              source: item.source,
              ...(earliest !== undefined ? { earliest } : {}),
            }),
          );
        }
      }
      if (held.size === 0) {
        vector = answer.next;
      } else {
        // A held source stays where its hold began; the others are where the read ended.
        const out: Partial<Record<CursorSource, CursorSources[CursorSource]>> = {};
        for (const name of Object.keys({ ...answer.next, ...vector }) as CursorSource[]) {
          const position = held.has(name) ? vector[name] : answer.next[name];
          if (position !== undefined) out[name] = position;
        }
        vector = out as CursorSources;
      }
      given = vector;
      const more = [...yielded.values()].some((count) => count >= STREAM_CAPS.maxLines);
      return {
        frames,
        vector,
        more,
        yielded,
        reset,
        ...(heldAt !== undefined ? { heldAt } : {}),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// The run stream
// ---------------------------------------------------------------------------

/** `.crewhaus/run/logs/<execution>.events.jsonl`, one file, never rolled. */
function traceSource(dir: string, execution: string): RecordSource {
  return {
    root: dir,
    records: { file: join(".crewhaus", "run", "logs", `${execution}.events.jsonl`) },
  };
}

/**
 * `<session>.events.jsonl` in the harness's own sessions folder (`reachableSessionRoot`),
 * contained to that folder; undefined when the folder is unreachable, so nothing is opened.
 */
function sessionSource(dir: string, session: string): RecordSource | undefined {
  const reach = reachableSessionRoot(dir);
  if (!reach.reachable) return undefined;
  return { root: reach.root, records: { file: `${session}.events.jsonl` } };
}

/** The newest execution a run's rows (newest first) name. */
function newestExecution(rows: readonly LedgerRecord[]): string | undefined {
  for (const row of rows) {
    const execution = row["execution"];
    if (typeof execution === "string" && EXECUTION_RUN_ID_RE.test(execution)) return execution;
  }
  return undefined;
}

function newestSession(rows: readonly LedgerRecord[]): string | undefined {
  for (const row of rows) {
    const session = row["session"];
    if (typeof session === "string" && SESSION_ID_RE.test(session)) return session;
  }
  return undefined;
}

/**
 * The execution and session a run's rows named up to a cursor's rows position: the files
 * the cursor's trace and session positions were read from. A cursor with no rows position
 * named none.
 */
function followedFiles(
  dir: string,
  runId: string,
  sources: CursorSources,
): { readonly execution?: string; readonly session?: string } {
  const at = sources.rows?.[sources.rows.length - 1];
  if (at === undefined) return {};
  let rows: LedgerRecord[] = [];
  try {
    rows = readPage(runsLedger(dir), { limit: RUN_LOOKUP_LINES, before: at })
      .items.map((item) => item.record)
      .filter((record) => record["id"] === runId);
  } catch {
    rows = [];
  }
  const execution = newestExecution(rows);
  const session = execution === undefined ? newestSession(rows) : undefined;
  return {
    ...(execution !== undefined ? { execution } : {}),
    ...(session !== undefined ? { session } : {}),
  };
}

function runUnknown(): V1Error {
  return new V1Error({
    status: 404,
    code: "not_found",
    reason: "run_unknown",
    message: "This Home has no run by that id.",
    remedy: "Name its harness with `?harness=`, or run `crewhaus runs list --harness <h>`.",
  });
}

function planOf(
  ctx: V1Context,
  start: string,
  read: (access: RequestAccess) => StreamBatch,
): StreamPlan {
  const { signal, dispose, check } = signalOf(ctx);
  return { start, read, signal, dispose, ...(check !== undefined ? { recheck: check } : {}) };
}

/** The executions a run's rows (newest first) name, oldest first, each once. */
function executionsInOrder(rows: readonly LedgerRecord[]): string[] {
  const out: string[] = [];
  for (const row of [...rows].reverse()) {
    const execution = row["execution"];
    if (typeof execution !== "string" || !EXECUTION_RUN_ID_RE.test(execution)) continue;
    if (!out.includes(execution)) out.push(execution);
  }
  return out;
}

/**
 * Whether the execution's supervisor row says another process holds its trace capture:
 * the newest row that says either way, `held-elsewhere`.
 */
function captureHeldElsewhere(dir: string, execution: string): boolean {
  for (const row of executionRowsIn(dir, execution)) {
    const capture = row["traceCapture"];
    if (capture === "held-elsewhere") return true;
    if (capture === "captured") return false;
  }
  return false;
}

/** A run's newest row with a state: a stateless mark row moves no run. */
function newestStateful(rows: readonly LedgerRecord[]): LedgerRecord | undefined {
  return rows.find((row) => typeof row["state"] === "string");
}

/** A frame's fields with the run's own marks raised into their sensitivity. */
function raised(
  fields: EnvelopeFields | undefined,
  by: EventSensitivity,
): EnvelopeFields | undefined {
  if (fields === undefined) return undefined;
  const sensitivity = moreSensitive(fields.sensitivity, by);
  return sensitivity === fields.sensitivity ? fields : { ...fields, sensitivity };
}

/** The opening frame of a view that reads a class past: said once, with no count. */
function hiddenOpening(view: RunStreamViewDecl, start: string): StreamFrame | undefined {
  if (view.hides.length === 0) return undefined;
  return streamEnvelope("stream.gap", start, new Date().toISOString(), {
    reason: "withheld",
    hidden: [...view.hides],
  });
}

/**
 * A canonical run's stream: its rows, and its trace through the view it was opened with.
 *
 * The trace read is one execution's. A fresh stream reads the newest one its rows name;
 * a resumed one reads the execution its cursor's trace was read from, when the rows still
 * name it, so nothing that file holds past the cursor is skipped. When a row names a later
 * execution, that row is held back while the current trace is read to its end; then the
 * row is sent and the stream pauses, and the reconnect reads the later execution's trace.
 */
async function canonicalRunStream(
  ctx: V1Context,
  runId: string,
): Promise<StreamPlan & { scrubDir: string }> {
  const found = findRun(ctx.deps, runId, ctx.query["harness"]);
  if (found === undefined) throw runUnknown();
  const harness = found.entry.id;
  const view = viewOf(ctx, harness);
  const sealer = await sealerOf(ctx, runStreamAad(harness, runId));
  const resumed0 = resumeSealed(ctx, sealer);
  const encodeVector = sealedOf(sealer);
  const order = executionsInOrder(found.rows);
  const newest = newestExecution(found.rows);
  const followed = resumed0 !== undefined ? followedFiles(found.dir, runId, resumed0) : {};
  // The execution this connection reads: on a resume, the one its cursor was reading.
  const execution =
    followed.execution !== undefined && order.includes(followed.execution)
      ? followed.execution
      : newest;
  const session = execution === undefined ? newestSession(found.rows) : undefined;
  const noTrace = execution === undefined && session === undefined;
  // The run's mark, sticky: every class found for it, by its rows, by its lineage, and by a
  // mark that lands on another run of the lineage while the stream is open.
  let marked: EventSensitivity = runSensitivityOf(found.rows);
  // Whether the runs read model vouched for the run when it was last asked. While it does
  // not, a frame is `people`, and the model is asked again at the next batch: it may only
  // have been behind.
  let vouched = false;
  let markedAt: number | undefined;
  let askedInBatch = false;
  let marks: PeopleMarks | undefined;
  // What keeps the touched records for as long as the stream is open.
  const holder = {};
  const look = (): void => {
    const now = ctx.deps.now();
    const recent =
      markedAt !== undefined && now >= markedAt && now - markedAt < LIVE_MARKS_REFRESH_MS;
    if (vouched ? recent : askedInBatch) return;
    markedAt = now;
    askedInBatch = true;
    marks = peopleMarksOf(ctx.deps, undefined, harness, found.dir, holder);
    vouched = marks.vouched(runId);
    if (vouched) marked = moreSensitive(marked, marks.mark(runId));
  };
  // Whether what the run wrote is kept, by the conversation it carried on and by what started
  // that, asked with no access: a frame kept this way is released to no one. Sticky once it
  // used private profile notes, as a mark is; a mark of another run may be one the model has
  // not caught up with. Asked for its trace only: a row holds a state and a failure class, and
  // goes by the run's own mark alone.
  let touched = false;
  const traceTouched = (): boolean => {
    if (touched) return true;
    look();
    const why = marks?.ranFor(runId, new Map());
    touched = why === "touched";
    return why !== undefined;
  };
  // Asked for a frame that may be sent, so a stream with nothing to say reads no model.
  const sent = (fields: EnvelopeFields | undefined, access: RequestAccess) => {
    if (fields !== undefined && marked !== "people") look();
    const out = raised(fields, vouched ? marked : "people");
    if (out === undefined || hiddenBy(view, out.sensitivity, access, harness)) return undefined;
    return out;
  };
  const traceOf = (record: Readonly<Record<string, unknown>>, access: RequestAccess) => {
    const owner = record["runId"];
    if (typeof owner === "string" && owner !== runId) return undefined;
    const fields = traceLineEvent(record, harness, runId);
    if (fields === undefined) return undefined;
    if (!traceTouched() && marks?.lineTouched(record) === undefined) return sent(fields, access);
    // A people frame is released by its `ref` alone. This one must never be given a `ref`:
    // such a conversation is released to no one.
    return sent(raised(fields, "people"), access);
  };
  let unreachableSession = false;
  // Another process holds the execution's trace capture: said once, before any trace frame.
  let captureHeld = execution !== undefined && captureHeldElsewhere(found.dir, execution);
  const sources: LineSource[] = [
    {
      name: "rows",
      source: runsLedger(found.dir),
      eventOf: (record, access) => {
        if (record["id"] !== runId) return undefined;
        marked = moreSensitive(marked, runSensitivityOf([record]));
        return sent(runRowEvent(record, harness, noTrace ? { trace: false } : {}), access);
      },
    },
  ];
  if (execution !== undefined) {
    sources.push({ name: "trace", source: traceSource(found.dir, execution), eventOf: traceOf });
  } else if (session !== undefined) {
    const source = sessionSource(found.dir, session);
    if (source !== undefined) sources.push({ name: "session", source, eventOf: traceOf });
    // An unreachable sessions folder is never opened; a fresh stream says so once.
    else if (resumed0 === undefined) unreachableSession = true;
  }
  // A trace or session position read from another file than the one opened now is not
  // applied to this one: this one is read from its start, and the stream says first that
  // what the other file held past the cursor is not sent.
  let resumed: CursorSources | undefined;
  const missed: CursorSource[] = [];
  if (resumed0 !== undefined) {
    const foreign = (name: string): boolean =>
      (name === "trace" && followed.execution !== execution) ||
      (name === "session" && followed.session !== session);
    for (const name of ["trace", "session"] as const) {
      if (resumed0[name] !== undefined && foreign(name)) missed.push(name);
    }
    resumed = Object.fromEntries(
      Object.entries(resumed0).filter(([name]) => !foreign(name)),
    ) as CursorSources;
  }
  const reader = vectorReader(sources, resumed, {
    encode: encodeVector,
    scope: harness,
    scopeRoot: found.dir,
  });
  const start = encodeVector(reader.vector()) ?? sealer.seal(OPENING);
  let opening = hiddenOpening(view, start);
  // A row naming an execution later than the one read is a move to it.
  const at = order.indexOf(execution ?? "");
  const later = (named: string): boolean => {
    if (named === execution) return false;
    const index = order.indexOf(named);
    return index === -1 || (execution !== undefined && index > at);
  };
  // What the run's rows already record: a run that has ended ends its stream once its
  // trace is read, whichever frame the stream resumed from.
  let ended = TERMINAL_RUN_STATES.has(String(newestStateful(found.rows)?.["state"]));
  const plan = planOf(ctx, start, (access) => {
    askedInBatch = false;
    const batch = reader.read(access, (item) => {
      if (item.source !== "rows" || item.record["id"] !== runId) return false;
      const named = item.record["execution"];
      // Held back until the current trace is read: the reconnect reads the later one.
      if (typeof named === "string" && EXECUTION_RUN_ID_RE.test(named) && later(named)) {
        return true;
      }
      const state = item.record["state"];
      if (typeof state === "string" && TERMINAL_RUN_STATES.has(state)) ended = true;
      return false;
    });
    const frames = batch.frames;
    if (captureHeld) {
      captureHeld = false;
      frames.unshift(
        streamEnvelope("stream.gap", start, new Date().toISOString(), {
          reason: "unreadable",
          source: "trace",
          cause: "capture-held",
        }),
      );
    }
    if (unreachableSession) {
      unreachableSession = false;
      frames.unshift(
        streamEnvelope("stream.gap", start, new Date().toISOString(), {
          reason: "unreadable",
          source: "session",
        }),
      );
    }
    if (missed.length > 0) {
      const opened = start;
      for (const source of missed.splice(0)) {
        frames.unshift(
          streamEnvelope("stream.gap", opened, new Date().toISOString(), {
            reason: "evicted",
            source,
          }),
        );
      }
    }
    if (opening !== undefined) {
      frames.unshift(opening);
      opening = undefined;
    }
    const traced = (batch.yielded.get("trace") ?? 0) + (batch.yielded.get("session") ?? 0);
    const moving = batch.heldAt;
    if (moving !== undefined) {
      // The current trace still has lines: read on before moving.
      if (traced > 0) {
        return { frames, next: encodeVector(batch.vector) ?? start, more: true };
      }
      // Read to its end: send the held row, and pause with only the rows' place, so the
      // reconnect reads the later execution's trace from its start.
      const { trace: _trace, session: _session, ...rows } = batch.vector;
      const past = advanceVector(rows, moving);
      const id = encodeVector(past) ?? start;
      const frame = reader.frameAt(moving, access, id);
      if (frame !== undefined) frames.push(frame);
      return { frames, next: id, pause: "execution" as const };
    }
    return {
      frames,
      next: encodeVector(batch.vector) ?? start,
      more: batch.more,
      ...(ended && traced === 0 && !batch.more && !batch.reset ? { done: true } : {}),
    };
  });
  return { ...plan, scrubDir: found.dir };
}

/** A supervisor execution's stream: its own ledger lines, then its trace, through a view. */
async function executionStream(
  ctx: V1Context,
  execution: string,
): Promise<StreamPlan & { scrubDir: string }> {
  const found = findExecution(ctx.deps, execution, ctx.query["harness"]);
  if (found === undefined) throw runUnknown();
  const harness = found.entry.id;
  const view = viewOf(ctx, harness);
  const sealer = await sealerOf(ctx, runStreamAad(harness, execution));
  const cursor = resumeSealed(ctx, sealer);
  const encodeVector = sealedOf(sealer);
  // The runs' marks, read once per batch. The execution's own lines carry the most
  // sensitive mark of every canonical run naming it; a trace line carries its own run's
  // mark when it is that run's, as on that run's stream, and the execution's otherwise.
  // A mark that cannot be read is `people`, and so is a trace line of a conversation that
  // used private profile notes: it must never be given a `ref`, by which one is released.
  let marks: ReturnType<typeof executionMarksOf> | undefined;
  // What keeps the touched records for as long as the stream is open.
  const holder = {};
  const marksNow = () => {
    marks ??= executionMarksOf(ctx.deps, harness, found.dir, execution, holder);
    return marks;
  };
  const sent = (
    fields: EnvelopeFields | undefined,
    by: EventSensitivity,
    access: RequestAccess,
  ) => {
    const out = raised(fields, by);
    return out === undefined || hiddenBy(view, out.sensitivity, access, harness) ? undefined : out;
  };
  const sources: LineSource[] = [
    {
      name: "rows",
      source: supervisorLedgerOf(found.dir),
      eventOf: (record, access) =>
        record["runId"] === execution
          ? sent(executionLineEvent(record, harness), marksNow().own, access)
          : undefined,
    },
    {
      name: "trace",
      source: traceSource(found.dir, execution),
      eventOf: (record, access) =>
        sent(traceLineEvent(record, harness, execution), marksNow().trace(record), access),
    },
  ];
  const reader = vectorReader(sources, cursor, {
    encode: encodeVector,
    scope: harness,
    scopeRoot: found.dir,
  });
  const start = encodeVector(reader.vector()) ?? sealer.seal(OPENING);
  let opening = hiddenOpening(view, start);
  // Retention removed what this execution wrote: said once, before its rows.
  let evicted = cursor === undefined && found.pruned;
  // What the ledger already records: an execution that has ended (or whose every line
  // retention removed) ends its stream once its trace is read, wherever it resumed.
  let ended = found.rows.some(executionLineEnds) || (found.pruned && found.rows.length === 0);
  const plan = planOf(ctx, start, (access) => {
    marks = undefined;
    const batch = reader.read(access, (item) => {
      if (item.source === "rows" && item.record["runId"] === execution) {
        if (executionLineEnds(item.record)) ended = true;
      }
      return false;
    });
    const frames = batch.frames;
    if (evicted) {
      evicted = false;
      frames.unshift(
        streamEnvelope("stream.gap", start, new Date().toISOString(), { reason: "evicted" }),
      );
    }
    if (opening !== undefined) {
      frames.unshift(opening);
      opening = undefined;
    }
    const traced = batch.yielded.get("trace") ?? 0;
    return {
      frames,
      next: encodeVector(batch.vector) ?? start,
      more: batch.more,
      ...(ended && traced === 0 && !batch.more && !batch.reset ? { done: true } : {}),
    };
  });
  return { ...plan, scrubDir: found.dir };
}

const runEvents: V1Handler = async (ctx) => {
  const runId = String(ctx.params["run"]);
  const plan = EXECUTION_RUN_ID_RE.test(runId)
    ? await executionStream(ctx, runId)
    : await canonicalRunStream(ctx, runId);
  const { scrubDir, ...stream } = plan;
  return { status: 200, stream, scrubDir };
};

// ---------------------------------------------------------------------------
// The harness stream
// ---------------------------------------------------------------------------

const harnessEvents: V1Handler = async (ctx) => {
  const entry = harnessOf(ctx);
  const dir = liveDirOf(entry);
  if (dir === undefined) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: "harness_missing",
      message: "This harness's folder is missing.",
      remedy: "Run `crewhaus harness list` to see where Home last saw it.",
    });
  }
  const sealer = await sealerOf(ctx, harnessStreamAad(entry.id));
  const cursor = resumeSealed(ctx, sealer);
  const encodeVector = sealedOf(sealer);
  // The runs' marks, read once per batch, the first time a frame about a run needs them;
  // a run the read model cannot vouch for reads as `people`.
  let marks: ((id: string) => EventSensitivity | undefined) | undefined;
  const markOf = (run: string): EventSensitivity => {
    marks ??= modelMarksOf(ctx.deps, entry.id, dir);
    return marks(run) ?? "people";
  };
  const sources: LineSource[] = ctx.streamSources.map((decl: StreamSourceDecl) => {
    const source = decl.source(dir);
    return {
      name: decl.name,
      source,
      eventOf: (record, access) => {
        const fields = decl.eventOf(record, entry.id, dir, source);
        const out = fields?.run !== undefined ? raised(fields, markOf(fields.run)) : fields;
        // A restricted frame reaches only a caller who may read the harness's content.
        if (out?.sensitivity === "restricted" && !access.canReadContent(entry.id)) {
          return undefined;
        }
        return out;
      },
    };
  });
  const map: Record<string, RecordSource> = {};
  for (const s of sources) map[s.name] = s.source;
  // From now, unless the client says where it was.
  const opening = cursor ?? snapshotAt(map as ResumeSources);
  const reader = vectorReader(sources, opening, {
    encode: encodeVector,
    scope: entry.id,
    scopeRoot: dir,
  });
  const start = encodeVector(opening) ?? sealer.seal(OPENING);
  const plan = planOf(ctx, start, (access) => {
    marks = undefined;
    const batch = reader.read(access);
    return { frames: batch.frames, next: encodeVector(batch.vector) ?? start, more: batch.more };
  });
  return { status: 200, stream: plan, scrubDir: dir };
};

// ---------------------------------------------------------------------------
// The fleet stream
// ---------------------------------------------------------------------------

/** How many of the change log's lines a seek walks back before it starts at the oldest. */
const FLEET_SEEK_LINES = 50_000;

type FleetPosition = {
  /** Where to resume the log; `undefined` is its start. */
  readonly vector: CursorSources | undefined;
  /** Lines between the cursor and the oldest one retained were evicted. */
  readonly evicted: boolean;
};

/** Where the log continues past `seq` in `epoch`, read from its newest end. */
function seekFleet(hangarRoot: string, epoch: number, seq: number): FleetPosition {
  const ledger = fleetChangesLedger(hangarRoot);
  let before: ReturnType<typeof readPage>["next"];
  let newer: CursorSources | undefined;
  let oldest: number | undefined;
  let walked = 0;
  let first = true;
  for (;;) {
    const page = readPage(ledger, { limit: 512, ...(before !== undefined ? { before } : {}) });
    if (first) newer = page.snapshotAt.length > 0 ? { rows: page.snapshotAt } : undefined;
    first = false;
    for (const item of page.items) {
      walked += 1;
      const lineSeq = item.record["seq"];
      if (item.record["epoch"] !== epoch || typeof lineSeq !== "number") {
        return { vector: newer, evicted: oldest !== undefined && oldest > seq + 1 };
      }
      if (lineSeq <= seq) return { vector: newer, evicted: false };
      newer = { rows: [item.at] };
      oldest = lineSeq;
    }
    if (page.next === undefined || walked >= FLEET_SEEK_LINES) break;
    before = page.next;
  }
  return { vector: newer, evicted: oldest !== undefined && oldest > seq + 1 };
}

/** Whether a value is a count: a safe integer, zero or more. */
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The envelope's string fields a fleet line may carry beside its type and times. */
const FLEET_TEXT_FIELDS = [
  "run",
  "work",
  "attention",
  "decision",
  "command",
  "deployment",
  "parent",
  "actor",
] as const;

const SENSITIVITIES: ReadonlySet<string> = new Set(["internal", "restricted", "people"]);

/**
 * A fleet log line as an envelope's fields, or `undefined` when it is not one: its type is
 * a known event type that is not a stream's own, its harness is absent or a harness id, it
 * has a time, and only the envelope's own fields are kept, each of its type (a payload only
 * as a plain object). Its `eid` is kept only when it is an event id. Pure.
 *
 * First consumer: Home's stream, which reads past (and counts) every line it refuses.
 */
export function fleetEnvelopeOf(
  record: Readonly<Record<string, unknown>>,
): (EnvelopeFields & { readonly eid?: string }) | undefined {
  const type = record["type"];
  if (!isEventType(type) || type.startsWith("stream.") || type.startsWith("auth.")) {
    return undefined;
  }
  const harness = record["harness"];
  if (harness !== undefined && (typeof harness !== "string" || !HARNESS_ID_RE.test(harness))) {
    return undefined;
  }
  const at = typeof record["at"] === "string" ? timeOf(record["at"]) : undefined;
  if (at === undefined) return undefined;
  const ingested =
    typeof record["ingestedAt"] === "string" ? timeOf(record["ingestedAt"]) : undefined;
  const out: Record<string, unknown> = { type, at, ingestedAt: ingested ?? at };
  if (harness !== undefined) out["harness"] = harness;
  for (const field of FLEET_TEXT_FIELDS) {
    const value = record[field];
    if (typeof value === "string" && value !== "") out[field] = value;
  }
  const revision = record["revision"];
  if (
    isPlainObject(revision) &&
    typeof revision["object"] === "string" &&
    isCount(revision["rev"])
  ) {
    out["revision"] = { object: revision["object"], rev: revision["rev"] };
  }
  const sensitivity = record["sensitivity"];
  out["sensitivity"] =
    typeof sensitivity === "string" && SENSITIVITIES.has(sensitivity)
      ? moreSensitive(sensitivity as EventSensitivity, EVENT_TAXONOMY[type].sensitivity)
      : EVENT_TAXONOMY[type].sensitivity;
  if (isPlainObject(record["payload"])) out["payload"] = record["payload"];
  const ref = record["payloadRef"];
  if (
    isPlainObject(ref) &&
    typeof ref["href"] === "string" &&
    isCount(ref["bytes"]) &&
    typeof ref["truncated"] === "boolean"
  ) {
    out["payloadRef"] = { href: ref["href"], bytes: ref["bytes"], truncated: ref["truncated"] };
  }
  const eid = record["eid"];
  if (typeof eid === "string" && EVENT_ID_RE.test(eid)) out["eid"] = eid;
  return out as EnvelopeFields & { readonly eid?: string };
}

/**
 * A payload's `stillLoadedBy` (the harnesses that load a plugin beyond what Home serves
 * it), folded to the harnesses this caller may read now. Any other payload is as it is.
 */
function payloadFor(
  payload: Readonly<Record<string, unknown>> | undefined,
  access: RequestAccess,
): Readonly<Record<string, unknown>> | undefined {
  if (payload === undefined || !Array.isArray(payload["stillLoadedBy"])) return payload;
  const visible = (payload["stillLoadedBy"] as unknown[]).filter(
    (row) =>
      isPlainObject(row) &&
      typeof row["id"] === "string" &&
      HARNESS_ID_RE.test(row["id"]) &&
      access.canRead(row["id"]),
  );
  return { ...payload, stillLoadedBy: visible };
}

/** Lines Home's stream read past because they were not envelopes; for a test to count. */
let skipped = 0;

/** Test seam: how many fleet log lines the streams have read past, since the last call. */
export function _takeFleetSkipsForTest(): number {
  const out = skipped;
  skipped = 0;
  return out;
}

const fleetEvents: V1Handler = async (ctx) => {
  const cursor = resumeCursor(ctx, "fleet");
  const hangarRoot = ctx.deps.hangarRoot;
  const ledger = fleetChangesLedger(hangarRoot);
  const fleetSource = sourcePathOf(ledger, hangarRoot);
  const fleetCursor = (epoch: number, seq: number): string =>
    encodeCursor({ v: 1, kind: "fleet", epoch, seq });
  // Where the stream stands: the epoch and the last seq delivered (or skipped), and where
  // the log is resumed from. Epoch 0 is "no log yet".
  let epoch = 0;
  let seq = 0;
  let vector: CursorSources | undefined;
  let opened = false;
  let pending: StreamFrame[] = [];
  const at = (): string => new Date().toISOString();

  const openAt = (fleetEpoch: number, fleetSeq: number, want: Cursor | undefined): void => {
    opened = true;
    epoch = fleetEpoch;
    if (want === undefined || want.kind !== "fleet") {
      // No cursor: from now.
      seq = fleetSeq;
      vector = seekFleet(hangarRoot, epoch, seq).vector;
      return;
    }
    if (want.epoch !== fleetEpoch || want.seq > fleetSeq) {
      seq = 0;
      vector = seekFleet(hangarRoot, epoch, 0).vector;
      pending.push(
        streamEnvelope("stream.reset", fleetCursor(epoch, 0), at(), {
          reason: want.epoch !== fleetEpoch ? "epoch" : "diverged",
        }),
      );
      return;
    }
    seq = want.seq;
    const found = seekFleet(hangarRoot, epoch, seq);
    vector = found.vector;
    if (found.evicted) {
      pending.push(
        streamEnvelope("stream.gap", fleetCursor(epoch, seq), at(), { reason: "evicted" }),
      );
    }
  };

  const first = readFleetState(hangarRoot);
  if (first.state === "present") openAt(first.fleet.epoch, first.fleet.seq, cursor);
  const start =
    cursor?.kind === "fleet" && !opened ? encodeCursor(cursor) : fleetCursor(epoch, seq);

  const plan = planOf(ctx, start, (access) => {
    const state = readFleetState(hangarRoot);
    if (state.state !== "present") {
      return { frames: [], next: fleetCursor(epoch, seq) };
    }
    if (!opened) {
      openAt(
        state.fleet.epoch,
        state.fleet.seq,
        cursor ?? { v: 1, kind: "fleet", epoch: 0, seq: 0 },
      );
      // A log that appeared after a stream with no cursor opened: from its start, quietly.
      if (cursor === undefined) pending = pending.filter((f) => f.event !== "stream.reset");
    } else if (state.fleet.epoch !== epoch) {
      // The index was deleted and started again: from the start of the new log.
      epoch = state.fleet.epoch;
      seq = 0;
      vector = seekFleet(hangarRoot, epoch, 0).vector;
      pending.push(
        streamEnvelope("stream.reset", fleetCursor(epoch, 0), at(), { reason: "epoch" }),
      );
    }
    const frames: StreamFrame[] = pending;
    pending = [];
    const answer = resume({ rows: ledger }, vector, STREAM_CAPS);
    let lines = 0;
    // Each harness's run marks, read once per batch, the first time a frame about one of
    // its runs needs them: a mark written after a line was logged still holds it back.
    const harnessMarks = new Map<string, (id: string) => EventSensitivity | undefined>();
    const runMarkNow = (harness: string, run: string): EventSensitivity => {
      let marks = harnessMarks.get(harness);
      if (marks === undefined) {
        const entry = ctx.deps.registry.get(harness);
        const dir = entry === undefined ? undefined : liveDirOf(entry);
        marks = dir === undefined ? () => undefined : modelMarksOf(ctx.deps, harness, dir);
        harnessMarks.set(harness, marks);
      }
      return marks(run) ?? "people";
    };
    // The audiences this caller holds now, each asked once per batch.
    const audiences = new Map<string, boolean>();
    const holds = (permission: string): boolean => {
      let held = audiences.get(permission);
      if (held === undefined) {
        held = access.authorize(permission).allow;
        audiences.set(permission, held);
      }
      return held;
    };
    for (const item of answer.items) {
      if (item.kind === "reset") {
        seq = 0;
        frames.push(
          streamEnvelope("stream.reset", fleetCursor(epoch, 0), at(), { reason: "diverged" }),
        );
        continue;
      }
      lines += 1;
      if (item.kind === "gap") {
        frames.push(
          streamEnvelope("stream.gap", fleetCursor(epoch, seq), at(), { reason: item.reason }),
        );
        continue;
      }
      const { seq: lineSeq, epoch: lineEpoch } = item.record;
      if (lineEpoch !== epoch || typeof lineSeq !== "number" || lineSeq <= seq) continue;
      seq = lineSeq;
      const read = fleetEnvelopeOf(item.record);
      if (read === undefined) {
        skipped += 1;
        continue;
      }
      const harness = read.harness;
      // A frame about a run carries the run's marks as they stand now.
      const fields =
        harness !== undefined && read.run !== undefined && access.canRead(harness)
          ? { ...read, sensitivity: moreSensitive(read.sensitivity, runMarkNow(harness, read.run)) }
          : read;
      // A frame about a harness reaches only a caller who may read it now.
      if (harness !== undefined && !access.canRead(harness)) continue;
      // A family with an audience reaches only a caller who holds it now.
      const audience = audienceOf(fields.type);
      if (audience !== undefined && !holds(audience)) continue;
      // A restricted frame about a harness reaches only a caller who may read its content.
      if (
        fields.sensitivity === "restricted" &&
        (harness === undefined || !access.canReadContent(harness))
      ) {
        continue;
      }
      const id = fleetCursor(epoch, seq);
      const eid =
        fields.eid ??
        eventIdOf({
          scope: "home",
          source: fleetSource,
          seg: item.seg,
          off: item.off,
          digest: item.digest,
        });
      const payload = payloadFor(fields.payload, access);
      frames.push({
        id,
        event: fields.type,
        data: {
          ...fields,
          ...(payload !== undefined ? { payload } : {}),
          v: 1,
          id,
          eid,
        } as EventEnvelope,
      });
    }
    vector = answer.next;
    return { frames, next: fleetCursor(epoch, seq), more: lines >= STREAM_CAPS.maxLines };
  });
  return { status: 200, stream: plan };
};

export const EVENT_HANDLERS: Readonly<Record<string, V1Handler>> = {
  "runs.events": runEvents,
  "events.harness": harnessEvents,
  "events.fleet": fleetEvents,
};
