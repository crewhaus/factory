/**
 * Which of a harness's conversations used a person's profile: the rows of
 * `.crewhaus/run/control/people/touched.jsonl`, the conversations their runs started, and
 * the sub-agent conversations their logs started.
 *
 * A reader only. It takes no lock, follows no link at the file, creates nothing, and skips a
 * line it cannot use, counting it. What is past its caps is reported, never passed over.
 *
 * First consumers: the person erasure, which removes what these conversations left, and the
 * readers that keep them out of anything shared or derived.
 */
import { createHash } from "node:crypto";
import {
  constants,
  accessSync,
  closeSync,
  existsSync,
  lstatSync,
  readSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SESSION_ID_RE, classifyRunId, isId } from "@crewhaus/control-contract";
import { ensureDirContained, lstatEntry, writeFileSafe } from "@crewhaus/tool-safety/fs";
import {
  appendRecord,
  descriptorIdentity,
  fileIdentity,
  openRecordFd,
  readRecordFile,
  withControlLock,
} from "./io";
import { controlPaths, runsLedger } from "./paths";
import {
  PEOPLE_MARKER,
  isGone,
  sessionFoldersWithin,
  summaryFoldersWithin,
} from "./session-folders";
import { readPage } from "./tail";

/** The most of `touched.jsonl` read; past it, the answer says it is truncated. */
const TOUCHED_MAX_BYTES = 16 * 1024 * 1024;
/** The most run rows read to find the conversations a touched run started. */
const TOUCHED_RUN_ROWS = 65_536;
/** How many levels of runs started by runs, and of sub-agents started by sub-agents, are followed. */
const TOUCHED_CHILD_DEPTH = 8;
/** The most session logs read for the sub-agents they started. */
const TOUCHED_LOGS = 4096;
/**
 * The most saved summaries {@link runStartersIn} reads for who started a conversation whose log
 * is gone. A cap of its own: logs are let go of after a while, and their summaries stay.
 */
const SUMMARIES_READ = 16_384;
/** The most of one saved summary read. */
const SUMMARY_MAX_BYTES = 1024 * 1024;
/** Once this much of them was read, a reader opens no more: any file can be large. */
const SUMMARIES_MAX_BYTES = 64 * 1024 * 1024;
/** The most of one session log read for the sub-agents it started. */
const TOUCHED_LOG_MAX_BYTES = 256 * 1024 * 1024;
const LOG_CHUNK_BYTES = 1024 * 1024;
/** The most logs whose lines are kept, the most lines of one, and the most of all of them. */
const KEPT_LOGS = 8192;
const KEPT_LOG_LINES = 10_000;
const KEPT_LINES = 500_000;
/** How many beginnings of a log are kept: more than the runs a harness's index holds. */
const KEPT_BEGINNINGS = 32_768;
/** The most kept of summaries that the last question was not about, each and each run of it one. */
const KEPT_SUMMARIES = 100_000;

export { PEOPLE_MARKER };

/** One row of `touched.jsonl`, as far as a reader uses it: ids only. */
type TouchedRow = {
  readonly v: 1;
  readonly at: string;
  readonly session: string;
  readonly run?: string;
  readonly parent?: string;
  readonly grant?: string;
  readonly rev?: number;
};

/**
 * One folder of session logs, or every folder a harness keeps them in: what several say is
 * joined.
 */
export type SessionRoots = string | readonly string[];

const rootsIn = (roots: SessionRoots): readonly string[] =>
  typeof roots === "string" ? [roots] : roots;

/** A touched run or conversation whose run rows don't say where it used a profile. */
export type RowlessId = {
  readonly id: string;
  /**
   * The first use of a profile recorded for it, by a row of `touched.jsonl` or by its log, in
   * epoch milliseconds. For one no such record names, found from a conversation that has one,
   * the first use of any: it can hold nothing of a profile from before. Absent when a time
   * that says it can't be read.
   */
  readonly used?: number;
  /** The runs its rows and its stamps say started it; absent unless each of them names one. */
  readonly parents?: readonly string[];
  /**
   * Its log holds a use that says no run and that no row tells of, or a stamp that says none
   * and does not show that it is from before the first use (one that can't be read shows no
   * time): then nothing can say where that run ran, whatever other runs are known of it.
   */
  readonly unstamped?: true;
};

export type TouchedSessions = {
  /** Every touched conversation, and every conversation a touched run started, sorted. */
  readonly sessions: readonly string[];
  /**
   * The runs of those conversations, sorted: those a row names, and every run whose stamp is in
   * the conversation's own log from its first use on, since it carries on what was said.
   */
  readonly runs: readonly string[];
  /**
   * The runs that started one of `runs`, all the way back, that are not in `runs` themselves,
   * sorted: a job's root run, say, whose id its input file has. By the run ledger, the logs and
   * the rows of `touched.jsonl`. Absent when there is none.
   */
  readonly startedBy?: readonly string[];
  /**
   * Those of both that no row of the run ledger names, sorted: a sub-agent's run and
   * conversation, or a run whose first row is not written. The ledger says nothing of where
   * they ran. A conversation with a use, or a later run, that no record names is one of them
   * although rows name it: they say where its other runs ran.
   */
  readonly rowless: readonly RowlessId[];
  /**
   * What could not be used: a line of `touched.jsonl`, the run ledger or a log, a folder of
   * logs, and the rows that were lost ({@link rowsLost}).
   */
  readonly unread: number;
  /** Whether a cap stopped a read: then more may be touched than this says. */
  readonly truncated: boolean;
  /**
   * When each of these conversations was last used, as far as the records date it: the
   * newest time (epoch ms) on its rows, on every row of its runs, on the line that started
   * it as a sub-agent, and, for one that a touched run started or carried on, on that run's
   * stamps in its log. Only a run or such a line says that nothing came later: a
   * conversation that has rows alone is not in it, since a row is written at a first use and
   * not at each one.
   *
   * First consumer: a grant's revocation, which tells a conversation the session store has
   * let go of from one that is kept somewhere else.
   */
  readonly lastUsed: ReadonlyMap<string, number>;
  /**
   * The conversations whose own record of their runs can't be read whole, so nobody can say who
   * started them or name every run of theirs, and what those may have started, sorted: a log
   * with a damaged stamp before its first readable one, which says who started it, or with any
   * damaged stamp when the conversation is in `sessions`, since that run's files can't be named;
   * a stamp or a saved summary that names a start which is no run's id; a summary that is not
   * whole, or that this read did not get to; and, beside one of them, a conversation started by a
   * run that no record places. One of these may be a sub-agent of a conversation in `sessions`.
   * Absent when there is none, and when `sessions` is empty.
   */
  readonly untold?: readonly string[];
};

/**
 * Whether a read could not say all that is touched: a line or a log it could not use, a cap
 * that stopped it, or a conversation it could not place (`untold`), whose runs may have left
 * files that nothing ties to it. A reader that goes by this treats every conversation as
 * touched then: "could not determine" is never "no". One that decides about each conversation
 * by its id goes by {@link touchedAnswerOf}.
 *
 * First consumers: backups, both retire paths and the person erasure.
 */
export function touchedUndetermined(
  read: Pick<TouchedSessions, "unread" | "truncated" | "untold">,
): boolean {
  return read.unread > 0 || read.truncated || (read.untold ?? []).length > 0;
}

/**
 * Which conversations a reader or a copy leaves out: those of `sessions`, or every one when
 * it could not be told (`undetermined`).
 */
export type TouchedAnswer = {
  readonly sessions: ReadonlySet<string>;
  readonly undetermined: boolean;
  /** Those of `sessions` that could not be placed; absent when each was. */
  readonly untold?: readonly string[];
};

/**
 * What a read of the touched conversations says to a reader that leaves them out by their id:
 * one that could not be placed (`untold`) goes with them, and leaves the others as they are.
 *
 * First consumers: `touchedInHarness`, session recall and the knowledge index.
 */
export function touchedAnswerOf(
  read: Pick<TouchedSessions, "sessions" | "unread" | "truncated" | "untold">,
): TouchedAnswer {
  const { sessions, untold = [], unread, truncated } = read;
  return {
    sessions: new Set([...sessions, ...untold]),
    undetermined: touchedUndetermined({ unread, truncated }),
    ...(untold.length > 0 ? { untold } : {}),
  };
}

/**
 * Whether what is on no record may have been on one that was lost. A record that is not there
 * says that there never was one only where it can be told which conversations used a profile, of
 * each one (`untold`): a harness that lost that answer may have lost other records with it, by the same hand or the
 * same copy. Then a copy does what it does where it can't read one: what depends on it goes, and
 * the place is named. The one answer for the standing rules, the decisions, the approval
 * requests, the claims and who wrote the working state, which is asked of each file.
 *
 * First consumers: harness-lifecycle's copies of a state directory, the filter of
 * `@crewhaus/knowledge-index/erasure`, `crewhaus state restore`, and a work item adopted from a
 * goal.
 */
export const mayHaveLostRecords = ({
  undetermined,
  untold = [],
}: Pick<TouchedAnswer, "undetermined" | "untold">): boolean => undetermined || untold.length > 0;

const isRunId = (value: unknown): value is string =>
  typeof value === "string" && classifyRunId(value).family !== "unknown";

function rowOf(value: unknown): TouchedRow | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (row["v"] !== 1 || typeof row["at"] !== "string") return undefined;
  if (typeof row["session"] !== "string" || !SESSION_ID_RE.test(row["session"])) return undefined;
  if (row["run"] !== undefined && !isRunId(row["run"])) return undefined;
  if (row["parent"] !== undefined && !isRunId(row["parent"])) return undefined;
  if (row["grant"] !== undefined && !isId("pgr", row["grant"])) return undefined;
  return value as TouchedRow;
}

/**
 * Where a root keeps its records: a harness directory holds `.crewhaus/`, and a state
 * directory (a `.crewhaus/` itself, or the copy a retire keeps) is one.
 */
export type TouchedLayout = "harness" | "state";

const CREWHAUS_PREFIX = /^\.crewhaus[\\/]/;

/** A record path under `root`, for its layout. */
function relFor(layout: TouchedLayout, rel: string): string {
  return layout === "state" ? rel.replace(CREWHAUS_PREFIX, "") : rel;
}

type TouchedRows = {
  readonly rows: readonly TouchedRow[];
  readonly unread: number;
  readonly truncated: boolean;
};

const NO_ROWS: TouchedRows = { rows: [], unread: 0, truncated: false };

/** The rows of `touched.jsonl`, and how many lines could not be used. */
function readTouchedRows(root: string, layout: TouchedLayout): TouchedRows {
  const read = readRecordFile(
    root,
    relFor(layout, controlPaths(root).peopleTouchedFile),
    TOUCHED_MAX_BYTES,
  );
  if (!read.ok) {
    return { rows: [], unread: read.code === "not-found" ? 0 : 1, truncated: false };
  }
  const text = read.text;
  // A final line still being written is not a line yet.
  const whole = read.truncated ? text.slice(0, text.lastIndexOf("\n") + 1) : text;
  const rows: TouchedRow[] = [];
  let unread = 0;
  for (const line of whole.split("\n")) {
    if (line.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      unread += 1;
      continue;
    }
    const row = rowOf(value);
    if (row === undefined) unread += 1;
    else rows.push(row);
  }
  return { rows, unread, truncated: read.truncated };
}

