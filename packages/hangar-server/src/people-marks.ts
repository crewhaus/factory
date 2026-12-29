/**
 * The one people check: whether what a conversation, or a run of it, wrote may reach a
 * caller. Asked by Home's session, transcript, raw file, run-detail, proof and review routes,
 * the v1 inspections, proofs and streams, the attention list, search, the requests a person
 * decides, and the restore of working memory. A route that comes to serve such content asks it too.
 *
 * Two rules keep a conversation private, and this answers for both:
 *
 * - **The people mark of its runs.** A run's class is its lineage's, as the harness's runs
 *   read model vouches for it (control-service `runLineageOf`): the most sensitive mark of
 *   the run and of every run it came from. A run the model cannot vouch for is read as
 *   `people`. A `people` run is shown only to a caller the people domain releases every
 *   marked run of that lineage to (`peopleAllowed` on each run's ref), and to no one when the
 *   model cannot list them all. Nothing here keeps a second rule.
 * - **The touched records.** A conversation that used private profile notes, and every run of
 *   it, is kept from every caller (`sessions.ts` `touchedOf` and `touchedKept`).
 *
 * How it reads:
 *
 * - **One read.** The runs read model is read once per check built here, and every run the
 *   check is asked about is decided from that read. The touched records are read once per
 *   holder, on the first question that needs them, and again only when they changed.
 * - **Fail closed.** No request access is no release; a session whose records cannot be
 *   read is withheld; an execution the model cannot vouch for is withheld whole, and so is
 *   each one that had not ended before the first recorded use of a touched run or
 *   conversation that can't be placed; and when the touched records cannot be read whole,
 *   every conversation of the harness is withheld.
 *
 * What a run is (its row, id, state, and its place in a count or a list) goes by the mark
 * alone: {@link PeopleMarks.listed}.
 *
 * The access is the request's own, read once in the route and passed in: a live feed's
 * listener is not sure to run inside the request's scope, so it never reads it per frame.
 */
import {
  CANONICAL_RUN_ID_RE,
  EXECUTION_RUN_ID_RE,
  type EventSensitivity,
  SESSION_ID_RE,
} from "@crewhaus/control-contract";
import {
  type RunStart,
  type RunStarters,
  holdsPeopleRecords,
  type readTouchedSessions,
  runStartersIn,
  startedByNothing,
} from "@crewhaus/control-records";
import {
  type ModelRead,
  type RunEntry,
  type RunsState,
  mayMissRunsOf,
  runKnownOf,
  runNamesExecutionOf,
  runRefOf,
} from "@crewhaus/control-service";
import { type RunForensics, readRunLedger } from "@crewhaus/harness-supervisor";
import { type LoadedRun, loadRun, stampParentsOf } from "@crewhaus/run-inspect";
import { PEOPLE_SENSITIVITY, type RequestAccess } from "./access";
import { readHarnessEnvFiles } from "./env-file";
import type { RunDetail } from "./runs";
import {
  type PeopleTouchedRead,
  type TouchedWhy,
  peopleWithheldMessage,
  reachableSessionRoot,
  sessionLogRootsOf,
  touchedKept,
  touchedOf,
} from "./sessions";
import { lineageOfRead, runsReadOf } from "./v1/runs";

/** What a people check reads with: Home's root and its clock. */
export type PeopleMarkDeps = {
  readonly hangarRoot: string;
  readonly now: () => number;
  /** How the touched records are read. Default: control-records `readTouchedSessions`. */
  readonly readTouched?: typeof readTouchedSessions;
  /** How the session logs say who started a run. Default: control-records `runStartersIn`. */
  readonly readStarters?: typeof runStartersIn;
};

/**
 * Why something is withheld: a run's people mark, not released to this caller; private
 * profile notes; or that whether it used any can't be told.
 */
export type PeopleWhy = "mark" | TouchedWhy;

type SessionRecords = Pick<LoadedRun, "sessionRuns" | "lines" | "gaps">;

