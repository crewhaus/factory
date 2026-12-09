/**
 * Home's read models (#507, #513): projections folded from a harness's control records
 * into `<hangarRoot>/cache/index/<hrn>/<name>.json`, and the fleet's change log beside
 * them. Everything here is rebuilt from records: delete `cache/index/` and the next pass
 * writes it again, the same apart from when it was written.
 *
 * - A projection names its sources (ledgers, read through `resume`) and a fold. A pass
 *   resumes from the cursor it saved; a reset or an eviction in a source rebuilds it from
 *   the start of what is retained. Nothing is written when nothing moved.
 * - Only the projector writes. A read takes the saved state and folds, in memory, the
 *   lines past its cursor, or folds from the start when there is no projection; no read
 *   builds or writes one.
 * - The fleet change log gets one line per change a pass observes in a harness's
 *   overview: an operator move, an activation, a run's state, a decision opened or
 *   decided, and contact turning fresh or stale. A first projection is a baseline and
 *   logs nothing.
 * - `nudge` moves a harness to the front of the next pass, in this process; another
 *   process leaves a marker (`writeNudgeMarker`) that the next pass takes.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  APPROVAL_ID_RE,
  CANONICAL_RUN_ID_RE,
  type CursorSources,
  DEPLOYMENT_ID_RE,
  EVENT_TAXONOMY,
  EXECUTION_RUN_ID_RE,
  type EventSensitivity,
  type EventType,
  HARNESS_ID_RE,
  MACHINES,
  RUN_START_FIELDS,
  canTransition,
  encodeCursor,
  isId,
  parseRef,
  runSensitivityOf,
} from "@crewhaus/control-contract";
import {
  type Heartbeat,
  type LedgerRecord,
  type OperatorRead,
  type RecordSource,
  type ResumeAnswer,
  type ResumeCaps,
  type ResumeItem,
  type ResumeSources,
  appendFleetChanges,
  createOperatorReader,
  decisionsLedger,
  deploymentsLedger,
  eventIdOf,
  homeProjectionRel,
  keepFleetSegments,
  positionsAtEnd,
  positionsAtEndChecked,
  projectionRel,
  readHeartbeat,
  readIndexRecord,
  resume,
  runsLedger,
  sourcePathOf,
  takeNudgeMarkers,
  writeIndexRecord,
  writeNudgeMarker,
} from "@crewhaus/control-records";
import { DECISION_LOG_DIR } from "@crewhaus/session-store";
import { APPROVAL_LOG_EVENTS, stateEventOf } from "./event-map";

/**
 * A harness's decision log as a read source, rooted at the harness itself: every path
 * under it, `.crewhaus/sessions` included, is realpath-contained in the harness, so a
 * read of it sees that harness's own decision log and no other's. For reads only; it
 * takes no lock and no claim.
 *
 * First consumers: {@link OVERVIEW_PROJECTION} and Home's harness event stream.
 */
export function harnessApprovalsSource(harnessDir: string): RecordSource {
  return {
    root: harnessDir,
    records: { dir: join(".crewhaus", "sessions", DECISION_LOG_DIR) },
  };
}

// ---------------------------------------------------------------------------
// The operator state (what a harness's operator record and its daemon's beat say)
// ---------------------------------------------------------------------------

export type OperatorState = "unreadable" | "disabled" | "paused" | "enabled" | "unknown";

/**
 * A harness's operator state, from its daemon's last beat and its operator record, in
 * this order:
 *
 * 1. the beat cannot be read (`"unreadable"`: a link, an oversize or torn file), or it says
 *    the daemon could not read its operator record: `unreadable`, whatever else the beat or
 *    the record says;
 * 2. the record cannot be read here: `unreadable`;
 * 3. the record is there: `disabled`, `paused`, or `enabled`, from its deployment and
 *    intake blocks;
 * 4. there is no record: what the beat says, or `enabled` with no beat (no record is the
 *    daemon's own default);
 * 5. nothing could be read at all (no harness directory): `unknown`.
 *
 * Pure.
 */
export function operatorStateOf(
  beat: Partial<Heartbeat> | "unreadable" | undefined,
  operator: OperatorRead | undefined,
): OperatorState {
  if (beat === "unreadable" || beat?.operatorUnreadable === true) return "unreadable";
  if (operator === undefined) return "unknown";
  if (operator.state === "unreadable") return "unreadable";
  if (operator.state === "present") {
    if (operator.record.deployment?.disabled === true) return "disabled";
    if (operator.record.intake?.paused === true) return "paused";
    return "enabled";
  }
  if (beat === undefined) return "enabled";
  if (beat.disabled === true) return "disabled";
  if (beat.paused === true) return "paused";
  return "enabled";
}

// ---------------------------------------------------------------------------
// Projections
// ---------------------------------------------------------------------------

/**
 * One read model of one harness. `fold` is handed the pass's own copy of the state, so it
 * may update it in place and return it; it reads nothing but the item. Every map a state
 * holds by id is built without a prototype and read with `Object.hasOwn`, and an id that
 * fails its grammar is never a key. `refresh` adds what
 * no ledger holds (the operator record, the beat): it answers the same object when nothing
 * changed.
 */
export type Projection<S = unknown> = {
  readonly name: string;
  /** Served on the harness's overview rows under `areas.<area>`. */
  readonly overview?: true;
  empty(): S;
  /**
   * `eid` is the line's event id, given by the projector's pass (a read folding in memory
   * passes none): a fold that keeps it keeps it as it is.
   */
  fold(state: S, item: ResumeItem, eid?: string): S;
  sources(harnessDir: string): ResumeSources;
  refresh?(state: S, harnessDir: string, now: number): S;
  /**
   * What a harness's overview row shows of an `overview` projection's state (its counts,
   * say); the whole state when absent. Never written: it reads the state it is given.
   */
  served?(state: S, harnessDir: string, now: number): unknown;
};

/** At most this many run ids are kept by a model; past it the oldest-seen go first. */
export const RUN_MODEL_MAX = 20_000;

/** A run ledger's own fields, never part of a run as served. */
export const RUN_BOOKKEEPING: ReadonlySet<string> = new Set(["claim", "gen", "repaired"]);

/** A daemon's beat is fresh contact for this long: three of its 15-second beats. */
export const CONTACT_FRESH_MS = 45_000;

/** A run row as served: its newest row, the ledger's own fields left out. */
export function servedRunRow(record: LedgerRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(record)) {
    if (!RUN_BOOKKEEPING.has(name)) out[name] = value;
  }
  return out;
}