/**
 * The conversations of this harness that used a profile, with `grants` (when given) the only
 * grants that count, and the conversations their runs started: by the run ledger's `parent`
 * links, by the `sub_agent_start` lines of their logs, and by the `run_stamp` lines in the
 * logs of what they started. Who else ran in such a conversation is said by the
 * `sub_agent_start` lines of every log: the conversation such a line is in is not one of them for
 * that, and a damaged line in its log counts only where it is. `layout: "state"` reads a state directory (`.crewhaus/`, or an
 * archived copy of one) instead of a harness directory. `sessions` are conversations already
 * known to have used one: what they started, and their runs, are found with them. Never
 * writes.
 *
 * Every run that carried such a conversation on is a run of it: each one a row of
 * `touched.jsonl` or of the run ledger names, and each one stamped in the conversation's own
 * log from its first use on. A row of `touched.jsonl` that names the conversation and the run
 * is what says so once that log is gone; what an execution printed is itself kept for the
 * harness's newest runs only (harness-supervisor `DEFAULT_RETENTION`).
 *
 * First consumers: the person erasure's plan, and the readers that leave these conversations
 * out of summaries, captured facts, shared knowledge and the search index.
 */
export function readTouchedSessions(
  root: string,
  options: {
    readonly grants?: readonly string[];
    readonly sessions?: readonly string[];
    readonly layout?: TouchedLayout;
    /**
     * Where the session logs are, absolute: the harness's own session root when it moved, or
     * each folder that holds some. The default is `.crewhaus/sessions` (`sessions` in a state
     * directory).
     */
    readonly sessionRoot?: SessionRoots;
    /**
     * Each folder of saved session summaries, asked for only where the harness holds people
     * records. What a summary says of its conversation's runs counts like stamps in its log: the
     * log may be gone, or begun again. What each says is kept until its file changes. However
     * many there are, they leave no other conversation untold: once `summariesMaxBytes` were
     * read, one that is new or changed is `untold` by its own id, and the next question goes on
     * there.
     */
    readonly summaries?: () => readonly string[];
    /** The default is {@link SUMMARIES_MAX_BYTES}. */
    readonly summariesMaxBytes?: number;
  } = {},
): TouchedSessions {
  const { ties: _, ...read } = readTouched(root, options);
  return read;
}

/** One run of a touched conversation, as a row of `touched.jsonl` can say it. */
type RunTie = {
  /** The conversation it ran in, or the nearest that started it when no record says that. */
  readonly session: string;
  readonly run: string;
  /** From when on it can hold something of a profile; not a number when that can't be told. */
  readonly at: number;
  /** What started it, and the runs above that up to one of these conversations' own. */
  readonly startedBy: readonly string[];
};

/** {@link readTouchedSessions}, and every run of its answer tied to its conversation. */
function readTouched(
  root: string,
  options: NonNullable<Parameters<typeof readTouchedSessions>[1]>,
): TouchedSessions & { readonly ties: () => readonly RunTie[] } {
  const layout = options.layout ?? "harness";
  const sessionRoot = options.sessionRoot ?? usualSessions(root, layout);
  // The marker in the session folder and the harness's people directory are both there before
  // any row or any line of a use is written: a harness with neither has used no profile, and
  // nothing of it is read.
  const held = holdsPeopleRecords(root, { layout, sessionRoot });
  const touched = held ? readTouchedRows(root, layout) : NO_ROWS;
  const rowsGone = held && rowsLost(root, layout, sessionRoot);
  const grants = options.grants !== undefined ? new Set(options.grants) : undefined;
  const sessions = new Set<string>((options.sessions ?? []).filter((id) => SESSION_ID_RE.test(id)));
  const runs = new Set<string>();
  const used = new Map<string, number>();
  const parents = new Map<string, Set<string> | undefined>();
  /** The conversations with a use whose run is not recorded. */
  const unsaid = new Set<string>();
  const use = (session: string, run: string | undefined, at: number): readonly string[] => {
    sessions.add(session);
    if (run === undefined) unsaid.add(session);
    else runs.add(run);
    const ids = run === undefined ? [session] : [session, run];
    // A time that can't be read is not a number, and stays one that isn't.
    for (const id of ids) used.set(id, Math.min(used.get(id) ?? at, at));
    return ids;
  };
  /** One record that says what started a run or a conversation; one that names none leaves it unsaid. */
  const startSaid = (id: string, parent: string | undefined): void => {
    const by = parents.has(id) ? parents.get(id) : new Set<string>();
    parents.set(id, parent === undefined ? undefined : by?.add(parent));
  };
  /** What a stamp says of it; the line that started a run adds only what no record said yet. */
  const stampSaid = (run: string, { parent, byLine }: LoggedStamp): void => {
    if (byLine !== true || (parent !== undefined && !parents.has(run))) startSaid(run, parent);
  };
  /** The newest time on a conversation's rows, and on the runs and starts that date it. */
  const rowTimes = new Map<string, number>();
  const dated = new Map<string, number>();
  for (const row of touched.rows) {
    newer(rowTimes, row.session, Date.parse(row.at));
    if (grants !== undefined && (row.grant === undefined || !grants.has(row.grant))) continue;
    for (const id of use(row.session, row.run, Date.parse(row.at))) startSaid(id, row.parent);
  }
  /** The first row that names the run of a use, by the conversation, the grant and its revision. */
  const told = new Map<string, number>();
  for (const { session, run, grant, rev, at } of touched.rows) {
    if (run === undefined || grant === undefined) continue;
    const key = useKey(session, grant, rev);
    const time = Date.parse(at);
    // Not a number is no time before any use.
    told.set(key, Math.min(told.get(key) ?? time, time));
  }
  let unread = touched.unread + (rowsGone ? 1 : 0);
  let truncated = touched.truncated;
  // A conversation whose own log holds a `people_projected` line used a profile, with or
  // without its row: one rule, whichever record survived.
  const projected = held
    ? projectedSessions(sessionRoot, grants)
    : {
        found: [],
        stamps: new Map<string, LoggedStamp[]>(),
        children: [],
        damaged: new Map<string, { readonly first: boolean }>(),
        odd: new Set<string>(),
        unread: 0,
        truncated: false,
      };
  const saved = summariesKept(
    held ? (options.summaries?.() ?? []) : [],
    options.summariesMaxBytes ?? SUMMARIES_MAX_BYTES,
  );
  const unstamped = new Set<string>();
  for (const { session, run, at, grant, rev } of projected.found) {
    // The seam writes a use's row before its line: a line that says no run is the use its row
    // tells of.
    const known = grant === undefined ? undefined : told.get(useKey(session, grant, rev));
    if (run === undefined && known !== undefined && known <= at) continue;
    use(session, run, at);
    if (run === undefined) unstamped.add(session);
  }
  // One the caller names, with no use recorded here: when it used a profile can't be told, so
  // no run of it counts as from before.
  for (const session of sessions) {
    if (used.has(session)) continue;
    used.set(session, Number.NaN);
    unsaid.add(session);
  }
  /** The first use of any; not a number when it can't be told. */
  let firstUse = Number.POSITIVE_INFINITY;
  for (const at of used.values()) firstUse = Math.min(firstUse, at);
  unread += projected.unread + saved.unread;
  truncated ||= projected.truncated;
  if (sessions.size === 0) {
    const nobody = { sessions: [], runs: [], rowless: [], lastUsed: new Map() };
    return { ...nobody, unread, truncated, ties: () => [] };
  }

  const startKey = (run: string | undefined, parent: string | undefined): string =>
    `${run ?? ""} ${parent ?? ""}`;
  for (const { session, runs: said } of saved.summaries) {
    if (said.length === 0) continue;
    const stamps = projected.stamps.get(session) ?? [];
    const known = new Set(stamps.map(({ run, parent }) => startKey(run, parent)));
    for (const { run, parent } of said) {
      if (!isOwnRunId(run)) continue;
      const own = isOwnRunId(parent) ? { parent } : {};
      const key = startKey(run, own.parent);
      // Its log says the same, and when.
      if (known.has(key)) continue;
      known.add(key);
      // When it ran is not said.
      stamps.push({ run, ...own, at: Number.NaN, below: false });
      projected.stamps.set(session, stamps);
    }
  }
  const byChild = new Map<string, LoggedChild[]>();
  for (const child of projected.children) {
    const held = byChild.get(child.session);
    if (held === undefined) byChild.set(child.session, [child]);
    else held.push(child);
  }
  // A line in any log that starts a sub-agent says who ran in that sub-agent's conversation.
  for (const [session, lines] of byChild) {
    const stamps = projected.stamps.get(session) ?? [];
    const known = new Set(
      stamps.flatMap(({ run, parent }) => [startKey(run, parent), startKey(run, undefined)]),
    );
    for (const { run, parent, at } of lines) {
      // Its own log or its summary says the same.
      if (known.has(startKey(run, parent))) continue;
      const by = parent !== undefined ? { parent } : {};
      stamps.push({ run, ...by, at, below: false, byLine: true });
    }
    projected.stamps.set(session, stamps);
  }

  // The run rows, newest first: each run's conversation and the run that started it.
  const rows: { readonly id: string; readonly session?: string; readonly parent?: string }[] = [];
  // Only a run's first row names its conversation, and any of its rows may be the newest.
  const runTimes = new Map<string, number>();
  const ledger = runsLedger(root);
  const records = ledger.records;
  const source = {
    root,
    records: "dir" in records ? { dir: relFor(layout, records.dir) } : records,
  };
  let before: Parameters<typeof readPage>[1]["before"];
  for (;;) {
    const page = readPage(source, {
      limit: 4096,
      ...(before !== undefined ? { before } : {}),
    });
    unread += page.gaps.filter((gap) => gap.reason === "unreadable").length;
    for (const item of page.items) {
      const id = item.record["id"];
      if (!isRunId(id)) continue;
      const session = item.record["session"];
      const parent = item.record["parent"];
      const at = item.record["at"];
      if (typeof at === "string") newer(runTimes, id, Date.parse(at));
      rows.push({
        id,
        ...(typeof session === "string" && SESSION_ID_RE.test(session) ? { session } : {}),
        ...(isRunId(parent) ? { parent } : {}),
      });
    }
    if (page.next === undefined) break;
    if (rows.length >= TOUCHED_RUN_ROWS) {
      truncated = true;
      break;
    }
    before = page.next;
  }

  for (const row of rows) {
    if (row.session !== undefined) newer(dated, row.session, runTimes.get(row.id) ?? Number.NaN);
  }
  /** The conversations a touched run or conversation started: they may hold what that one does. */
  const started = new Set<string>();
  /** The first use that can have reached a run or a conversation. */
  const firstOf = (id: string): number => (started.has(id) ? firstUse : (used.get(id) ?? firstUse));
  const carried = new Map<string, number>();
  /** Add the runs of every touched conversation: those rows name, and those that carried it on. */
  const addTheirRuns = (): void => {
    for (const row of rows) {
      if (row.session !== undefined && sessions.has(row.session)) runs.add(row.id);
    }
    for (const session of sessions) {
      const first = firstOf(session);
      if (carried.get(session) === first) continue;
      carried.set(session, first);
      for (const stamp of projected.stamps.get(session) ?? []) {
        const { run, at, below } = stamp;
        // Not a number is no time before the first use.
        if (!below && at < first) continue;
        if (run === undefined) {
          unsaid.add(session);
          unstamped.add(session);
          continue;
        }
        runs.add(run);
        const since = at > first ? at : first;
        used.set(run, Math.min(used.get(run) ?? since, since));
        stampSaid(run, stamp);
      }
    }
  };
  addTheirRuns();
  /** Go on from the touched runs: by the rows, then by the stamps of every log. */
  const followRuns = (): void => {
    /** Whether a record of `id`, started by `parent`, is of a touched run; its conversation is. */
    const follow = (id?: string, parent?: string, session?: string): boolean => {
      const below = parent !== undefined && runs.has(parent);
      if (!below && (id === undefined || !runs.has(id))) return false;
      // One that is known by a use of its own keeps the time of that use, unless a touched
      // run started it.
      if (session !== undefined && (below || !sessions.has(session))) {
        sessions.add(session);
        started.add(session);
      }
      if (id !== undefined) runs.add(id);
      return true;
    };
    for (const { id, parent, session } of rows) follow(id, parent, session);
    for (const [session, stamps] of projected.stamps) {
      for (const stamp of stamps) {
        const { run, parent, at } = stamp;
        if (!follow(run, parent, session)) continue;
        if (run !== undefined) stampSaid(run, stamp);
        if (started.has(session)) newer(dated, session, at);
      }
    }
  };
  // Rows name what a run started by its parent, and so does a stamp in the log of what it
  // started; a log names the sub-agents of its own conversation. What one of them finds, the
  // others go on from, until none finds more.
  const walked = newWalk();
  /** The runs the logs name as a sub-agent's. */
  const childRuns: ChildRun[] = [];
  let grew = true;
  for (let depth = 0; grew && depth < TOUCHED_CHILD_DEPTH; depth += 1) {
    const before = sessions.size + runs.size + started.size;
    followRuns();
    const children = childSessionsOf(sessionRoot, [...sessions], walked);
    unread += children.unread;
    truncated ||= children.truncated;
    for (const [child, at] of children.startedAt) newer(dated, child, at);
    childRuns.push(...children.runs);
    for (const { run, parent } of children.runs) {
      runs.add(run);
      if (parent !== undefined && !parents.has(run)) startSaid(run, parent);
    }
    for (const id of children.started.keys()) {
      sessions.add(id);
      started.add(id);
    }
    // The runs of a conversation found this way belong to it too.
    addTheirRuns();
    grew = sessions.size + runs.size + started.size > before;
  }

  // The depth cap ended a walk that was still finding children: more runs may be touched.
  if (grew) truncated = true;
  // The first stamp says who started the conversation. A later one names a run that may have
  // left files of its own, which matters where the conversation used a profile.
  const lost = [...projected.damaged].flatMap(([session, { first }]) =>
    first || sessions.has(session) ? [session] : [],
  );
  const cut = saved.summaries.filter(({ whole }) => !whole);
  const odd = saved.summaries.filter(({ runs }) => runs.some((by) => namesNoRun(by.parent)));
  const apart = untoldFrom({
    lost: [...lost, ...cut.map(({ session }) => session), ...saved.unreached],
    odd: [...projected.odd, ...odd.map(({ session }) => session)],
    sessionRoot,
    walked,
    rows,
    stamps: projected.stamps,
    touched: sessions,
  });
  unread += apart.unread;
  truncated ||= apart.truncated;
  const inRows = new Set(rows.flatMap(({ id, session }) => [id, session]));
  const by = startsBy([
    ...rows,
    ...[...projected.stamps.values()].flat().map(({ run, parent }) => ({ id: run, parent })),
    ...[...parents].flatMap(([id, by]) => [...(by ?? [])].map((parent) => ({ id, parent }))),
    // A row that names no run says what started the conversation.
    ...touched.rows.map(({ session, run, parent }) => ({ id: run ?? session, parent })),
  ]);
  const isTheirs = (run: string): boolean => runs.has(run);
  const above = startersOf([...runs, ...sessions], by, isTheirs).sort();
  const ties = (): readonly RunTie[] => {
    const ranIn = new Map<string, Set<string>>();
    for (const { id, session } of [
      ...rows,
      ...[...projected.stamps].flatMap(([session, stamps]) =>
        stamps.map(({ run }) => ({ id: run, session })),
      ),
      ...[...touched.rows, ...childRuns].map(({ run, session }) => ({ id: run, session })),
    ]) {
      if (id === undefined || session === undefined || !sessions.has(session)) continue;
      ranIn.set(id, (ranIn.get(id) ?? new Set()).add(session));
    }
    return [...runs].sort().flatMap((run) => {
      // One whose records name no conversation is here since another of these runs started it.
      const from = [run, ...startersOf([run], by, () => false)].find((id) => ranIn.has(id)) ?? run;
      const startedBy = [...new Set([...(by.get(run) ?? []), ...startersOf([run], by, isTheirs)])];
      return [...(ranIn.get(from) ?? [])].map((session) => ({
        session,
        run,
        at: used.get(run) ?? firstOf(session),
        startedBy,
      }));
    });
  };
  return {
    sessions: [...sessions].sort(),
    runs: [...runs].sort(),
    ...(above.length > 0 ? { startedBy: above } : {}),
    rowless: [...sessions, ...runs]
      .filter((id) => !inRows.has(id) || unsaid.has(id))
      .sort()
      .map((id) => {
        const [first, by] = [firstOf(id), parents.get(id)];
        return {
          id,
          ...(Number.isNaN(first) ? {} : { used: first }),
          ...(by === undefined ? {} : { parents: [...by].sort() }),
          ...(unstamped.has(id) ? { unstamped: true as const } : {}),
        };
      }),
    unread,
    truncated,
    lastUsed: new Map(
      [...dated]
        .filter(([session]) => sessions.has(session))
        .map(([session, at]) => [session, Math.max(at, rowTimes.get(session) ?? at)]),
    ),
    ...(apart.untold.length > 0 ? { untold: apart.untold } : {}),
    ties,
  };
}

