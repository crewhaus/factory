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
  type CursorSource,
  type CursorSources,
  DEPLOYMENT_ID_RE,
  EVENT_TAXONOMY,
  EXECUTION_RUN_ID_RE,
  type EventSensitivity,
  type EventType,
  HARNESS_ID_RE,
  MACHINES,
  RUN_SENSITIVITY_FIELDS,
  RUN_START_FIELDS,
  canTransition,
  encodeCursor,
  isId,
  mintRunId,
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
  type TornEnd,
  appendFleetChanges,
  createOperatorReader,
  decisionsLedger,
  deploymentsLedger,
  eventIdOf,
  homeProjectionRel,
  keepFleetSegments,
  keepNewest,
  movedSince,
  positionsAtEnd,
  positionsAtEndChecked,
  projectionRel,
  readHeartbeat,
  readIndexRecord,
  resume,
  runsLedger,
  sourcePathOf,
  sourcesBehind,
  takeNudgeMarkers,
  takeOut,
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
   * passes none): a fold that keeps it keeps it as it is. `now` is the reader's clock, for
   * a fold that has to tell a time no clock gave.
   */
  fold(state: S, item: ResumeItem, eid?: string, now?: number): S;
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

/** The runs a run's rows name as where it came from, each once and never the run itself. */
export type RunLinks = {
  /** Named as `parent`: the run that started it. */
  parents?: string[];
  /** Named as `attemptOf` or `continues`: the run it starts again, or goes on from. */
  after?: string[];
  /**
   * Its lineage is not all known: its rows named more than {@link RUN_LINKS_MAX}, or those
   * of a run that did named it as `parent`.
   */
  over?: true;
};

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
  /** The runs any of its rows named as where it came from; absent: none. */
  links?: RunLinks;
  /**
   * A ledger line that could not be read may have been about it, whatever its id's time
   * says: the first row read of it after such a line was not one a run enters with, or its
   * id is ahead of the clock it was read by.
   */
  unplaced?: true;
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
  /**
   * A run naming it is known to the model no more, or not as one naming it, and that run's
   * class may come from another run: read only where a lineage is.
   */
  unlisted?: true;
  /** The least id of the runs naming it that {@link RunsState.goneExecutions} let go of. */
  letGoFrom?: string;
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

/** What the model remembers of a run it pushed out: where it came from. */
export type GoneLinks = RunLinks & {
  /** The session its rows named. */
  session?: string;
  /** {@link RunEntry.unplaced}, as it was when it was pushed out. */
  unplaced?: true;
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
  /** Some row carries a mark: a class may then come from another run ({@link runLineageOf}). */
  marksSeen?: true;
  /**
   * For each canonical run the model does not hold whose lineage it knows something of (the
   * runs its rows named, or that some are not known): that, oldest first, at most
   * {@link RUN_MODEL_MAX} runs.
   */
  goneLinks?: Record<string, GoneLinks>;
  /** The greatest run id {@link RunsState.goneLinks} let go of. */
  goneLinksMax?: string;
  /**
   * A run {@link RunsState.goneExecutions} let go of may take its class from another run,
   * and named an execution the model holds no entry for.
   */
  executionsUnlisted?: true;
  /** The greatest canonical id a row was written under, of those no clock is behind. */
  latestRun?: string;
  /** A line of the ledger could not be read, and no readable row came after it yet. */
  gapOpen?: true;
  /**
   * A line of the ledger could not be read: it may have been about any run minted up to
   * here, the time part of a run id, and about each {@link RunEntry.unplaced} one. Whether
   * that withholds is a read's to say ({@link runLineageOf}).
   */
  gapThrough?: string;
};

/**
 * How much later than a row's own time a run may have been minted whose line lies before
 * that row: a writer may stamp its row, then wait for the ledger's lock (two seconds at
 * most) and fold the ledger before it writes, and a sweep stamps its rows with the time it
 * began.
 */
export const RUN_GAP_SKEW_MS = 30_000;

/** How far ahead of the reader's clock another writer's may be. A later time is no time. */
export const RUN_CLOCK_AHEAD_MS = 5 * 60_000;

/** At most this many executions are kept per run. */
export const RUN_EXECUTIONS_MAX = 16;

/** At most this many `people`-marked runs are kept per execution. */
export const EXECUTION_PEOPLE_MAX = 64;

/** At most this many runs are kept per run as where it came from. */
export const RUN_LINKS_MAX = 16;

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
  return keepNewest(map, id, value, RUN_MODEL_MAX);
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

/** The greater of two canonical run ids, or of two of their time parts. */
function laterId(held: string | undefined, id: string): string {
  return held === undefined || id > held ? id : held;
}

const RUN_TIME_LENGTH = "run_".length + 10;

/** The time part of a canonical run id: ids sort by it, a millisecond apart at least. */
function runTimeOf(id: string): string {
  return id.slice(0, RUN_TIME_LENGTH);
}

/** The time part of a run id minted at `ms`; `undefined` when it is no time an id can hold. */
function runTimeAt(ms: number): string | undefined {
  if (!(ms >= 0 && ms < 2 ** 48)) return undefined;
  return runTimeOf(mintRunId({ now: ms, random: () => undefined }));
}

/** Whether a canonical run id was minted later than any clock can be; never with no clock. */
function aheadOfClock(id: string, now: number | undefined): boolean {
  if (now === undefined) return false;
  const latest = runTimeAt(now + RUN_CLOCK_AHEAD_MS);
  return latest !== undefined && runTimeOf(id) > latest;
}

/** The fields of a row that name where its run came from, and the list each is kept in. */
const LINK_FIELDS = [
  ["parent", "parents"],
  ["attemptOf", "after"],
  ["continues", "after"],
] as const;

/** A run's links with what one of its rows names: the ones held when it names no other. */
function linksWith<T extends RunLinks>(
  held: T | undefined,
  id: string,
  record: Readonly<Record<string, unknown>>,
  /** Takes each `parent` that is not kept. */
  dropped: string[],
): T | undefined {
  if (!CANONICAL_RUN_ID_RE.test(id)) return held;
  let out: RunLinks | undefined = held;
  for (const [field, list] of LINK_FIELDS) {
    const named = record[field];
    if (typeof named !== "string" || !CANONICAL_RUN_ID_RE.test(named) || named === id) continue;
    const kept = out?.[list] ?? [];
    if (kept.includes(named)) continue;
    const count = (out?.parents?.length ?? 0) + (out?.after?.length ?? 0);
    if (count < RUN_LINKS_MAX) out = { ...out, [list]: [...kept, named] };
    else {
      if (out?.over !== true) out = { ...out, over: true };
      if (list === "parents") dropped.push(named);
    }
  }
  return out as T | undefined;
}