/** One read of a harness's runs model, answering every people question one route asks. */
export type PeopleMarks = {
  /**
   * The class of a run, or of a supervisor execution, its lineage's, as the model vouches
   * for it; `people` when it cannot.
   */
  mark(id: string): EventSensitivity;
  /** Whether the model vouches for that class. */
  vouched(id: string): boolean;
  /** Whether a run, or an execution, may be listed to this caller, by its mark alone. */
  listed(id: string): boolean;
  /** Whether a run, or an execution, belongs to a conversation that used profile notes. */
  touched(id: string): TouchedWhy | undefined;
  /**
   * Whether a trace line names a run or a conversation that used profile notes as its own.
   * Such a line is withheld whoever it would otherwise belong to.
   */
  lineTouched(record: unknown): TouchedWhy | undefined;
  /** Why what a run or an execution wrote is withheld; `undefined` when it is shown. */
  why(id: string): PeopleWhy | undefined;
  /** Whether this caller may read what a run or an execution wrote. */
  shown(id: string): boolean;
  /** Whether the model holds a run, or remembers its mark or where it came from. */
  known(run: string): boolean;
  /**
   * The run whose class decides `run`: `run` itself when the model holds it or remembers
   * its mark or its links, else the nearest run the `parents` map says started it that the
   * model does (a sub-agent's run has no rows of its own), else the last run that map names.
   */
  ownerOf(run: string, parents: ReadonlyMap<string, string>): string;
  /**
   * Why what a run wrote is withheld, for a run that may have no rows of its own: decided by
   * {@link ownerOf} when the model knows that run, else by what the session logs say started
   * it. One they cannot place is withheld, unless nothing on the harness is kept from this
   * caller ({@link keepsSomething}).
   */
  ranFor(run: string, parents: ReadonlyMap<string, string>): PeopleWhy | undefined;
  /** The runs the model holds, or remembers a mark or links of, whose rows name this session. */
  runsOfSession(session: string): readonly string[];
  /**
   * The conversations the model has for a run; `undefined` when it cannot say, for one it
   * does not hold and remembers no conversation of.
   */
  conversationsOf(run: string): readonly string[] | undefined;
  /** The model cannot say that no run it does not know of names a session. */
  readonly mayMissRuns: boolean;
  /**
   * Whether anything a conversation of this harness wrote is, or may be, kept from this
   * caller. False on a harness with no people records whose run model is up to date.
   */
  readonly keepsSomething: boolean;
  /**
   * Why a conversation is withheld, from the records alone; its transcript is not read.
   * `evicted`: what stands for one whose transcript may be gone, such as its summary. Where
   * something is kept from this caller, that one is also decided by the runs the session logs
   * have a stamp of in it, and by what they say started it, as {@link sessionWithheld} decides
   * one that is there.
   */
  session(session: string, evicted: boolean): PeopleWhy | undefined;
  /**
   * Why a conversation is withheld, its transcript read too: `loaded` when it is already.
   * The runs naming it are those its records name (the transcript's run stamps, then the
   * runs whose ledger rows name it), every run the model knows of whose rows name it, and,
   * where something is kept from this caller, whatever the session logs say started it. One
   * whose own transcript begins with the stamp of a run that names no parent, or the root of a
   * job, before any message, was started by nothing else, and no other log is asked about it.
   */
  sessionWithheld(session: string, loaded?: SessionRecords): PeopleWhy | undefined;
  /**
   * Why the proof bundles filed under an id are withheld: a conversation's by the
   * conversation, a research run's by the runs that name it. A research run no run names is
   * withheld where anything is kept from this caller.
   */
  proof(id: string): PeopleWhy | undefined;
  /** What this caller may read of a supervisor execution's trace and output. */
  execution(execution: string): ExecutionShown;
};

/** What a caller may read of one supervisor execution. */
export type ExecutionShown = {
  /** A trace event: its own run's (see {@link traceOwnerOf}), else the execution's. */
  event(record: unknown): boolean;
  /** What the execution itself wrote (its output, its prose tail). */
  readonly prose: boolean;
};

/**
 * The run a trace line of a supervisor execution belongs to: its `runId` when the runs
 * read model holds that run and that run's rows name this execution; otherwise the
 * execution itself, whose mark is the most sensitive of every run naming it. A trace line
 * naming any other run (a sub-agent's, say) is the execution's.
 *
 * First consumers: Home's run detail and live feed, and the `api/v1` execution stream.
 */
export function traceOwnerOf(
  read: ModelRead<RunsState> | undefined,
  execution: string,
): (record: unknown) => string {
  const names = runNamesExecutionOf(read);
  return (record) => {
    const owner =
      typeof record === "object" && record !== null
        ? (record as Readonly<Record<string, unknown>>)["runId"]
        : undefined;
    return typeof owner === "string" && CANONICAL_RUN_ID_RE.test(owner) && names(owner, execution)
      ? owner
      : execution;
  };
}

/**
 * The marks an execution's lines carry, from one read of the runs model: its own lines the
 * execution's, each trace line its owner's ({@link traceOwnerOf}); `people` for a mark the
 * model cannot vouch for, and for a trace line of a conversation that used private profile
 * notes. `holder` keeps the touched records between two calls ({@link touchedOf}).
 *
 * First consumer: the `api/v1` execution stream, once per batch.
 */
export function executionMarksOf(
  deps: PeopleMarkDeps,
  harness: string,
  dir: string,
  execution: string,
  holder: object = {},
): { readonly own: EventSensitivity; trace(record: unknown): EventSensitivity } {
  const read = runsReadOf(deps, harness, dir);
  const marks = marksFrom(read, deps, undefined, harness, dir, holder);
  const owner = traceOwnerOf(read, execution);
  return {
    own: marks.mark(execution),
    trace(record) {
      const by = owner(record);
      const kept = marks.lineTouched(record) ?? marks.touched(by);
      return kept !== undefined ? "people" : marks.mark(by);
    },
  };
}

/** How many starts back a run with no rows of its own is followed. */
const STARTS_FOLLOWED = 32;

/** {@link RunStarters}, and by a conversation the runs whose stamps are in it. */
type StartersRead = RunStarters & { readonly runsIn: ReadonlyMap<string, readonly string[]> };

/** What the session logs say of who started what, by the touched records it was read beside. */
const startersRead = new WeakMap<PeopleTouchedRead, StartersRead | null>();

/** When each execution asked about ended, by the touched records it was read beside. */
const executionsRead = new WeakMap<PeopleTouchedRead, Map<string, number>>();