/**
 * The conversations that can't be placed, and what those may have started, over any number of
 * steps, sorted: by the `sub_agent_start` lines of their logs and by what names a run of theirs
 * as the one that started it. `odd` are those with a start that is no run's id. `lost` are those
 * with a run that can't be read: beside one, what names a run that no record places goes too,
 * since that may be it. What is known to be `touched` is not added. `walked` is the walk before
 * it: a log is asked once.
 */
function untoldFrom(known: {
  readonly lost: readonly string[];
  readonly odd: readonly string[];
  readonly sessionRoot: SessionRoots;
  readonly walked: Walked;
  readonly rows: readonly {
    readonly id: string;
    readonly session?: string;
    readonly parent?: string;
  }[];
  readonly stamps: ReadonlyMap<string, readonly LoggedStamp[]>;
  readonly touched: ReadonlySet<string>;
}): { readonly untold: readonly string[]; readonly unread: number; readonly truncated: boolean } {
  const untold = new Set([...known.lost, ...known.odd]);
  if (untold.size === 0) return { untold: [], unread: 0, truncated: false };
  let [unread, truncated] = [0, false];
  /** Each run a record says ran in a conversation, with that one and with what started it. */
  const ran = [
    ...known.rows,
    ...[...known.stamps].flatMap(([session, stamps]) =>
      stamps.map(({ run, parent }) => ({ id: run, session, parent })),
    ),
  ];
  const placed = new Set(ran.map(({ id }) => id));
  const isLost = (run: string): boolean => known.lost.length > 0 && !placed.has(run);
  const theirs = new Set<string>();
  for (let before = -1; before < untold.size; ) {
    before = untold.size;
    const children = childSessionsOf(known.sessionRoot, [...untold], known.walked);
    unread += children.unread;
    truncated ||= children.truncated;
    const found = [...children.started.keys()];
    for (const { id, session } of ran) {
      if (id !== undefined && session !== undefined && untold.has(session)) theirs.add(id);
    }
    for (const { session, parent } of ran) {
      if (session === undefined || parent === undefined) continue;
      if (theirs.has(parent) || isLost(parent)) found.push(session);
    }
    for (const session of found) if (!known.touched.has(session)) untold.add(session);
  }
  return { untold: [...untold].sort(), unread, truncated };
}

/** What started each run or conversation, by records that each say one start. */
function startsBy(
  records: readonly { readonly id?: string; readonly parent?: string }[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const by = new Map<string, Set<string>>();
  for (const { id, parent } of records) {
    if (id === undefined || parent === undefined) continue;
    const held = by.get(id);
    if (held === undefined) by.set(id, new Set([parent]));
    else held.add(parent);
  }
  return by;
}

/**
 * The runs that started one of `from`, and what started those, the nearest first. One that
 * `isEnd` names is not among them, and nothing above it is asked for.
 */
function startersOf(
  from: readonly string[],
  by: ReadonlyMap<string, ReadonlySet<string>>,
  isEnd: (run: string) => boolean,
): string[] {
  const found = new Set<string>();
  let level = from;
  while (level.length > 0) {
    level = level
      .flatMap((id) => [...(by.get(id) ?? [])])
      .filter((parent) => {
        if (isEnd(parent) || found.has(parent)) return false;
        found.add(parent);
        return true;
      });
  }
  return [...found];
}

/** The folder a harness keeps its session logs in unless it names another. */
function usualSessions(root: string, layout: TouchedLayout): string {
  return join(root, layout === "state" ? "sessions" : join(".crewhaus", "sessions"));
}

/** The path with every link followed, or as it was given when that can't be told. */
export function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Keep the newest time under `id`; one that is no time changes nothing. */
function newer(times: Map<string, number>, id: string, at: number): void {
  if (at > (times.get(id) ?? Number.NEGATIVE_INFINITY)) times.set(id, at);
}

/** What the walk through the logs of sub-agents has done so far. */
type Walked = {
  readonly asked: Set<string>;
  read: number;
  /** The names in each folder, listed once: most touched conversations have no log any more. */
  readonly names: Map<string, ReadonlySet<string> | undefined>;
};

const newWalk = (): Walked => ({ asked: new Set(), read: 0, names: new Map() });

/** The names in a folder; `undefined` when it can't be listed, and each log is asked for. */
function namesIn(root: string): ReadonlySet<string> | undefined {
  try {
    return new Set(readdirSync(root));
  } catch {
    return undefined;
  }
}

/** A sub-agent as the log that started it names it: ids only. */
export type StartedSubAgent = {
  readonly session: string;
  /** The run it had. */
  readonly run?: string;
  /** The run that started it; absent when that can't be told. */
  readonly parent?: string;
};

/** A sub-agent's run, as a log names it. */
type ChildRun = { readonly run: string; readonly parent?: string; readonly session?: string };

/**
 * The conversations the sub-agents of `from` ran in, and theirs, depth-bounded: each log's
 * `sub_agent_start` lines, by validated id only, each with the run the first line that names it
 * says it had, and the run that started it when every line that names it is of the same one. A
 * log is read inside the session root with no link followed; one that is absent has started
 * none, and does not count against the cap. `walked` holds the conversations asked before and
 * how many logs that took: a conversation is asked once, and the cap is one for every call with
 * the same `walked`. `startedAt` says when the newest line that starts each one was written,
 * and `runs` each run such a line names, with the run that started it when that can be told, and
 * its conversation, which is the one whose log has the line when that names no other.
 */
function childSessionsOf(
  sessionRoot: SessionRoots,
  from: readonly string[],
  walked: Walked,
): {
  readonly started: ReadonlyMap<string, StartedSubAgent>;
  /** Epoch ms, by conversation: the newest line that starts it. */
  readonly startedAt: ReadonlyMap<string, number>;
  readonly runs: readonly ChildRun[];
  readonly unread: number;
  readonly truncated: boolean;
} {
  const roots = rootsIn(sessionRoot).filter(mayBeThere);
  const startedAt = new Map<string, number>();
  const runs: ChildRun[] = [];
  if (roots.length === 0) {
    return { started: new Map(), startedAt, runs, unread: 0, truncated: false };
  }
  const { asked, names } = walked;
  const started = new Map<string, StartedSubAgent>();
  let unread = 0;
  for (const root of roots) {
    if (names.has(root)) continue;
    const listed = namesIn(root);
    names.set(root, listed);
    if (listed === undefined) unread += 1;
  }
  let truncated = false;
  let level = from.filter((id) => !asked.has(id));
  for (const id of level) asked.add(id);
  for (let depth = 0; depth < TOUCHED_CHILD_DEPTH && level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const id of level) {
      for (const root of roots) {
        if (names.get(root)?.has(`${id}.jsonl`) === false) continue;
        const scanned = subAgentsIn(root, `${id}.jsonl`);
        if (scanned.absent) continue;
        if (walked.read >= TOUCHED_LOGS) {
          return { started, startedAt, runs, unread, truncated: true };
        }
        walked.read += 1;
        unread += scanned.unread;
        truncated ||= scanned.truncated;
        runs.push(...scanned.runs.map((each) => ({ ...each, session: each.session ?? id })));
        for (const { at, ...child } of scanned.children) {
          newer(startedAt, child.session, at);
          const held = started.get(child.session);
          if (held === undefined) started.set(child.session, child);
          else if (held.parent !== child.parent) {
            const { parent: _, ...unsaid } = held;
            started.set(child.session, unsaid);
          }
          if (asked.has(child.session)) continue;
          asked.add(child.session);
          next.push(child.session);
        }
      }
    }
    level = next;
  }
  if (level.length > 0) truncated = true;
  return { started, startedAt, runs, unread, truncated };
}

