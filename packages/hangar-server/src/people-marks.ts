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
 * - **One question.** What a run said goes by the conversations it carried on and by what
 *   started it, what an execution printed by every run whose rows name it, and a trace line by
 *   the run or the conversation it names: each asks what a conversation's own page asks.
 * - **Each once.** A conversation is decided with every run that was in it and with what started
 *   each, as every record of the harness says it (the rows, the session logs, the saved
 *   summaries). Each run and conversation met on the way is decided with it, once for all that
 *   is asked of one check, so what a page or a list costs grows with the records it goes by.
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
import { lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  CANONICAL_RUN_ID_RE,
  EXECUTION_RUN_ID_RE,
  type EventSensitivity,
  SESSION_ID_PATTERN,
  SESSION_ID_RE,
} from "@crewhaus/control-contract";
import {
  type RunStarters,
  argvWithoutWords,
  mintedAt,
  type readTouchedSessions,
  runStartersIn,
  startedByNothing,
  starterFilesIn,
  startsInLog,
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
import {
  type RunForensics,
  type RunLedgerEntry,
  type SupervisorSnapshot,
  readRunLedger,
} from "@crewhaus/harness-supervisor";
import { summaryFolders } from "@crewhaus/knowledge-index";
import { type LoadedRun, loadRun, stampParentsOf } from "@crewhaus/run-inspect";
import { isSessionTarget } from "@crewhaus/session-store";
import { PEOPLE_SENSITIVITY, type RequestAccess } from "./access";
import { readHarnessEnvFiles } from "./env-file";
import type { RunDetail } from "./runs";
import { resolveContained } from "./safety";
import {
  type EvictedSessionRow,
  PEOPLE_UNDETERMINED_NOTE,
  PEOPLE_UNPLACED_NOTE,
  PEOPLE_UNVOUCHED_NOTE,
  type PeopleTouchedRead,
  QUOTED_UNDETERMINED_NOTE,
  QUOTED_UNVOUCHED_NOTE,
  type SessionListing,
  type SessionRow,
  type TouchedWhy,
  holdsPeople,
  peopleWithheldMessage,
  reachableSessionRoot,
  sessionLogRootsOf,
  touchedKept,
  touchedKeptBeforePlacing,
  touchedOf,
} from "./sessions";
import { lineageOfRead, runsReadOf } from "./v1/runs-read";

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
  /**
   * Whether a run, or an execution, belongs to a conversation that used profile notes. An
   * execution that is kept for a run's mark says nothing here: {@link why} does.
   */
  touched(id: string): TouchedWhy | undefined;
  /**
   * Why a trace line that names a run or a conversation as its own is withheld, when that one
   * is: whoever the line would otherwise belong to. A run and a conversation that no record
   * tells of, such as a sub-agent's that has just begun, leave the line to the execution; while
   * not every log can be read, one of those that can't may, and then it can't be told.
   */
  lineTouched(record: unknown): PeopleWhy | undefined;
  /**
   * Why what a run or an execution wrote is withheld; `undefined` when it is shown. A run goes
   * by its mark, by the conversations it was in and by what started it, and an execution by
   * every run whose rows name it.
   */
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
   * Why what a run wrote is withheld, as every door to a run's words asks it. A run may have no
   * rows of its own: it is decided by all that says which conversation it was in and what started
   * it (its rows, the session logs and the saved summaries), and by {@link ownerOf}; and, as
   * {@link touched} says it, by the conversations that can't be placed, where its rows name none.
   * One they cannot place is withheld, unless nothing on the harness is kept from this caller
   * ({@link keepsSomething}).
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
   * Why a conversation is withheld; its transcript is not read. `evicted`: what stands for one
   * whose transcript may be gone, such as its summary, decided as {@link listRow} decides it.
   * Else it goes by the rows that name it and the touched records.
   */
  session(session: string, evicted: boolean): PeopleWhy | undefined;
  /**
   * Why a conversation is withheld, as its own route decides it ({@link sessionWithheld}): by
   * the runs that were in it and by what started it, over any number of starts, as the rows, the
   * session logs and the saved summaries say. Those are read once for every question, and no
   * transcript is loaded. `evicted`: only its summary is left. One that is listed and has no
   * transcript is asked as one whose transcript is gone.
   */
  listRow(session: string, evicted: boolean): PeopleWhy | undefined;
  /** Whether which conversations used private profile notes can't be told. */
  readonly undetermined: boolean;
  /**
   * Whether the runs read model can't vouch for any run, because it could not be read or has
   * not caught up with the harness's run records. Then every run its rows name reads `people`,
   * on a harness that keeps no people records too.
   */
  readonly unvouched: boolean;
  /**
   * Why a conversation is withheld, its transcript read too: `loaded` when it is already.
   * The runs naming it are those its records name (the transcript's run stamps, then the
   * runs whose ledger rows name it) and those any other record does. Where something is kept from
   * this caller, it goes by whatever started it too, whichever record says so. One whose own
   * transcript begins with the stamp of a run that names no parent, or the root of a job, before
   * any message, has no start to miss when another log can't be read.
   */
  sessionWithheld(session: string, loaded?: SessionRecords): PeopleWhy | undefined;
  /**
   * Why what another file quotes of a conversation is withheld: as {@link sessionWithheld}
   * decides the conversation; and, where something is kept from this caller, when nothing left
   * says which runs were in it or what started it: no message or run stamp in a transcript, no
   * run whose rows name it, no log, and no saved summary that names its runs (one an earlier
   * release saved names none). A file that quotes a conversation can outlive all of those.
   */
  quoted(session: string): PeopleWhy | undefined;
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
 * model cannot vouch for, and for a trace line of a run or an execution that is kept
 * ({@link PeopleMarks.why}), or that names one that is. `holder` keeps the touched records
 * between two calls ({@link touchedOf}).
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
      const kept = marks.lineTouched(record) ?? marks.why(by);
      return kept !== undefined ? "people" : marks.mark(by);
    },
  };
}

/** Where a harness keeps what is left of its own conversations whose transcripts are gone. */
const SUMMARIES_REL = join(".crewhaus", "sessions-index");

/** The lines of a transcript that say who ran in the conversation, or what was said in it. */
const TELLING_LINES: ReadonlySet<string> = new Set([
  "run_stamp",
  "user_message",
  "assistant_message",
]);

/** Where a run that can't be placed ran: the id of nothing. */
const NOWHERE = "";

/** Whether a folder of session logs holds a conversation's. */
function isLogIn(root: string, id: string): boolean {
  try {
    return lstatSync(join(root, `${id}.jsonl`)).isFile();
  } catch {
    return false;
  }
}

/** How many starts back a touched run with no rows of its own is followed to where it ran. */
const STARTS_FOLLOWED = 32;

/** The reasons, the one that is given before any other first. */
const REASONS = ["mark", "touched", "undetermined"] as const satisfies readonly PeopleWhy[];

/** What is read of one run or conversation: why it is kept by itself, and what it comes from. */
type LookedAt<Why extends PeopleWhy> = {
  readonly why: Why | undefined;
  readonly from: Iterable<string>;
};