/** The runs each conversation's log has a stamp of. */
function runsInOf({ stamps }: RunStarters): ReadonlyMap<string, readonly string[]> {
  const runsIn = new Map<string, string[]>();
  for (const [run, { sessions }] of stamps) {
    for (const session of sessions) {
      const held = runsIn.get(session);
      if (held === undefined) runsIn.set(session, [run]);
      else held.push(run);
    }
  }
  return runsIn;
}

/**
 * The people checks for one caller on one harness, from one read of its runs model. An
 * `undefined` access releases nothing. `holder` is what keeps the touched records: the
 * request's access, so one request reads them once; a feed or a stream passes its own.
 */
export function peopleMarksOf(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
  holder: object = access ?? {},
): PeopleMarks {
  return marksFrom(runsReadOf(deps, harness, dir), deps, access, harness, dir, holder);
}

function marksFrom(
  read: ModelRead<RunsState> | undefined,
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
  holder: object,
): PeopleMarks {
  const { classOf, releasedTo } = lineageOfRead(dir, read);
  const known = runKnownOf(read);
  const runs = read?.state.runs ?? {};
  const goneMarks = read?.state.goneMarks ?? {};
  const goneLinks = read?.state.goneLinks ?? {};
  const goneExecutions = read?.state.goneExecutions ?? {};
  const own = <T>(map: Readonly<Record<string, T>>, id: string): T | undefined =>
    Object.hasOwn(map, id) ? map[id] : undefined;
  /** Released for every marked run a run or execution that reads `people` owes that to. */
  const released = releasedTo(
    (run) => access?.peopleAllowed({ ref: runRefOf(harness, run), sensitivity: "people" }) === true,
  );
  const mark = (id: string): EventSensitivity => classOf(id) ?? "people";
  const listed = (id: string): boolean => mark(id) !== "people" || released(id);

  const caller = { access, harness };
  let touchedRead: PeopleTouchedRead | undefined;
  const records = (): PeopleTouchedRead => {
    touchedRead ??= touchedOf(holder, dir, deps.readTouched);
    return touchedRead;
  };
  const noneTouched = (): boolean => {
    const { touched, runs: named, undetermined } = records();
    return !undetermined && touched.size === 0 && named.size === 0;
  };
  const sessionTouched = (session: string) => touchedKept(records(), { session }, caller);

  /** The conversations a run's kept records name. */
  const sessionsNamed = (run: string): string[] => {
    const named = [
      own(runs, run)?.start?.["session"],
      own(goneMarks, run)?.session,
      own(goneLinks, run)?.session,
    ];
    return [...new Set(named.filter((each): each is string => typeof each === "string"))];
  };
  const conversationsOf = (run: string): readonly string[] | undefined => {
    const named = sessionsNamed(run);
    const held = own(runs, run);
    return named.length > 0 || (held !== undefined && held.partial !== true) ? named : undefined;
  };

  const runsTouched = new Map<string, TouchedWhy | undefined>();
  /**
   * Whether a run, a conversation of it, or a run that started it is touched. The records
   * name every run there was when they were read; a run that started since is found by its
   * conversation and by the runs it came from.
   */
  const runTouched = (run: string): TouchedWhy | undefined => {
    if (noneTouched()) return undefined;
    if (runsTouched.has(run)) return runsTouched.get(run);
    let why: TouchedWhy | undefined;
    const seen = new Set([run]);
    for (const at of seen) {
      if (runsTouched.has(at)) {
        why = runsTouched.get(at);
        if (why !== undefined) break;
        continue;
      }
      why = touchedKept(records(), { run: at }, caller);
      for (const session of sessionsNamed(at)) why ??= sessionTouched(session);
      const links = own(runs, at)?.links ?? own(goneLinks, at);
      // Its rows named more runs than are kept: one of the others may be touched.
      if (links?.over === true) why ??= "undetermined";
      if (why !== undefined) break;
      for (const parent of links?.parents ?? []) seen.add(parent);
    }
    runsTouched.set(run, why);
    return why;
  };

  /**
   * Who started each run, as the session logs say; `null` when they cannot be read. Kept with
   * the touched records they are asked beside, so a feed walks the logs again only when those
   * changed.
   */
  const starters = (): StartersRead | null => {
    const beside = records();
    let kept = startersRead.get(beside);
    if (kept === undefined) {
      const roots = sessionLogRootsOf(dir);
      const found = roots === undefined ? undefined : (deps.readStarters ?? runStartersIn)(roots);
      kept = found === undefined ? null : { ...found, runsIn: runsInOf(found) };
      startersRead.set(beside, kept);
    }
    return kept;
  };

  const isExecution = (id: string): boolean => EXECUTION_RUN_ID_RE.test(id);

  /**
   * Whether where a run ran is told by itself: by the model, which holds it or remembers what
   * it let go of, or by a row the touched records found of it, which the model has seen.
   */
  const executionsKnown = (run: string): boolean => {
    const max = read?.state.goneExecutionsMax;
    return (
      known(run) ||
      own(goneExecutions, run) !== undefined ||
      (max !== undefined && CANONICAL_RUN_ID_RE.test(run) && run <= max) ||
      (records().runs.has(run) && !records().rowless.has(run))
    );
  };
  /**
   * The runs whose rows say where a run or a conversation ran; `undefined` when none do. The
   * rows of a conversation in `rowless` say where its other runs ran, not that one.
   */
  const rowsOf = (at: string): readonly string[] | undefined => {
    if (!SESSION_ID_RE.test(at)) return executionsKnown(at) ? [at] : undefined;
    const { rowless } = records();
    if (rowless.has(at)) return undefined;
    const named = runsOfSession(at);
    return named.length > 0 ? named : undefined;
  };

  /**
   * Every way back from `id` followed, a step at a time as `back` says: the runs with rows
   * they end at. `undefined` when one does not end at any, or is longer than is followed.
   */
  const endsOf = (
    id: string,
    back: (at: string) => readonly string[],
  ): ReadonlySet<string> | undefined => {
    const ends = new Set<string>();
    /** What each was a step back from, and what a way back that ends goes through. */
    const cameFrom = new Map<string, string[]>();
    const ended = new Set<string>();
    const seen = new Set([id]);
    let level = [id];
    for (let step = 0; level.length > 0; step += 1) {
      if (step > STARTS_FOLLOWED) return undefined;
      const next: string[] = [];
      for (const at of level) {
        const rows = rowsOf(at);
        if (rows !== undefined) {
          ended.add(at);
          for (const run of rows) ends.add(run);
          // A run's own rows say all of where it ran; a conversation may have a start with none.
          if (!SESSION_ID_RE.test(at)) continue;
        }
        for (const by of back(at)) {
          const held = cameFrom.get(by);
          if (held === undefined) cameFrom.set(by, [at]);
          else held.push(at);
          if (seen.has(by)) continue;
          seen.add(by);
          next.push(by);
        }
      }
      level = next;
    }
    // One with no rows and no start ends nowhere, and so do those that name only each other.
    for (const at of ended) for (const each of cameFrom.get(at) ?? []) ended.add(each);
    return ended.size === seen.size ? ends : undefined;
  };

  /**
   * Where a touched run or conversation whose rows did not say ran: the runs whose rows name
   * the executions. The first that answers decides: a run's own rows, once they land; the run its
   * touched row names as its parent, by that run's rows, or by its own parent in turn; the
   * session logs, when all of them could be read and every way back ends at rows. Otherwise
   * `undefined`: it can't be placed, and nor can a conversation whose own log holds a use, or a
   * later stamp, of a run nothing names, whatever is known of its other runs.
   *
   * Each run that carried a touched conversation on is asked about by itself. Its row in
   * `touched.jsonl` names it, whether or not the conversation's log is still there.
   */
  const placedAt = (id: string): ReadonlySet<string> | undefined => {
    if (records().rowless.get(id)?.unstamped === true) return undefined;
    const byParent = endsOf(id, (at) => records().rowless.get(at)?.parents ?? []);
    if (byParent !== undefined) return byParent;
    const logs = starters();
    if (logs === null || logs.unread > 0 || logs.truncated) return undefined;
    return endsOf(id, (at) => [
      ...(logs.starts.get(at) ?? []).map((start) => start.run ?? start.session),
      ...(logs.runsIn.get(at) ?? []),
    ]);
  };

  /**
   * When an execution ended, as the supervisor's run ledger says. One with no row there, no
   * end (Home was gone before it could write one, say), or a start or an end that can't be
   * read has not ended. Kept with the touched records, which were read before: one that had
   * not ended then ended after every use they name.
   */
  const endOf = (execution: string): number => {
    const beside = records();
    let kept = executionsRead.get(beside);
    if (kept === undefined) {
      kept = new Map();
      executionsRead.set(beside, kept);
    }
    let end = kept.get(execution);
    if (end === undefined) {
      const row = readRunLedger(dir).find(({ runId }) => runId === execution);
      if (row === undefined) return Number.POSITIVE_INFINITY;
      const [from, to] = [Date.parse(row.startedAt), Date.parse(row.endedAt ?? "")];
      end = Number.isNaN(from) || Number.isNaN(to) ? Number.POSITIVE_INFINITY : to;
      kept.set(execution, end);
    }
    return end;
  };

  /**
   * The executions of what is touched, whether there may be more than these, and the first
   * use recorded of anything that can't be placed: it may have run, and gone on, in every
   * execution that had not ended before then.
   */
  let executionsTouched:
    | {
        readonly ids: ReadonlySet<string>;
        readonly over: boolean;
        readonly unplacedSince: number | undefined;
      }
    | undefined;
  const touchedExecutions = (): NonNullable<typeof executionsTouched> => {
    const ran = new Set<string>();
    let unplacedSince: number | undefined;
    const ids = new Set<string>();
    for (const [id, { used }] of records().rowless) {
      const placed = placedAt(id);
      if (placed !== undefined) for (const run of placed) ran.add(run);
      // The answer is the same for every execution then, whatever the rest say.
      else if (used === undefined) return { ids, over: true, unplacedSince };
      else unplacedSince = Math.min(unplacedSince ?? used, used);
    }
    const all = new Set([...Object.keys(runs), ...Object.keys(goneExecutions), ...records().runs]);
    for (const run of all) if (runTouched(run) !== undefined) ran.add(run);
    let over = false;
    for (const run of ran) {
      const [held, gone] = [own(runs, run), own(goneExecutions, run)];
      for (const id of [...(held?.executions ?? []), ...(gone?.executions ?? [])]) ids.add(id);
      over ||= held?.executionsOver === true || gone?.over === true;
      // The model let go of which executions it had.
      if (held === undefined && gone === undefined && CANONICAL_RUN_ID_RE.test(run)) {
        const max = read?.state.goneExecutionsMax;
        over ||= max !== undefined && run <= max;
      }
    }
    return { ids, over, unplacedSince };
  };
  const executionsAsked = new Map<string, TouchedWhy | undefined>();
  const executionTouched = (execution: string): TouchedWhy | undefined => {
    if (noneTouched()) return undefined;
    if (records().undetermined) return "undetermined";
    if (executionsAsked.has(execution)) return executionsAsked.get(execution);
    executionsTouched ??= touchedExecutions();
    const { ids, over, unplacedSince } = executionsTouched;
    const held =
      over ||
      ids.has(execution) ||
      (unplacedSince !== undefined && endOf(execution) >= unplacedSince);
    const why = held ? "touched" : undefined;
    executionsAsked.set(execution, why);
    return why;
  };

  /**
   * Whether a trace line names a touched run or conversation as its own: it is withheld then,
   * whoever else it would belong to.
   */
  const lineTouched = (record: unknown): TouchedWhy | undefined => {
    if (noneTouched() || typeof record !== "object" || record === null) return undefined;
    const { runId, sessionId } = record as Readonly<Record<string, unknown>>;
    return (
      (typeof runId === "string" && !isExecution(runId) ? runTouched(runId) : undefined) ??
      (typeof sessionId === "string" ? sessionTouched(sessionId) : undefined)
    );
  };

  const touched = (id: string): TouchedWhy | undefined =>
    isExecution(id) ? executionTouched(id) : runTouched(id);
  const why = (id: string): PeopleWhy | undefined => (listed(id) ? touched(id) : "mark");
  const shown = (id: string): boolean => why(id) === undefined;

  const ownerOf = (run: string, parents: ReadonlyMap<string, string>): string => {
    let at = run;
    const seen = new Set<string>([at]);
    while (!known(at)) {
      const parent = parents.get(at);
      if (parent === undefined || seen.has(parent)) break;
      seen.add(parent);
      at = parent;
    }
    return at;
  };

  let bySession: Map<string, string[]> | undefined;
  const runsOfSession = (session: string): readonly string[] => {
    if (bySession === undefined) {
      const index = new Map<string, string[]>();
      for (const run of new Set([
        ...Object.keys(runs),
        ...Object.keys(goneMarks),
        ...Object.keys(goneLinks),
      ])) {
        for (const named of sessionsNamed(run)) {
          const held = index.get(named);
          if (held === undefined) index.set(named, [run]);
          else held.push(run);
        }
      }
      bySession = index;
    }
    return bySession.get(session) ?? [];
  };

  const mayMissRuns = mayMissRunsOf(read, { peopleHeld: holdsPeopleRecords(dir) });
  let keeps: boolean | undefined;
  const keepsSomething = (): boolean => {
    keeps ??=
      mayMissRuns ||
      records().undetermined ||
      [...records().touched].some((session) => sessionTouched(session) !== undefined) ||
      [...records().runs].some((run) => runTouched(run) !== undefined) ||
      // The answer each run gets, not its mark: one the model cannot vouch for is kept too.
      [runs, goneMarks, goneLinks].some((held) => Object.keys(held).some((run) => !listed(run)));
    return keeps;
  };

  /** The first reason of several, a mark before any other. */
  const firstOf = (reasons: Iterable<PeopleWhy | undefined>): PeopleWhy | undefined => {
    let found: PeopleWhy | undefined;
    for (const reason of reasons) {
      if (reason === "mark") return reason;
      found ??= reason;
    }
    return found;
  };

  /** {@link PeopleMarks.session}, by the rows and the touched records alone. */
  const byRows = (id: string, evicted: boolean): PeopleWhy | undefined => {
    if (evicted && mayMissRuns) return "mark";
    const named = runsOfSession(id);
    if (!named.every(listed)) return "mark";
    return sessionTouched(id) ?? firstOf(named.map(touched));
  };

  const session = (id: string, evicted: boolean): PeopleWhy | undefined =>
    // A sub-agent's conversation is named by no row: what started it is in the log of the
    // conversation that did, which may be there when its own is not.
    byRows(id, evicted) ?? (evicted && keepsSomething() ? startedWhy(id) : undefined);

  /**
   * Whether a run is a job's root, by its rows: they name the execution it ran in and no
   * conversation. A conversation's own run always names its conversation there.
   */
  const isJob = (run: string): boolean =>
    conversationsOf(run)?.length === 0 && (own(runs, run)?.executions?.length ?? 0) > 0;
  const startsItself = new Map<string, boolean>();
  /** Whether a conversation's own transcript says that nothing else started it. */
  const startedItself = (id: string): boolean => {
    let answer = startsItself.get(id);
    if (answer === undefined) {
      let roots = sessionLogRootsOf(dir);
      if (roots === undefined) {
        // Another folder can't be read. The one the harness uses may be there all the same.
        const { reachable, info } = reachableSessionRoot(dir);
        roots = reachable && !info.overrideIgnored ? [info.root] : [];
      }
      answer = startedByNothing(roots, id, isJob);
      startsItself.set(id, answer);
    }
    return answer;
  };

  /**
   * Why a conversation, or a run the model does not know, is withheld, by what the session
   * logs say started it, each start they record followed: a run the model knows, or one that
   * nothing started, is decided by itself, and a conversation by its rows, its runs and what
   * started it. One of them withheld is enough, and so is a start that cannot be found, or
   * that may be missing because the logs can't be read whole. What its own transcript says
   * nothing else started has none to miss.
   */
  const startedWhy = (from: string): PeopleWhy | undefined => {
    const logs = starters();
    if (logs === null) return "undetermined";
    const itself = SESSION_ID_RE.test(from) && startedItself(from);
    const whole = logs.unread === 0 && !logs.truncated;
    const seen = new Set([from]);
    let level = [from];
    for (let link = 0; level.length > 0; link += 1) {
      if (link > STARTS_FOLLOWED) return "undetermined";
      const next: string[] = [];
      const follow = (each: Iterable<string>): void => {
        for (const by of each) {
          if (seen.has(by)) continue;
          seen.add(by);
          next.push(by);
        }
      };
      const back = (starts: readonly RunStart[]) => starts.map((by) => by.run ?? by.session);
      for (const at of level) {
        const starts = logs.starts.get(at) ?? [];
        if (SESSION_ID_RE.test(at)) {
          // The one asked about was decided by its own rows before.
          const kept = at === from ? undefined : byRows(at, true);
          if (kept !== undefined) return kept;
          if (at !== from || !itself) {
            if (!whole) return "undetermined";
            follow(back(starts));
          }
          follow(logs.runsIn.get(at) ?? []);
          continue;
        }
        if (known(at)) {
          const kept = why(at);
          if (kept !== undefined) return kept;
          continue;
        }
        const stamp = logs.stamps.get(at);
        const kept =
          touchedKept(records(), { run: at }, caller) ??
          firstOf(
            [...(stamp?.sessions ?? []), ...starts.map((s) => s.session)].map(sessionTouched),
          );
        if (kept !== undefined) return kept;
        if (starts.length === 0 && stamp?.first === true) {
          if (!listed(at)) return "mark";
          continue;
        }
        if (!whole || starts.length === 0) return "undetermined";
        follow(back(starts));
      }
      level = next;
    }
    return undefined;
  };

  const ranFor = (run: string, parents: ReadonlyMap<string, string>): PeopleWhy | undefined => {
    const by = ownerOf(run, parents);
    return known(by) || !keepsSomething() ? why(by) : startedWhy(by);
  };

  const sessionWithheld = (id: string, loaded?: SessionRecords): PeopleWhy | undefined => {
    let lines: SessionRecords | undefined = loaded;
    if (lines === undefined) {
      const found = loadRun({
        harnessDir: dir,
        ref: id,
        envVars: readHarnessEnvFiles(dir).vars,
        now: deps.now(),
      });
      if (found.ok) lines = found;
      else if (found.code !== "not_found" && found.code !== "unsupported") return "mark";
    }
    const parents = stampParentsOf(lines?.lines ?? []);
    const gone = lines === undefined || lines.gaps.some((gap) => gap.reason === "evicted");
    const byRecords = session(id, gone);
    if (byRecords === "mark") return byRecords;
    const stamped = lines?.sessionRuns ?? [];
    const marked = (run: string): boolean => {
      const by = ownerOf(run, parents);
      return known(by) && !listed(by);
    };
    if (stamped.some(marked)) return "mark";
    if (byRecords !== undefined) return byRecords;
    // Another transcript may name the run that started it, unless its own says that nothing
    // did. One with no transcript was asked that with its records.
    const itself = !gone && keepsSomething() && startedItself(id);
    const started = !gone && !itself && keepsSomething() ? startedWhy(id) : undefined;
    if (started !== undefined) return started;
    // A run only the ledger's rows name has rows of its own, so the model says all there is.
    const inLog = new Set(
      (lines?.lines ?? []).flatMap(({ kind, payload, run }) => [
        run,
        kind === "run_stamp" ? (payload as { run?: unknown } | null)?.run : undefined,
      ]),
    );
    // Nor did anything start a run its stamp here names no start of.
    const byRowsAlone = (run: string) => !inLog.has(run) || (itself && !parents.has(run));
    return firstOf(
      stamped.map((run) => (byRowsAlone(run) ? why(ownerOf(run, parents)) : ranFor(run, parents))),
    );
  };

  const execution = (id: string): ExecutionShown => {
    const ownerOfLine = traceOwnerOf(read, id);
    // The execution's own lines: shown when every run naming it is, and never when the model
    // cannot vouch for it.
    const whole = shown(id);
    return {
      prose: whole,
      event(record) {
        if (lineTouched(record) !== undefined) return false;
        const by = ownerOfLine(record);
        return by === id ? whole : shown(by);
      },
    };
  };

  /** Whether a run the model knows of names an execution. */
  const named = (id: string): boolean => {
    const names = ({ executions }: Pick<RunEntry, "executions">): boolean =>
      executions?.includes(id) === true;
    return Object.values(runs).some(names) || Object.values(goneExecutions).some(names);
  };
  const proof = (id: string): PeopleWhy | undefined => {
    if (!isExecution(id)) return sessionWithheld(id);
    return why(id) ?? (keepsSomething() && !named(id) ? "undetermined" : undefined);
  };

  return {
    mark,
    vouched: (id) => classOf(id) !== undefined,
    listed,
    touched,
    lineTouched,
    why,
    shown,
    known,
    ownerOf,
    ranFor,
    runsOfSession,
    conversationsOf,
    mayMissRuns,
    get keepsSomething() {
      return keepsSomething();
    },
    session,
    sessionWithheld,
    proof,
    execution,
  };
}