/** Whether something is at `path`, whatever it is, or that can't be told. Opens nothing. */
function mayBeThere(path: string): boolean {
  try {
    lstatEntry(path);
    return true;
  } catch (cause) {
    return !isGone(cause);
  }
}

/**
 * Whether {@link PEOPLE_MARKER} is in a session folder, or that can't be told: a folder that
 * can't be looked in may be marked. One that is not there is not, and a link that leads nowhere
 * is none. Opens nothing.
 *
 * First consumer: a work item adopted from a goal, for the harness the goal is of.
 */
export const mayBeMarkedFolder = (folder: string): boolean =>
  mayBeThere(join(folder, PEOPLE_MARKER));

/**
 * Whether a folder is there and what it holds can't be listed: a link that leads to nothing
 * is one too, since what it led to is somewhere else. Opens nothing.
 */
function isClosed(folder: string): boolean {
  try {
    accessSync(folder, constants.R_OK);
    return false;
  } catch (cause) {
    return !isGone(cause) || mayBeThere(folder);
  }
}

/**
 * Whether the harness holds people records: its people directory exists (as anything at
 * all), or a session folder has {@link PEOPLE_MARKER} in it. Could not tell counts as
 * holding them: a people directory that can't be looked at, and a session folder that is
 * there and can't be opened. A copy of a state directory asks more narrowly
 * (`@crewhaus/harness-lifecycle`'s `touchedForCopy`). `layout` and `sessionRoot` are {@link readTouchedSessions}'s; no
 * folder in `sessionRoot` asks for the directory alone. Opens no file, and never writes.
 *
 * First consumers: {@link readTouchedSessions}, which reads the logs only then, and
 * session-store's `harnessHoldsPeople`, which knows where a harness's session folders are.
 */
export function holdsPeopleRecords(
  root: string,
  options: { readonly layout?: TouchedLayout; readonly sessionRoot?: SessionRoots } = {},
): boolean {
  const layout = options.layout ?? "harness";
  const dir = join(root, relFor(layout, dirname(controlPaths(root).peopleTouchedFile)));
  if (mayBeThere(dir)) return true;
  return rootsIn(options.sessionRoot ?? usualSessions(root, layout)).some(
    (folder) => mayBeThere(join(folder, PEOPLE_MARKER)) || isClosed(folder),
  );
}

/**
 * Whether rows of `touched.jsonl` were lost: a session folder has {@link PEOPLE_MARKER} in it
 * and the file is not there, with its directory or without. The file is there before the
 * marker is, so a marker without it says that uses were on record, and what the logs still say
 * of them is not all. The marker is looked for first: whoever sees one that a first use is
 * making sees the file too. Opens nothing.
 */
function rowsLost(root: string, layout: TouchedLayout, sessionRoot: SessionRoots): boolean {
  const marked = rootsIn(sessionRoot).some((folder) => mayBeThere(join(folder, PEOPLE_MARKER)));
  // A folder that can't be opened may be marked, and with no directory nothing says that none is.
  const bare = !holdsPeopleRecords(root, { layout, sessionRoot: [] });
  if (!marked && !bare) return false;
  return !mayBeThere(join(root, relFor(layout, controlPaths(root).peopleTouchedFile)));
}

/**
 * Whether this harness recorded uses before, as the writer of a new `touched.jsonl` asks: by
 * a marker in a folder of its own, under whatever name its state keeps it, or where its logs
 * go now. Its usual session folder is its own wherever it leads. Another folder outside it may
 * be another harness's as well, and a marker there says nothing of this one: every use marks
 * this one's usual folder too. `undefined` when a folder of its own can't be listed.
 */
function recordedBefore(harnessDir: string, sessionRoot: string): boolean | undefined {
  const { marked, closed } = sessionFoldersWithin(realOr(join(harnessDir, ".crewhaus")));
  const inside = relative(realOr(harnessDir), realOr(sessionRoot));
  const isOwn = inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
  const own = [usualSessions(harnessDir, "harness"), ...(isOwn ? [sessionRoot] : [])];
  if (marked || own.some((folder) => mayBeThere(join(folder, PEOPLE_MARKER)))) return true;
  return closed.length > 0 ? undefined : false;
}

/** One read buffer for every log a scan opens (the scan is synchronous). */
let scanChunk: Buffer | undefined;

/** One use of a profile that a conversation's own log records. */
type LoggedUse = {
  readonly session: string;
  /** The run of the nearest stamp above the line; absent when none is, or none can be read. */
  readonly run?: string;
  /** When, in epoch milliseconds; not a number when that can't be read. */
  readonly at: number;
  readonly grant?: string;
  readonly rev?: unknown;
};

/** One `run_stamp` line of a conversation's own log. */
type LoggedStamp = {
  /** Absent when the line can't be read, or names no run. */
  readonly run?: string;
  /** The run it names as the one that started that run. */
  readonly parent?: string;
  /** When, in epoch milliseconds; not a number when that can't be read. */
  readonly at: number;
  /** Whether a use of a profile stands above it. */
  readonly below: boolean;
  /**
   * Said by the line that started the run, in the log of the conversation that did, and not by a
   * stamp: one that names no `parent` says nothing of what started it.
   */
  readonly byLine?: true;
};

/** One `sub_agent_start` line that names the sub-agent's run and its conversation. */
type LoggedChild = {
  readonly session: string;
  readonly run: string;
  /** The run of the nearest stamp above the line; absent when none is, or none can be read. */
  readonly parent?: string;
  /** When, in epoch milliseconds, the newest of its lines; not a number when that can't be read. */
  readonly at: number;
};

/** One line of a log that a reader here goes by: ids, times and numbers, never a word of it. */
type LoggedLine =
  | {
      readonly kind: "use";
      readonly grant?: string;
      /** What it says where a number belongs: nothing (`null`), or something else (`false`). */
      readonly rev: number | null | false;
      readonly at: number;
    }
  | {
      readonly kind: "stamp";
      /** Absent when the stamp names no run of this harness. */
      readonly run?: string;
      /** The run it names as the one that started that run. */
      readonly parent?: string;
      /** Whether it says nothing of a run that started it. */
      readonly first: boolean;
      /** Whether what it says of one is no run's id. */
      readonly odd: boolean;
      /** Whether what it names as its own run is no run's id. */
      readonly unnamed: boolean;
      readonly at: number;
    }
  | {
      readonly kind: "child";
      readonly run?: string;
      readonly session?: string;
      readonly at: number;
    }
  /** One that does not parse, by the kinds it may have been. */
  | {
      readonly kind: "damaged";
      readonly use: boolean;
      readonly stamp: boolean;
      readonly child: boolean;
    };

/** What {@link linesOf} answers of one log. */
type LoggedLines = {
  readonly lines: readonly LoggedLine[];
  /** 1 when it could not be opened, or read to its end. */
  readonly unread: number;
  readonly truncated: boolean;
  readonly absent: boolean;
};

/** The logs read before, the least recently used first, each with the file it was then. */
const keptLogs = new Map<string, { readonly file: string; readonly said: LoggedLines }>();
let keptLines = 0;

/** Take what is kept of a log out, if anything is. */
function dropKept(path: string): { readonly file: string; readonly said: LoggedLines } | undefined {
  const held = keptLogs.get(path);
  if (held !== undefined) {
    keptLogs.delete(path);
    keptLines -= held.said.lines.length;
  }
  return held;
}

/** Keep what one log said, letting go of the longest unused ones past the bounds. */
function keep(path: string, held: { readonly file: string; readonly said: LoggedLines }): void {
  if (held.said.lines.length > KEPT_LOG_LINES) return;
  keptLogs.set(path, held);
  keptLines += held.said.lines.length;
  for (const oldest of keptLogs.keys()) {
    if (keptLogs.size <= KEPT_LOGS && keptLines <= KEPT_LINES) break;
    dropKept(oldest);
  }
}

/**
 * Every line of one log that says a use of a profile, who runs in it or whom it started, in
 * its order: the one reading of a log for all of these questions. What it says is kept, and
 * the log opened again only when it is another file than it was: another device, inode, size,
 * or time of change. A log that changed while it was read, is a link, or could not be read
 * to its end is not kept.
 */
function linesOf(sessionRoot: string, rel: string): LoggedLines {
  const path = resolve(sessionRoot, rel);
  const kept = dropKept(path);
  if (kept !== undefined && kept.file === fileIdentity(path)) {
    keep(path, kept);
    return kept.said;
  }
  const lines: LoggedLine[] = [];
  const { file, ...scanned } = scanLog(
    sessionRoot,
    rel,
    ["people_projected", "run_stamp", "sub_agent_start"],
    ({ kind, payload, ts }) => {
      const said = (payload ?? {}) as Readonly<Record<string, unknown>>;
      const at = timeOf(ts);
      if (kind === "people_projected") {
        const { grant, rev } = said;
        lines.push({
          kind: "use",
          ...(isId("pgr", grant) ? { grant: grant as string } : {}),
          rev: typeof rev === "number" ? rev : rev === undefined || rev === null ? null : false,
          at,
        });
      } else if (kind === "run_stamp") {
        const { run, parent } = said;
        lines.push({
          kind: "stamp",
          ...(isOwnRunId(run) ? { run } : {}),
          ...(isOwnRunId(parent) ? { parent } : {}),
          first: parent === undefined,
          odd: namesNoRun(parent),
          unnamed: !isRunId(run),
          at,
        });
      } else if (kind === "sub_agent_start") {
        const { childRunId: run, childSessionId: session } = said;
        lines.push({
          kind: "child",
          ...(isOwnRunId(run) ? { run } : {}),
          ...(typeof session === "string" && SESSION_ID_RE.test(session) ? { session } : {}),
          at,
        });
      }
    },
    (line) => {
      lines.push({
        kind: "damaged",
        use: line.includes("people_projected"),
        stamp: line.includes("run_stamp"),
        child: line.includes("sub_agent_start"),
      });
      return true;
    },
  );
  const said = { ...scanned, lines };
  if (file !== undefined) keep(path, { file, said });
  return said;
}

/** Whether what stands where a start is named can't be one: neither nothing nor a run's id. */
const namesNoRun = (parent: unknown): boolean => parent !== undefined && !isRunId(parent);

const timeOf = (ts: unknown): number =>
  typeof ts === "number" ? ts : Date.parse(typeof ts === "string" ? ts : "");

/** What a use's row and its line both say: the conversation, the grant and its revision. */
const useKey = (session: string, grant: string, rev: unknown): string =>
  JSON.stringify([session, grant, rev ?? null]);

/**
 * The uses of a profile that the logs in `sessionRoot` record: each `people_projected` line
 * (naming one of `grants`, when given), once for each run, at the first of its lines, or once
 * for each grant and revision where no stamp says the run. And, by conversation, every
 * `run_stamp` line of its log: only the reader knows which conversations are touched, and
 * since when; `damaged` are those with one that can't be read or names no run, each with whether
 * one stands before the first stamp of a log that does, and `odd` those with one that names a
 * start which is no run's id. `children` are the runs and the conversations of the sub-agents
 * the logs say they started, each once, whoever started it; a damaged line that may be one
 * counts for a touched conversation alone ({@link childSessionsOf}). Bounded like the child walk:
 * past {@link TOUCHED_LOGS} logs, or a log past its byte cap, the answer is `truncated`. Reads
 * only, with no link followed.
 */