/** A map by id with no prototype: `constructor` or `__proto__` is never inherited. */
export function idMap<T>(from?: Readonly<Record<string, T>>): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  if (from !== undefined && typeof from === "object" && from !== null) {
    for (const key of Object.keys(from)) {
      Object.defineProperty(out, key, {
        value: from[key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

/** A value from an id map, only when the map holds it as its own. */
export function ownOf<T>(map: Readonly<Record<string, T>>, id: string): T | undefined {
  return Object.hasOwn(map, id) ? map[id] : undefined;
}

/** Whether `id` names a run a run ledger records: canonical, or a supervisor's execution. */
export function isRunLedgerId(id: unknown): id is string {
  return typeof id === "string" && (CANONICAL_RUN_ID_RE.test(id) || EXECUTION_RUN_ID_RE.test(id));
}

/** One run as the runs read model keeps it. */
export type RunEntry = {
  /** The newest row with a state, the ledger's own fields left out. */
  row: Record<string, unknown>;
  /** Each start field (`RUN_START_FIELDS`), from the newest stateful row that carries it. */
  start?: Record<string, unknown>;
  /** The most sensitive class any of the run's rows marks it with; absent: none. */
  marked?: "people" | "restricted";
  /**
   * The model may be missing one of this run's marks: its entry was made again for an id
   * pushed out past {@link RUN_MODEL_MAX} whose marks the model no longer remembers.
   */
  partial?: true;
  /** The supervisor executions this run's rows name, at most {@link RUN_EXECUTIONS_MAX}. */
  executions?: string[];
  /** This run's rows named more executions than {@link RUN_EXECUTIONS_MAX}. */
  executionsOver?: true;
};

/** One supervisor execution as the runs read model keeps it. */
export type ExecutionEntry = {
  /** The most sensitive mark of every canonical run whose rows name it; absent: none. */
  marked?: "people" | "restricted";
  /** The `people`-marked runs naming it, at most {@link EXECUTION_PEOPLE_MAX}. */
  people?: string[];
  /**
   * The model may not hold every run naming it, or every mark of those runs: what it says
   * of a class other than `people` is not vouched for.
   */
  partial?: true;
};

/** What the model remembers of a run it pushed out: its mark. */
export type GoneRun = {
  marked?: "people" | "restricted";
  /** The model could not vouch for the run's marks when it was pushed out. */
  lost?: true;
  /** The session its rows named. */
  session?: string;
};

/** What the model remembers of a run it pushed out: the executions its rows named. */
export type GoneExecutions = {
  executions: string[];
  /** Its rows named more than it kept. */
  over?: true;
};

export type RunsState = {
  /** Each run, by id, oldest-seen first. */
  runs: Record<string, RunEntry>;
  /**
   * Each supervisor execution a canonical run's rows name, oldest-seen first. A string
   * value is a saved model of an earlier shape, which says nothing of an execution's marks.
   */
  executions?: Record<string, ExecutionEntry | string>;
  /**
   * Runs pushed out past {@link RUN_MODEL_MAX} that carry a mark, or whose marks the model
   * could not vouch for, oldest first, at most {@link RUN_MODEL_MAX}. A run pushed out
   * unmarked has no mark to lose and is not kept; a mark row written for it later is.
   */
  goneMarks?: Record<string, GoneRun>;
  /** The greatest canonical run id {@link RunsState.goneMarks} let go of. */
  goneMarksMax?: string;
  /** {@link RunsState.goneMarks} let go of an id of another shape. */
  goneMarksOver?: true;
  /** A run in {@link RunsState.goneMarks} came from a mark row, so its session is not known. */
  goneMarksSessionless?: true;
  /**
   * For each canonical run pushed out whose rows named executions: those executions, oldest
   * first, at most {@link RUN_MODEL_MAX} runs.
   */
  goneExecutions?: Record<string, GoneExecutions>;
  /** The greatest run id {@link RunsState.goneExecutions} let go of. */
  goneExecutionsMax?: string;
  /**
   * Executions pushed out of {@link RunsState.executions} that carry a mark or that the
   * model could not vouch for, oldest first, at most {@link RUN_MODEL_MAX}.
   */
  executionsGone?: Record<string, ExecutionEntry>;
  /** {@link RunsState.executionsGone} let go of an execution. */
  executionsGoneOver?: true;
  /**
   * A run's mark rose when the model no longer knew every execution its rows named: some
   * execution's mark may be missing.
   */
  executionMarksLost?: true;
  /**
   * A saved model of an earlier shape that dropped runs past {@link RUN_MODEL_MAX}: it
   * vouches only for a `people` mark it holds. Never written by this fold.
   */
  truncated?: true;
};

/** At most this many executions are kept per run. */
export const RUN_EXECUTIONS_MAX = 16;

/** At most this many `people`-marked runs are kept per execution. */
export const EXECUTION_PEOPLE_MAX = 64;

/** A map entry set in place, as an own property, keeping its place when it is held. */
function setOwn<T>(map: Record<string, T>, id: string, value: T): void {
  Object.defineProperty(map, id, { value, enumerable: true, writable: true, configurable: true });
}

/** A map with no prototype: the one given when it is one, else a copy. */
function ownMap<T>(held: Record<string, T> | undefined): Record<string, T> {
  return held !== undefined && Object.getPrototypeOf(held) === null ? held : idMap(held ?? {});
}

/**
 * Keep `id` in a capped map: an id past {@link RUN_MODEL_MAX} pushes the oldest-seen one
 * out, and that one is answered.
 */
function capped<T>(
  map: Record<string, T>,
  id: string,
  value: T,
): { readonly id: string; readonly value: T } | undefined {
  let dropped: { id: string; value: T } | undefined;
  if (!Object.hasOwn(map, id)) {
    const keys = Object.keys(map);
    if (keys.length >= RUN_MODEL_MAX) {
      const oldest = keys[0] as string;
      dropped = { id: oldest, value: map[oldest] as T };
      delete map[oldest];
    }
  }
  setOwn(map, id, value);
  return dropped;
}

/** A mark's class, sticky: the more sensitive of what was kept and what the row marks. */
function stickyMark(
  kept: RunEntry["marked"],
  record: Readonly<Record<string, unknown>>,
): RunEntry["marked"] {
  const now = runSensitivityOf([record]);
  return moreMarked(kept, now === "internal" ? undefined : now);
}

/** The more sensitive of two kept marks. */
function moreMarked(a: RunEntry["marked"], b: RunEntry["marked"]): RunEntry["marked"] {
  if (a === "people" || b === "people") return "people";
  if (a === "restricted" || b === "restricted") return "restricted";
  return undefined;
}

/** The greater of two canonical run ids. */
function laterId(held: string | undefined, id: string): string {
  return held === undefined || id > held ? id : held;
}

/**
 * Whether {@link RunsState.goneMarks} may have let go of `id`'s mark. Canonical run ids sort
 * by the time they were minted, so every one it let go of sorts at or below
 * {@link RunsState.goneMarksMax}; an id of another shape is decided by one flag.
 */
function goneMarkLost(state: RunsState, id: string): boolean {
  if (CANONICAL_RUN_ID_RE.test(id)) {
    return state.goneMarksMax !== undefined && id <= state.goneMarksMax;
  }
  return state.goneMarksOver === true;
}

/** Remember a pushed-out run's mark. */
function rememberMark(state: RunsState, id: string, gone: GoneRun): void {
  const map = ownMap(state.goneMarks);
  state.goneMarks = map;
  const dropped = capped(map, id, gone);
  if (dropped === undefined) return;
  if (CANONICAL_RUN_ID_RE.test(dropped.id)) {
    state.goneMarksMax = laterId(state.goneMarksMax, dropped.id);
  } else state.goneMarksOver = true;
}

/** Remember the executions a pushed-out run named. */
function rememberExecutions(state: RunsState, id: string, gone: GoneExecutions): void {
  const map = ownMap(state.goneExecutions);
  state.goneExecutions = map;
  const dropped = capped(map, id, gone);
  if (dropped !== undefined) {
    state.goneExecutionsMax = laterId(state.goneExecutionsMax, dropped.id);
  }
}

/** A run pushed out of `runs`: what it marks, and what it named, is remembered. */
function letGoRun(state: RunsState, id: string, entry: RunEntry): void {
  if (entry.marked !== undefined || entry.partial === true) {
    const session = entry.start?.["session"];
    rememberMark(state, id, {
      ...(entry.marked !== undefined ? { marked: entry.marked } : {}),
      ...(entry.partial === true ? { lost: true as const } : {}),
      ...(typeof session === "string" ? { session } : {}),
    });
  }
  if ((entry.executions ?? []).length > 0 || entry.executionsOver === true) {
    rememberExecutions(state, id, {
      executions: entry.executions ?? [],
      ...(entry.executionsOver === true ? { over: true as const } : {}),
    });
  }
}

/** What the model remembers of a run it pushed out and now sees again, taken back. */
function takeBack(
  state: RunsState,
  id: string,
): Pick<RunEntry, "marked" | "partial" | "executions" | "executionsOver"> {
  let gone: GoneRun | undefined;
  if (state.goneMarks !== undefined) {
    state.goneMarks = ownMap(state.goneMarks);
    gone = ownOf(state.goneMarks, id);
    if (gone !== undefined) delete state.goneMarks[id];
  }
  const partial = gone !== undefined ? gone.lost === true : goneMarkLost(state, id);
  let named: GoneExecutions | undefined;
  if (state.goneExecutions !== undefined) {
    state.goneExecutions = ownMap(state.goneExecutions);
    named = ownOf(state.goneExecutions, id);
    if (named !== undefined) delete state.goneExecutions[id];
  }
  const over =
    named !== undefined
      ? named.over === true
      : CANONICAL_RUN_ID_RE.test(id) &&
        state.goneExecutionsMax !== undefined &&
        id <= state.goneExecutionsMax;
  return {
    ...(gone?.marked !== undefined ? { marked: gone.marked } : {}),
    ...(partial ? { partial: true as const } : {}),
    ...(named !== undefined && named.executions.length > 0
      ? { executions: [...named.executions] }
      : {}),
    ...(over ? { executionsOver: true as const } : {}),
  };
}

/**
 * A mark row for a run the model does not hold: its mark is remembered, and every
 * execution the run named carries it.
 */
function markGone(state: RunsState, id: string, record: Readonly<Record<string, unknown>>): void {
  const marked = stickyMark(undefined, record);
  if (marked === undefined) return;
  const prior = state.goneMarks === undefined ? undefined : ownOf(state.goneMarks, id);
  const next = moreMarked(prior?.marked, marked);
  if (prior !== undefined && next === prior.marked) return;
  const lost = prior !== undefined ? prior.lost === true : goneMarkLost(state, id);
  if (prior === undefined) state.goneMarksSessionless = true;
  rememberMark(state, id, {
    ...prior,
    ...(next !== undefined ? { marked: next } : {}),
    ...(lost ? { lost: true as const } : {}),
  });
  if (!CANONICAL_RUN_ID_RE.test(id)) return;
  const named = state.goneExecutions === undefined ? undefined : ownOf(state.goneExecutions, id);
  if (named === undefined) {
    if (state.goneExecutionsMax !== undefined && id <= state.goneExecutionsMax) {
      state.executionMarksLost = true;
    }
    return;
  }
  for (const each of named.executions) raiseExecution(state, each, id, next, false);
  if (named.over === true) state.executionMarksLost = true;
}

/** The executions map, as a map with no prototype. */
function executionsOf(state: RunsState): Record<string, ExecutionEntry | string> {
  state.executions = ownMap(state.executions);
  return state.executions;
}

/** An execution pushed out of `executions`: one with a mark, or unvouched, is remembered. */
function letGoExecution(state: RunsState, id: string, held: ExecutionEntry | string): void {
  const entry: ExecutionEntry = typeof held === "string" ? { partial: true } : held;
  if (entry.marked === undefined && entry.partial !== true) return;
  const map = ownMap(state.executionsGone);
  state.executionsGone = map;
  if (capped(map, id, entry) !== undefined) state.executionsGoneOver = true;
}

/** An execution's entry raised by one canonical run's mark; created when not held. */
function raiseExecution(
  state: RunsState,
  execution: string,
  run: string,
  marked: RunEntry["marked"],
  partialRun: boolean,
): void {
  const map = executionsOf(state);
  const held = ownOf(map, execution);
  let kept: ExecutionEntry;
  if (held === undefined) {
    let gone: ExecutionEntry | undefined;
    if (state.executionsGone !== undefined) {
      state.executionsGone = ownMap(state.executionsGone);
      gone = ownOf(state.executionsGone, execution);
      if (gone !== undefined) delete state.executionsGone[execution];
    }
    kept = gone ?? (state.executionsGoneOver === true ? { partial: true } : {});
  } else kept = typeof held === "string" ? { partial: true } : held;
  const raised = moreMarked(kept.marked, marked);
  let people = kept.people;
  let partial = kept.partial === true || partialRun;
  if (marked === "people" && !(people ?? []).includes(run)) {
    if ((people ?? []).length >= EXECUTION_PEOPLE_MAX) partial = true;
    else people = [...(people ?? []), run];
  }
  const next: ExecutionEntry = {
    ...(raised !== undefined ? { marked: raised } : {}),
    ...(people !== undefined ? { people } : {}),
    ...(partial ? { partial: true as const } : {}),
  };
  if (held !== undefined) {
    setOwn(map, execution, next);
    return;
  }
  const dropped = capped(map, execution, next);
  if (dropped !== undefined) letGoExecution(state, dropped.id, dropped.value);
}

/**
 * `runs`: per run, its newest stateful row (as `runs.get` serves it), the fields its start
 * set, and the sensitivity its rows mark it with; per supervisor execution, the most
 * sensitive mark of every canonical run naming it. A stateless mark row moves no run. A
 * retry's link (`attemptOf`), written on its queued row only, is carried onto every later
 * row of that run.
 *
 * Past {@link RUN_MODEL_MAX} runs the oldest-seen one is pushed out. The model remembers
 * the mark of each run it pushed out that carries one, every mark row written for a run it
 * does not hold, and the executions each pushed-out run named, so a run seen again, and an
 * execution a later mark raises, keep their marks. Each memory holds
 * {@link RUN_MODEL_MAX} ids; what one lets go of is unvouched from then on. The run ledger
 * keeps every segment, so pushing an entry out is the only way the model loses a run's rows.
 */
export const RUNS_PROJECTION: Projection<RunsState> = {
  name: "runs",
  empty: () => ({ runs: idMap(), executions: idMap() }),
  sources: (dir) => ({ runs: runsLedger(dir) }),
  fold(state, item) {
    if (item.kind !== "line") return state;
    const id = item.record["id"];
    if (!isRunLedgerId(id)) return state;
    if (!(Object.getPrototypeOf(state.runs) === null)) state.runs = idMap(state.runs);
    const named = item.record["execution"];
    const execution =
      CANONICAL_RUN_ID_RE.test(id) && typeof named === "string" && EXECUTION_RUN_ID_RE.test(named)
        ? named
        : undefined;
    const kept = ownOf(state.runs, id);
    let entry: RunEntry;
    let before: RunEntry["marked"];
    if (typeof item.record["state"] !== "string") {
      // A mark row: it changes the run's sensitivity, never its row.
      if (kept === undefined) {
        markGone(state, id, item.record);
        return state;
      }
      before = kept.marked;
      entry = kept;
      const marked = stickyMark(kept.marked, item.record);
      if (marked !== kept.marked) {
        entry = { ...kept, ...(marked !== undefined ? { marked } : {}) };
        setOwn(state.runs, id, entry);
      }
    } else {
      const back = kept === undefined ? takeBack(state, id) : kept;
      before = back.marked;
      const marked = stickyMark(back.marked, item.record);
      const start: Record<string, unknown> = { ...(kept?.start ?? {}) };
      for (const field of RUN_START_FIELDS) {
        if (item.record[field] !== undefined) start[field] = item.record[field];
      }
      const row = servedRunRow(item.record);
      const link = kept?.row["attemptOf"];
      if (typeof link === "string" && row["attemptOf"] === undefined) row["attemptOf"] = link;
      entry = {
        row,
        ...(Object.keys(start).length > 0 ? { start } : {}),
        ...(marked !== undefined ? { marked } : {}),
        ...(back.partial === true ? { partial: true as const } : {}),
        ...(back.executions !== undefined ? { executions: back.executions } : {}),
        ...(back.executionsOver === true ? { executionsOver: true as const } : {}),
      };
      if (kept !== undefined) setOwn(state.runs, id, entry);
      else {
        const dropped = capped(state.runs, id, entry);
        if (dropped !== undefined) letGoRun(state, dropped.id, dropped.value);
      }
    }
    // A mark that rose on a run whose executions are not all known may be missing from one.
    if (entry.marked !== before && entry.executionsOver === true) state.executionMarksLost = true;
    if (execution !== undefined && !(entry.executions ?? []).includes(execution)) {
      if ((entry.executions ?? []).length >= RUN_EXECUTIONS_MAX) {
        if (entry.executionsOver !== true) {
          entry = { ...entry, executionsOver: true };
          setOwn(state.runs, id, entry);
        }
      } else {
        entry = { ...entry, executions: [...(entry.executions ?? []), execution] };
        setOwn(state.runs, id, entry);
      }
    }
    // Every execution the run names carries its mark as it is now.
    const raise = new Set(entry.executions ?? []);
    if (execution !== undefined) raise.add(execution);
    if (CANONICAL_RUN_ID_RE.test(id)) {
      for (const each of raise) {
        raiseExecution(state, each, id, entry.marked, entry.partial === true);
      }
    }
    return state;
  },
};

/** Whether a runs read model vouches for what it does not say is `people`. */
function modelVouches(read: ModelRead<RunsState>): boolean {
  // A saved model of an earlier shape that pushed runs out vouches for no unmarked run.
  return !read.stale && read.state.truncated !== true && read.state.runs !== undefined;
}

/** An execution's entry: held, or remembered after it was pushed out. */
function executionEntryOf(
  state: RunsState,
  execution: string,
): ExecutionEntry | string | undefined {
  const held = state.executions === undefined ? undefined : ownOf(state.executions, execution);
  if (held !== undefined) return held;
  return state.executionsGone === undefined ? undefined : ownOf(state.executionsGone, execution);
}

/**
 * What a runs read model can say of a run's sensitivity marks: the class its rows mark it
 * with, or `undefined` when the model cannot vouch for every one of its rows. A model that
 * stopped at its caps vouches only for a `people` mark it holds. Otherwise it vouches for
 * every run it holds, and for every run it pushed out past {@link RUN_MODEL_MAX} by the
 * mark it remembers; it cannot for a run whose mark it let go of (its memory is
 * {@link RUN_MODEL_MAX} marked runs). A run it never held has no row, and so no mark. A
 * supervisor execution reads as the most sensitive mark of every canonical run whose rows
 * name it, and `undefined` when one of those may have lost a mark. Callers treat
 * `undefined` as `people`: what cannot be read is never released.
 *
 * First consumers: hangar-server's run reads and its run, harness and Home streams.
 */
export function runMarksOf(
  read: ModelRead<RunsState> | undefined,
): (id: string) => EventSensitivity | undefined {
  if (read === undefined) return () => undefined;
  const state = read.state;
  const { runs, executions } = state;
  const vouches = modelVouches(read);
  const markOf = (id: string): EventSensitivity | undefined => {
    const kept = runs === undefined ? undefined : ownOf(runs, id);
    if (kept !== undefined) {
      if (kept.marked === "people") return "people";
      if (!vouches || kept.partial === true) return undefined;
      return kept.marked ?? "internal";
    }
    const gone = state.goneMarks === undefined ? undefined : ownOf(state.goneMarks, id);
    if (gone?.marked === "people") return "people";
    if (!vouches) return undefined;
    if (gone !== undefined) return gone.lost === true ? undefined : (gone.marked ?? "internal");
    return goneMarkLost(state, id) ? undefined : "internal";
  };
  return (id) => {
    if (EXECUTION_RUN_ID_RE.test(id)) {
      if (executions === undefined) return undefined;
      const held = executionEntryOf(state, id);
      if (typeof held === "string") return undefined;
      if (held !== undefined) {
        if (held.marked === "people") return "people";
        if (!vouches || held.partial === true || state.executionMarksLost === true) {
          return undefined;
        }
        return held.marked ?? "internal";
      }
      // One no run names now may be one whose mark was let go of, or never raised.
      if (state.executionsGoneOver === true || state.executionMarksLost === true) {
        return undefined;
      }
    }
    return markOf(id);
  };
}

/**
 * The `people`-marked runs a runs read model says name a supervisor execution: `[]` when
 * it vouches that none does, `undefined` when it cannot list them all. A reader released
 * for every run listed may read what the execution itself wrote.
 *
 * First consumer: hangar-server's run detail and its live feed.
 */
export function executionPeopleOf(
  read: ModelRead<RunsState> | undefined,
): (execution: string) => readonly string[] | undefined {
  if (read === undefined) return () => undefined;
  const marks = runMarksOf(read);
  return (execution) => {
    const mark = marks(execution);
    if (mark === undefined) return undefined;
    if (mark !== "people") return [];
    const held = executionEntryOf(read.state, execution);
    if (held === undefined || typeof held === "string" || held.partial === true) return undefined;
    return held.people;
  };
}

/**
 * Whether a runs read model holds a run, or remembers its mark after pushing it out: its
 * mark is then that run's own, not one inherited from a run that started it.
 *
 * First consumer: hangar-server's people checks, which decide a run with no rows (a
 * sub-agent's) by the run that started it.
 */
export function runKnownOf(read: ModelRead<RunsState> | undefined): (run: string) => boolean {
  if (read === undefined) return () => false;
  const { runs, goneMarks } = read.state;
  return (run) =>
    (runs !== undefined && ownOf(runs, run) !== undefined) ||
    (goneMarks !== undefined && ownOf(goneMarks, run) !== undefined);
}

/**
 * Whether a runs read model holds a run whose rows name a supervisor execution: a trace
 * line of that execution naming the run is then that run's own.
 *
 * First consumer: hangar-server's people checks on an execution's trace.
 */
export function runNamesExecutionOf(
  read: ModelRead<RunsState> | undefined,
): (run: string, execution: string) => boolean {
  if (read === undefined) return () => false;
  const { runs } = read.state;
  return (run, execution) => {
    const held = runs === undefined ? undefined : ownOf(runs, run);
    return held !== undefined && (held.executions ?? []).includes(execution);
  };
}

/** One run as the overview keeps it: its state, the line that set it, and its people mark. */
export type OverviewRun = { state: string; eid?: string; people?: true };

export type OverviewState = {
  /** Each run's newest state, by id, oldest-seen first. */
  runStates: Record<string, OverviewRun>;
  lastRun?: { id: string; state: string; at?: string };
  /** Each deployment's state and spec hash, by id. */
  deployments: Record<string, { state: string; specHash?: string; activatedAt?: string }>;
  /** Open decisions, tool approvals and `dec_` ones, by id, with the line that opened each. */
  open: Record<string, { eid?: string }>;
  operatorState: OperatorState;
  heartbeatAt?: string;
  contact: "fresh" | "stale" | "none";
  truncated?: true;
};

/** Whether a machine allows a row's state after the one before it, as a fold judges it. */
function legalMove(machine: "deployment" | "decision", from: string | undefined, to: string) {
  return from === undefined
    ? (MACHINES[machine].entry as readonly string[]).includes(to)
    : canTransition(machine, from, to);
}

const OPEN_APPROVAL_EVENTS: ReadonlySet<string> = new Set(["park", "defer"]);

/** This module's own reader of operator records, asked with `refresh`: always read now. */
const operatorNow = createOperatorReader();

function contactOf(at: string | undefined, now: number): OverviewState["contact"] {
  if (at === undefined) return "none";
  const when = Date.parse(at);
  if (Number.isNaN(when)) return "none";
  return now - when <= CONTACT_FRESH_MS ? "fresh" : "stale";
}

/**
 * `overview`: what a harness's overview row reads from its records: the active
 * deployment and its spec hash, run counts by state and the last run, the open
 * decisions, the operator state and the daemon's last beat.
 */
export const OVERVIEW_PROJECTION: Projection<OverviewState> = {
  name: "overview",
  empty: () => ({
    runStates: idMap(),
    deployments: idMap(),
    open: idMap(),
    operatorState: "unknown",
    contact: "none",
  }),
  sources: (dir) => ({
    runs: runsLedger(dir),
    deployments: deploymentsLedger(dir),
    decisions: decisionsLedger(dir),
    approvals: harnessApprovalsSource(dir),
  }),
  fold(state, item, eid) {
    if (item.kind !== "line") return state;
    const record = item.record;
    for (const key of ["runStates", "deployments", "open"] as const) {
      if (Object.getPrototypeOf(state[key]) !== null) {
        (state as Record<string, unknown>)[key] = idMap(state[key] as Record<string, unknown>);
      }
    }
    switch (item.source) {
      case "runs": {
        const id = record["id"];
        if (!isRunLedgerId(id)) return state;
        const kept = ownOf(state.runStates, id);
        // A people mark is sticky, from any row, a stateless mark row included.
        const people = kept?.people === true || runSensitivityOf([record]) === "people";
        const run = record["state"];
        if (typeof run !== "string") {
          if (kept !== undefined && people && kept.people !== true) {
            state.runStates[id] = { ...kept, people: true };
          }
          return state;
        }
        const entry: OverviewRun = {
          state: run,
          ...(eid !== undefined ? { eid } : {}),
          ...(people ? { people: true } : {}),
        };
        if (capped(state.runStates, id, entry)) state.truncated = true;
        const at = typeof record["at"] === "string" ? record["at"] : undefined;
        state.lastRun = { id, state: run, ...(at !== undefined ? { at } : {}) };
        return state;
      }
      case "deployments": {
        const id = record["id"];
        const to = record["state"];
        if (typeof id !== "string" || !DEPLOYMENT_ID_RE.test(id) || typeof to !== "string") {
          return state;
        }
        const prior = ownOf(state.deployments, id);
        if (!legalMove("deployment", prior?.state, to)) return state;
        const artifact = record["artifact"] as { specHash?: unknown } | undefined;
        const specHash =
          typeof artifact?.specHash === "string" ? artifact.specHash : prior?.specHash;
        const activatedAt =
          typeof record["activatedAt"] === "string" ? record["activatedAt"] : prior?.activatedAt;
        state.deployments[id] = {
          state: to,
          ...(specHash !== undefined ? { specHash } : {}),
          ...(activatedAt !== undefined ? { activatedAt } : {}),
        };
        return state;
      }
      case "decisions": {
        const id = record["id"];
        const to = record["state"];
        if (!isId("dec", id) || typeof to !== "string") return state;
        if (to === "pending") {
          if (!Object.hasOwn(state.open, id as string)) {
            state.open[id as string] = eid !== undefined ? { eid } : {};
          }
        } else delete state.open[id as string];
        return state;
      }
      case "approvals": {
        const id = record["decision"];
        const event = record["event"];
        if (typeof id !== "string" || !APPROVAL_ID_RE.test(id) || typeof event !== "string") {
          return state;
        }
        if (OPEN_APPROVAL_EVENTS.has(event)) {
          if (!Object.hasOwn(state.open, id)) state.open[id] = eid !== undefined ? { eid } : {};
        } else delete state.open[id];
        return state;
      }
      default:
        return state;
    }
  },
  refresh(state, dir, now) {
    const read = readHeartbeat(dir);
    const beat =
      read.state === "present"
        ? read.beat
        : read.state === "unreadable"
          ? ("unreadable" as const)
          : undefined;
    const operatorState = operatorStateOf(beat, operatorNow.refresh(dir));
    const heartbeatAt =
      read.state === "present" && typeof read.beat.at === "string" ? read.beat.at : undefined;
    // A beat that cannot be read is no fresh contact, whatever it last said.
    const contact = read.state === "unreadable" ? "stale" : contactOf(heartbeatAt, now);
    if (
      operatorState === state.operatorState &&
      heartbeatAt === state.heartbeatAt &&
      contact === state.contact
    ) {
      return state;
    }
    const { heartbeatAt: _old, ...rest } = state;
    return {
      ...rest,
      operatorState,
      contact,
      ...(heartbeatAt !== undefined ? { heartbeatAt } : {}),
    };
  },
};

/** The core's projections, in the order a pass writes them. */
export const CORE_PROJECTIONS: readonly Projection<unknown>[] = [
  OVERVIEW_PROJECTION as Projection<unknown>,
  RUNS_PROJECTION as Projection<unknown>,
];

/** What an overview projection serves on a harness's row. */
export function servedOverview(state: OverviewState): Record<string, unknown> {
  const runCounts: Record<string, number> = idMap();
  for (const run of Object.values(state.runStates)) {
    runCounts[run.state] = (runCounts[run.state] ?? 0) + 1;
  }
  let active: string | undefined;
  let activeAt = Number.NEGATIVE_INFINITY;
  for (const [id, deployment] of Object.entries(state.deployments)) {
    if (deployment.state !== "active") continue;
    const at = Date.parse(deployment.activatedAt ?? "");
    const when = Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
    if (active === undefined || when >= activeAt) {
      active = id;
      activeAt = when;
    }
  }
  const specHash = active === undefined ? undefined : state.deployments[active]?.specHash;
  return {
    ...(active !== undefined ? { activeDeployment: active } : {}),
    ...(specHash !== undefined ? { deployedSpecHash: specHash } : {}),
    runCounts,
    ...(state.lastRun !== undefined ? { lastRun: state.lastRun } : {}),
    openDecisions: Object.keys(state.open).length,
    operatorState: state.operatorState,
    ...(state.heartbeatAt !== undefined ? { lastVerifiedContactAt: state.heartbeatAt } : {}),
    ...(state.truncated === true ? { truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Projection files and reads
// ---------------------------------------------------------------------------

/**
 * The shape of a saved projection. A file of another shape (an older one, whose runs hold
 * no event id or people mark) is not read as this one: the next pass rebuilds it.
 */
export const PROJECTION_FILE_V = 2;

export type ProjectionFile<S = unknown> = {
  readonly v: typeof PROJECTION_FILE_V;
  readonly cursor: CursorSources;
  readonly asOf: string;
  readonly state: S;
};

export type ProjectionRead<S = unknown> =
  | { readonly state: "absent" }
  | { readonly state: "present"; readonly file: ProjectionFile<S> }
  | { readonly state: "unreadable"; readonly reason: string };

/** A projection file is a few megabytes at most; past this it is not one. */
const PROJECTION_MAX_BYTES = 64 * 1024 * 1024;

function isCursorSources(value: unknown): value is CursorSources {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (Object.keys(value).length === 0) return true;
  try {
    encodeCursor({ v: 1, kind: "vector", sources: value as CursorSources });
    return true;
  } catch {
    return false;
  }
}

/** One harness's saved projection. Never writes. */
export function readProjection<S = unknown>(
  hangarRoot: string,
  hrn: string,
  name: string,
): ProjectionRead<S> {
  return readProjectionAt<S>(hangarRoot, () => projectionRel(hrn, name), `${name} of ${hrn}`);
}

/** One of Home's own saved projections (`cache/index/home/<name>.json`). Never writes. */
export function readHomeProjection<S = unknown>(
  hangarRoot: string,
  name: string,
): ProjectionRead<S> {
  return readProjectionAt<S>(hangarRoot, () => homeProjectionRel(name), `${name} of Home`);
}

function readProjectionAt<S>(
  hangarRoot: string,
  rel: () => string,
  what: string,
): ProjectionRead<S> {
  let read: ReturnType<typeof readIndexRecord>;
  try {
    read = readIndexRecord(hangarRoot, rel(), PROJECTION_MAX_BYTES);
  } catch (err) {
    return { state: "unreadable", reason: (err as Error).message };
  }
  if (read.state !== "present") return read;
  const { v, cursor, asOf, state } = read.body;
  if (v !== PROJECTION_FILE_V) {
    return { state: "unreadable", reason: `the ${what} projection is of another shape` };
  }
  if (!isCursorSources(cursor) || typeof asOf !== "string" || state === undefined) {
    return { state: "unreadable", reason: `the ${what} projection is not one` };
  }
  return { state: "present", file: { v: PROJECTION_FILE_V, cursor, asOf, state: state as S } };
}

/** How a read model was served: caught up from a saved projection, or folded on the spot. */
export type ModelRead<S> = {
  readonly state: S;
  readonly freshness: "projection" | "direct-fold";
  /** The fold stopped at its caps: the answer is behind the records. */
  readonly stale: boolean;
};

/** What a read folds in memory past a projection's cursor, or from the start without one. */
export const READ_CAPS: ResumeCaps = { maxLines: 5_000, maxBytes: 8 * 1024 * 1024 };

function needsRebuild(answer: ResumeAnswer): boolean {
  return answer.items.some(
    (item) => item.kind === "reset" || (item.kind === "gap" && item.reason === "evicted"),
  );
}

/**
 * Whether a resume stopped at its caps: some source read as many lines as it may, or, with
 * no line still landing, the answer does not reach the end of its sources (a byte cap).
 */
function hitCaps(answer: ResumeAnswer, caps: ResumeCaps, sources?: ResumeSources): boolean {
  const per = new Map<string, number>();
  for (const item of answer.items) per.set(item.source, (per.get(item.source) ?? 0) + 1);
  if ([...per.values()].some((count) => count >= caps.maxLines)) return true;
  return sources !== undefined && !answer.waiting && !positionsAtEnd(sources, answer.next);
}

function foldAll<S>(
  projection: Pick<Projection<S>, "fold">,
  state: S,
  items: readonly ResumeItem[],
  eidOf?: (item: ResumeItem & { kind: "line" }) => string,
): S {
  let out = state;
  for (const item of items) {
    out = projection.fold(out, item, item.kind === "line" ? eidOf?.(item) : undefined);
  }
  return out;
}

/** The projection folded from the start of its sources, in memory, under `caps`. */
export function directFold<S>(
  projection: Projection<S>,
  harnessDir: string,
  now: number,
  caps: ResumeCaps = READ_CAPS,
): ModelRead<S> {
  const sources = projection.sources(harnessDir);
  const answer = resume(sources, undefined, caps);
  let state = foldAll(projection, projection.empty(), answer.items);
  if (projection.refresh !== undefined) state = projection.refresh(state, harnessDir, now);
  return { state, freshness: "direct-fold", stale: hitCaps(answer, caps, sources) };
}

/**
 * A harness's read model as of now: its saved projection with the lines past its cursor
 * folded in memory, or, when there is none (or it no longer fits its records), a fold from
 * the start. A projection already at the end of its sources opens no record file. Never
 * writes.
 */
export function readModel<S>(
  hangarRoot: string,
  hrn: string,
  harnessDir: string,
  projection: Projection<S>,
  now: number,
  caps: ResumeCaps = READ_CAPS,
): ModelRead<S> {
  return (
    caughtUpModel(hangarRoot, hrn, harnessDir, projection, now, caps) ??
    directFold(projection, harnessDir, now, caps)
  );
}

/**
 * A saved projection with the lines past its cursor folded in memory; `undefined` when
 * there is none, it cannot be read, or its records no longer fit its cursor. A projection
 * already at the end of its sources opens no record file. Never writes.
 */
export function caughtUpModel<S>(
  hangarRoot: string,
  hrn: string,
  harnessDir: string,
  projection: Projection<S>,
  now: number,
  caps: ResumeCaps = READ_CAPS,
): ModelRead<S> | undefined {
  const saved = readProjection<S>(hangarRoot, hrn, projection.name);
  if (saved.state !== "present") return undefined;
  const sources = projection.sources(harnessDir);
  let state = structuredClone(saved.file.state);
  let stale = false;
  if (!positionsAtEnd(sources, saved.file.cursor)) {
    const answer = resume(sources, saved.file.cursor, caps);
    if (needsRebuild(answer)) return undefined;
    state = foldAll(projection, state, answer.items);
    stale = hitCaps(answer, caps, sources);
  }
  if (projection.refresh !== undefined) state = projection.refresh(state, harnessDir, now);
  return { state, freshness: "projection", stale };
}

// ---------------------------------------------------------------------------
// Nudges
// ---------------------------------------------------------------------------

const nudged = new Set<string>();

/** The harness a command's target names: `home/harness/<hrn>`, or `<hrn>/<kind>/<id>`. */
export function harnessOfTarget(target: string): string | undefined {
  const parsed = parseRef(target);
  if ("error" in parsed) return undefined;
  const harness = parsed.kind === "harness" ? parsed.id : parsed.scope;
  return HARNESS_ID_RE.test(harness) ? harness : undefined;
}

/**
 * Move a harness to the front of the next projector pass, in this process. `name` is the
 * projection the change touched; every projection of the harness is brought up to date.
 */
export function nudge(name: string, harness: string): void {
  if (HARNESS_ID_RE.test(harness) && name !== "") nudged.add(harness);
}

/**
 * After a command's receipt is written in another process than Home's: leave the marker
 * the next pass takes, for the harness the receipt's target names. With no Home on this
 * machine (its root is not there) there is no one to tell, and nothing is written. A
 * marker that cannot be written is warned about; the command stands.
 */
export function nudgeFromReceipt(
  hangarRoot: string,
  target: string,
  warn: (message: string) => void,
): void {
  const harness = harnessOfTarget(target);
  if (harness === undefined || !existsSync(hangarRoot)) return;
  try {
    const written = writeNudgeMarker(hangarRoot, OVERVIEW_PROJECTION.name, harness);
    if (!written.ok) warn(`control-service: Home was not told of this change: ${written.reason}`);
  } catch (err) {
    warn(`control-service: Home was not told of this change: ${(err as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// One pass
// ---------------------------------------------------------------------------

/** What one pass resumes per source of a projection. */
export const PASS_CAPS: ResumeCaps = { maxLines: 20_000, maxBytes: 16 * 1024 * 1024 };

/** How many fleet log segments retention keeps. */
export const FLEET_SEGMENTS_KEPT = 8;

export type ProjectHarness = { readonly id: string; readonly dir: string };

/** One line for the fleet's change log: an envelope without its cursor. */
export type FleetChange = Record<string, unknown>;

/**
 * One of Home's own read models, rooted at the Hangar root: written to
 * `cache/index/home/<name>.json`, its event ids scoped `home`. Beside a harness
 * projection's parts, `changes` says which fleet lines its move from `before` to `after`
 * stands for; a first projection, and one rebuilt from the start, is a baseline and logs
 * nothing.
 */
export type HomeProjection<S = unknown> = {
  readonly name: string;
  empty(): S;
  fold(state: S, item: ResumeItem, eid?: string): S;
  sources(hangarRoot: string): ResumeSources;
  refresh?(state: S, hangarRoot: string, now: number): S;
  changes(before: S, after: S, at: string): FleetChange[];
};

export type ProjectOptions = {
  readonly hangarRoot: string;
  readonly harnesses: readonly ProjectHarness[];
  readonly projections?: readonly Projection<unknown>[];
  /** Home's own projections, after the harnesses'. */
  readonly homeProjections?: readonly HomeProjection<unknown>[];
  readonly now: number;
  readonly caps?: ResumeCaps;
};

export type ProjectReport = {
  /** Harness ids in the order they were projected. */
  readonly order: readonly string[];
  /** `<hrn>/<name>` (or `home/<name>`) of each projection written. */
  readonly written: readonly string[];
  /** `<hrn>/<name>` (or `home/<name>`) of each projection rebuilt from the start. */
  readonly rebuilt: readonly string[];
  /** Lines appended to the fleet change log. */
  readonly appended: number;
  readonly failed: ReadonlyArray<{ readonly at: string; readonly reason: string }>;
};

/** The fleet lines one harness's overview moving from `before` to `after` stands for. */
function overviewChanges(
  harness: string,
  before: OverviewState,
  after: OverviewState,
  at: string,
): FleetChange[] {
  const out: FleetChange[] = [];
  const line = (type: EventType, fields: Record<string, unknown> = {}): void => {
    out.push({
      v: 1,
      type,
      at,
      ingestedAt: at,
      harness,
      sensitivity: EVENT_TAXONOMY[type].sensitivity,
      ...fields,
    });
  };
  const move = operatorMoveOf(before.operatorState, after.operatorState);
  if (move !== undefined) line(move, { payload: { operatorState: after.operatorState } });
  const activeBefore = servedOverview(before)["activeDeployment"];
  const activeAfter = servedOverview(after)["activeDeployment"];
  if (activeAfter !== undefined && activeAfter !== activeBefore) {
    line("deployment.activated", { deployment: activeAfter });
  }
  for (const id of Object.keys(after.runStates)) {
    const run = ownOf(after.runStates, id) as OverviewRun;
    const was = ownOf(before.runStates, id);
    // An older saved shape held the state alone.
    const wasState = typeof was === "string" ? was : was?.state;
    if (wasState === run.state) continue;
    const type = stateEventOf("run", run.state);
    if (type === undefined) continue;
    line(type, {
      run: id,
      payload: { state: run.state },
      ...(run.eid !== undefined ? { eid: run.eid } : {}),
      // A run that read a person's records is withheld from a reader without people access.
      ...(run.people === true ? { sensitivity: "people" } : {}),
    });
  }
  for (const id of Object.keys(after.open)) {
    if (Object.hasOwn(before.open, id)) continue;
    const eid = ownOf(after.open, id)?.eid;
    line("decision.opened", { decision: id, ...(eid !== undefined ? { eid } : {}) });
  }
  for (const id of Object.keys(before.open)) {
    if (!Object.hasOwn(after.open, id)) line("decision.decided", { decision: id });
  }
  const wasFresh = before.contact === "fresh";
  const isFresh = after.contact === "fresh";
  if (wasFresh !== isFresh && after.contact !== "none") {
    line("harness.heartbeat", { payload: { contact: after.contact } });
  }
  return out;
}

/**
 * The `harness.*` event a move between operator states is. Only moves among `disabled`,
 * `paused` and `enabled` have one; a move into or out of `unreadable` or `unknown` is read
 * from the overview.
 */
export function operatorMoveOf(from: OperatorState, to: OperatorState): EventType | undefined {
  const known = new Set<OperatorState>(["disabled", "paused", "enabled"]);
  if (from === to || !known.has(from) || !known.has(to)) return undefined;
  if (to === "disabled") return "harness.disabled";
  if (from === "disabled") return "harness.enabled";
  return to === "paused" ? "harness.paused" : "harness.resumed";
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Each line's event id, in a scope, from the sources a projection read. */
function eidsFor(
  scope: string,
  scopeRoot: string,
  sources: ResumeSources,
): (item: ResumeItem & { kind: "line" }) => string {
  const paths = new Map<string, string>();
  return (item) => {
    let source = paths.get(item.source);
    if (source === undefined) {
      const at = sources[item.source];
      source = at === undefined ? item.source : sourcePathOf(at, scopeRoot);
      paths.set(item.source, source);
    }
    return eventIdOf({ scope, source, seg: item.seg, off: item.off, digest: item.digest });
  };
}

type PassAnswer<S> = {
  readonly state: S;
  readonly cursor: CursorSources;
  readonly moved: boolean;
  readonly rebuilt: boolean;
  /** The saved state the pass started from, when it was read as this shape. */
  readonly before?: S;
};

/**
 * One projection brought up to date by the writer: resumed from its saved cursor, or
 * folded from the start of what is retained when there is none, it is of another shape,
 * or its records no longer fit its cursor. The size-only shortcut is taken only when
 * every saved position's tail still fits its file, so a file rewritten in place is
 * rebuilt and its event ids are those of the lines it holds now.
 */
function passOne<S>(
  projection: Pick<Projection<S>, "empty" | "fold">,
  saved: ProjectionRead<S>,
  sources: ResumeSources,
  caps: ResumeCaps,
  eidOf: (item: ResumeItem & { kind: "line" }) => string,
): PassAnswer<S> {
  const present = saved.state === "present";
  let state = present ? structuredClone(saved.file.state) : projection.empty();
  let cursor: CursorSources = present ? saved.file.cursor : {};
  let moved = !present;
  // A saved file of another shape, or one that cannot be read, is built again from the start.
  let rebuilt = saved.state === "unreadable";
  if (!present || !positionsAtEndChecked(sources, cursor)) {
    let answer = resume(sources, present ? cursor : undefined, caps);
    if (needsRebuild(answer)) {
      rebuilt = true;
      state = projection.empty();
      answer = resume(sources, undefined, caps);
    }
    state = foldAll(projection, state, answer.items, eidOf);
    moved ||= answer.items.length > 0 || !sameJson(answer.next, cursor);
    cursor = answer.next;
  }
  return {
    state,
    cursor,
    moved,
    rebuilt,
    ...(present && !rebuilt ? { before: saved.file.state } : {}),
  };
}

/**
 * One projector pass: for each harness, nudged ones first, every projection is resumed
 * from its saved cursor (a reset or an eviction, a same-length rewrite its tail check
 * sees, or a file of another shape rebuilds it from the start of what is retained) and
 * written whole when it moved; then each of Home's own projections the same way; the
 * Home-level `refs` index is written when it moved; the changes the overviews and Home's
 * projections show are appended to the fleet change log, whose retention then keeps its
 * newest {@link FLEET_SEGMENTS_KEPT} segments. A pass with nothing new writes nothing.
 *
 * Every line a pass folds gets its event id, from the harness (or `home`), its source's
 * path and the line's place and bytes: a fleet line about a run's state or an opened
 * decision carries the id of the record line it stands for, and a run that read a
 * person's records is written `people`, so Home's stream withholds it as it does on the
 * run's own stream.
 *
 * First consumer: Home's `projector` sweep.
 */
export async function projectOnce(options: ProjectOptions): Promise<ProjectReport> {
  const { hangarRoot, now } = options;
  const projections = options.projections ?? CORE_PROJECTIONS;
  const caps = options.caps ?? PASS_CAPS;
  const at = new Date(now).toISOString();
  const written: string[] = [];
  const rebuilt: string[] = [];
  const failed: Array<{ at: string; reason: string }> = [];
  const changes: FleetChange[] = [];

  const first = new Set<string>([
    ...nudged,
    ...takeNudgeMarkers(
      hangarRoot,
      projections.map((p) => p.name),
    ),
  ]);
  nudged.clear();
  const order = [
    ...options.harnesses.filter((h) => first.has(h.id)),
    ...options.harnesses.filter((h) => !first.has(h.id)),
  ];

  const refs: Record<string, string[]> = idMap();
  for (const harness of order) {
    for (const projection of projections) {
      const key = `${harness.id}/${projection.name}`;
      try {
        const saved = readProjection(hangarRoot, harness.id, projection.name);
        const sources = projection.sources(harness.dir);
        const pass = passOne(
          projection,
          saved,
          sources,
          caps,
          eidsFor(harness.id, harness.dir, sources),
        );
        if (pass.rebuilt) rebuilt.push(key);
        let { state, moved } = pass;
        if (projection.refresh !== undefined) {
          const refreshed = projection.refresh(state, harness.dir, now);
          moved ||= refreshed !== state;
          state = refreshed;
        }
        if (projection.name === RUNS_PROJECTION.name) {
          for (const id of Object.keys((state as RunsState).runs ?? {})) {
            if (!isRunLedgerId(id)) continue;
            const list = ownOf(refs, id) ?? [];
            list.push(harness.id);
            refs[id] = list;
          }
        }
        if (projection.name === OVERVIEW_PROJECTION.name && saved.state === "present") {
          changes.push(
            ...overviewChanges(
              harness.id,
              saved.file.state as OverviewState,
              state as OverviewState,
              at,
            ),
          );
        }
        if (!moved) continue;
        const file: ProjectionFile = { v: PROJECTION_FILE_V, cursor: pass.cursor, asOf: at, state };
        const done = writeIndexRecord(
          hangarRoot,
          projectionRel(harness.id, projection.name),
          file as unknown as Record<string, unknown>,
        );
        if (done.ok) written.push(key);
        else failed.push({ at: key, reason: done.reason });
      } catch (err) {
        failed.push({ at: key, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  for (const projection of options.homeProjections ?? []) {
    const key = `home/${projection.name}`;
    try {
      const saved = readHomeProjection(hangarRoot, projection.name);
      const sources = projection.sources(hangarRoot);
      const pass = passOne(projection, saved, sources, caps, eidsFor("home", hangarRoot, sources));
      if (pass.rebuilt) rebuilt.push(key);
      let { state, moved } = pass;
      if (projection.refresh !== undefined) {
        const refreshed = projection.refresh(state, hangarRoot, now);
        moved ||= refreshed !== state;
        state = refreshed;
      }
      if (pass.before !== undefined) changes.push(...projection.changes(pass.before, state, at));
      if (!moved) continue;
      const file: ProjectionFile = { v: PROJECTION_FILE_V, cursor: pass.cursor, asOf: at, state };
      const done = writeIndexRecord(
        hangarRoot,
        homeProjectionRel(projection.name),
        file as unknown as Record<string, unknown>,
      );
      if (done.ok) written.push(key);
      else failed.push({ at: key, reason: done.reason });
    } catch (err) {
      failed.push({ at: key, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  const savedRefs = readIndexRecord(hangarRoot, "refs.json", PROJECTION_MAX_BYTES);
  const sortedRefs = Object.fromEntries(Object.entries(refs).sort(([a], [b]) => (a < b ? -1 : 1)));
  if (savedRefs.state !== "present" || !sameJson(savedRefs.body["ids"], sortedRefs)) {
    const done = writeIndexRecord(hangarRoot, "refs.json", { v: 1, asOf: at, ids: sortedRefs });
    if (!done.ok) failed.push({ at: "refs", reason: done.reason });
  }

  let appended = 0;
  if (changes.length > 0) {
    const answer = await appendFleetChanges(hangarRoot, changes);
    if (answer.ok) appended = answer.appended;
    else failed.push({ at: "fleet-changes", reason: answer.reason });
  }
  const kept = await keepFleetSegments(hangarRoot, FLEET_SEGMENTS_KEPT);
  if (!kept.ok) failed.push({ at: "fleet-changes", reason: kept.reason });
  return { order: order.map((h) => h.id), written, rebuilt, appended, failed };
}

/**
 * The harnesses a bare run id is recorded in, from the `refs` index: `undefined` when the
 * index is absent or does not name it. Never writes.
 */
export function harnessesOfRun(hangarRoot: string, runId: string): readonly string[] | undefined {
  const read = readIndexRecord(hangarRoot, "refs.json", PROJECTION_MAX_BYTES);
  if (read.state !== "present") return undefined;
  const ids = read.body["ids"];
  if (typeof ids !== "object" || ids === null || Array.isArray(ids)) return undefined;
  if (!Object.hasOwn(ids, runId)) return undefined;
  const found = (ids as Record<string, unknown>)[runId];
  return Array.isArray(found) && found.every((h) => typeof h === "string")
    ? (found as string[])
    : undefined;
}