/** Everything behind `id`, `from` a step at a time: each id met once, with those that come from it. */
function metBehind(
  id: string,
  from: (id: string) => Iterable<string>,
): ReadonlyMap<string, readonly string[]> {
  const metFrom = new Map<string, string[]>([[id, []]]);
  // What is added while this is walked is walked.
  for (const at of metFrom.keys()) {
    for (const by of from(at)) {
      const met = metFrom.get(by);
      if (met === undefined) metFrom.set(by, [at]);
      else met.push(at);
    }
  }
  return metFrom;
}

/** Give `answer` to each of `reached`, and to all that comes from them, where none was given yet. */
function passOn<Answer>(
  answers: Map<string, Answer>,
  answer: Answer,
  reached: string[],
  metFrom: ReadonlyMap<string, readonly string[]>,
): void {
  for (const at of reached) {
    if (answers.has(at)) continue;
    answers.set(at, answer);
    for (const each of metFrom.get(at) ?? []) reached.push(each);
  }
}

/**
 * Why `id` is kept: the first of {@link REASONS} that `look` gives for it, or for anything it
 * comes from, over any number of steps. Everything it comes from is decided with it and kept in
 * `answers`, so each id is looked at once, whoever asks and in whatever order, and the answers
 * are the same in any order.
 */
function decided<Why extends PeopleWhy>(
  answers: Map<string, Why | undefined>,
  id: string,
  look: (id: string) => LookedAt<Why>,
): Why | undefined {
  if (answers.has(id)) return answers.get(id);
  const kept = new Map<PeopleWhy, string[]>();
  const metFrom = metBehind(id, (at) => {
    const { why, from } = answers.has(at) ? { why: answers.get(at), from: [] } : look(at);
    if (why !== undefined) {
      const held = kept.get(why);
      if (held === undefined) kept.set(why, [at]);
      else held.push(at);
    }
    return from;
  });
  const whys = new Map<string, Why>();
  for (const reason of REASONS) passOn(whys, reason as Why, kept.get(reason) ?? [], metFrom);
  for (const at of metFrom.keys()) answers.set(at, whys.get(at));
  return whys.get(id);
}

/**
 * The earliest time `look` gives for `id`, or for anything it comes from, over any number of
 * steps; `Infinity` when it gives none. Kept in `answers` for all that is met, as
 * {@link decided} keeps its own.
 */