function projectedSessions(
  sessionRoot: SessionRoots,
  grants: ReadonlySet<string> | undefined,
): {
  readonly found: readonly LoggedUse[];
  readonly stamps: Map<string, LoggedStamp[]>;
  readonly children: readonly LoggedChild[];
  readonly damaged: ReadonlyMap<string, { readonly first: boolean }>;
  readonly odd: ReadonlySet<string>;
  readonly unread: number;
  readonly truncated: boolean;
} {
  const logs = sessionLogsIn(sessionRoot);
  const found: LoggedUse[] = [];
  const damaged = new Map<string, { readonly first: boolean }>();
  const odd = new Set<string>();
  const stamps = new Map<string, LoggedStamp[]>();
  const children = new Map<string, LoggedChild>();
  let { unread, truncated } = logs;
  for (const { root, id: session } of logs.logs) {
    let running: string | undefined;
    /** Whether a stamp of this log was read that names its run. */
    let named = false;
    const uses = new Map<string, LoggedUse>();
    const lost = (): void => {
      damaged.set(session, { first: !named || damaged.get(session)?.first === true });
    };
    const stamped = (stamp: Omit<LoggedStamp, "below">): void => {
      running = stamp.run;
      const held = stamps.get(session) ?? [];
      held.push({ ...stamp, below: uses.size > 0 });
      stamps.set(session, held);
    };
    const said = linesOf(root, `${session}.jsonl`);
    for (const line of said.lines) {
      if (line.kind === "damaged") {
        // A stamp that can't be read hides no use, only which run the next ones are of.
        if (line.use) unread += 1;
        else if (line.stamp) {
          lost();
          stamped({ at: Number.NaN });
        }
      } else if (line.kind === "stamp") {
        const { run, parent, at } = line;
        if (line.odd) odd.add(session);
        if (line.unnamed) lost();
        else named = true;
        stamped({
          ...(run !== undefined ? { run } : {}),
          ...(parent !== undefined ? { parent } : {}),
          at,
        });
      } else if (line.kind === "use") {
        const { grant, rev, at } = line;
        if (grants !== undefined && (grant === undefined || !grants.has(grant))) continue;
        const key = running ?? useKey(session, grant ?? "", rev);
        uses.set(key, {
          session,
          ...(running !== undefined ? { run: running } : {}),
          at: Math.min(uses.get(key)?.at ?? at, at),
          ...(grant !== undefined ? { grant } : {}),
          rev,
        });
      } else if (line.run !== undefined && line.session !== undefined) {
        const { run, session: child, at } = line;
        const key = JSON.stringify([child, run, running ?? null]);
        children.set(key, {
          session: child,
          run,
          ...(running !== undefined ? { parent: running } : {}),
          // A time that can't be read stays one that isn't.
          at: Math.max(children.get(key)?.at ?? at, at),
        });
      }
    }
    unread += said.unread;
    truncated ||= said.truncated;
    found.push(...uses.values());
  }
  return { found, stamps, children: [...children.values()], damaged, odd, unread, truncated };
}

/** One line of a log that says who runs in it, or whom it started: only ids of their shape. */
type LoggedStart =
  | Extract<LoggedLine, { readonly kind: "stamp" }>
  | (Extract<LoggedLine, { readonly kind: "child" }> & {
      /** The run of the nearest stamp above; absent when none is, or none can be read. */
      readonly parent?: string;
    });

/**
 * Hand `visit` each `run_stamp` and `sub_agent_start` line of one log, in its order, each
 * sub-agent with the run that started it. The one reading of who started what: a stamp that
 * can't be read, or names no run of this harness, leaves the lines after it to no run. Such
 * a line hides no sub-agent, so it is counted apart, in `damagedStamps`. Reads only.
 */
function scanStarts(
  sessionRoot: string,
  rel: string,
  visit: (line: LoggedStart) => void,
): Omit<LoggedLines, "lines"> & { readonly damagedStamps: number } {
  let running: string | undefined;
  let damagedStamps = 0;
  const { lines, ...said } = linesOf(sessionRoot, rel);
  let { unread } = said;
  for (const line of lines) {
    if (line.kind === "damaged") {
      if (line.stamp) running = undefined;
      if (line.child) unread += 1;
      else if (line.stamp) damagedStamps += 1;
    } else if (line.kind === "stamp") {
      running = line.run;
      visit(line);
    } else if (line.kind === "child") {
      visit({ ...line, ...(running !== undefined ? { parent: running } : {}) });
    }
  }
  return { ...said, unread, damagedStamps };
}

/** The sub-agents one log's `sub_agent_start` lines name, and when. Reads only. */
function subAgentsIn(
  sessionRoot: string,
  rel: string,
): {
  readonly children: readonly (StartedSubAgent & { readonly at: number })[];
  /** Each run a line names as a sub-agent's. */
  readonly runs: readonly ChildRun[];
  readonly unread: number;
  readonly truncated: boolean;
  readonly absent: boolean;
} {
  const children: (StartedSubAgent & { readonly at: number })[] = [];
  const runs: ChildRun[] = [];
  const { unread, truncated, absent } = scanStarts(sessionRoot, rel, (line) => {
    if (line.kind !== "child") return;
    const { session, run, parent, at } = line;
    const by = parent !== undefined ? { parent } : {};
    if (run !== undefined) runs.push({ run, ...by, ...(session !== undefined ? { session } : {}) });
    if (session === undefined) return;
    children.push({
      session,
      ...(run !== undefined ? { run } : {}),
      ...(parent !== undefined ? { parent } : {}),
      at,
    });
  });
  return { children, runs, unread, truncated, absent };
}

/** One start that a session log records. */
export type RunStart = {
  /** Absent when no run is named above the line: the conversation itself started it. */
  readonly run?: string;
  /** The conversation whose log says so. */
  readonly session: string;
};

/** What a harness's session logs say of who started each run and each child conversation. */
export type RunStarters = {
  /** By a run or a child conversation: every start of it that a log records. */
  readonly starts: ReadonlyMap<string, readonly RunStart[]>;
  /**
   * By a run: the conversations its own stamps are in, and whether one of those stamps names
   * no run that started it.
   */
  readonly stamps: ReadonlyMap<
    string,
    { readonly sessions: readonly string[]; readonly first: boolean }
  >;
  /** By a sub-agent's run: the conversations it ran in, as the lines that started it say. */
  readonly ranIn: ReadonlyMap<string, readonly string[]>;
  /** Logs and lines that could not be used. */
  readonly unread: number;
  /** Whether a cap stopped the scan: then there may be more starts than this says. */
  readonly truncated: boolean;
};

/**
 * Whether a value is the id of a run of this harness: one that ran on a federated peer left no
 * log here. The one test of whether a recorded start can be told.
 *
 * First consumers: the reads here, and session-store's `touchedAmong`.
 */
export const isOwnRunId = (value: unknown): value is string =>
  isRunId(value) && classifyRunId(value).family !== "federation";

/**
 * Who started each run and each child conversation, from the session logs in the folders of
 * `sessionRoot`, joined: a `run_stamp` line says which run runs in that conversation and which one
 * started it, and a `sub_agent_start` line names the child's conversation and run, started by
 * the run of the nearest stamp above it. Such a line says where that run ran, too, and nothing
 * else may once the child's own log is gone. Only ids of a run's or a conversation's shape are
 * taken; a stamp that names no such run leaves the lines after it to the conversation. A
 * child on a federated peer is left out.
 *
 * Bounded like every scan here: past {@link TOUCHED_LOGS} logs, or a log past its byte cap,
 * the answer is `truncated`. Reads only, with no link followed. A reader that must not miss a
 * start treats `unread`, `truncated` and a run that is in neither map as one it cannot place.
 *
 * `summaries` is the folder of saved session summaries, or each folder that holds some. For a
 * conversation no log here has a stamp of, what its summary says of its runs
 * ({@link summaryRunsOf}) is read as the stamps of its log would be; one whose log has a stamp
 * is told by that log. A log that is there says no more than its lines do: an empty one, or one
 * that holds a rating alone, says nothing of who started the conversation. A summary that names
 * no runs adds nothing; one that can't be read whole counts `unread`, and past
 * {@link SUMMARIES_READ} of them, or {@link SUMMARIES_MAX_BYTES} in all, the answer is
 * `truncated`. A log or a summary that is the file it was when it was last read is not opened.
 *
 * First consumer: Home's people check, which decides what a sub-agent wrote by the run that
 * started it. {@link readTouchedSessions} goes by the same reading of each log.
 */
export function runStartersIn(
  sessionRoot: SessionRoots,
  options: { readonly summaries?: SessionRoots } = {},
): RunStarters {
  const starts = new Map<string, RunStart[]>();
  const stamps = new Map<string, { sessions: string[]; first: boolean }>();
  const ranIn = new Map<string, string[]>();
  /** The conversations a stamp was read of. */
  const told = new Set<string>();
  const logs = sessionLogsIn(sessionRoot);
  let { unread, truncated } = logs;
  /** What was read, each once, however often the lines repeat it. */
  const seen = new Set<string>();
  const isNew = (...said: readonly string[]): boolean => {
    const before = seen.size;
    return seen.add(said.join(" ")).size > before;
  };
  const started = (id: string, by: RunStart): void => {
    if (!isNew("start", id, by.run ?? "", by.session)) return;
    const held = starts.get(id);
    if (held === undefined) starts.set(id, [by]);
    else held.push(by);
  };
  /** One stamp in a conversation. `parent`: the run it names, when that is one of this harness. */
  const stamped = (session: string, run: string, parent: string | undefined, first: boolean) => {
    told.add(session);
    const stamp = stamps.get(run) ?? { sessions: [], first: false };
    if (isNew("stamp", run, session)) stamp.sessions.push(session);
    if (first) stamp.first = true;
    stamps.set(run, stamp);
    if (parent !== undefined) started(run, { run: parent, session });
  };
  for (const { root, id: session } of logs.logs) {
    const scanned = scanStarts(root, `${session}.jsonl`, (line) => {
      const { run, parent } = line;
      if (line.kind === "child") {
        const by = { ...(parent !== undefined ? { run: parent } : {}), session };
        if (run !== undefined) started(run, by);
        if (line.session !== undefined) started(line.session, by);
        if (run !== undefined && line.session !== undefined && isNew("child", run, line.session)) {
          const held = ranIn.get(run);
          if (held === undefined) ranIn.set(run, [line.session]);
          else held.push(line.session);
        }
        return;
      }
      if (run !== undefined) stamped(session, run, parent, line.first);
    });
    unread += scanned.unread + scanned.damagedStamps;
    truncated ||= scanned.truncated;
  }
  if (options.summaries !== undefined) {
    const saved = summariesIn(options.summaries, told);
    unread += saved.unread;
    truncated ||= saved.truncated;
    for (const { session, runs, whole } of saved.summaries) {
      if (!whole) unread += 1;
      for (const { run, parent } of runs) {
        if (!isOwnRunId(run)) continue;
        stamped(session, run, isOwnRunId(parent) ? parent : undefined, parent === undefined);
      }
    }
  }
  return { starts, stamps, ranIn, unread, truncated };
}

/**
 * The logs and the saved summaries that {@link runStartersIn} reads for the same folders, as they
 * are now: by name, and each as the file it is. Another answer means that one was added, removed
 * or changed. Opens none of them.
 *
 * First consumer: Home's people check, for how long a feed that is open may go by what it read.
 */