/** A run some run names as `parent` past the most kept: its lineage is not all known. */
function missesChild(state: RunsState, parent: string): void {
  const kept = ownOf(state.runs, parent);
  if (kept !== undefined) {
    if (kept.links?.over === true) return;
    setOwn(state.runs, parent, { ...kept, links: { ...kept.links, over: true } });
    return;
  }
  const gone = state.goneLinks === undefined ? undefined : ownOf(state.goneLinks, parent);
  if (gone?.over !== true) rememberLinks(state, parent, { ...gone, over: true });
}

/** A pushed-out run's links, remembered. */
function rememberLinks(state: RunsState, id: string, gone: GoneLinks): void {
  const map = ownMap(state.goneLinks);
  state.goneLinks = map;
  const dropped = capped(map, id, gone);
  if (dropped === undefined) return;
  // The run it names as `parent` has lost the link to it too.
  for (const each of [dropped.id, ...(dropped.value.parents ?? [])]) {
    state.goneLinksMax = laterId(state.goneLinksMax, each);
  }
}

/**
 * Whether {@link RunsState.goneLinks} may have let go of a link of `id`'s: its own, or the
 * one a run it started named it by.
 */
function goneLinksLost(state: RunsState, id: string): boolean {
  return (
    state.goneLinksMax !== undefined && CANONICAL_RUN_ID_RE.test(id) && id <= state.goneLinksMax
  );
}

/** Set on the entry of an execution, held or remembered, what `more` says; `false`: no entry. */
function noteExecution(
  state: RunsState,
  execution: string,
  more: (entry: ExecutionEntry) => ExecutionEntry,
): boolean {
  for (const name of ["executions", "executionsGone"] as const) {
    const held = state[name];
    const entry = held === undefined ? undefined : ownOf(held, execution);
    if (held === undefined || entry === undefined) continue;
    // One of an earlier shape is not vouched for as it is.
    if (typeof entry !== "string") setOwn(held, execution, more(entry));
    return true;
  }
  return false;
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
  if (dropped === undefined) return;
  const run = dropped.id;
  state.goneExecutionsMax = laterId(state.goneExecutionsMax, run);
  // Its class may come from another run: from one it names, or, when it moved between
  // executions, from one it started under another of them.
  const { executions, over } = dropped.value;
  const linked =
    over === true ||
    executions.length > 1 ||
    goneLinksLost(state, run) ||
    (state.goneLinks !== undefined && ownOf(state.goneLinks, run) !== undefined);
  for (const execution of executions) {
    const known = noteExecution(state, execution, (entry) => ({
      ...entry,
      ...(linked ? { unlisted: true as const } : {}),
      letGoFrom: entry.letGoFrom !== undefined && entry.letGoFrom < run ? entry.letGoFrom : run,
    }));
    if (!known && linked) state.executionsUnlisted = true;
  }
}