/** A refusal's text and what its body carries beside it. */
export type PeopleRefusal = {
  readonly message: string;
  readonly body: Readonly<Record<string, unknown>>;
};

const MARK_BODY = { code: "forbidden", reason: "people_withheld", hidden: ["people"] } as const;

/** What a route of Home's answers, with 403, for a conversation withheld for `why`. */
export function conversationRefusal(why: PeopleWhy): PeopleRefusal {
  if (why === "mark") {
    return {
      message: "This conversation read a person's records, and they are not released to you.",
      body: MARK_BODY,
    };
  }
  return {
    message: peopleWithheldMessage({ undetermined: why === "undetermined" }),
    body: { reason: "people_withheld" },
  };
}

/** What a route of Home's answers, with 403, for what a withheld run wrote. */
export function runRefusal(): PeopleRefusal {
  return {
    message: "This run read a person's records, and they are not released to you.",
    body: MARK_BODY,
  };
}

/** What a route of Home's answers, with 403, for proof bundles withheld for `why`. */
export function proofRefusal(id: string, why: PeopleWhy): PeopleRefusal {
  return SESSION_ID_RE.test(id) ? conversationRefusal(why) : runRefusal();
}

/**
 * Which of a harness's runs may be listed to this caller, with the conversation each ran in:
 * a run that reads `people` only when the people domain releases every marked run of its
 * lineage. What a run wrote is asked of {@link PeopleMarks.shown}.
 */