export function starterFilesIn(
  sessionRoot: SessionRoots,
  options: { readonly summaries?: SessionRoots } = {},
): string {
  const { logs, ...found } = sessionLogsIn(sessionRoot);
  const { saved, unread } = savedIn(options.summaries ?? [], new Set());
  const files = createHash("sha256").update(JSON.stringify([found, unread]));
  const add = (folder: string, name: string): void => {
    const path = resolve(folder, name);
    files.update(`\n${JSON.stringify([path, fileIdentity(path) ?? null])}`);
  };
  for (const { root, id } of logs) add(root, `${id}.jsonl`);
  for (const { folder, session } of saved) add(folder, `${session}.json`);
  return files.digest("hex");
}

/** One entry of a saved summary's `runs`: `parent` is `""` for a start that names no run. */
export type SummaryRun = { readonly run: string; readonly parent?: string };

/**
 * The runs a saved session summary says ran in its conversation, each with the run it says
 * started it. `whole` is false when that record can't be read, in full or in part: then there
 * may be more than `runs` says. A summary with no such record, as an earlier release saved
 * them, names none and is whole.
 *
 * First consumers: {@link runStartersIn}, and the readers of summaries that leave out those of
 * a conversation that used a person's profile.
 */
export function summaryRunsOf(summary: unknown): {
  readonly runs: readonly SummaryRun[];
  readonly whole: boolean;
} {
  if (typeof summary !== "object" || summary === null || Array.isArray(summary)) {
    return { runs: [], whole: false };
  }
  const listed = (summary as Readonly<Record<string, unknown>>)["runs"];
  if (listed === undefined) return { runs: [], whole: true };
  if (!Array.isArray(listed)) return { runs: [], whole: false };
  const runs: SummaryRun[] = [];
  let whole = true;
  for (const entry of listed as readonly unknown[]) {
    const { run, parent } = (entry ?? {}) as { run?: unknown; parent?: unknown };
    if (!isRunId(run) || (parent !== undefined && typeof parent !== "string")) whole = false;
    else runs.push(parent === undefined ? { run } : { run, parent });
  }
  return { runs, whole };
}

/** What one saved summary says of its conversation's runs ({@link summaryRunsOf}). */
type SavedRuns = { readonly session: string } & ReturnType<typeof summaryRunsOf>;

/**
 * The saved summaries in `folders`, by name, but those of the conversations in `told`. A folder
 * that is not there holds none; one that is there and can't be listed is `unread`, a link that
 * leads to nothing among them.
 */
function savedIn(
  folders: SessionRoots,
  told: ReadonlySet<string>,
): {
  readonly saved: readonly { readonly folder: string; readonly session: string }[];
  readonly unread: number;
} {
  const saved: { folder: string; session: string }[] = [];
  let unread = 0;
  for (const folder of rootsIn(folders)) {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      if (mayBeThere(folder)) unread += 1;
      continue;
    }
    for (const name of names.sort()) {
      const session = name.slice(0, -".json".length);
      if (!name.endsWith(".json") || !SESSION_ID_RE.test(session) || told.has(session)) continue;
      saved.push({ folder, session });
    }
  }
  return { saved, unread };
}

/**
 * What one saved summary says of its conversation's runs, and how many bytes were read, absent
 * when it could not be opened; `undefined` for one that was removed since it was listed, which
 * says nothing.
 */
function readSaved(
  folder: string,
  session: string,
): { readonly said: ReturnType<typeof summaryRunsOf>; readonly bytes?: number } | undefined {
  const read = readRecordFile(folder, `${session}.json`, SUMMARY_MAX_BYTES);
  if (!read.ok) {
    return read.code === "not-found" ? undefined : { said: summaryRunsOf(undefined) };
  }
  let summary: unknown;
  try {
    summary = read.truncated ? undefined : JSON.parse(read.text);
  } catch {
    // Not a summary: as one that can't be read whole.
  }
  return { said: summaryRunsOf(summary), bytes: Buffer.byteLength(read.text) };
}

/**
 * What the summaries in `folders` say of the runs of each conversation that is not in `told`,
 * and whether each could be read whole; `unread` counts the folders that could not be listed.
 * Past {@link SUMMARIES_READ} of them, or {@link SUMMARIES_MAX_BYTES}, it is `truncated`. What
 * one says is kept while it is the same file, as {@link summariesKept} keeps it.
 */
function summariesIn(
  folders: SessionRoots,
  told: ReadonlySet<string>,
): {
  readonly summaries: readonly SavedRuns[];
  readonly unread: number;
  readonly truncated: boolean;
} {
  const { saved, unread } = savedIn(folders, told);
  const summaries: SavedRuns[] = [];
  const asked = new Set<string>();
  let bytes = 0;
  for (const [i, { folder, session }] of saved.entries()) {
    if (i >= SUMMARIES_READ || bytes >= SUMMARIES_MAX_BYTES) {
      letGoOfSummaries(asked);
      return { summaries, unread, truncated: true };
    }
    const path = resolve(folder, `${session}.json`);
    const read = summaryKept(path) ?? readSummary(folder, session);
    if (read === undefined) continue;
    asked.add(path);
    // One that is kept counts as well: the answer is the same, whatever was read before.
    bytes += read.bytes ?? 0;
    summaries.push({ session, ...read.said });
  }
  letGoOfSummaries(asked);
  return { summaries, unread, truncated: false };
}

/** What a saved summary said of its runs, in how many bytes, and the file it was then. */
type KeptSummary = {
  readonly file: string;
  readonly said: ReturnType<typeof summaryRunsOf>;
  readonly bytes: number;
};

/** The summaries read before, by path, those the last question was about at the end. */
const keptSummaries = new Map<string, KeptSummary>();
let keptSummariesSize = 0;

/** What is kept of a summary while it is the same file, moved to the end. */
function summaryKept(path: string): KeptSummary | undefined {
  const held = dropSummary(path);
  if (held === undefined || held.file !== fileIdentity(path)) return undefined;
  keepSummary(path, held);
  return held;
}

/** {@link readSaved}, and keep it: one that could not be opened, or changed meanwhile, is not. */
function readSummary(folder: string, session: string): ReturnType<typeof readSaved> {
  const path = resolve(folder, `${session}.json`);
  const file = fileIdentity(path);
  const read = readSaved(folder, session);
  if (read?.bytes !== undefined && file !== undefined && fileIdentity(path) === file) {
    keepSummary(path, { file, said: read.said, bytes: read.bytes });
  }
  return read;
}

function keepSummary(path: string, held: KeptSummary): void {
  keptSummaries.set(path, held);
  keptSummariesSize += 1 + held.said.runs.length;
}

/** Let go of the longest unused summaries past {@link KEPT_SUMMARIES}, but those in `asked`. */
function letGoOfSummaries(asked: ReadonlySet<string>): void {
  for (const oldest of keptSummaries.keys()) {
    if (keptSummariesSize <= KEPT_SUMMARIES || asked.has(oldest)) break;
    dropSummary(oldest);
  }
}

/** Take what is kept of a summary out, if anything is. */
function dropSummary(path: string): KeptSummary | undefined {
  const held = keptSummaries.get(path);
  if (held !== undefined) {
    keptSummaries.delete(path);
    keptSummariesSize -= 1 + held.said.runs.length;
  }
  return held;
}

/**
 * What every summary in `folders` says of its conversation's runs. What one says is kept while
 * it is the same file, as {@link linesOf} keeps what a log says, so only what is new or changed
 * is read. Once `maxBytes` were, the conversations of the others are `unreached`, by the id in
 * the file's name: what was read is kept, so the next question goes on with them. All that one
 * question is about stays kept, or a large harness would be read over and over; what others
 * were about is let go of past {@link KEPT_SUMMARIES}.
 */
function summariesKept(
  folders: SessionRoots,
  maxBytes: number,
): {
  readonly summaries: readonly SavedRuns[];
  readonly unreached: readonly string[];
  readonly unread: number;
} {
  const { saved, unread } = savedIn(folders, new Set());
  const summaries: SavedRuns[] = [];
  const unreached: string[] = [];
  const asked = new Set<string>();
  let bytes = 0;
  for (const { folder, session } of saved) {
    const path = resolve(folder, `${session}.json`);
    const kept = summaryKept(path);
    if (kept === undefined && bytes >= maxBytes) {
      unreached.push(session);
      continue;
    }
    const read = kept ?? readSummary(folder, session);
    if (read === undefined) continue;
    if (kept === undefined) bytes += read.bytes ?? 0;
    asked.add(path);
    summaries.push({ session, ...read.said });
  }
  letGoOfSummaries(asked);
  return { summaries, unreached, unread };
}

/**
 * Whether a conversation was started by nothing else, as its own transcript says: it begins
 * with a run's stamp that names no run that started it, before any message, or names one that
 * `isJob` answers true for: a job's root run holds no conversation, so none started this one.
 * A sub-agent's first stamp always names the run of a conversation. False when it has no
 * transcript in these folders, or when a line before that stamp can't be read. Reads the
 * beginning of its own log only.
 *
 * First consumer: Home's people check, which asks no other log about such a conversation.
 */
export function startedByNothing(
  sessionRoot: SessionRoots,
  session: string,
  isJob: (run: string) => boolean = () => false,
): boolean {
  if (!SESSION_ID_RE.test(session)) return false;
  let opens = false;
  for (const root of rootsIn(sessionRoot)) {
    const {
      with: first,
      stamp: { run, parent } = {},
      whole,
    } = beginningOf(root, session);
    if (!whole) return false;
    if (first === undefined) continue;
    const isFirst = parent === undefined || (isOwnRunId(parent) && isJob(parent));
    if (first === "message" || !isOwnRunId(run) || !isFirst) return false;
    opens = true;
  }
  return opens;
}

type Beginning = {
  readonly with?: "stamp" | "message";
  /** What the stamp names as its own run, and as the one that started it. */
  readonly stamp?: { readonly run?: unknown; readonly parent?: unknown };
  readonly whole: boolean;
};

/** The beginnings read before, the least recently used first, each with the file it was then. */
const keptBeginnings = new Map<string, { readonly file: string; readonly said: Beginning }>();

/**
 * What one log begins with: a run's stamp, or a message; neither when it has none, or is not
 * there. `whole` is false when a line above that, or the log, can't be read. Nothing below is.
 * Kept as {@link linesOf} keeps a log: it is opened again only when it is another file than it was.
 */
function beginningOf(sessionRoot: string, session: string): Beginning {
  const path = resolve(sessionRoot, `${session}.jsonl`);
  const file = fileIdentity(path);
  const kept = keptBeginnings.get(path);
  keptBeginnings.delete(path);
  const isSame = kept !== undefined && kept.file === file;
  const { said, isRead } = isSame
    ? { said: kept.said, isRead: true }
    : readBeginning(sessionRoot, session);
  // One that changed while it was read, or could not be read, is asked again.
  if (file !== undefined && (isSame || (isRead && fileIdentity(path) === file))) {
    keptBeginnings.set(path, { file, said });
    const [oldest] = keptBeginnings.keys();
    const isOver = keptBeginnings.size > KEPT_BEGINNINGS;
    if (isOver && oldest !== undefined) keptBeginnings.delete(oldest);
  }
  return said;
}

/** {@link beginningOf}, read from the log. `isRead`: whether the log itself could be. */
function readBeginning(
  sessionRoot: string,
  session: string,
): { readonly said: Beginning; readonly isRead: boolean } {
  let isCut = false;
  const found: { with?: "stamp" | "message"; stamp?: Beginning["stamp"] } = {};
  const { unread, truncated } = scanLog(
    sessionRoot,
    `${session}.jsonl`,
    [""],
    ({ kind, payload }) => {
      if (kind === "run_stamp") {
        found.with = "stamp";
        const { run, parent } = (payload ?? {}) as Readonly<Record<string, unknown>>;
        found.stamp = { run, parent };
      } else if (kind === "user_message" || kind === "assistant_message") found.with = "message";
      return found.with !== undefined;
    },
    () => {
      isCut = true;
      return true;
    },
  );
  const isRead = unread === 0;
  return { said: { ...found, whole: isRead && !isCut && !truncated }, isRead };
}

