/**
 * A run's people mark, on every route that serves the run: one check, shared by the v1
 * inspection and stream routes and by Home's session, transcript, raw file and run-detail
 * routes.
 *
 * - **One source.** A run's class is its lineage's, as the harness's runs read model
 *   vouches for it (control-service `runLineageOf`): the most sensitive mark of the run and
 *   of every run it came from. A run the model cannot vouch for is read as `people`. A
 *   `people` run is shown only to a caller the people domain releases every marked run of
 *   that lineage to (`peopleAllowed` on each run's ref), and to no one when the model cannot
 *   list them all. Nothing here keeps a second rule.
 * - **One read.** The runs read model is read once per check built here, and every run the
 *   check is asked about is decided from that read.
 * - **Fail closed.** No request access is no release; a session whose records cannot be
 *   read is withheld; an execution the model cannot vouch for is withheld whole.
 *
 * The access is the request's own, read once in the route and passed in: a live feed's
 * listener is not sure to run inside the request's scope, so it never reads it per frame.
 */
import { CANONICAL_RUN_ID_RE, type EventSensitivity } from "@crewhaus/control-contract";
import { holdsPeopleRecords } from "@crewhaus/control-records";
import {
  type ModelRead,
  type RunsState,
  mayMissRunsOf,
  runKnownOf,
  runNamesExecutionOf,
  runRefOf,
} from "@crewhaus/control-service";
import { type LoadedRun, loadRun, stampParentsOf } from "@crewhaus/run-inspect";
import type { RequestAccess } from "./access";
import { readHarnessEnvFiles } from "./env-file";
import type { RunDetail } from "./runs";
import { lineageOfRead, runsReadOf } from "./v1/runs";

/** What a people check reads with: Home's root and its clock. */
export type PeopleMarkDeps = { readonly hangarRoot: string; readonly now: () => number };

/** One read of a harness's runs model, answering every people question one route asks. */
export type PeopleMarks = {
  /** A run's class, its lineage's, as the model vouches for it; `people` when it cannot. */
  mark(run: string): EventSensitivity;
  /** Whether this caller may read what a run wrote. */
  shown(run: string): boolean;
  /**
   * The run whose class decides `run`: `run` itself when the model holds it or remembers
   * its mark or its links, else the nearest run the `parents` map says started it that the
   * model does (a sub-agent's run has no rows of its own), else the last run that map names.
   */
  ownerOf(run: string, parents: ReadonlyMap<string, string>): string;
  /** The runs the model holds, or remembers a mark or links of, whose rows name this session. */
  runsOfSession(session: string): readonly string[];
  /** The model cannot say that no run it does not know of names a session. */
  readonly mayMissRuns: boolean;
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
 * model cannot vouch for.
 *
 * First consumer: the `api/v1` execution stream, once per batch.
 */
export function executionMarksOf(
  deps: PeopleMarkDeps,
  harness: string,
  dir: string,
  execution: string,
): { readonly own: EventSensitivity; trace(record: unknown): EventSensitivity } {
  const read = runsReadOf(deps, harness, dir);
  const marks = lineageOfRead(dir, read).classOf;
  const owner = traceOwnerOf(read, execution);
  const markOf = (id: string): EventSensitivity => marks(id) ?? "people";
  return { own: markOf(execution), trace: (record) => markOf(owner(record)) };
}

/**
 * The people checks for one caller on one harness, from one read of its runs model. An
 * `undefined` access releases nothing.
 */
export function peopleMarksOf(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
): PeopleMarks {
  const read = runsReadOf(deps, harness, dir);
  const { classOf, releasedTo } = lineageOfRead(dir, read);
  const known = runKnownOf(read);
  /** Released for every marked run a run or execution that reads `people` owes that to. */
  const released = releasedTo(
    (run) => access?.peopleAllowed({ ref: runRefOf(harness, run), sensitivity: "people" }) === true,
  );
  const mark = (run: string): EventSensitivity => classOf(run) ?? "people";
  const shown = (run: string): boolean => mark(run) !== "people" || released(run);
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
      const add = (named: unknown, run: string): void => {
        if (typeof named !== "string") return;
        index.set(named, [...(index.get(named) ?? []), run]);
      };
      for (const [run, entry] of Object.entries(read?.state.runs ?? {})) {
        add(entry.start?.["session"], run);
      }
      for (const [run, gone] of Object.entries(read?.state.goneMarks ?? {})) {
        add(gone.session, run);
      }
      for (const [run, gone] of Object.entries(read?.state.goneLinks ?? {})) {
        // One remembered for its mark too is listed once.
        if (gone.session !== read?.state.goneMarks?.[run]?.session) add(gone.session, run);
      }
      bySession = index;
    }
    return bySession.get(session) ?? [];
  };
  const execution = (id: string): ExecutionShown => {
    const ownerOfLine = traceOwnerOf(read, id);
    // The execution's own lines: shown when no run naming it reads `people`, or when the
    // caller is released for every marked run that decides it. One the model cannot vouch
    // for is not.
    const whole = shown(id);
    return {
      prose: whole,
      event(record) {
        const by = ownerOfLine(record);
        return by === id ? whole : shown(by);
      },
    };
  };
  const mayMissRuns = mayMissRunsOf(read, { peopleHeld: holdsPeopleRecords(dir) });
  return { mark, shown, ownerOf, runsOfSession, mayMissRuns, execution };
}