function earliestBehind(
  answers: Map<string, number>,
  id: string,
  look: (id: string) => { readonly time: number; readonly from: Iterable<string> },
): number {
  const times = new Map<string, number>();
  const metFrom = metBehind(id, (at) => {
    const known = answers.get(at);
    const { time, from } = known !== undefined ? { time: known, from: [] } : look(at);
    times.set(at, time);
    return from;
  });
  const found = new Map<string, number>();
  const inOrder = [...times].sort(([, a], [, b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [at, time] of inOrder) passOn(found, time, [at], metFrom);
  for (const [at, time] of found) answers.set(at, time);
  return found.get(id) ?? Number.POSITIVE_INFINITY;
}

/**
 * {@link RunStarters}, and by a conversation the runs a log or a summary says were in it.
 * `held` is the runs the model held when it was read ({@link runsHeldIn}), and `ownLogs` what the
 * logs that were asked about by themselves say, filled as they are.
 *
 * That they tell nothing of an id holds for a read that was whole, and for the files it was made
 * from: `files` is those files ({@link starterFilesIn}), unknown for the first read of a holder,
 * the only one most requests make. `lookedAt` is when they were last read or found to be the same,
 * `looked` what had been asked about by then that they tell nothing of, and `waiting` what was
 * asked about since.
 */
type StartersRead = RunStarters & {
  readonly held: string;
  readonly runsIn: ReadonlyMap<string, readonly string[]>;
  readonly ownLogs: Map<string, ReturnType<typeof startsInLog>>;
  readonly files: string | undefined;
  readonly looked: Set<string>;
  readonly waiting: Set<string>;
  lookedAt: number;
};

/** What the session logs say of who started what, by the touched records it was read beside. */
const startersRead = new WeakMap<PeopleTouchedRead, StartersRead>();

/**
 * Which runs a model holds and the conversations their rows name, as far as a later read of it
 * tells them apart: how many runs, the newest, and a number made of the conversations.
 */
function runsHeldIn(runs: RunsState["runs"]): string {
  let [count, newest, sessions] = [0, "", 0];
  for (const [run, { start }] of Object.entries(runs)) {
    count += 1;
    if (run > newest) newest = run;
    // One with none counts as well: another run may come to name the same one.
    for (const char of `${start?.["session"] ?? ""};`) {
      sessions = (Math.imul(sessions, 31) + char.charCodeAt(0)) | 0;
    }
  }
  return `${count} ${newest} ${sessions}`;
}

/** When each execution asked about ended, by the touched records it was read beside. */
const executionsRead = new WeakMap<PeopleTouchedRead, Map<string, number>>();

/** The runs in each conversation: those its stamps name, and those a line that started it does. */
function runsInOf({ stamps, ranIn }: RunStarters): ReadonlyMap<string, readonly string[]> {
  const runsIn = new Map<string, Set<string>>();
  const add = (run: string, sessions: readonly string[]): void => {
    for (const session of sessions) {
      const held = runsIn.get(session);
      if (held === undefined) runsIn.set(session, new Set([run]));
      else held.add(run);
    }
  };
  for (const [run, { sessions }] of stamps) add(run, sessions);
  for (const [run, sessions] of ranIn) add(run, sessions);
  return new Map([...runsIn].map(([session, held]) => [session, [...held]]));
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

/**
 * {@link peopleMarksOf}, by a read of the runs model the caller made and goes by itself;
 * `undefined` when it could not be read.
 *
 * First consumer: a run's own pages, and the plan of a run that is started again.
 */
export function marksFrom(
  read: ModelRead<RunsState> | undefined,
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
  holder: object = access ?? {},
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
  /** The same for {@link conversationAt} and {@link runAt}, which place it themselves. */
  const sessionToPlace = (session: string) =>
    touchedKeptBeforePlacing(records(), { session }, caller);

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

  /** What a run's kept records say it came from. */
  const linksOf = (run: string) => own(runs, run)?.links ?? own(goneLinks, run);

  /**
   * Whether a run, a conversation of it as `ofSession` decides, or a run that started it is
   * touched. The records name every run there was when they were read; a run that started since
   * is found by its conversation and by the runs it came from.
   */
  const runBy = (
    asked: Map<string, TouchedWhy | undefined>,
    ofSession: (session: string) => TouchedWhy | undefined,
    run: string,
  ): TouchedWhy | undefined => {
    if (noneTouched()) return undefined;
    return decided(asked, run, (at) => {
      let why: TouchedWhy | undefined = touchedKept(records(), { run: at }, caller);
      for (const session of sessionsNamed(at)) why ??= ofSession(session);
      const links = linksOf(at);
      // Its rows named more runs than are kept: one of the others may be touched.
      if (links?.over === true) why ??= "undetermined";
      return { why, from: why === undefined ? (links?.parents ?? []) : [] };
    });
  };
  const runsTouched = new Map<string, TouchedWhy | undefined>();
  /**
   * The same for one run, by itself: one the model knows, whose kept records name no
   * conversation, may be of any that the records can't place. That is not said of the runs it
   * came from: a job's root run names no conversation, and its loops say theirs.
   */
  const runTouched = (run: string): TouchedWhy | undefined => {
    const why = runBy(runsTouched, sessionTouched, run);
    if (why !== undefined || records().untold.size === 0) return why;
    return known(run) && sessionsNamed(run).length === 0 ? "undetermined" : undefined;
  };
  const runsToPlace = new Map<string, TouchedWhy | undefined>();
  /** The same for a run whose conversation is being placed. */
  const runToPlace = (run: string) => runBy(runsToPlace, sessionToPlace, run);

  let logRoots: { readonly roots: readonly string[]; readonly whole: boolean } | undefined;
  /**
   * The folders this harness's session logs are read in, and whether those are all there are.
   * When another folder can't be read, the one the harness uses may be there all the same.
   */
  const logRootsHere = (): NonNullable<typeof logRoots> => {
    if (logRoots === undefined) {
      const roots = sessionLogRootsOf(dir);
      const { reachable, info } = reachableSessionRoot(dir);
      const own = reachable && !info.overrideIgnored ? [info.root] : [];
      logRoots = { roots: roots ?? own, whole: roots !== undefined };
    }
    return logRoots;
  };

  let logsSaid: StartersRead | undefined;
  /** Whether the logs were read, or looked at, for this check, and not for one before it. */
  let logsLookedAtHere = false;
  /**
   * Who started each run, as the session logs say; a folder of them that can't be read counts as
   * a log that can't be. Kept with the touched records they are asked beside, so a feed reads the
   * logs again only when those changed, when the model holds other runs or other conversations of
   * them, or for something they don't tell of ({@link lookFor}): the line that starts a
   * conversation is in a log before a run that carries it on has a row.
   */
  const starters = (): StartersRead => {
    if (logsSaid !== undefined) return logsSaid;
    const held = runsHeldIn(runs);
    const before = startersRead.get(records());
    logsSaid = before?.held === held ? before : readLogs(held);
    return logsSaid;
  };
  const readLogs = (held: string): StartersRead => {
    const { roots, whole } = logRootsHere();
    const before = startersRead.get(records());
    const lookedAt = deps.now();
    // Before the read: a line that lands during it is one the files didn't have.
    const files = before === undefined ? undefined : starterFiles();
    // The saved summaries say it of a conversation whose log is gone: the harness's own, and
    // each customer's, in the folders the knowledge index lists.
    const found: RunStarters =
      roots.length === 0 && !whole
        ? { starts: new Map(), stamps: new Map(), ranIn: new Map(), unread: 0, truncated: false }
        : (deps.readStarters ?? runStartersIn)(roots, { summaries: summaryFolders(dir) });
    const read: StartersRead = {
      ...found,
      unread: found.unread + (whole ? 0 : 1),
      held,
      runsIn: runsInOf(found),
      ownLogs: new Map(),
      files,
      looked: new Set([...(before?.looked ?? []), ...(before?.waiting ?? [])]),
      waiting: new Set(),
      lookedAt,
    };
    startersRead.set(records(), read);
    logsLookedAtHere = true;
    return read;
  };
  const starterFiles = (): string =>
    starterFilesIn(logRootsHere().roots, { summaries: summaryFolders(dir) });
  /**
   * Look at the logs again for a run or a conversation that no record tells of: a sub-agent's
   * first line may come before any record a feed goes by changed, and the line that started it is
   * in a log by then. Once for each check at the most. For what was asked about since the last
   * look at once, also when a log of the conversation's own is there since, and for the rest when
   * {@link LIVE_MARKS_REFRESH_MS} have passed. The files are read when they are not the same, and
   * as long as one of them can't be; what was decided by what they said before is asked again.
   */
  const lookFor = (run: string | undefined, talk: string | undefined): void => {
    const wasLookedAt = logsLookedAtHere;
    const said = starters();
    const names: string[] = [];
    if (run !== undefined && !told(run)) names.push(run);
    if (talk !== undefined && !recorded(talk)) names.push(logThere(talk) ? `${talk}.jsonl` : talk);
    const fresh = names.filter((name) => !said.looked.has(name));
    // Read for this very question, they were read after what it is about was there.
    const isCovered = logsLookedAtHere && !wasLookedAt;
    for (const name of fresh) (isCovered ? said.looked : said.waiting).add(name);
    if (names.length === 0 || logsLookedAtHere) return;
    const now = deps.now();
    const isRecent = now >= said.lookedAt && now - said.lookedAt < LIVE_MARKS_REFRESH_MS;
    if (fresh.length === 0 && isRecent) return;
    logsLookedAtHere = true;
    if (logsWhole() && said.files === starterFiles()) {
      said.lookedAt = now;
      for (const name of said.waiting) said.looked.add(name);
      said.waiting.clear();
      return;
    }
    logsSaid = readLogs(said.held);
    startsAsked.clear();
    marksBehind.clear();
    executionsAsked.clear();
    executionsKept = undefined;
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
    return logsWhole() ? endsOf(id, backInLogs) : undefined;
  };
  /** Whether every log and summary could be read, so that none may say more. */
  const logsWhole = (): boolean => starters().unread === 0 && !starters().truncated;
  /** What the logs and the summaries say a run or a conversation came from, or holds. */
  const backInLogs = (at: string): readonly string[] => [
    ...startsOf(at),
    ...(starters().runsIn.get(at) ?? []),
  ];
  /**
   * The same for a run with no rows that only the logs tell of. A run has one start, so what says
   * it places the run whether or not every other log could be read. A conversation on the way may
   * have been carried on by a run such a log names, and then it can't be placed.
   */
  const runPlacedAt = (run: string): ReadonlySet<string> | undefined =>
    endsOf(run, (at) =>
      SESSION_ID_RE.test(at) && !logsWhole() ? [NOWHERE] : at === NOWHERE ? [] : backInLogs(at),
    );

  /** The supervisor's run ledger by execution, read once for every question asked here. */
  let ledger: ReadonlyMap<string, RunLedgerEntry> | undefined;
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
      ledger ??= new Map(readRunLedger(dir).map((each) => [each.runId, each]));
      const row = ledger.get(execution);
      if (row === undefined) return Number.POSITIVE_INFINITY;
      const [from, to] = [Date.parse(row.startedAt), Date.parse(row.endedAt ?? "")];
      end = Number.isNaN(from) || Number.isNaN(to) ? Number.POSITIVE_INFINITY : to;
      kept.set(execution, end);
    }
    return end;
  };

  /**
   * The executions of what is kept, each with why; why any execution is, when a run that is kept
   * may have run in more than these; and, by why it is kept, since when something may have run
   * that can't be placed: the first use recorded of anything touched, and the time a run was
   * minted that is kept for a mark and that only the logs tell of. It may have gone on in every
   * execution that had not ended before then. One that began before its mark did
   * ({@link isBeforeItsMark}) held nothing of it then, so where no record is left of what it ran
   * in, it keeps no execution.
   */
  let executionsKept:
    | {
        readonly ids: ReadonlyMap<string, PeopleWhy>;
        readonly over: PeopleWhy | undefined;
        readonly unplacedSince: ReadonlyMap<PeopleWhy, number>;
      }
    | undefined;
  const keptExecutions = (): NonNullable<typeof executionsKept> => {
    const ran = new Map<string, PeopleWhy>();
    const unplacedSince = new Map<PeopleWhy, number>();
    const unplaced = (kept: PeopleWhy, since: number): void => {
      unplacedSince.set(kept, Math.min(unplacedSince.get(kept) ?? since, since));
    };
    /** That `of`, which is kept, ran where `run` did. */
    const place = (run: string, kept: PeopleWhy, of: string): void => {
      if (kept === "mark" && executionsLost(run) && isBeforeItsMark(of)) return;
      ran.set(run, firstOf([ran.get(run), kept]) ?? kept);
    };
    for (const [id, { used }] of records().rowless) {
      const placed = placedAt(id);
      if (placed !== undefined) for (const run of placed) place(run, "touched", id);
      else unplaced("touched", used ?? Number.NEGATIVE_INFINITY);
    }
    const all = new Set([...Object.keys(runs), ...Object.keys(goneExecutions), ...records().runs]);
    for (const run of all) {
      // Both: a run from before its mark may be one that used notes all the same.
      for (const kept of [runKept(run), runTouched(run)]) {
        if (kept !== undefined) place(run, kept, run);
      }
    }
    const { stamps, ranIn } = starters();
    for (const run of new Set([...stamps.keys(), ...ranIn.keys()])) {
      if (all.has(run) || runKept(run) !== "mark") continue;
      const placed = runPlacedAt(run);
      if (placed !== undefined) for (const at of placed) place(at, "mark", run);
      else if (!isBeforeItsMark(run)) unplaced("mark", mintedAt(run));
    }
    const ids = new Map<string, PeopleWhy>();
    let over: PeopleWhy | undefined;
    for (const [run, kept] of ran) {
      const [held, gone] = [own(runs, run), own(goneExecutions, run)];
      for (const id of [...(held?.executions ?? []), ...(gone?.executions ?? [])]) {
        ids.set(id, firstOf([ids.get(id), kept]) ?? kept);
      }
      const isOver = held?.executionsOver === true || gone?.over === true || executionsLost(run);
      if (isOver) over = firstOf([over, kept]);
    }
    return { ids, over, unplacedSince };
  };
  /** Whether the model let go of which executions a run had. */
  const executionsLost = (run: string): boolean => {
    const max = read?.state.goneExecutionsMax;
    return (
      max !== undefined &&
      own(runs, run) === undefined &&
      own(goneExecutions, run) === undefined &&
      CANONICAL_RUN_ID_RE.test(run) &&
      run <= max
    );
  };
  let firstMarked: number | undefined;
  /**
   * When the first run of the harness was minted whose mark is kept from this caller. One that is
   * marked itself is held, or remembered for that.
   */
  const markedSince = (): number => {
    if (firstMarked === undefined) {
      firstMarked = Number.POSITIVE_INFINITY;
      for (const held of [runs, goneMarks]) {
        for (const run of Object.keys(held)) {
          if (!listed(run)) firstMarked = Math.min(firstMarked, mintedAt(run));
        }
      }
    }
    return firstMarked;
  };
  /** When the first of the marked runs was minted that an id is kept for. */
  const marksBehind = new Map<string, number>();
  /**
   * Whether a run that is kept for a mark was minted before every marked run it is kept for: the
   * first on each way back from it, through conversations that are kept by themselves as well. What
   * is further back came with that run, no earlier. Where a log that can't be read may name
   * another, before every marked run of the harness. Never where the model may not know of one, or
   * the run's id holds no time.
   */
  const isBeforeItsMark = (run: string): boolean => {
    if (mayMissRuns || !CANONICAL_RUN_ID_RE.test(run)) return false;
    const since = logsWhole()
      ? earliestBehind(marksBehind, run, (at) =>
          SESSION_ID_RE.test(at)
            ? { time: Number.POSITIVE_INFINITY, from: behindTalk(at) }
            : listed(at)
              ? { time: Number.POSITIVE_INFINITY, from: behindRun(at).from }
              : { time: mintedAt(at), from: [] },
        )
      : markedSince();
    return since !== Number.POSITIVE_INFINITY && mintedAt(run) < since;
  };
  const executionsAsked = new Map<string, PeopleWhy | undefined>();
  /** Why what an execution wrote is kept, by the runs that ran in it and not by its own mark. */
  const executionKept = (execution: string): PeopleWhy | undefined => {
    if (!keepsSomething()) return undefined;
    if (records().undetermined) return "undetermined";
    if (executionsAsked.has(execution)) return executionsAsked.get(execution);
    executionsKept ??= keptExecutions();
    const { ids, over, unplacedSince } = executionsKept;
    const unplaced = [...unplacedSince].filter(([, since]) => endOf(execution) >= since);
    const why = firstOf([over, ids.get(execution), ...unplaced.map(([kept]) => kept)]);
    executionsAsked.set(execution, why);
    return why;
  };

  /**
   * Why what a run wrote is kept: by the one question ({@link startedWhy}), for a run some record
   * tells of, and by the touched records, which also know of conversations they can't place. Of a
   * run the model let go of it may remember the executions alone: whose those were can't be told
   * where no other record says it, unless it is a job's root ({@link loopsOf}).
   */
  const runKept = (run: string): PeopleWhy | undefined => {
    const asked = keepsSomething() && (told(run) || own(goneExecutions, run) !== undefined);
    return firstOf([asked ? startedWhy(run) : undefined, runTouched(run)]);
  };

  /** Whether a run's rows, a log, a summary or the touched records name a conversation. */
  const recorded = (id: string): boolean =>
    runsOfSession(id).length > 0 ||
    starters().runsIn.has(id) ||
    starters().starts.has(id) ||
    records().touched.has(id);
  /** Whether a log of its own is there. */
  const logThere = (id: string): boolean => logRootsHere().roots.some((root) => isLogIn(root, id));
  /** The same, or its transcript is there, or the model may have missed a run that names it. */
  const conversationTold = (id: string): boolean => mayMissRuns || recorded(id) || logThere(id);

  /**
   * Why a trace line that names a run or a conversation as its own is kept, when that one is:
   * whoever else it would belong to. One that names only what nothing tells of is not kept for
   * that, once the logs were looked at for it ({@link lookFor}) and each of them could be read.
   */
  const lineTouched = (record: unknown): PeopleWhy | undefined => {
    if (!keepsSomething() || typeof record !== "object" || record === null) return undefined;
    const { runId, sessionId } = record as Readonly<Record<string, unknown>>;
    const run = typeof runId === "string" && !isExecution(runId) ? runId : undefined;
    const session = typeof sessionId === "string" ? sessionId : undefined;
    const talk = session !== undefined && SESSION_ID_RE.test(session) ? session : undefined;
    lookFor(run, talk);
    const talkTold = talk !== undefined && conversationTold(talk);
    const isUntold = (run !== undefined && !told(run)) || (talk !== undefined && !talkTold);
    return firstOf([
      run !== undefined ? runKept(run) : undefined,
      talkTold ? startedWhy(talk) : undefined,
      session !== undefined ? sessionTouched(session) : undefined,
      isUntold && !logsWhole() ? "undetermined" : undefined,
    ]);
  };

  const touched = (id: string): TouchedWhy | undefined => {
    if (!isExecution(id)) return runTouched(id);
    const kept = executionKept(id);
    return kept === "mark" ? undefined : kept;
  };
  const why = (id: string): PeopleWhy | undefined => {
    if (!listed(id)) return "mark";
    return isExecution(id) ? executionKept(id) : runKept(id);
  };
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

  const mayMissRuns = mayMissRunsOf(read, { peopleHeld: holdsPeople(dir) });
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

  /** The reason of several that is given before the others ({@link REASONS}). */
  const firstOf = (reasons: readonly (PeopleWhy | undefined)[]): PeopleWhy | undefined =>
    REASONS.find((reason) => reasons.includes(reason));

  const rowsAsked = new Map<string, PeopleWhy | undefined>();
  /** Why a conversation that is being placed is withheld, by the rows and the touched records. */
  const rowsToPlace = (id: string): PeopleWhy | undefined => {
    if (!rowsAsked.has(id)) {
      const named = runsOfSession(id);
      const marked = named.every(listed) ? undefined : "mark";
      rowsAsked.set(id, marked ?? sessionToPlace(id) ?? firstOf(named.map(runToPlace)));
    }
    return rowsAsked.get(id);
  };
  const rowsKept = new Map<string, PeopleWhy | undefined>();
  /** The same for a reader that places none: one the records can't place is withheld. */
  const byRows = (id: string): PeopleWhy | undefined => {
    if (!rowsKept.has(id)) {
      const kept = rowsToPlace(id) ?? sessionTouched(id);
      rowsKept.set(id, kept ?? firstOf(runsOfSession(id).map(touched)));
    }
    return rowsKept.get(id);
  };

  let ownSessions: { readonly root: string | undefined } | undefined;
  /** Whether the harness's own sessions folder holds a conversation's transcript. */
  const transcriptThere = (id: string): boolean => {
    if (ownSessions === undefined) {
      const reach = reachableSessionRoot(dir);
      ownSessions = { root: reach.reachable ? reach.root : undefined };
    }
    return ownSessions.root !== undefined && isLogIn(ownSessions.root, id);
  };
  /**
   * Whether a run is a job's root, by its rows: they name the execution it ran in and no
   * conversation. A conversation's own run always names its conversation there.
   */
  const isJob = (run: string): boolean =>
    conversationsOf(run)?.length === 0 && (own(runs, run)?.executions?.length ?? 0) > 0;
  let loops: Map<string, string[]> | undefined;
  /**
   * The runs whose rows name a run as the one that started them: those of a job's root, which
   * names no conversation itself. Nothing else is named there; a sub-agent's run has no rows.
   */
  const loopsOf = (root: string): readonly string[] => {
    if (loops === undefined) {
      loops = new Map();
      for (const run of new Set([...Object.keys(runs), ...Object.keys(goneLinks)])) {
        for (const by of linksOf(run)?.parents ?? []) {
          const held = loops.get(by);
          if (held === undefined) loops.set(by, [run]);
          else held.push(run);
        }
      }
    }
    return loops.get(root) ?? [];
  };
  const startsItself = new Map<string, boolean>();
  /** Whether a conversation's own transcript says that nothing else started it. */
  const startedItself = (id: string): boolean => {
    let answer = startsItself.get(id);
    if (answer === undefined) {
      answer = startedByNothing(logRootsHere().roots, id, isJob);
      startsItself.set(id, answer);
    }
    return answer;
  };

  /**
   * Whether any record says where a run ran or what started it: its rows, the touched records,
   * a log or a summary.
   */
  const told = (run: string): boolean =>
    known(run) ||
    records().runs.has(run) ||
    starters().stamps.has(run) ||
    starters().starts.has(run);

  /** What the logs and the summaries say started a run or a conversation. */
  const startsOf = (id: string): string[] =>
    (starters().starts.get(id) ?? []).map((by) => by.run ?? by.session);

  /** What a conversation comes from, as every record says it: its runs, and what started it. */
  const behindTalk = (id: string): string[] => [
    ...startsOf(id),
    ...(starters().runsIn.get(id) ?? []),
    ...runsOfSession(id),
  ];
  /**
   * What a run comes from, as every record says it: each conversation it was in, and what started
   * it, which is `by` where the logs and the summaries say it. What only the rows of a run the
   * model knows name counts when anything is left of that. `first`: its own stamp names no start.
   */
  const behindRun = (run: string) => {
    const { stamps, ranIn } = starters();
    const stamp = stamps.get(run);
    const ran = [...(stamp?.sessions ?? []), ...(ranIn.get(run) ?? []), ...sessionsNamed(run)];
    const by = startsOf(run);
    const cameFrom = known(run)
      ? [...by, ...(linksOf(run)?.parents ?? [])].filter(
          (each) => SESSION_ID_RE.test(each) || told(each),
        )
      : by;
    return { from: [...ran, ...cameFrom], by, first: stamp?.first === true };
  };

  /**
   * Why a conversation is kept by itself, and what it comes from: its runs, as its rows, its
   * log, its summary and the line that started it name them, and what each record says started
   * it. When the logs can't be read whole a start may be missing, unless its own transcript says
   * that nothing else started it, and its own log is asked by itself, whatever else names a run of
   * it: each run that log has a stamp of counts, and for one the model does not know what the
   * stamp says started it. It can't be told when that log can't be read whole, or such a stamp
   * names a start that is no run of this harness.
   */
  const conversationAt = (id: string): LookedAt<PeopleWhy> => {
    const why = mayMissRuns && !transcriptThere(id) ? "mark" : rowsToPlace(id);
    if (why !== undefined) return { why, from: [] };
    const from = behindTalk(id);
    if (logsWhole()) return { why: undefined, from };
    const { stamps, whole } = ownLog(id);
    if (!whole) return { why: "undetermined", from };
    for (const { run, parent, first } of stamps) {
      if (told(run)) from.push(run);
      if (known(run)) continue;
      if (parent !== undefined) from.push(parent);
      else if (!first) return { why: "undetermined", from };
    }
    const isFirst = stamps.length > 0 && startedItself(id);
    return { why: isFirst ? undefined : "undetermined", from };
  };
  /** The stamps of a conversation's own log, in each folder; read once, as the others are. */
  const ownLog = (id: string): ReturnType<typeof startsInLog> => {
    const { ownLogs } = starters();
    let log = ownLogs.get(id);
    if (log === undefined) {
      const read = logRootsHere().roots.map((root) => startsInLog(root, id));
      log = {
        stamps: read.flatMap(({ stamps }) => stamps),
        whole: read.every(({ whole }) => whole),
      };
      ownLogs.set(id, log);
    }
    return log;
  };

  /**
   * Why a run is kept by itself, and what it comes from: each conversation it was in, because a
   * run that carries one on has what the others left there, and what each record says started it.
   * The rows of one the model knows say all it came from, whatever is left of that. One it
   * doesn't know is kept when what started it can't be found, unless its own stamp says that
   * nothing did, or may be missing because the logs can't be read whole. A job's root of which
   * only the executions are remembered goes by the loops it started, which say their conversations,
   * while every conversation can be placed: one that the model holds is kept beside one that can't
   * ({@link runTouched}).
   */
  const runAt = (run: string): LookedAt<PeopleWhy> => {
    if (known(run)) {
      const kept = listed(run) ? runToPlace(run) : "mark";
      return { why: kept, from: kept === undefined ? behindRun(run).from : [] };
    }
    const { from, by, first } = behindRun(run);
    const kept = touchedKept(records(), { run }, caller);
    // The records name a run for what started it too, and that may say more: a mark comes first.
    if (kept !== undefined) return { why: kept, from: by };
    if (by.length === 0 && first) {
      return { why: listed(run) ? undefined : "mark", from };
    }
    if (from.length === 0 && own(goneExecutions, run) !== undefined) {
      const started = loopsOf(run);
      if (started.length > 0 && records().untold.size === 0) {
        return { why: undefined, from: started };
      }
    }
    return { why: logsWhole() && by.length > 0 ? undefined : "undetermined", from };
  };

  const startsAsked = new Map<string, PeopleWhy | undefined>();
  /**
   * Why a conversation, or a run, is withheld, by all that says which runs were in it and what
   * started it, each start followed. What is kept is the conversation: one of its runs is enough,
   * and all that any of them started goes with it. The one question behind every page, row and
   * quote; asked only where something is kept from this caller.
   */
  const startedWhy = (id: string): PeopleWhy | undefined =>
    decided(startsAsked, id, (at) => (SESSION_ID_RE.test(at) ? conversationAt(at) : runAt(at)));

  /** Why a conversation is withheld. `gone`: its transcript may be. */
  const conversationWhy = (id: string, gone: boolean): PeopleWhy | undefined => {
    if (!keepsSomething()) return undefined;
    if (gone && mayMissRuns) return "mark";
    if (SESSION_ID_RE.test(id)) lookFor(undefined, id);
    return startedWhy(id);
  };
  const session = (id: string, evicted: boolean): PeopleWhy | undefined =>
    evicted ? conversationWhy(id, true) : byRows(id);

  /**
   * Why any of `runs` is withheld: each by what says something of it, and by the run `parents`
   * says started it, back to one the model knows. `alone`: those whose own rows or stamp, read
   * with the conversation, name nothing that started them. One of them goes by itself where no
   * other record here tells of it.
   */
  const ranWhy = (
    runs: readonly string[],
    parents: ReadonlyMap<string, string>,
    alone: ReadonlySet<string> = new Set(),
  ): PeopleWhy | undefined => {
    if (!keepsSomething()) return firstOf(runs.map((run) => why(ownerOf(run, parents))));
    const reasons: (PeopleWhy | undefined)[] = [];
    const asked = new Set<string>();
    for (const run of runs) {
      const way = new Set<string>();
      let at: string | undefined = run;
      while (at !== undefined && !asked.has(at)) {
        asked.add(at);
        way.add(at);
        const by: string | undefined = known(at) ? undefined : parents.get(at);
        if (told(at)) reasons.push(startedWhy(at));
        else if (by === undefined || way.has(by)) {
          reasons.push(alone.has(at) ? why(at) : startedWhy(at));
        }
        at = by;
      }
    }
    return firstOf(reasons);
  };
  const ranFor = (run: string, parents: ReadonlyMap<string, string>): PeopleWhy | undefined => {
    if (keepsSomething()) lookFor(run, undefined);
    return firstOf([ranWhy([run], parents), runTouched(run)]);
  };

  /** A conversation's records; `undefined` when it has none, `null` when they can't be read. */
  const recordsOf = (id: string): SessionRecords | undefined | null => {
    const found = loadRun({
      harnessDir: dir,
      ref: id,
      envVars: readHarnessEnvFiles(dir).vars,
      now: deps.now(),
    });
    if (found.ok) return found;
    return found.code === "not_found" || found.code === "unsupported" ? undefined : null;
  };
  const sessionWithheld = (id: string, loaded?: SessionRecords): PeopleWhy | undefined => {
    const lines = loaded ?? recordsOf(id);
    return lines === null ? "mark" : withheldBy(id, lines);
  };
  /** {@link PeopleMarks.sessionWithheld}, by the records that were read of the conversation. */
  const withheldBy = (id: string, lines: SessionRecords | undefined): PeopleWhy | undefined => {
    const gone = lines === undefined || lines.gaps.some((gap) => gap.reason === "evicted");
    const { lines: log, sessionRuns: ran } = lines ?? { lines: [], sessionRuns: [] };
    const inLog = new Set<unknown>();
    const first = new Set<unknown>();
    for (const line of log) {
      inLog.add(line.run);
      if (line.kind !== "run_stamp") continue;
      const { run, parent } = (line.payload ?? {}) as { run?: unknown; parent?: unknown };
      inLog.add(run);
      if (parent === undefined) first.add(run);
    }
    // One with rows and no line in the log has nothing more to say than its rows do.
    const alone = new Set(ran.filter((run) => !inLog.has(run) || first.has(run)));
    return firstOf([conversationWhy(id, gone), ranWhy(ran, stampParentsOf(log), alone)]);
  };

  const quoted = (id: string): PeopleWhy | undefined => {
    const lines = recordsOf(id);
    if (lines === null) return "mark";
    const kept = withheldBy(id, lines);
    if (kept !== undefined || !keepsSomething()) return kept;
    if (lines?.lines.some(({ kind }) => TELLING_LINES.has(kind)) || runsOfSession(id).length > 0) {
      return undefined;
    }
    const logs = starters();
    return logs.runsIn.has(id) || logs.starts.has(id) ? undefined : "undetermined";
  };

  const execution = (id: string): ExecutionShown => {
    const ownerOfLine = traceOwnerOf(read, id);
    return {
      // The execution's own lines: shown when every run naming it is, and never when the model
      // cannot vouch for it. Asked each time: a line may have had the logs read again.
      get prose() {
        return shown(id);
      },
      event: (record) => lineTouched(record) === undefined && shown(ownerOfLine(record)),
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
    listRow: conversationWhy,
    get undetermined() {
      return records().undetermined;
    },
    unvouched: read === undefined || read.stale,
    sessionWithheld,
    quoted,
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
  const quotes = quotesOf(deps, access);
  type Answers = {
    readonly conversations: Map<string, boolean>;
    readonly requests: Map<string, boolean>;
  };
  const answers = new Map<string, Answers>();
  const answersOf = (harness: string): Answers => {
    let made = answers.get(harness);
    if (made === undefined) {
      made = { conversations: new Map(), requests: new Map() };
      answers.set(harness, made);
    }
    return made;
  };
  const kept = (known: Map<string, boolean>, key: string, decide: () => boolean): boolean => {
    const answer = known.get(key) ?? decide();
    known.set(key, answer);
    return answer;
  };
  return {
    session: (harness, session) => quotes(harness).why(session) === undefined,
    request(harness, { id, runId, sessionId, sensitivity }) {
      if (access === undefined || !peopleReleased(access, harness.id, id, sensitivity)) {
        return false;
      }
      const { marks } = quotes(harness);
      const { conversations, requests } = answersOf(harness.id);
      return kept(requests, id, () => {
        if (runId === undefined || runId === "") return !marks.keepsSomething;
        return (
          marks.ranFor(runId, new Map()) === undefined &&
          // The conversation as its own page is decided, asked by its records first: only one
          // they say nothing of is read.
          (sessionId === undefined ||
            (marks.session(sessionId, false) === undefined &&
              kept(
                conversations,
                sessionId,
                () => !marks.keepsSomething || marks.sessionWithheld(sessionId) === undefined,
              )))
        );
      });
    },
  };
}

/**
 * Why what is quoted of a conversation is withheld, for a list that quotes many: one check per
 * harness, made on its first question, and each conversation decided once. Where nothing is
 * kept from the caller no transcript is read. A quoted conversation that is not named
 * (`undefined`) could be any, so whether it is one that is kept can't be told.
 */
function quotesOf(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
): (harness: { readonly id: string; readonly dir: string }) => {
  readonly marks: PeopleMarks;
  why(session: string | undefined): PeopleWhy | undefined;
} {
  type Check = { marks: PeopleMarks; why(session: string | undefined): PeopleWhy | undefined };
  const checks = new Map<string, Check>();
  return ({ id, dir }) => {
    const made = checks.get(id);
    if (made !== undefined) return made;
    const marks = peopleMarksOf(deps, access, id, dir);
    const answers = new Map<string | undefined, PeopleWhy | undefined>();
    const check: Check = {
      marks,
      why(session) {
        if (!marks.keepsSomething) return undefined;
        if (!answers.has(session)) {
          answers.set(session, session === undefined ? "undetermined" : marks.quoted(session));
        }
        return answers.get(session);
      },
    };
    checks.set(id, check);
    return check;
  };
}

/**
 * Whether this caller may read what a conversation says, for a list that quotes many
 * ({@link quotesOf}). One that is not named is shown only where nothing is kept from the
 * caller, and so is one of which nothing left says which runs were in it or what started it
 * ({@link PeopleMarks.quoted}).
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

/** Why a row's text is left out: the caller may not read content here, or not this conversation. */
export type TextHidden = readonly ["content"] | readonly ["people"];

/** What a list that quotes conversations asks of each row, and then says of them all. */
export type QuotedText = {
  /**
   * Why the text of a row that quotes `session` is left out; `undefined` when it is served. One
   * that is no session's id could be any.
   */
  hidden(session: string | undefined): TextHidden | undefined;
  /**
   * What to say when a row asked about was left out and may have used no private profile notes,
   * because that could not be told; else `null`.
   */
  unsure(): string | null;
};

/**
 * Whether the text of a row that quotes a conversation reaches this caller, and why not: only
 * one who may read the harness's content gets any, and of a conversation kept from them none.
 * Made once per request: each conversation is decided once, and none for a caller without
 * content.
 *
 * First consumers: Home's ratings, the mined cases waiting for a person, and the raw files
 * both are kept in.
 */
export function quotedTextOf(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: { readonly id: string; readonly dir: string },
  content: boolean,
): QuotedText {
  const quotes = quotesOf(deps, access);
  const kept = new Set<PeopleWhy>();
  return {
    hidden(session) {
      if (!content) return HIDDEN_CONTENT;
      const named = session !== undefined && SESSION_ID_RE.test(session) ? session : undefined;
      const why = quotes(harness).why(named);
      if (why === undefined) return undefined;
      kept.add(why);
      return HIDDEN_PEOPLE;
    },
    unsure: () =>
      kept.size === 0
        ? null
        : unsureOf(quotes(harness).marks, kept, {
            all: QUOTED_UNDETERMINED_NOTE,
            behind: QUOTED_UNVOUCHED_NOTE,
            some: QUOTED_UNDETERMINED_NOTE,
          }),
  };
}

/**
 * What a list says of the rows it kept back, when whether each of them used private profile
 * notes could not be told: that none could be (`all`), that Home is behind the harness's run
 * records (`behind`), or that some could not be (`some`). `null` when each could.
 */
function unsureOf(
  marks: PeopleMarks,
  kept: ReadonlySet<PeopleWhy | undefined>,
  notes: { readonly all: string; readonly behind: string; readonly some: string },
): string | null {
  if (marks.undetermined) return notes.all;
  if (marks.unvouched) return notes.behind;
  return marks.mayMissRuns || kept.has("undetermined") ? notes.some : null;
}

/** What says of a row that something in it is left out, and why. */
const HIDDEN_PEOPLE = ["people"] as const;
const HIDDEN_CONTENT = ["content"] as const;

/** A time a record names, as a time and nothing else; `undefined` when it is none. */
export function timeIn(value: string): string | undefined {
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}

/** When a file under `root` was last written; the epoch when that can't be told. */
function writtenAt(root: string, rel: string): string {
  const path = resolveContained(root, rel);
  try {
    return new Date(path === undefined ? 0 : statSync(path).mtimeMs).toISOString();
  } catch {
    return new Date(0).toISOString();
  }
}

const countIn = (value: unknown): number | undefined =>
  typeof value === "number" ? value : undefined;

/** The counts of a saved summary: all of it a reader who may not read content gets. */
function countsOf({ turnCount, ratings }: Record<string, unknown>): Record<string, unknown> {
  const turns = countIn(turnCount);
  const { positive, negative } = (ratings ?? {}) as Readonly<Record<string, unknown>>;
  const [up, down] = [countIn(positive), countIn(negative)];
  return {
    ...(turns !== undefined ? { turnCount: turns } : {}),
    ...(up !== undefined && down !== undefined
      ? { ratings: { positive: up, negative: down } }
      : {}),
  };
}

/**
 * Home's sessions list as this caller may read it, from one check of the harness.
 *
 * - A conversation kept from them ({@link PeopleMarks.listRow}) keeps its id, times and
 *   counts, and says `hidden: ["people"]`.
 * - Without `content` (`h.read.content`), an evicted row keeps the counts of its summary, and
 *   the row of a channel conversation, or of one of no known kind, has no name and no model: a
 *   channel conversation is named for the person it is with. Such a row says
 *   `hidden: ["content"]`.
 *
 * A row that leaves something out holds no text from the files it is made from: a time is
 * written anew, and a kind is a known one. When a row is kept back and whether it used private
 * profile notes could not be told, the note says so ({@link unsureOf}).
 *
 * First consumer: `GET /api/h/:id/sessions`.
 */
export function sessionsListed(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
  listing: SessionListing,
  { content }: { readonly content: boolean },
): SessionListing {
  if (listing.sessions.length === 0) return listing;
  const marks = peopleMarksOf(deps, access, harness, dir);
  const evictedAt = (row: EvictedSessionRow): string =>
    timeIn(row.summarizedAt) ?? writtenAt(dir, join(SUMMARIES_REL, `${row.id}.json`));
  const updatedAt = (row: SessionRow): string =>
    timeIn(row.updatedAt) ?? writtenAt(listing.sessionRoot.root, `${row.id}.json`);
  const kept = new Set<PeopleWhy>();
  const sessions = listing.sessions.map((row): SessionRow | EvictedSessionRow => {
    const why = marks.listRow(row.id, row.evicted);
    if (why !== undefined) kept.add(why);
    const people = why !== undefined;
    if (row.evicted) {
      if (!people && content) return row;
      return {
        id: row.id,
        evicted: true,
        summary: people ? {} : countsOf(row.summary),
        summarizedAt: evictedAt(row),
        hidden: people ? HIDDEN_PEOPLE : HIDDEN_CONTENT,
      };
    }
    const known = isSessionTarget(row.target);
    if (!people && (content || (known && row.target !== "channel"))) return row;
    return {
      id: row.id,
      name: "",
      model: "",
      target: known ? row.target : "",
      updatedAt: updatedAt(row),
      lastTurnIndex: row.lastTurnIndex,
      ageDays: row.ageDays,
      evicted: false,
      hidden: people ? HIDDEN_PEOPLE : HIDDEN_CONTENT,
    };
  });
  if (kept.size === 0) return { ...listing, sessions };
  const unsure = unsureOf(marks, kept, {
    all: PEOPLE_UNDETERMINED_NOTE,
    behind: PEOPLE_UNVOUCHED_NOTE,
    some: PEOPLE_UNPLACED_NOTE,
  });
  return { ...listing, note: listing.note ?? unsure, sessions };
}

/**
 * Whether a run whose rows name this conversation is withheld by its people mark, from one read
 * of the harness's runs model; and, for a conversation with no transcript left, whether the
 * model cannot say that no run it does not know of names it.
 *
 * First consumer: Home's decision search rows.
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
 * First consumer: Home's live run feed ({@link liveExecutionShown}).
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
 * and never more often. A state frame's `snapshot` is decided from one read of its own. The
 * touched records are read again only when they changed ({@link touchedOf}), once for all that
 * one feed asks.
 *
 * First consumer: Home's run feed (`runEventStream`'s `shown`).
 */
export function liveExecutionShown(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
  execution: string,
): {
  event(record: unknown): boolean;
  prose(): boolean;
  snapshot(snapshot: SupervisorSnapshot): SupervisorSnapshot;
} {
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
  return {
    event: (record) => fresh().event(record),
    prose: () => fresh().prose,
    snapshot: (each) =>
      each.sessionId === undefined && each.forensics === undefined
        ? each
        : snapshotShown(
            each,
            peopleMarksOf(deps, access, harness, dir, holder),
            access?.canReadContent(harness) === true,
          ),
  };
}

/** The ids of sessions in a word, in any case. */
const SESSION_IDS_RE = new RegExp(SESSION_ID_PATTERN, "gi");
const sessionsIn = (word: unknown): readonly string[] => {
  const text = typeof word === "string" ? word : (JSON.stringify(word) ?? "");
  return (text.match(SESSION_IDS_RE) ?? []).map((id) => id.toLowerCase());
};

/**
 * Whether this caller may know that an execution ran a conversation: what the execution wrote
 * may be shown to them ({@link ExecutionShown.prose}), and so may the conversation, which other
 * executions may have carried on ({@link PeopleMarks.listRow}). With no execution to ask about,
 * only where nothing is kept from them.
 *
 * First consumers: an execution's row and a supervisor's snapshot, wherever Home serves one,
 * and its process view.
 */
export function namesConversation(
  marks: PeopleMarks,
  execution: string | undefined,
  session: string,
): boolean {
  if (execution === undefined) return !marks.keepsSomething;
  return marks.execution(execution).prose && marks.listRow(session, false) === undefined;
}

/** A run ledger's row as a caller may read it; `hidden` when it leaves a conversation out. */
export type RunRowShown = RunLedgerEntry & { readonly hidden?: readonly string[] };

/**
 * An execution's row without each conversation this caller may not know it ran
 * ({@link namesConversation}): not as its own, and not in its command, where one that was
 * resumed is named. The command of one whose output is kept from them has no word a person
 * wrote either ({@link argvWithoutWords}), and such a row says `hidden: ["people"]` whether or
 * not it names a conversation. A command that is no list of words is one word, which goes whole.
 * The same row when nothing is left out.
 */
function rowShown(row: RunLedgerEntry, marks: PeopleMarks): RunRowShown {
  const { sessionId, argv } = row;
  const { prose } = marks.execution(row.runId);
  const isList = Array.isArray(argv);
  const said: readonly unknown[] = isList ? argv : argv === undefined ? [] : [argv];
  const words = prose ? said : isList ? argvWithoutWords(said) : argvWithoutWords(argv);
  const kept = new Set(
    [sessionId, ...words]
      .flatMap(sessionsIn)
      .filter((session) => !namesConversation(marks, row.runId, session)),
  );
  if (kept.size === 0 && prose) return row;
  const names = (word: unknown): boolean => sessionsIn(word).some((id) => kept.has(id));
  const left = words.filter(
    (word, i) => !names(word) && !(word === "--resume" && names(words[i + 1])),
  );
  const { sessionId: _session, ...rest } = row;
  return {
    ...(names(sessionId) ? rest : row),
    ...(left.length < said.length ? { argv: left as readonly string[] } : {}),
    hidden: HIDDEN_PEOPLE,
  };
}

/**
 * A harness's executions as this caller may read them ({@link rowShown}). Its id, state, times
 * and the rest of its command stay on each row.
 *
 * First consumers: Home's run list, the newest runs of its process view, and the runs its dev
 * and MCP server panels list.
 */
export function runRowsShown(
  rows: readonly RunLedgerEntry[],
  marks: PeopleMarks,
): readonly RunRowShown[] {
  return rows.map((row) => rowShown(row, marks));
}

/**
 * A run detail as this caller may read it: each trace event it may not read left out, the
 * prose tail left out when it may not read the execution's own output, and its row as
 * {@link rowShown} says. A detail that left something out says `hidden: ["people"]`.
 *
 * First consumers: Home's run-detail route and its feed's `replay` frame.
 */
export function detailShown(
  detail: RunDetail,
  marks: PeopleMarks,
): RunDetail & { readonly hidden?: readonly string[] } {
  const shown = marks.execution(detail.runId);
  const events = detail.events.filter((event) => shown.event(event));
  const entry = detail.entry === null ? null : rowShown(detail.entry, marks);
  if (shown.prose && events.length === detail.events.length && entry === detail.entry) {
    return detail;
  }
  return {
    ...detail,
    entry,
    events,
    proseTail: shown.prose ? detail.proseTail : [],
    hidden: ["people"],
  };
}

/** {@link RunForensics} as a caller may read them; `hidden` when something was left out. */
export type ForensicsShown = RunForensics & { readonly hidden?: readonly string[] };

/**
 * What a supervisor kept of a run that failed, as this caller may read it: the lines the
 * execution printed go by {@link ExecutionShown.prose} and its failure event by
 * {@link ExecutionShown.event}, as the detail of the same run does ({@link detailShown}). Both
 * are content: a caller without `content` (`h.read.content`) gets neither, and `hidden` says
 * `["content"]`. Its id, exit code and signal stay.
 *
 * First consumers: Home's process view, and the state frames of its live run feed.
 */
export function forensicsShown(
  forensics: RunForensics,
  marks: PeopleMarks,
  content: boolean,
): ForensicsShown {
  const { lastRunFailed, tail, ...rest } = forensics;
  if (!content) {
    const { runId, exitCode, signal } = rest;
    const nothing = lastRunFailed === undefined && tail.length === 0;
    return {
      runId,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signal !== undefined ? { signal } : {}),
      tail: [],
      ...(nothing ? {} : { hidden: HIDDEN_CONTENT }),
    };
  }
  const shown = marks.execution(forensics.runId);
  const event = lastRunFailed === undefined || shown.event(lastRunFailed);
  if (shown.prose && event) return forensics;
  return {
    ...rest,
    ...(lastRunFailed !== undefined && event ? { lastRunFailed } : {}),
    tail: shown.prose ? tail : [],
    hidden: ["people"],
  };
}

/**
 * A supervisor's snapshot as a caller may read it: the conversation of the current execution
 * only where they may know of it ({@link namesConversation}), and what was kept of a failed one
 * as {@link forensicsShown} says.
 *
 * First consumer: the state frames of Home's live run feed.
 */
export function snapshotShown(
  snapshot: SupervisorSnapshot,
  marks: PeopleMarks,
  content: boolean,
): SupervisorSnapshot {
  const { sessionId, forensics, ...rest } = snapshot;
  return {
    ...rest,
    ...(sessionId !== undefined && namesConversation(marks, snapshot.runId, sessionId)
      ? { sessionId }
      : {}),
    ...(forensics !== undefined ? { forensics: forensicsShown(forensics, marks, content) } : {}),
  };
}