/**
 * Whether a conversation's own log says how it began: with a run's stamp, whatever that names,
 * above any message. Reads its beginning only.
 *
 * First consumer: the reading of what a run in progress holds (`./run-people`).
 */
export function saysHowItBegan(sessionRoot: string, session: string): boolean {
  const { with: first, whole } = beginningOf(sessionRoot, session);
  return whole && first === "stamp";
}

/** One stamp of a conversation's own log that names its run. */
export type StartInLog = {
  readonly run: string;
  /** The run it names as the one that started that run, when that is one of this harness. */
  readonly parent?: string;
  /** Whether it says that nothing started that run: it names none, and nothing in its place. */
  readonly first: boolean;
};

/**
 * Each run a conversation's own log has a stamp of, with the run the stamp names as the one
 * that started it, and whether the log could be read whole. No log at all has no stamp. One with
 * no `parent` that is not `first` names a start that is no run of this harness.
 *
 * First consumers: the reading of what a run in progress holds (`./run-people`), and Home's
 * people check, for a conversation that a scan of every log did not get to.
 */
export function startsInLog(
  sessionRoot: string,
  session: string,
): { readonly stamps: readonly StartInLog[]; readonly whole: boolean } {
  const stamps: StartInLog[] = [];
  const { unread, truncated, damagedStamps } = scanStarts(
    sessionRoot,
    `${session}.jsonl`,
    (line) => {
      if (line.kind !== "stamp" || line.run === undefined) return;
      stamps.push({
        run: line.run,
        ...(line.parent !== undefined ? { parent: line.parent } : {}),
        first: line.first,
      });
    },
  );
  return { stamps, whole: unread === 0 && !truncated && damagedStamps === 0 };
}

/**
 * The logs in the folders of `sessionRoot`, sorted, at most {@link TOUCHED_LOGS} in each. A
 * folder that is not there holds none; one that is there and can't be listed is `unread`.
 */
function sessionLogsIn(sessionRoot: SessionRoots): {
  readonly logs: readonly { readonly root: string; readonly id: string }[];
  readonly unread: number;
  readonly truncated: boolean;
} {
  const logs: { readonly root: string; readonly id: string }[] = [];
  let unread = 0;
  let truncated = false;
  for (const root of rootsIn(sessionRoot)) {
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      // One that is there, a link that leads to nothing among them, may hold logs.
      if (mayBeThere(root)) unread += 1;
      continue;
    }
    const ids = names
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => name.slice(0, -".jsonl".length))
      .filter((id) => SESSION_ID_RE.test(id))
      .sort();
    truncated ||= ids.length > TOUCHED_LOGS;
    for (const id of ids.slice(0, TOUCHED_LOGS)) logs.push({ root, id });
  }
  return { logs, unread, truncated };
}

/**
 * Hand `visit` each event of one log whose line contains one of `needles`, in the log's
 * order, read in chunks inside the session root with no link followed, until one answers
 * true. A line that does not parse counts unread, unless `damaged` answers true for it; a log
 * past its byte cap is truncated; an absent log is none. `file` is which file was read to its
 * end, as {@link fileIdentity} says it, when it was the same before and after. `cutOff` is a
 * last line that has no end and does not parse: it is not handed to `visit`.
 *
 * @internal For this package's other readers of a log.
 */
export function scanLog(
  sessionRoot: string,
  rel: string,
  needles: readonly string[],
  visit: (event: {
    readonly kind?: unknown;
    readonly payload?: unknown;
    readonly ts?: unknown;
  }) => unknown,
  damaged: (line: string) => boolean = () => false,
): {
  readonly unread: number;
  readonly truncated: boolean;
  readonly absent: boolean;
  readonly file?: string;
  readonly cutOff?: string;
} {
  const opened = openRecordFd(sessionRoot, rel, "in-parts");
  if (!opened.ok) {
    const absent = opened.code === "not-found";
    return { unread: absent ? 0 : 1, truncated: false, absent };
  }
  const absent = false;
  let unread = 0;
  let done = false;
  const take = (line: string): void => {
    if (done || line === "" || !needles.some((needle) => line.includes(needle))) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      if (!damaged(line)) unread += 1;
      return;
    }
    if (typeof value !== "object" || value === null) return;
    done = visit(value as { kind?: unknown; payload?: unknown; ts?: unknown }) === true;
  };
  let file: string | undefined;
  let cutOff: string | undefined;
  try {
    const before = descriptorIdentity(opened.fd);
    scanChunk ??= Buffer.alloc(LOG_CHUNK_BYTES);
    const chunk = scanChunk;
    // The pieces of a line that runs over several chunks, joined once it has ended.
    let pieces: Buffer[] = [];
    let position = 0;
    while (!done) {
      if (position >= TOUCHED_LOG_MAX_BYTES) return { unread, truncated: true, absent };
      const got = readSync(opened.fd, chunk, 0, LOG_CHUNK_BYTES, position);
      if (got === 0) break;
      position += got;
      const data = chunk.subarray(0, got);
      let from = 0;
      for (let at = data.indexOf(0x0a); at >= 0; at = data.indexOf(0x0a, from)) {
        const last = data.subarray(from, at);
        take((pieces.length > 0 ? Buffer.concat([...pieces, last]) : last).toString("utf8"));
        pieces = [];
        from = at + 1;
      }
      // The next read goes into the same chunk, so what is kept of it is a copy.
      if (from < got) pieces.push(Buffer.from(data.subarray(from)));
    }
    // A final line still being written is not a line yet; a whole one without its newline is.
    if (!done && pieces.length > 0) {
      const text = Buffer.concat(pieces).toString("utf8");
      try {
        JSON.parse(text);
        take(text);
      } catch {
        // Torn: not yet a line.
        cutOff = text;
      }
    }
    if (!done && descriptorIdentity(opened.fd) === before) file = before;
  } catch {
    return { unread: unread + 1, truncated: false, absent };
  } finally {
    closeSync(opened.fd);
  }
  return {
    unread,
    truncated: false,
    absent,
    ...(file !== undefined ? { file } : {}),
    ...(cutOff !== undefined ? { cutOff } : {}),
  };
}

/** One row of `touched.jsonl`: ids, counts and a keyed pseudonym; never a note. */
export type TouchedRowInput = {
  readonly at: string;
  readonly session: string;
  readonly run?: string;
  /**
   * The run that started what this row tells of: the run it names, else the conversation. A
   * sub-agent's row names the run that started it, whoever writes the row
   * ({@link appendTouchedChildren}), unless that can't be told; the row of a later run of the
   * same conversation names what started that run, never what started an earlier one. An id only.
   */
  readonly parent?: string;
  readonly grant: string;
  readonly rev: number;
  readonly slot: string;
  readonly purpose: string;
  readonly domains: readonly string[];
  readonly claims: number;
  readonly subjectRef?: string;
  readonly tenant?: string;
};

/**
 * Append one row to the harness's `touched.jsonl`, under the control lock, contained to
 * the harness directory with no link followed. `sessionRoot` is where the conversation's log
 * is: {@link PEOPLE_MARKER} is there, and in the harness's usual session folder, before the row
 * is. Answers whether both were written: a conversation whose row or marker could not be
 * written sends no profile notes.
 *
 * First consumer: the runtime's people seam, at a conversation's first projection and
 * when its grant revision changes.
 */
export async function appendTouchedRow(
  harnessDir: string,
  row: TouchedRowInput,
  places: { readonly sessionRoot: string },
): Promise<boolean> {
  if (!SESSION_ID_RE.test(row.session) || !isId("pgr", row.grant)) return false;
  if (row.run !== undefined && !isRunId(row.run)) return false;
  if (row.parent !== undefined && !isRunId(row.parent)) return false;
  return appendTouchedLines(harnessDir, places.sessionRoot, () => [
    {
      v: 1,
      at: row.at,
      session: row.session,
      ...(row.run !== undefined ? { run: row.run } : {}),
      ...(row.parent !== undefined ? { parent: row.parent } : {}),
      grant: row.grant,
      rev: row.rev,
      slot: row.slot,
      purpose: row.purpose,
      domains: [...row.domains],
      claims: row.claims,
      ...(row.subjectRef !== undefined ? { subjectRef: row.subjectRef } : {}),
      ...(row.tenant !== undefined ? { tenant: row.tenant } : {}),
    },
  ]);
}

/** Whether {@link PEOPLE_MARKER} is in `folder`, made when nothing has its name. */
function markFolder(folder: string): boolean {
  const there = (): boolean => {
    try {
      lstatSync(join(folder, PEOPLE_MARKER));
      return true;
    } catch {
      return false;
    }
  };
  if (there()) return true;
  writeFileSafe(folder, PEOPLE_MARKER, "", { overwrite: false, mode: 0o600 });
  return there();
}

/**
 * Whether {@link PEOPLE_MARKER} is in the folder the conversation's log goes to and in the
 * harness's usual one, making what is missing, so either of them says it.
 */
function markSessionFolders(harnessDir: string, sessionRoot: string): boolean {
  const usual = usualSessions("", "harness");
  const usualToo = resolve(sessionRoot) !== resolve(harnessDir, usual);
  if (!existsSync(sessionRoot)) {
    const [root, folder] = usualToo
      ? [dirname(sessionRoot), basename(sessionRoot)]
      : [harnessDir, usual];
    if (!ensureDirContained(root, folder, { mode: 0o700 }).ok) return false;
  }
  if (!markFolder(sessionRoot)) return false;
  if (!usualToo) return true;
  const made = ensureDirContained(harnessDir, usual, { mode: 0o700 });
  return made.ok && markFolder(made.real);
}

/**
 * The line that says earlier rows are not there any more. It names no conversation, so every
 * reader counts it as one that can't be used: which conversations used a profile stays
 * untold, whatever is written after it.
 */
const ROWS_LOST_LINE = { v: 1, lost: "earlier rows" } as const;

/**
 * Append the rows `linesFor` answers to `touched.jsonl`, in one append under the control
 * lock, which is held while they are worked out. No row left to write is written: true. The
 * file is made first, with its directory, and the session folders are marked next, whether or
 * not a row is left, so a marker is never there before the file. Where the harness recorded
 * uses before and the file is not there, it starts with {@link ROWS_LOST_LINE}; where that
 * can't be told, nothing is written: false.
 */
async function appendTouchedLines(
  harnessDir: string,
  sessionRoot: string,
  linesFor: () => readonly Readonly<Record<string, unknown>>[],
): Promise<boolean> {
  const paths = controlPaths(harnessDir);
  try {
    const people = ensureDirContained(harnessDir, dirname(paths.peopleTouchedFile), {
      mode: 0o700,
    });
    if (!people.ok) return false;
    const control = ensureDirContained(harnessDir, dirname(paths.lockFile), { mode: 0o700 });
    if (!control.ok) return false;
    return await withControlLock(join(control.real, basename(paths.lockFile)), async () => {
      const file = paths.peopleTouchedFile;
      if (!mayBeThere(join(harnessDir, file))) {
        const lost = recordedBefore(harnessDir, sessionRoot);
        if (lost === undefined) return false;
        const first = lost ? `${JSON.stringify(ROWS_LOST_LINE)}\n` : "";
        if (!appendRecord(harnessDir, file, first).ok) return false;
      }
      if (!markSessionFolders(harnessDir, sessionRoot)) return false;
      const text = linesFor()
        .map((line) => `${JSON.stringify(line)}\n`)
        .join("");
      if (text === "") return true;
      return appendRecord(harnessDir, file, text).ok;
    });
  } catch {
    return false;
  }
}