/**
 * Which of a harness's runs this caller may read what they wrote: a run that reads
 * `people` only when the people domain releases every marked run of its lineage.
 */
export function runShownOf(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
): (run: string) => boolean {
  return peopleMarksOf(deps, access, harness, dir).shown;
}

/**
 * Whether a session is withheld from this caller: some run naming it is not shown to
 * them. The runs naming it are those its records name (the transcript's run stamps, then
 * the runs whose ledger rows name it, as the inspection's session read lists them), and
 * every run the runs model knows of whose rows name it. A run with no rows of its own (a
 * sub-agent's) is decided by the run its stamp says started it. `loaded`, when given, is
 * the session's records, already read. A session whose records cannot be read is
 * withheld. One whose transcript is gone is decided from its runs, and is withheld
 * whenever the model cannot say that no run it does not know of names it, as the sessions
 * list decides it.
 *
 * First consumers: Home's session and transcript routes, the raw file browser, and the
 * inspection's session read.
 */
export function sessionWithheld(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
  session: string,
  loaded?: Pick<LoadedRun, "sessionRuns" | "lines" | "gaps">,
): boolean {
  const marks = peopleMarksOf(deps, access, harness, dir);
  let records: Pick<LoadedRun, "sessionRuns" | "lines" | "gaps"> | undefined = loaded;
  if (records === undefined) {
    const read = loadRun({
      harnessDir: dir,
      ref: session,
      envVars: readHarnessEnvFiles(dir).vars,
      now: deps.now(),
    });
    if (read.ok) records = read;
    else if (read.code !== "not_found" && read.code !== "unsupported") return true;
  }
  const parents = stampParentsOf(records?.lines ?? []);
  const named = new Set([...(records?.sessionRuns ?? []), ...marks.runsOfSession(session)]);
  for (const run of named) if (!marks.shown(marks.ownerOf(run, parents))) return true;
  const gone = records === undefined || records.gaps.some((gap) => gap.reason === "evicted");
  return gone && marks.mayMissRuns;
}

/**
 * Which sessions of a harness's list are withheld from this caller, from one read of its
 * runs model: a session some run the model knows of names that is not shown, and, for one
 * with no transcript left, any session whenever the model cannot say that no run it does
 * not know of names it ({@link sessionWithheld}'s rule for the same session).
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
    return marks.runsOfSession(session).some((run) => !marks.shown(run));
  };
}

/**
 * What this caller may read of a supervisor execution, from one read of its runs model: a
 * trace event by its own run's mark when it is that run's ({@link traceOwnerOf}), else by
 * the execution's (the most sensitive mark of every canonical run naming it); the
 * execution's own output by the execution's. An execution the model cannot vouch for is
 * not shown.
 *
 * First consumers: Home's run-detail route and its live feed.
 */
export function executionShown(
  deps: PeopleMarkDeps,
  access: RequestAccess | undefined,
  harness: string,
  dir: string,
  execution: string,
): ExecutionShown {
  return peopleMarksOf(deps, access, harness, dir).execution(execution);
}

/** How long a live feed keeps one read of the runs model, in the server's clock. */
export const LIVE_MARKS_REFRESH_MS = 1_000;

/**
 * {@link executionShown} for a live feed: a mark can land while the run is live, so the
 * runs model is read again once {@link LIVE_MARKS_REFRESH_MS} has passed on `deps.now`,
 * and never more often.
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
  let at = deps.now();
  let current = executionShown(deps, access, harness, dir, execution);
  const fresh = (): ExecutionShown => {
    const now = deps.now();
    if (now - at >= LIVE_MARKS_REFRESH_MS || now < at) {
      at = now;
      current = executionShown(deps, access, harness, dir, execution);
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