export function runListedOf(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
): (run: string) => boolean {
  return peopleMarksOf(deps, access, harness, dir).listed;
}

/**
 * Whether a session is withheld from this caller: {@link PeopleMarks.sessionWithheld}, for a
 * caller that needs no reason. A run with no rows of its own (a sub-agent's) is decided by
 * the run that started it. `loaded`, when given, is the session's records, already read. A
 * session whose records cannot be read is withheld. One whose transcript is gone is decided
 * from its runs, and is withheld whenever the model cannot say that no run it does not know
 * of names it, as the sessions list decides it.
 *
 * First consumer: the inspection's session read.
 */
export function sessionWithheld(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
  session: string,
  loaded?: SessionRecords,
): boolean {
  return peopleMarksOf(deps, access, harness, dir).sessionWithheld(session, loaded) !== undefined;
}

/** A harness, as the checks below are asked about it. */
type HarnessAsked = { readonly id: string; readonly dir: string };

/** What the people check of a request a person decides goes by. */
export type RequestAsked = {
  readonly id: string;
  readonly runId?: string;
  readonly sessionId?: string;
  /** Its own mark, as the record holds it. */
  readonly sensitivity?: unknown;
};

/** Whether a record's own mark, when it has one, is released to this caller. */
export function peopleReleased(
  access: RequestAccess,
  harness: string,
  id: string,
  sensitivity: unknown,
): boolean {
  if (sensitivity !== PEOPLE_SENSITIVITY) return true;
  return access.peopleAllowed({ ref: `${harness}/decision/${id}`, sensitivity });
}