/** A run pushed out of `runs`: what it marks, and what it named, is remembered. */
function letGoRun(state: RunsState, id: string, entry: RunEntry): void {
  const session = entry.start?.["session"];
  if (entry.links !== undefined || entry.unplaced === true) {
    rememberLinks(state, id, {
      ...entry.links,
      ...(entry.unplaced === true ? { unplaced: true as const } : {}),
      ...(typeof session === "string" ? { session } : {}),
    });
  }
  if (entry.marked !== undefined || entry.partial === true) {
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
): Pick<
  RunEntry,
  "marked" | "partial" | "executions" | "executionsOver" | "links" | "unplaced" | "start"
> {
  let links: RunLinks | undefined;
  let unplaced: true | undefined;
  let session: string | undefined;
  if (state.goneLinks !== undefined) {
    state.goneLinks = ownMap(state.goneLinks);
    const held = ownOf(state.goneLinks, id);
    if (held !== undefined) {
      const { session: named, unplaced: flagged, ...rest } = held;
      if (Object.keys(rest).length > 0) links = rest;
      unplaced = flagged;
      session = named;
      delete state.goneLinks[id];
    }
  }
  let gone: GoneRun | undefined;
  if (state.goneMarks !== undefined) {
    state.goneMarks = ownMap(state.goneMarks);
    gone = ownOf(state.goneMarks, id);
    if (gone !== undefined) takeOut(state.goneMarks, id);
  }
  const partial = gone !== undefined ? gone.lost === true : goneMarkLost(state, id);
  session ??= gone?.session;
  let named: GoneExecutions | undefined;
  if (state.goneExecutions !== undefined) {
    state.goneExecutions = ownMap(state.goneExecutions);
    named = ownOf(state.goneExecutions, id);
    if (named !== undefined) takeOut(state.goneExecutions, id);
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
    ...(links !== undefined ? { links } : {}),
    ...(unplaced === true ? { unplaced } : {}),
    ...(session !== undefined ? { start: { session } } : {}),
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

/**
 * An execution pushed out of `executions`: one with a mark, one that is unvouched, or one
 * whose runs are not all known, is remembered.
 */
function letGoExecution(state: RunsState, id: string, held: ExecutionEntry | string): void {
  const entry: ExecutionEntry = typeof held === "string" ? { partial: true } : held;
  if (
    entry.marked === undefined &&
    entry.partial !== true &&
    entry.unlisted !== true &&
    entry.letGoFrom === undefined
  ) {
    return;
  }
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
      if (gone !== undefined) takeOut(state.executionsGone, execution);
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
    ...(kept.unlisted === true ? { unlisted: true as const } : {}),
    ...(kept.letGoFrom !== undefined ? { letGoFrom: kept.letGoFrom } : {}),
  };
  if (held !== undefined) {
    setOwn(map, execution, next);
    return;
  }
  const dropped = capped(map, execution, next);
  if (dropped !== undefined) letGoExecution(state, dropped.id, dropped.value);
}

/**
 * What a readable row says of the ledger as a whole: that it holds a mark, the greatest id
 * so far, and, for the first one after a line that could not be read, which runs that line
 * may have been about: every one minted up to this row's time, {@link RUN_GAP_SKEW_MS} past
 * it, its id and every id before it. A row with no time, or one ahead of every clock,
 * leaves that open: its own run may be an old one.
 */
function noteRow(
  state: RunsState,
  id: string,
  record: Readonly<Record<string, unknown>>,
  now: number | undefined,
): void {
  if (CANONICAL_RUN_ID_RE.test(id) && !aheadOfClock(id, now)) {
    state.latestRun = laterId(state.latestRun, id);
  }
  if (runSensitivityOf([record]) !== "internal") state.marksSeen = true;
  if (state.gapOpen !== true) return;
  const at = typeof record["at"] === "string" ? Date.parse(record["at"]) : Number.NaN;
  if (now !== undefined && at > now + RUN_CLOCK_AHEAD_MS) return;
  const through = runTimeAt(at) === undefined ? undefined : runTimeAt(at + RUN_GAP_SKEW_MS);
  if (through === undefined) return;
  Reflect.deleteProperty(state, "gapOpen");
  state.gapThrough = laterId(state.gapThrough, through);
  if (state.latestRun !== undefined) {
    state.gapThrough = laterId(state.gapThrough, runTimeOf(state.latestRun));
  }
}

/**
 * Whether a row is one a run enters its ledger with: `queued`, or the `running` row of a
 * loop, which names its session. A job's root enters `queued`, and its `running` row names
 * none.
 */
function entersWith(record: Readonly<Record<string, unknown>>): boolean {
  const state = record["state"];
  return state === "queued" || (state === "running" && typeof record["session"] === "string");
}

/**
 * Whether a run met now, for the first time, is {@link RunEntry.unplaced}: a line before
 * this row could not be read, and may have been the one the run entered with.
 */
function metUnplaced(
  state: RunsState,
  id: string,
  record: Readonly<Record<string, unknown>>,
  now: number | undefined,
): boolean {
  if (!CANONICAL_RUN_ID_RE.test(id)) return false;
  if (aheadOfClock(id, now)) return true;
  return (state.gapOpen === true || state.gapThrough !== undefined) && !entersWith(record);
}

/** The fields of a run row, beside its marks, that say whose class it shares. */
const LINEAGE_FIELDS = ["mark", "parent", "attemptOf", "continues", "execution"] as const;

/**
 * Whether a line of the run ledger reads as a record but says something of a run's marks or
 * lineage without naming the run: for a reader of marks it is a line that could not be read.
 *
 * First consumers: the runs fold, and the two reads of a run's newest rows
 * ({@link planRerun}'s, and hangar-server's run lookup).
 */
export function namesNoRun(record: Readonly<Record<string, unknown>>): boolean {
  if (isRunLedgerId(record["id"])) return false;
  return (
    Object.keys(RUN_SENSITIVITY_FIELDS).some((field) => record[field] !== undefined) ||
    LINEAGE_FIELDS.some((field) => record[field] !== undefined)
  );
}

/**
 * Whether an item says a line was read past unread. A file or folder that cannot be opened
 * keeps its place, and is read again later.
 */
function skipsLine(item: ResumeItem): boolean {
  return (
    item.kind === "gap" &&
    item.reason === "unreadable" &&
    item.from.seg === item.to.seg &&
    item.from.off < item.to.off
  );
}

/**
 * `runs`: per run, its newest stateful row (as `runs.get` serves it), the fields its start
 * set, the sensitivity its rows mark it with, and the runs any of them names as where it
 * came from; per supervisor execution, the most sensitive mark of every canonical run
 * naming it. A stateless mark row moves no run. A retry's link (`attemptOf`), written on
 * its queued row only, is carried onto every later row of that run. What a class owes to
 * another run is no part of the fold: a read follows the links ({@link runLineageOf}).
 *
 * A line that cannot be read is recorded: which runs it may have been about, by their ids'
 * time and by their place, since a clock may be set back between two rows. So is one that
 * reads but names no run ({@link namesNoRun}). Whether that withholds anything is the read's
 * to say.
 *
 * Past {@link RUN_MODEL_MAX} runs the oldest-seen one is pushed out. The model remembers
 * the mark of each run it pushed out that carries one, every mark row written for a run it
 * does not hold, and the executions and the runs each pushed-out run named, so a run seen
 * again, a run that came from it, and an execution a later mark raises, keep their marks.
 * Each memory holds
 * {@link RUN_MODEL_MAX} ids; what one lets go of is unvouched from then on. The run ledger
 * keeps every segment, so pushing an entry out is the only way the model loses a run's rows.
 */
export const RUNS_PROJECTION: Projection<RunsState> = {
  name: "runs",
  empty: () => ({ runs: idMap(), executions: idMap() }),
  sources: (dir) => ({ runs: runsLedger(dir) }),
  fold(state, item, _eid, now) {
    if (item.kind !== "line") {
      if (skipsLine(item)) state.gapOpen = true;
      return state;
    }
    const id = item.record["id"];
    if (!isRunLedgerId(id)) {
      if (namesNoRun(item.record)) state.gapOpen = true;
      return state;
    }
    noteRow(state, id, item.record, now);
    if (!(Object.getPrototypeOf(state.runs) === null)) state.runs = idMap(state.runs);
    const named = item.record["execution"];
    const execution =
      CANONICAL_RUN_ID_RE.test(id) && typeof named === "string" && EXECUTION_RUN_ID_RE.test(named)
        ? named
        : undefined;
    const kept = ownOf(state.runs, id);
    const dropped: string[] = [];
    let entry: RunEntry;
    let before: RunEntry["marked"];
    if (typeof item.record["state"] !== "string") {
      // A mark row: it changes the run's sensitivity, never its row.
      if (kept === undefined) {
        const held = state.goneLinks === undefined ? undefined : ownOf(state.goneLinks, id);
        const known = held !== undefined || ownOf(state.goneMarks ?? {}, id) !== undefined;
        markGone(state, id, item.record);
        let links = linksWith(held, id, item.record, dropped);
        if (!known && metUnplaced(state, id, item.record, now)) {
          links = { ...links, unplaced: true };
        }
        if (links !== undefined && links !== held) rememberLinks(state, id, links);
        for (const parent of dropped) missesChild(state, parent);
        return state;
      }
      before = kept.marked;
      entry = kept;
      const marked = stickyMark(kept.marked, item.record);
      const links = linksWith(kept.links, id, item.record, dropped);
      if (marked !== kept.marked || links !== kept.links) {
        entry = {
          ...kept,
          ...(marked !== undefined ? { marked } : {}),
          ...(links !== undefined ? { links } : {}),
        };
        setOwn(state.runs, id, entry);
      }
    } else {
      const known =
        kept !== undefined ||
        ownOf(state.goneLinks ?? {}, id) !== undefined ||
        ownOf(state.goneMarks ?? {}, id) !== undefined;
      const back = kept === undefined ? takeBack(state, id) : kept;
      const unplaced =
        back.unplaced === true || (!known && metUnplaced(state, id, item.record, now));
      before = back.marked;
      const marked = stickyMark(back.marked, item.record);
      const start: Record<string, unknown> = { ...(back.start ?? {}) };
      for (const field of RUN_START_FIELDS) {
        if (item.record[field] !== undefined) start[field] = item.record[field];
      }
      const row = servedRunRow(item.record);
      const links = linksWith(back.links, id, item.record, dropped);
      const link = kept?.row["attemptOf"];
      if (typeof link === "string" && row["attemptOf"] === undefined) row["attemptOf"] = link;
      entry = {
        row,
        ...(Object.keys(start).length > 0 ? { start } : {}),
        ...(marked !== undefined ? { marked } : {}),
        ...(back.partial === true ? { partial: true as const } : {}),
        ...(back.executions !== undefined ? { executions: back.executions } : {}),
        ...(back.executionsOver === true ? { executionsOver: true as const } : {}),
        ...(links !== undefined ? { links } : {}),
        ...(unplaced ? { unplaced: true as const } : {}),
      };
      if (kept !== undefined) setOwn(state.runs, id, entry);
      else {
        const pushed = capped(state.runs, id, entry);
        if (pushed !== undefined) letGoRun(state, pushed.id, pushed.value);
      }
    }
    for (const parent of dropped) missesChild(state, parent);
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
    // One it names past the most kept is not listed as an execution of this run's.
    if (execution !== undefined && !(entry.executions ?? []).includes(execution)) {
      noteExecution(state, execution, (held) => ({ ...held, unlisted: true }));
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

/** What a reader of the runs read model knows beside it. */
export type RunMarksOptions = {
  /**
   * Whether the harness holds people records (control-records `holdsPeopleRecords`). A line
   * of the run ledger that could not be read withholds runs only then, or when the harness
   * holds a marked run. Left out: it holds them.
   */
  readonly peopleHeld?: boolean;
};

/** What one read of the runs model says of each run and execution, its lineage followed. */
export type RunLineage = {
  /** The class it reads as; `undefined` when the model cannot vouch for it. */
  classOf(id: string): EventSensitivity | undefined;
  /**
   * The runs marked `people` themselves that it owes its class to, the ones a reader must be
   * released for: `[]` when none is, `undefined` when the model cannot list them all.
   */
  peopleOf(id: string): readonly string[] | undefined;
  /**
   * Whether a caller may read what a run or an execution that reads `people` wrote: they are
   * released (`released`, asked once per run) for every run {@link RunLineage.peopleOf}
   * lists. A list that is not whole, or that is empty, releases no one. However many runs
   * and executions are asked about, each run of the model is visited once.
   */
  releasedTo(released: (run: string) => boolean): (id: string) => boolean;
};

/** What decides a class: the marks found, and whether the model vouches for the rest. */
type MarkFacts = {
  readonly people: boolean;
  readonly restricted: boolean;
  readonly vouched: boolean;
};

const factsFrom = (marked: RunEntry["marked"], vouched: boolean): MarkFacts => ({
  people: marked === "people",
  restricted: marked === "restricted",
  vouched,
});

/** The class facts decide: what is found `people` is, whatever else is not vouched for. */
function classFrom(facts: MarkFacts): EventSensitivity | undefined {
  if (facts.people) return "people";
  if (!facts.vouched) return undefined;
  return facts.restricted ? "restricted" : "internal";
}

/** A run's facts from its own rows alone, held or remembered. */
function ownRunFacts(state: RunsState, vouches: boolean, id: string): MarkFacts {
  const kept = state.runs === undefined ? undefined : ownOf(state.runs, id);
  if (kept !== undefined) return factsFrom(kept.marked, vouches && kept.partial !== true);
  const gone = state.goneMarks === undefined ? undefined : ownOf(state.goneMarks, id);
  if (gone !== undefined) return factsFrom(gone.marked, vouches && gone.lost !== true);
  return factsFrom(undefined, vouches && !goneMarkLost(state, id));
}

/** The links a run's rows named, held or remembered. */
function linksOf(state: RunsState, id: string): RunLinks | undefined {
  const kept = state.runs === undefined ? undefined : ownOf(state.runs, id);
  if (kept !== undefined) return kept.links;
  return state.goneLinks === undefined ? undefined : ownOf(state.goneLinks, id);
}

/**
 * Whether no readable row comes after a line that could not be read: one the fold read past,
 * or one the ledger ends in, which no later append has closed yet.
 */
function gapIsOpen(read: ModelRead<RunsState>): boolean {
  return read.state.gapOpen === true || read.torn === true;
}

/** Whether a line that could not be read may have been about this run. */
function gapCovers(read: ModelRead<RunsState>, id: string): boolean {
  if (gapIsOpen(read)) return true;
  const { state } = read;
  if (state.gapThrough === undefined) return false;
  if (!CANONICAL_RUN_ID_RE.test(id) || runTimeOf(id) <= state.gapThrough) return true;
  const held = ownOf(state.runs ?? {}, id) ?? ownOf(state.goneLinks ?? {}, id);
  return held?.unplaced === true;
}

/** Whether a line that could not be read withholds anything on this harness. */
function gapWithholds(read: ModelRead<RunsState>, options: RunMarksOptions): boolean {
  if (!gapIsOpen(read) && read.state.gapThrough === undefined) return false;
  return options.peopleHeld !== false || read.state.marksSeen === true;
}

/** Every link the model knows, from the run it names to the runs whose rows name it. */
type LinksIn = {
  /** By a run named as `parent`: the runs it started. */
  readonly started: ReadonlyMap<string, readonly string[]>;
  /** By a run named as `attemptOf` or `continues`: the runs that came after it. */
  readonly followed: ReadonlyMap<string, readonly string[]>;
};

function linksIn(state: RunsState): LinksIn {
  const started = new Map<string, string[]>();
  const followed = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, named: string, by: string): void => {
    const held = map.get(named);
    if (held === undefined) map.set(named, [by]);
    else held.push(by);
  };
  const read = (id: string, links: RunLinks | undefined): void => {
    for (const parent of links?.parents ?? []) add(started, parent, id);
    for (const source of links?.after ?? []) add(followed, source, id);
  };
  for (const [id, entry] of Object.entries(state.runs ?? {})) read(id, entry.links);
  for (const [id, links] of Object.entries(state.goneLinks ?? {})) read(id, links);
  return { started, followed };
}

/** Every run reached from `from` by `next`, `from` included, each `goes` one visited once. */
function reachedFrom(
  from: Iterable<string>,
  next: (id: string) => Iterable<readonly string[] | undefined>,
  goes: (id: string) => boolean = () => true,
): Set<string> {
  const seen = new Set<string>(from);
  const left = [...seen];
  for (let id = left.pop(); id !== undefined; id = left.pop()) {
    for (const list of next(id)) {
      for (const each of list ?? []) {
        if (seen.has(each) || !goes(each)) continue;
        seen.add(each);
        left.push(each);
      }
    }
  }
  return seen;
}

/**
 * The one rule of what a run's people mark reaches, for one read of the runs model.
 *
 * **A run's lineage** is the run itself and everything reached from it, over any number of
 * steps: each run its rows name as `parent`, `attemptOf` or `continues`, and each run whose
 * rows name it as `parent`. So a job's root and its loop, which is a run of its own, share a
 * class; a run started again, or continued, takes the class of the one before it, also when
 * the mark is written later; and a run never takes one from a run that came after it.
 *
 * **A run's class** is `people` when a run of its lineage is marked so itself; else
 * `undefined` when the model cannot vouch for one of them; else `restricted` when one is
 * marked so; else `internal`. The model vouches for a run it holds, and for one it pushed
 * out past {@link RUN_MODEL_MAX} by what it remembers. It does not for a run whose mark or
 * links it let go of, for one that names more than {@link RUN_LINKS_MAX} or that such a run
 * names as `parent`, for one a line it could not read may have been about
 * ({@link RunMarksOptions.peopleHeld}; any run, while the ledger ends in such a line), or,
 * when it stopped at its caps, for any. A run it never held has no row, and so no mark.
 *
 * **A supervisor execution** reads as the most sensitive class of every canonical run whose
 * rows name it, and `undefined` when one of those is not known or not vouched for.
 *
 * **Release** goes by `peopleOf`: a caller released for every run it lists may read what the
 * run or execution wrote (`releasedTo`). The list is `undefined` when the model cannot
 * vouch for the whole lineage: the record it misses may name a person the caller is not
 * released for, so that is withheld from every caller.
 *
 * Callers treat `undefined` as `people`: what cannot be read is never released. On a harness
 * with no marked run and no such unread line, links count for nothing and none is followed.
 * The links are read once, on the first question, and each run and execution is decided once.
 *
 * First consumers: hangar-server's run reads, its run, harness and Home streams and its
 * people checks, and {@link inheritedMarksOf}.
 */
export function runLineageOf(
  read: ModelRead<RunsState> | undefined,
  options: RunMarksOptions = {},
): RunLineage {
  if (read === undefined) {
    return {
      classOf: () => undefined,
      peopleOf: () => undefined,
      releasedTo: () => () => false,
    };
  }
  const { state } = read;
  const vouches = modelVouches(read);
  const gap = gapWithholds(read, options);
  const follows = state.marksSeen === true || gap;

  const ownFacts = (id: string): MarkFacts => {
    const own = ownRunFacts(state, vouches, id);
    if (!follows || !own.vouched) return own;
    const lost =
      linksOf(state, id)?.over === true || goneLinksLost(state, id) || (gap && gapCovers(read, id));
    return lost ? { ...own, vouched: false } : own;
  };

  let named: LinksIn | undefined;
  const linksTo = (): LinksIn => {
    named ??= linksIn(state);
    return named;
  };
  /** The runs a run's class is read from, one step away. */
  const cameFrom = (id: string) => {
    const links = linksOf(state, id);
    return [links?.parents, links?.after, linksTo().started.get(id)];
  };
  /** The runs a run's class reaches, one step away: the same steps, turned round. */
  const reaches = (id: string) => [
    linksOf(state, id)?.parents,
    linksTo().started.get(id),
    linksTo().followed.get(id),
  ];

  type Spread = Record<"people" | "restricted" | "unvouched", ReadonlySet<string>>;
  let spread: Spread | undefined;
  const spreadOf = (): Spread => {
    if (spread !== undefined) return spread;
    const { started, followed } = linksTo();
    // Every run with a link, in or out: another's class is its own.
    const linked = new Set<string>([...started.keys(), ...followed.keys()]);
    for (const lists of [...started.values(), ...followed.values()]) {
      for (const id of lists) linked.add(id);
    }
    const from = { people: [] as string[], restricted: [] as string[], unvouched: [] as string[] };
    for (const id of linked) {
      const own = ownFacts(id);
      if (own.people) from.people.push(id);
      if (own.restricted) from.restricted.push(id);
      if (!own.vouched) from.unvouched.push(id);
    }
    spread = {
      people: reachedFrom(from.people, reaches),
      restricted: reachedFrom(from.restricted, reaches),
      unvouched: reachedFrom(from.unvouched, reaches),
    };
    return spread;
  };

  const runFacts = (id: string): MarkFacts => {
    const own = ownFacts(id);
    if (!follows) return own;
    const { people, restricted, unvouched } = spreadOf();
    return {
      people: own.people || people.has(id),
      restricted: own.restricted || restricted.has(id),
      vouched: own.vouched && !unvouched.has(id),
    };
  };

  let byExecution: Map<string, string[]> | undefined;
  /** The runs the model knows whose rows name an execution. */
  const runsNaming = (execution: string): readonly string[] => {
    if (byExecution === undefined) {
      const index = new Map<string, string[]>();
      const add = (run: string, executions: readonly string[] | undefined): void => {
        if (!CANONICAL_RUN_ID_RE.test(run)) return;
        for (const each of executions ?? []) {
          const held = index.get(each);
          if (held === undefined) index.set(each, [run]);
          else held.push(run);
        }
      };
      for (const [run, entry] of Object.entries(state.runs ?? {})) add(run, entry.executions);
      for (const [run, gone] of Object.entries(state.goneExecutions ?? {})) {
        add(run, gone.executions);
      }
      byExecution = index;
    }
    return byExecution.get(execution) ?? [];
  };

  /** An execution's facts from its own entry: the marks of the runs naming it. */
  const entryFacts = (id: string, entry: ExecutionEntry | string | undefined): MarkFacts => {
    if (state.executions === undefined || typeof entry === "string") {
      return factsFrom(undefined, false);
    }
    const lost = state.executionMarksLost === true;
    if (entry !== undefined) {
      return factsFrom(entry.marked, vouches && entry.partial !== true && !lost);
    }
    // One no run names now may be one whose mark was let go of, or never raised.
    if (state.executionsGoneOver === true || lost) return factsFrom(undefined, false);
    return ownRunFacts(state, vouches, id);
  };

  let startedUnheld: string | undefined;
  let startedAsked = false;
  /**
   * The greatest id of a run whose executions the model let go of, that a run it knows names
   * as `parent`, and that does not read `internal`. That run may have named any execution it
   * let go of a run of: what its loop read is that execution's too.
   */
  const startedNotInternal = (): string | undefined => {
    if (startedAsked) return startedUnheld;
    startedAsked = true;
    const { goneExecutionsMax } = state;
    if (goneExecutionsMax === undefined) return undefined;
    for (const parent of linksTo().started.keys()) {
      if (parent > goneExecutionsMax) continue;
      if (startedUnheld !== undefined && parent <= startedUnheld) continue;
      if (ownOf(state.runs ?? {}, parent) !== undefined) continue;
      if (ownOf(state.goneExecutions ?? {}, parent) !== undefined) continue;
      if (classFrom(runFacts(parent)) !== "internal") startedUnheld = parent;
    }
    return startedUnheld;
  };

  const readExecution = (id: string): MarkFacts => {
    const entry = executionEntryOf(state, id);
    const own = entryFacts(id, entry);
    if (!follows) return own;
    let { people, restricted, vouched } = own;
    if (entry === undefined) {
      vouched &&= state.executionsUnlisted !== true;
      // The line that could not be read may have been the one that named it.
      if (gap && runsNaming(id).length === 0) vouched = false;
    } else if (typeof entry !== "string") {
      vouched &&= entry.unlisted !== true;
      const { letGoFrom } = entry;
      if (letGoFrom !== undefined) {
        vouched &&= !goneLinksLost(state, letGoFrom) && !(gap && gapCovers(read, letGoFrom));
        vouched &&= letGoFrom > (startedNotInternal() ?? "");
      }
    }
    for (const run of runsNaming(id)) {
      const facts = runFacts(run);
      people ||= facts.people;
      restricted ||= facts.restricted;
      vouched &&= facts.vouched;
    }
    return { people, restricted, vouched };
  };

  const executionsRead = new Map<string, MarkFacts>();
  /** An execution's facts, worked out once: a stream asks for them at every line it sends. */
  const executionFacts = (id: string): MarkFacts => {
    const known = executionsRead.get(id);
    if (known !== undefined) return known;
    const facts = readExecution(id);
    executionsRead.set(id, facts);
    return facts;
  };

  const lists = new Map<string, readonly string[] | undefined>();
  const listOf = (id: string): readonly string[] | undefined => {
    const execution = EXECUTION_RUN_ID_RE.test(id);
    const facts = execution ? executionFacts(id) : runFacts(id);
    const entry = execution ? executionEntryOf(state, id) : undefined;
    const kept = typeof entry === "object" ? entry : undefined;
    if (!follows && kept !== undefined && facts.people) {
      return kept.partial === true ? undefined : kept.people;
    }
    if (!facts.vouched) return undefined;
    if (!facts.people) return [];
    if (!follows) return [id];
    // Only a run a mark reaches can lead back to one that holds it.
    const { people } = spreadOf();
    const lineage = reachedFrom(execution ? runsNaming(id) : [id], cameFrom, (run) =>
      people.has(run),
    );
    const marked = [...lineage].filter((run) => ownFacts(run).people);
    return [...new Set([...(kept?.people ?? []), ...marked])];
  };

  const peopleOf = (id: string): readonly string[] | undefined => {
    if (!lists.has(id)) lists.set(id, listOf(id));
    return lists.get(id);
  };

  const releasedTo = (released: (run: string) => boolean): ((id: string) => boolean) => {
    const answers = new Map<string, boolean>();
    const may = (run: string): boolean => {
      let answer = answers.get(run);
      if (answer === undefined) {
        answer = released(run);
        answers.set(run, answer);
      }
      return answer;
    };
    // Each run asked about, or one a run asked about came from: whether a marked run of its
    // lineage is not released.
    const clear = new Set<string>();
    const kept = new Set<string>();
    const decided = (run: string): boolean => clear.has(run) || kept.has(run);
    const decide = (runs: readonly string[]): void => {
      const lineage = reachedFrom(
        runs.filter((run) => !decided(run)),
        cameFrom,
        (run) => !decided(run),
      );
      const refused = [...lineage].filter((run) => ownFacts(run).people && !may(run));
      for (const run of reachedFrom(refused, reaches, (each) => !kept.has(each))) kept.add(run);
      for (const run of lineage) if (!kept.has(run)) clear.add(run);
    };
    const executions = new Map<string, boolean>();
    const executionReleased = (id: string): boolean => {
      const entry = executionEntryOf(state, id);
      const named = typeof entry === "object" ? (entry.people ?? []) : [];
      const runs = runsNaming(id);
      decide(runs);
      return named.every(may) && runs.every((run) => clear.has(run));
    };
    return (id) => {
      const execution = EXECUTION_RUN_ID_RE.test(id);
      const facts = execution ? executionFacts(id) : runFacts(id);
      if (!facts.people || !facts.vouched) return false;
      if (!follows) {
        const people = peopleOf(id);
        return people !== undefined && people.length > 0 && people.every(may);
      }
      if (!execution) {
        decide([id]);
        return clear.has(id);
      }
      let answer = executions.get(id);
      if (answer === undefined) {
        answer = executionReleased(id);
        executions.set(id, answer);
      }
      return answer;
    };
  };

  return {
    classOf: (id) => classFrom(EXECUTION_RUN_ID_RE.test(id) ? executionFacts(id) : runFacts(id)),
    peopleOf,
    releasedTo,
  };
}

/**
 * What a runs read model can say of a run's or an execution's sensitivity:
 * {@link runLineageOf}'s class, `undefined` when it cannot vouch for it.
 *
 * First consumers: hangar-server's harness and Home streams.
 */
export function runMarksOf(
  read: ModelRead<RunsState> | undefined,
  options?: RunMarksOptions,
): (id: string) => EventSensitivity | undefined {
  return runLineageOf(read, options).classOf;
}

/**
 * The `people`-marked runs a supervisor execution owes its class to: `[]` when the model
 * vouches that there is none, `undefined` when it cannot list them all. A reader released
 * for every run listed may read what the execution itself wrote.
 */
export function executionPeopleOf(
  read: ModelRead<RunsState> | undefined,
  options?: RunMarksOptions,
): (execution: string) => readonly string[] | undefined {
  return runLineageOf(read, options).peopleOf;
}

/**
 * Whether a runs read model may not know of a run, or of the session a run named: it cannot
 * be read, it is behind, it let go of a mark (or knows a mark row's run but not its
 * session), it let go of a run's links on a harness with a marked run, or a line that could
 * not be read may have been the one that named it.
 *
 * First consumer: hangar-server's people checks on a session with no transcript left.
 */
export function mayMissRunsOf(
  read: ModelRead<RunsState> | undefined,
  options: RunMarksOptions = {},
): boolean {
  if (read === undefined || read.stale) return true;
  const { state } = read;
  return (
    state.truncated === true ||
    state.goneMarksMax !== undefined ||
    state.goneMarksOver === true ||
    state.goneMarksSessionless === true ||
    (state.marksSeen === true && state.goneLinksMax !== undefined) ||
    gapWithholds(read, options)
  );
}

/**
 * Whether a runs read model holds a run, or remembers its mark or where it came from after
 * pushing it out: its class is then read from that run's own records.
 *
 * First consumer: hangar-server's people checks, which decide a run with no rows (a
 * sub-agent's) by the run that started it.
 */
export function runKnownOf(read: ModelRead<RunsState> | undefined): (run: string) => boolean {
  if (read === undefined) return () => false;
  const { runs, goneMarks, goneLinks } = read.state;
  return (run) =>
    (runs !== undefined && ownOf(runs, run) !== undefined) ||
    (goneMarks !== undefined && ownOf(goneMarks, run) !== undefined) ||
    (goneLinks !== undefined && ownOf(goneLinks, run) !== undefined);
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

/** One build as the overview keeps it; `gen` says which of its moves was folded last. */
export type OverviewDeployment = {
  state: string;
  specHash?: string;
  activatedAt?: string;
  gen?: number;
};

export type OverviewState = {
  /** Each run's newest state, by id, oldest-seen first. */
  runStates: Record<string, OverviewRun>;
  lastRun?: { id: string; state: string; at?: string };
  /** Each deployment's state and spec hash, by id. */
  deployments: Record<string, OverviewDeployment>;
  /** Open decisions, tool approvals and `dec_` ones, by id, with the line that opened each. */
  open: Record<string, { eid?: string; gen?: number }>;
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
        state.deployments[id] = overviewDeploymentOf(record, to, prior);
        return state;
      }
      case "decisions": {
        const id = record["id"];
        const to = record["state"];
        if (!isId("dec", id) || typeof to !== "string") return state;
        if (to === "pending") {
          if (!Object.hasOwn(state.open, id as string)) {
            state.open[id as string] = { ...(eid !== undefined ? { eid } : {}), ...genOf(record) };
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

const genOf = (record: LedgerRecord): { gen?: number } => {
  const gen = record["gen"];
  return Number.isSafeInteger(gen) ? { gen: gen as number } : {};
};

function overviewDeploymentOf(
  record: LedgerRecord,
  state: string,
  prior: OverviewDeployment | undefined,
): OverviewDeployment {
  const artifact = record["artifact"] as { specHash?: unknown } | undefined;
  const specHash = typeof artifact?.specHash === "string" ? artifact.specHash : prior?.specHash;
  const activatedAt =
    typeof record["activatedAt"] === "string" ? record["activatedAt"] : prior?.activatedAt;
  return {
    state,
    ...(specHash !== undefined ? { specHash } : {}),
    ...(activatedAt !== undefined ? { activatedAt } : {}),
    ...genOf(record),
  };
}

/**
 * An overview with its builds and open decisions as their newest moves leave them, also while a
 * move has no line yet: the lines are all a projection is folded from. Answers `state` itself when
 * none has moved since.
 *
 * First consumer: Home's overview row of a harness.
 */
export function standingOverview(state: OverviewState, harnessDir: string): OverviewState {
  const builds = movedSince(
    deploymentsLedger(harnessDir),
    Object.entries(state.deployments)
      .filter(
        ([, build]) => !(MACHINES.deployment.terminal as readonly string[]).includes(build.state),
      )
      .map(([id, build]) => [id, build.gen ?? 0]),
  );
  const decided = movedSince(
    decisionsLedger(harnessDir),
    Object.entries(state.open)
      .filter(([id]) => isId("dec", id))
      .map(([id, open]) => [id, open.gen ?? 0]),
  );
  if (builds.size + decided.size === 0) return state;
  const deployments: OverviewState["deployments"] = idMap(state.deployments);
  for (const [id, record] of builds) {
    const to = record["state"];
    if (typeof to !== "string") continue;
    deployments[id] = overviewDeploymentOf(record, to, ownOf(state.deployments, id));
  }
  const open: OverviewState["open"] = idMap(state.open);
  for (const [id, record] of decided) if (record["state"] !== "pending") delete open[id];
  return { ...state, deployments, open };
}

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
 * no event id, people mark or link to the run they came from) is not read as this one: the
 * next pass rebuilds it.
 */
export const PROJECTION_FILE_V = 3;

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
  /** Which sources it is behind: those whose read stopped before their end. */
  readonly behind?: readonly CursorSource[];
  /**
   * A source ends in a line with no newline. It is part of no state: the next read finds it
   * whole, or, once a later append has closed it, a line that cannot be read.
   */
  readonly torn?: true;
};

/** What a read folds in memory past a projection's cursor, or from the start without one. */
export const READ_CAPS: ResumeCaps = { maxLines: 5_000, maxBytes: 8 * 1024 * 1024 };

function needsRebuild(answer: ResumeAnswer): boolean {
  return answer.items.some(
    (item) => item.kind === "reset" || (item.kind === "gap" && item.reason === "evicted"),
  );
}

/**
 * The sources a resume stopped short in: one that read as many lines as it may, or whose read
 * ended before the source did (a byte cap, or a file that could not be opened). A row that
 * lands while the others are read is a later one: the answer has every row there was.
 */
function hitCaps(
  answer: ResumeAnswer,
  caps: ResumeCaps,
  sources: ResumeSources,
): Pick<ModelRead<unknown>, "stale" | "behind"> {
  const per = new Map<CursorSource, number>();
  for (const item of answer.items) per.set(item.source, (per.get(item.source) ?? 0) + 1);
  const full = [...per].filter(([, count]) => count >= caps.maxLines).map(([source]) => source);
  const behind = [...new Set([...full, ...sourcesBehind(sources, answer)])];
  return behind.length > 0 ? { stale: true, behind } : { stale: false };
}

/** Whether a vector has read into a segment past `end`'s. */
function readPast(vector: CursorSources | undefined, end: TornEnd): boolean {
  return (vector?.[end.source] ?? []).some((at) => at.seg > end.seg && at.off > 0);
}

/** Whether a source ends in a line with no newline: no line was read after it. */
function endsTorn(answer: ResumeAnswer): boolean {
  return answer.torn.some((end) => !readPast(answer.next, end));
}

/**
 * What a resume read past `from`, for a fold. A segment that ends in a line with no newline,
 * with a newer one after it, stays so: writers append to the newest. That line is given as
 * one that cannot be read, once, before the first line of the newer segment.
 */
function itemsOf(answer: ResumeAnswer, from: CursorSources | undefined): readonly ResumeItem[] {
  const closed = answer.torn.filter((end) => readPast(answer.next, end) && !readPast(from, end));
  if (closed.length === 0) return answer.items;
  const out: ResumeItem[] = [...answer.items];
  for (const { source, seg, off, end } of closed) {
    const next = out.findIndex(
      (item) =>
        item.source === source &&
        item.kind !== "reset" &&
        (item.kind === "line" ? item.seg : item.from.seg) > seg,
    );
    out.splice(next === -1 ? out.length : next, 0, {
      kind: "gap",
      source,
      from: { seg, off },
      to: { seg, off: end },
      reason: "unreadable",
      after: { seg, off, tail: "" },
    });
  }
  return out;
}

function foldAll<S>(
  projection: Pick<Projection<S>, "fold">,
  state: S,
  items: readonly ResumeItem[],
  now: number,
  eidOf?: (item: ResumeItem & { kind: "line" }) => string,
): S {
  let out = state;
  for (const item of items) {
    out = projection.fold(out, item, item.kind === "line" ? eidOf?.(item) : undefined, now);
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
  let state = foldAll(projection, projection.empty(), itemsOf(answer, undefined), now);
  if (projection.refresh !== undefined) state = projection.refresh(state, harnessDir, now);
  return {
    state,
    freshness: "direct-fold",
    ...hitCaps(answer, caps, sources),
    ...(endsTorn(answer) ? { torn: true as const } : {}),
  };
}

/**
 * A harness's runs read model folded from the whole run ledger, one {@link PASS_CAPS} batch
 * at a time, however long it is: what a head reads before it writes from a recorded run. A
 * final line with no newline is an end, as every read has it, and is said. `stale` when a
 * file or folder could not be opened, or the ledger changed under the read twice. Never
 * writes.
 *
 * First consumer: {@link planRerun}, for a head that has no read of the model.
 */
export function wholeRunsRead(harnessDir: string, now: number = Date.now()): ModelRead<RunsState> {
  const sources = RUNS_PROJECTION.sources(harnessDir);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let state = RUNS_PROJECTION.empty();
    let cursor: CursorSources | undefined;
    for (;;) {
      const answer = resume(sources, cursor, PASS_CAPS);
      if (needsRebuild(answer)) break;
      state = foldAll(RUNS_PROJECTION, state, itemsOf(answer, cursor), now);
      const shut = answer.items.some((item) => item.kind === "gap" && !skipsLine(item));
      const ended = answer.items.length === 0 && sameJson(answer.next, cursor);
      if (shut || ended) {
        return {
          state,
          freshness: "direct-fold",
          stale: shut,
          ...(endsTorn(answer) ? { torn: true as const } : {}),
        };
      }
      cursor = answer.next;
    }
  }
  return { state: RUNS_PROJECTION.empty(), freshness: "direct-fold", stale: true };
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
  let short: ReturnType<typeof hitCaps> = { stale: false };
  let torn = false;
  if (!positionsAtEnd(sources, saved.file.cursor)) {
    const answer = resume(sources, saved.file.cursor, caps);
    if (needsRebuild(answer)) return undefined;
    state = foldAll(projection, state, itemsOf(answer, saved.file.cursor), now);
    short = hitCaps(answer, caps, sources);
    torn = endsTorn(answer);
  }
  if (projection.refresh !== undefined) state = projection.refresh(state, harnessDir, now);
  return { state, freshness: "projection", ...short, ...(torn ? { torn: true as const } : {}) };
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
  fold(state: S, item: ResumeItem, eid?: string, now?: number): S;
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
  now: number,
  eidOf: (item: ResumeItem & { kind: "line" }) => string,
): PassAnswer<S> {
  const present = saved.state === "present";
  let state = present ? structuredClone(saved.file.state) : projection.empty();
  let cursor: CursorSources = present ? saved.file.cursor : {};
  let moved = !present;
  // A saved file of another shape, or one that cannot be read, is built again from the start.
  let rebuilt = saved.state === "unreadable";
  if (!present || !positionsAtEndChecked(sources, cursor)) {
    let from = present ? cursor : undefined;
    let answer = resume(sources, from, caps);
    if (needsRebuild(answer)) {
      rebuilt = true;
      state = projection.empty();
      from = undefined;
      answer = resume(sources, from, caps);
    }
    state = foldAll(projection, state, itemsOf(answer, from), now, eidOf);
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
          now,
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
      const eids = eidsFor("home", hangarRoot, sources);
      const pass = passOne(projection, saved, sources, caps, now, eids);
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