/**
 * Add what another state directory knows of who used a profile to the harness's own
 * `touched.jsonl`, for a caller that brings files of it in here: each row of its own that is
 * not here, and, for each conversation it knows of in another way, by a log, a summary or a
 * run, one for each run its records tie to it that no row names, or one for itself when that is
 * none. The run ledger and the logs over there may not come in, so each row also names what
 * started the run. Where it can't say them all, a line says that here too, so which ones used a
 * profile is untold from then on. Asked again, it adds nothing. Answers whether all of it is on
 * record; without that, nothing of it is to be brought in. Writes nothing when `fromState` holds
 * no people records, unless the caller knows that the record of them is missing there
 * (`isMissing`): then which ones used a profile is untold here.
 *
 * First consumers: `crewhaus state restore`, before it brings a file in.
 */
export async function appendTouchedFrom(
  harnessDir: string,
  fromState: string,
  { isMissing = false }: { readonly isMissing?: boolean } = {},
): Promise<boolean> {
  const found = sessionFoldersWithin(fromState);
  const places = {
    layout: "state",
    sessionRoot: [
      usualSessions(fromState, "state"),
      ...found.folders.map((rel) => join(fromState, rel)),
    ],
  } as const;
  if (!isMissing && !found.marked && !holdsPeopleRecords(fromState, places)) return true;
  const there = readTouched(fromState, {
    ...places,
    summaries: () => summaryFoldersWithin(fromState, found),
    summariesMaxBytes: Number.POSITIVE_INFINITY,
  });
  const theirs = readTouchedRows(fromState, "state").rows;
  const isUntold = isMissing || there.unread > 0 || there.truncated || found.closed.length > 0;
  const since = new Map(there.rowless.map((each) => [each.id, each]));
  const ties = there.ties();
  const tied = new Set(ties.map(({ session }) => session));
  // A time that can't be told, or that no date has, leaves every run of it one that carried a
  // use on.
  const timed = (at = Number.NaN): string => {
    const date = new Date(at);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString();
  };
  const keyOf = (session: string, run: string, parent = "") => `${session} ${run} ${parent}`;
  const sessionRoot = usualSessions(harnessDir, "harness");
  return appendTouchedLines(harnessDir, sessionRoot, () => {
    const here = readTouchedRows(harnessDir, "harness");
    const known = new Set(here.rows.map((row) => JSON.stringify(row)));
    const rows = [...here.rows, ...theirs];
    const named = new Set(rows.map(({ session }) => session));
    const told = new Set(
      rows.flatMap(({ session, run, parent }) =>
        run === undefined ? [] : [keyOf(session, run), keyOf(session, run, parent)],
      ),
    );
    const unnamed = [...new Set([...there.sessions, ...(there.untold ?? [])])]
      .filter((session) => !named.has(session))
      // Its runs say it, unless one of them is not known.
      .filter((session) => !tied.has(session) || since.get(session)?.unstamped === true)
      .map((session) => ({ v: 1, at: timed(since.get(session)?.used), session }));
    const ran = ties.flatMap(({ session, run, at, startedBy }) =>
      (startedBy.length > 0 ? startedBy : [undefined])
        .filter((parent) => !told.has(keyOf(session, run, parent)))
        .map((parent) => ({
          v: 1,
          at: timed(at),
          session,
          run,
          ...(parent !== undefined ? { parent } : {}),
        })),
    );
    return [
      // One line that can't be used is enough, whatever it was.
      ...(isUntold && here.unread === 0 ? [ROWS_LOST_LINE] : []),
      ...theirs.filter((row) => !known.has(JSON.stringify(row))),
      ...unnamed,
      ...ran,
    ];
  });
}

/**
 * One use of a profile by a conversation, as the harness's own records name it: ids and
 * closed values, never a note or a person. A use with no `grant` is one whose record does
 * not say which grant it was under.
 *
 * First consumer: the runtime's people guard, which holds a conversation to the grants it
 * used.
 */
export type PeopleUse = {
  readonly grant?: string;
  readonly rev?: number;
  readonly slot?: string;
  readonly purpose?: string;
  readonly domains?: readonly string[];
};

/** What {@link readTouchedConversation} answers. */
export type TouchedConversation = {
  /** Whether it used a profile, or the records could not say. */
  readonly touched: boolean;
  /** Whether a row or a line could not be read, so it may have used more than `uses` says. */
  readonly undetermined: boolean;
  /** The grants it used, the newest record of each. */
  readonly uses: readonly PeopleUse[];
  /**
   * The ids of every note its own log names as sent, by grant. A grant of `uses` that is
   * missing here is one whose notes can't be told: no line names it, or one that does
   * doesn't say which notes.
   */
  readonly notes: ReadonlyMap<string, ReadonlySet<string>>;
};

/** The parts of a record of a use that have the shape they should. */
function useOf(record: Readonly<Record<string, unknown>>): PeopleUse {
  const { grant, rev, slot, purpose, domains } = record;
  return {
    ...(isId("pgr", grant) ? { grant: grant as string } : {}),
    ...(typeof rev === "number" ? { rev } : {}),
    ...(typeof slot === "string" ? { slot } : {}),
    ...(typeof purpose === "string" ? { purpose } : {}),
    ...(Array.isArray(domains) && domains.every((d) => typeof d === "string") ? { domains } : {}),
  };
}

/**
 * Whether one conversation of this harness used a person's profile, under which grants, and
 * which notes it was sent: by the rows of `touched.jsonl` that name it, and by the `people_projected` lines of its
 * own log. A harness that holds no people records has used no profile, and nothing of it is
 * opened. What could not be read counts as touched, with `undetermined` set, and so do rows that
 * were lost. Never throws and never writes. `sessionRoot` is {@link readTouchedSessions}'s.
 *
 * First consumer: the runtime's people guard, before a resumed conversation's first model
 * call.
 */
export function readTouchedConversation(
  root: string,
  session: string,
  options: { readonly sessionRoot?: string } = {},
): TouchedConversation {
  const notes = new Map<string, Set<string>>();
  const none: TouchedConversation = { touched: false, undetermined: false, uses: [], notes };
  if (!SESSION_ID_RE.test(session)) return none;
  try {
    const sessionRoot = options.sessionRoot ?? join(root, ".crewhaus", "sessions");
    if (!holdsPeopleRecords(root, { sessionRoot })) return none;
    const uses = new Map<string | undefined, PeopleUse>();
    const found = readTouchedRows(root, "harness");
    for (const row of found.rows) {
      if (row.session === session) uses.set(row.grant, useOf(row));
    }
    const untold = new Set<string>();
    const logged = scanLog(sessionRoot, `${session}.jsonl`, ["people_projected"], (event) => {
      if (event.kind !== "people_projected") return;
      const payload = (event.payload ?? {}) as Readonly<Record<string, unknown>>;
      const use = useOf(payload);
      if (!uses.has(use.grant)) uses.set(use.grant, use);
      if (use.grant === undefined) return;
      const refs = payload["claimRefs"];
      if (!Array.isArray(refs) || !refs.every((ref) => typeof ref === "string")) {
        untold.add(use.grant);
        return;
      }
      const sent = notes.get(use.grant) ?? new Set<string>();
      for (const ref of refs) sent.add(ref);
      notes.set(use.grant, sent);
    });
    for (const grant of untold) notes.delete(grant);
    const undetermined =
      rowsLost(root, "harness", sessionRoot) ||
      touchedUndetermined(found) ||
      touchedUndetermined({ unread: logged.unread, truncated: logged.truncated });
    return {
      touched: uses.size > 0 || undetermined,
      undetermined,
      uses: [...uses.values()],
      notes,
    };
  } catch {
    return { touched: true, undetermined: true, uses: [], notes: new Map() };
  }
}

/**
 * Every sub-agent `session` started, and every one those started, as their logs name them.
 * `unread` and `truncated` as in {@link readTouchedSessions}: more may have been started
 * than `started` says. A sub-agent that ran on another host is not one of them. Reads only.
 *
 * First consumer: the runtime's people guard, at a conversation's first use of a profile.
 */
export function subAgentsStartedBy(
  sessionRoot: string,
  session: string,
): {
  readonly started: readonly StartedSubAgent[];
  readonly unread: number;
  readonly truncated: boolean;
} {
  const found = childSessionsOf(sessionRoot, [session], newWalk());
  return {
    started: [...found.started.values()].filter((child) => child.session !== session),
    unread: found.unread,
    truncated: found.truncated,
  };
}

/**
 * Append one row to `touched.jsonl` for each of `children` under each of `uses`: the
 * sub-agents of a conversation that used a profile are part of it. All of them in one
 * append, as {@link appendTouchedRow} writes one, `sessionRoot` the same. With no use known,
 * one row a child that names no grant. Each row names the run that started the child, when
 * `children` says it and it is a run's id: that places the child once the logs are gone, and a
 * row without it is one whose start can't be told. A child the file already names under that
 * grant gets no second row, so a conversation resumed for each message writes its earlier
 * sub-agents once. Answers whether every row is there.
 *
 * First consumer: the runtime's people guard, before a sub-agent's first write and at a
 * conversation's first use of a grant.
 */
export async function appendTouchedChildren(
  harnessDir: string,
  uses: readonly PeopleUse[],
  children: readonly StartedSubAgent[],
  places: { readonly sessionRoot: string },
): Promise<boolean> {
  return appendPartOf(harnessDir, uses.length > 0 ? uses : [{}], children, places, {});
}

/**
 * Append one row to `touched.jsonl` for each of `uses`, the uses of a profile a conversation
 * had before `run` carries it on: that run is one of the conversation's then, also once its
 * log is gone, under every grant a revocation or an erasure asks for. `carried: true` keeps
 * such a row apart from one that says notes were sent. A run the file already names for the
 * conversation under that grant gets no second row. With no use known, nothing is written.
 * Answers whether every row is there; `sessionRoot` is {@link appendTouchedRow}'s.
 *
 * First consumer: the runtime's people guard, before a resumed conversation's first model
 * call.
 */
export async function appendCarriedRun(
  harnessDir: string,
  uses: readonly PeopleUse[],
  carried: StartedSubAgent & { readonly run: string },
  places: { readonly sessionRoot: string },
): Promise<boolean> {
  return appendPartOf(harnessDir, uses, [carried], places, { carried: true });
}

/** One row for each of `parts` under each of `uses`, in one append, each once. */
async function appendPartOf(
  harnessDir: string,
  uses: readonly PeopleUse[],
  parts: readonly StartedSubAgent[],
  { sessionRoot }: { readonly sessionRoot: string },
  more: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  if (parts.length === 0 || uses.length === 0) return true;
  for (const part of parts) {
    if (!SESSION_ID_RE.test(part.session)) return false;
    if (part.run !== undefined && !isRunId(part.run)) return false;
  }
  if (uses.some((use) => use.grant !== undefined && !isId("pgr", use.grant))) return false;
  const keyOf = (row: { session: string; run?: string; grant?: string }): string =>
    `${row.session} ${row.run ?? ""} ${row.grant ?? ""}`;
  return appendTouchedLines(harnessDir, sessionRoot, () => {
    const named = new Set(readTouchedRows(harnessDir, "harness").rows.map(keyOf));
    const at = new Date().toISOString();
    return uses.flatMap((use) =>
      parts
        .map((part) => ({
          v: 1,
          at,
          session: part.session,
          ...(part.run !== undefined ? { run: part.run } : {}),
          ...(isOwnRunId(part.parent) ? { parent: part.parent } : {}),
          ...useOf(use),
          claims: 0,
          ...more,
        }))
        .filter((row) => {
          const key = keyOf(row);
          if (named.has(key)) return false;
          named.add(key);
          return true;
        }),
    );
  });
}