/**
 * {@link sessionsShownOf} and {@link requestShownOf} from one check per harness, for a list
 * that quotes both conversations and requests.
 *
 * First consumer: the attention list.
 */
export function peopleShownOf(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
): {
  readonly session: (harness: HarnessAsked, session: string | undefined) => boolean;
  readonly request: (harness: HarnessAsked, request: RequestAsked) => boolean;
} {
  type Check = {
    readonly marks: PeopleMarks;
    readonly sessions: Map<string | undefined, boolean>;
    readonly requests: Map<string, boolean>;
  };
  const checks = new Map<string, Check>();
  const checkOf = ({ id, dir }: HarnessAsked): Check => {
    let check = checks.get(id);
    if (check === undefined) {
      const marks = peopleMarksOf(deps, access, id, dir);
      check = { marks, sessions: new Map(), requests: new Map() };
      checks.set(id, check);
    }
    return check;
  };
  const kept = <K>(answers: Map<K, boolean>, key: K, decide: () => boolean): boolean => {
    const answer = answers.get(key) ?? decide();
    answers.set(key, answer);
    return answer;
  };
  const sessionShown = ({ marks, sessions }: Check, session: string | undefined): boolean =>
    kept(
      sessions,
      session,
      () =>
        !marks.keepsSomething ||
        (session !== undefined && marks.sessionWithheld(session) === undefined),
    );
  return {
    session: (harness, session) => sessionShown(checkOf(harness), session),
    request(harness, { id, runId, sessionId, sensitivity }) {
      if (access === undefined || !peopleReleased(access, harness.id, id, sensitivity)) {
        return false;
      }
      const check = checkOf(harness);
      const { marks, requests } = check;
      return kept(requests, id, () => {
        if (runId === undefined || runId === "") return !marks.keepsSomething;
        return (
          marks.ranFor(runId, new Map()) === undefined &&
          // The conversation as its own page is decided, asked by its records first: only one
          // they say nothing of is read.
          (sessionId === undefined ||
            (marks.session(sessionId, false) === undefined && sessionShown(check, sessionId)))
        );
      });
    },
  };
}

/**
 * Whether this caller may read what a conversation says, for a list that quotes many: one
 * check per harness, made on its first question, and each conversation decided once. Where
 * nothing is kept from the caller no transcript is read. A quoted conversation that is not
 * named (`undefined`) could be any, so it is shown only there.
 *
 * First consumers: the review queue and the attention list, for the text they quote.
 */
export function sessionsShownOf(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
): (harness: HarnessAsked, session: string | undefined) => boolean {
  return peopleShownOf(deps, access).session;
}

/**
 * Whether this caller may read the input of a request a person decides: its own mark is
 * released to them, and so is all its run and its conversation wrote, the conversation decided
 * as {@link PeopleMarks.sessionWithheld} decides its transcript. A sub-agent's request
 * goes by the run that started it. The mark holds when the records are gone, and the records
 * hold for a request parked before they were written. One with no run id could be any run's,
 * so it is shown only where nothing is kept from the caller. The request itself is found and
 * decided either way. One check per harness, made on its first question.
 *
 * First consumers: the decisions list and its commands and `GET /api/approvals`, which ask it
 * for a caller who may read the harness's content only, and the rule made from a decision.
 * The attention list asks it for every caller, since a private request is never allowed from
 * now on.
 */
export function requestShownOf(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
): (harness: HarnessAsked, request: RequestAsked) => boolean {
  return peopleShownOf(deps, access).request;
}

/**
 * Which sessions of a harness's list are withheld from this caller by a run's people mark,
 * from one read of its runs model: a session some run the model knows of names that is not
 * listed, and, for one with no transcript left, any session whenever the model cannot say
 * that no run it does not know of names it ({@link sessionWithheld}'s rule for the same
 * session). A list asks the touched records itself.
 *
 * First consumer: Home's sessions list, which leaves out such a session's summary.
 */
export function sessionsWithheldOf(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
): (session: string, evicted: boolean) => boolean {
  const marks = peopleMarksOf(deps, access, harness, dir);
  return (session, evicted) => {
    if (evicted && marks.mayMissRuns) return true;
    return marks.runsOfSession(session).some((run) => !marks.listed(run));
  };
}

/**
 * What this caller may read of a supervisor execution, from one read of its runs model: a
 * trace event by its own run when it is that run's ({@link traceOwnerOf}), else by the
 * execution (every canonical run naming it); the execution's own output by the execution. An
 * execution the model cannot vouch for is not shown.
 *
 * First consumers: Home's run-detail route and its live feed.
 */
export function executionShown(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
  execution: string,
  holder?: object,
): ExecutionShown {
  return peopleMarksOf(deps, access, harness, dir, holder).execution(execution);
}

/** How long a live feed keeps one read of the runs model, in the server's clock. */
export const LIVE_MARKS_REFRESH_MS = 1_000;

/**
 * {@link executionShown} for a live feed: a mark can land while the run is live, so the
 * runs model is read again once {@link LIVE_MARKS_REFRESH_MS} has passed on `deps.now`,
 * and never more often. The touched records are read again only when they changed
 * ({@link touchedOf}).
 *
 * First consumer: Home's run feed (`runEventStream`'s `shown`).
 */
export function liveExecutionShown(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
  execution: string,
): { event(record: unknown): boolean; prose(): boolean } {
  // The feed's own: the request that opened it is over long before the feed is.
  const holder = {};
  const look = () => executionShown(deps, access, harness, dir, execution, holder);
  let at = deps.now();
  let current = look();
  const fresh = (): ExecutionShown => {
    const now = deps.now();
    if (now - at >= LIVE_MARKS_REFRESH_MS || now < at) {
      at = now;
      current = look();
    }
    return current;
  };
  return { event: (record) => fresh().event(record), prose: () => fresh().prose };
}

/**
 * A run detail as this caller may read it: each trace event it may not read left out, and
 * the prose tail left out when it may not read the execution's own output. A detail that
 * left something out says `hidden: ["people"]`.
 *
 * First consumers: Home's run-detail route and its feed's `replay` frame.
 */
export function detailShown(
  detail: RunDetail,
  shown: ExecutionShown,
): RunDetail & { readonly hidden?: readonly string[] } {
  const events = detail.events.filter((event) => shown.event(event));
  const prose = shown.prose;
  if (prose && events.length === detail.events.length) return detail;
  return {
    ...detail,
    events,
    proseTail: prose ? detail.proseTail : [],
    hidden: ["people"],
  };
}

/** {@link RunForensics} as a caller may read them; `hidden` when something was left out. */
export type ForensicsShown = RunForensics & { readonly hidden?: readonly string[] };

/**
 * What a supervisor kept of a run that failed, as this caller may read it: the lines the
 * execution printed go by {@link ExecutionShown.prose} and its failure event by
 * {@link ExecutionShown.event}, as the detail of the same run does ({@link detailShown}). Its
 * id, exit code and signal stay.
 *
 * First consumers: Home's process view, and the state frames of its live run feed.
 */
export function forensicsShown(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
  forensics: RunForensics,
  holder?: object,
): ForensicsShown {
  const shown = executionShown(deps, access, harness, dir, forensics.runId, holder);
  const { lastRunFailed, tail, ...rest } = forensics;
  const event = lastRunFailed === undefined || shown.event(lastRunFailed);
  if (shown.prose && event) return forensics;
  return {
    ...rest,
    ...(lastRunFailed !== undefined && event ? { lastRunFailed } : {}),
    tail: shown.prose ? tail : [],
    hidden: ["people"],
  };
}
