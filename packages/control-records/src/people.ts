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
import { closeSync, existsSync, lstatSync, readSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { SESSION_ID_RE, classifyRunId, isId } from "@crewhaus/control-contract";
import { ensureDirContained, openForReadFd } from "@crewhaus/tool-safety/fs";
import { appendRecord, readRecordFile, withControlLock } from "./io";
import { controlPaths, runsLedger } from "./paths";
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
 * The most saved summaries read for who started a conversation whose log is gone. A cap of its
 * own: logs are let go of after a while, and their summaries stay.
 */
const SUMMARIES_READ = 16_384;
/** The most of one saved summary read. */
const SUMMARY_MAX_BYTES = 1024 * 1024;
/** The most bytes of all of them together: they are read at once, and any file can be large. */
const SUMMARIES_MAX_BYTES = 64 * 1024 * 1024;
/** The most of one session log read for the sub-agents it started. */
const TOUCHED_LOG_MAX_BYTES = 256 * 1024 * 1024;
const LOG_CHUNK_BYTES = 1024 * 1024;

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
   * Those of both that no row of the run ledger names, sorted: a sub-agent's run and
   * conversation, or a run whose first row is not written. The ledger says nothing of where
   * they ran. A conversation with a use, or a later run, that no record names is one of them
   * although rows name it: they say where its other runs ran.
   */
  readonly rowless: readonly RowlessId[];
  /** Lines of `touched.jsonl` or the run ledger that could not be used. */
  readonly unread: number;
  /** Whether a cap stopped a read: then more may be touched than this says. */
  readonly truncated: boolean;
  /**
   * When each of these conversations was last used, as far as the records date it: the
   * newest time (epoch ms) on its rows, on every row of its runs, and on the line that
   * started it as a sub-agent. Only a run or such a line says that nothing came later: a
   * conversation that has rows alone is not in it, since a row is written at a first use and
   * not at each one.
   *
   * First consumer: a grant's revocation, which tells a conversation the session store has
   * let go of from one that is kept somewhere else.
   */
  readonly lastUsed: ReadonlyMap<string, number>;
};

/**
 * Whether a read could not say which conversations are touched: a line or a log it could
 * not use, or a cap that stopped it. A reader that shares or copies a conversation treats
 * every conversation as touched then: "could not determine" is never "no".
 *
 * First consumers: `knowledge sync --push`, backups and both retire paths, the search
 * index and the learning verbs.
 */
export function touchedUndetermined(read: Pick<TouchedSessions, "unread" | "truncated">): boolean {
  return read.unread > 0 || read.truncated;
}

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

/** The rows of `touched.jsonl`, and how many lines could not be used. */
function readTouchedRows(
  root: string,
  layout: TouchedLayout,
): {
  readonly rows: readonly TouchedRow[];
  readonly unread: number;
  readonly truncated: boolean;
} {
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
 * grants that count, and the conversations their runs started, by the run ledger's `parent`
 * links. `layout: "state"` reads a state directory (`.crewhaus/`, or an archived copy of
 * one) instead of a harness directory. `sessions` are conversations already known to have
 * used one: what they started, and their runs, are found with them. Never writes.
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
  } = {},
): TouchedSessions {
  const layout = options.layout ?? "harness";
  const touched = readTouchedRows(root, layout);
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
  /** The newest time on a conversation's rows, and on the runs and starts that date it. */
  const rowTimes = new Map<string, number>();
  const dated = new Map<string, number>();
  for (const row of touched.rows) {
    newer(rowTimes, row.session, Date.parse(row.at));
    if (grants !== undefined && (row.grant === undefined || !grants.has(row.grant))) continue;
    for (const id of use(row.session, row.run, Date.parse(row.at))) {
      // One row that names no start leaves it unsaid.
      const by = parents.has(id) ? parents.get(id) : new Set<string>();
      parents.set(id, row.parent === undefined ? undefined : by?.add(row.parent));
    }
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
  let unread = touched.unread;
  let truncated = touched.truncated;
  const sessionRoot =
    options.sessionRoot ??
    join(root, layout === "state" ? "sessions" : join(".crewhaus", "sessions"));
  // A conversation whose own log holds a `people_projected` line used a profile, with or
  // without its row: one rule, whichever record survived. The seam creates the harness's
  // people records before it writes any such line, so a harness that holds none has used
  // no profile, and its logs are not read.
  const projected = holdsPeopleRecords(root, { layout, sessionRoot })
    ? projectedSessions(sessionRoot, grants)
    : { found: [], stamps: new Map<string, LoggedStamp[]>(), unread: 0, truncated: false };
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
  unread += projected.unread;
  truncated ||= projected.truncated;
  if (sessions.size === 0) {
    return { sessions: [], runs: [], rowless: [], unread, truncated, lastUsed: new Map() };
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
      for (const { run, parent, at, below } of projected.stamps.get(session) ?? []) {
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
        const by = parents.has(run) ? parents.get(run) : new Set<string>();
        parents.set(run, parent === undefined ? undefined : by?.add(parent));
      }
    }
  };
  addTheirRuns();
  // Rows name what a run started by its parent, and logs a sub-agent's conversation, which
  // has no row: what one of the two finds, the other goes on from, until neither finds more.
  const walked = newWalk();
  let grew = true;
  for (let depth = 0; grew && depth < TOUCHED_CHILD_DEPTH; depth += 1) {
    const before = sessions.size + runs.size + started.size;
    for (const row of rows) {
      if (row.parent === undefined || !runs.has(row.parent)) continue;
      if (row.session !== undefined) started.add(row.session);
      if (runs.has(row.id)) continue;
      runs.add(row.id);
      if (row.session !== undefined) sessions.add(row.session);
    }
    const children = childSessionsOf(sessionRoot, [...sessions], walked);
    unread += children.unread;
    truncated ||= children.truncated;
    for (const [child, at] of children.startedAt) newer(dated, child, at);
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
  const inRows = new Set(rows.flatMap(({ id, session }) => [id, session]));
  return {
    sessions: [...sessions].sort(),
    runs: [...runs].sort(),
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
  };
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

/**
 * The conversations the sub-agents of `from` ran in, and theirs, depth-bounded: each log's
 * `sub_agent_start` lines, by validated id only, each with the run the first line that names it
 * says it had, and the run that started it when every line that names it is of the same one. A
 * log is read inside the session root with no link followed; one that is absent has started
 * none, and does not count against the cap. `walked` holds the conversations asked before and
 * how many logs that took: a conversation is asked once, and the cap is one for every call with
 * the same `walked`. `startedAt` says when the newest line that starts each one was written.
 */
function childSessionsOf(
  sessionRoot: SessionRoots,
  from: readonly string[],
  walked: Walked,
): {
  readonly started: ReadonlyMap<string, StartedSubAgent>;
  /** Epoch ms, by conversation: the newest line that starts it. */
  readonly startedAt: ReadonlyMap<string, number>;
  readonly unread: number;
  readonly truncated: boolean;
} {
  const roots = rootsIn(sessionRoot).filter((root) => existsSync(root));
  const startedAt = new Map<string, number>();
  if (roots.length === 0) return { started: new Map(), startedAt, unread: 0, truncated: false };
  const { asked, names } = walked;
  for (const root of roots) if (!names.has(root)) names.set(root, namesIn(root));
  const started = new Map<string, StartedSubAgent>();
  let unread = 0;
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
        if (walked.read >= TOUCHED_LOGS) return { started, startedAt, unread, truncated: true };
        walked.read += 1;
        unread += scanned.unread;
        truncated ||= scanned.truncated;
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
  return { started, startedAt, unread, truncated };
}

/**
 * Whether the harness holds people records: its people directory exists (as anything at
 * all). Could not tell counts as holding them. `layout` is {@link readTouchedSessions}'s;
 * `sessionRoot`, where the session logs are, is not read. Never writes.
 *
 * First consumers: {@link readTouchedSessions}, which reads the logs only then, and the
 * reads of a run's people mark, which withhold what an unreadable run-ledger line may have
 * been about only then.
 */
export function holdsPeopleRecords(
  root: string,
  options: { readonly layout?: TouchedLayout; readonly sessionRoot?: SessionRoots } = {},
): boolean {
  const layout = options.layout ?? "harness";
  const dir = join(root, relFor(layout, dirname(controlPaths(root).peopleTouchedFile)));
  try {
    lstatSync(dir);
    return true;
  } catch (cause) {
    const code = (cause as { code?: unknown } | null)?.code;
    return !(code === "ENOENT" || code === "ENOTDIR");
  }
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
};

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
 * since when. Bounded like the child walk: past {@link TOUCHED_LOGS} logs, or a log past its
 * byte cap, the answer is `truncated`. Reads only, with no link followed.
 */
function projectedSessions(
  sessionRoot: SessionRoots,
  grants: ReadonlySet<string> | undefined,
): {
  readonly found: readonly LoggedUse[];
  readonly stamps: ReadonlyMap<string, readonly LoggedStamp[]>;
  readonly unread: number;
  readonly truncated: boolean;
} {
  const logs = sessionLogsIn(sessionRoot);
  const found: LoggedUse[] = [];
  const stamps = new Map<string, LoggedStamp[]>();
  let { unread, truncated } = logs;
  for (const { root, id: session } of logs.logs) {
    let running: string | undefined;
    const uses = new Map<string, LoggedUse>();
    const stamped = (stamp: Omit<LoggedStamp, "below">): void => {
      running = stamp.run;
      const held = stamps.get(session) ?? [];
      held.push({ ...stamp, below: uses.size > 0 });
      stamps.set(session, held);
    };
    const scanned = scanLog(
      root,
      `${session}.jsonl`,
      ["people_projected", "run_stamp"],
      ({ kind, payload, ts }) => {
        const said = (payload ?? {}) as Readonly<Record<string, unknown>>;
        if (kind === "run_stamp") {
          const { run, parent } = said;
          stamped({
            ...(isOwnRunId(run) ? { run } : {}),
            ...(isOwnRunId(parent) ? { parent } : {}),
            at: timeOf(ts),
          });
        }
        if (kind !== "people_projected") return;
        const grant = typeof said["grant"] === "string" ? said["grant"] : undefined;
        if (grants !== undefined && (grant === undefined || !grants.has(grant))) return;
        const key = running ?? useKey(session, grant ?? "", said["rev"]);
        const at = timeOf(ts);
        uses.set(key, {
          session,
          ...(running !== undefined ? { run: running } : {}),
          at: Math.min(uses.get(key)?.at ?? at, at),
          ...(grant !== undefined ? { grant } : {}),
          rev: said["rev"],
        });
      },
      (line) => {
        // A stamp that can't be read hides no use, only which run the next ones are of.
        if (line.includes("people_projected")) return false;
        stamped({ at: Number.NaN });
        return true;
      },
    );
    unread += scanned.unread;
    truncated ||= scanned.truncated;
    found.push(...uses.values());
  }
  return { found, stamps, unread, truncated };
}

/** One line of a log that says who runs in it, or whom it started: only ids of their shape. */
type LoggedStart =
  | {
      readonly kind: "stamp";
      /** Absent when the stamp names no run. */
      readonly run?: string;
      /** The run it names as the one that started that run. */
      readonly parent?: string;
      /** Whether it says nothing of a run that started it. */
      readonly first: boolean;
    }
  | {
      readonly kind: "child";
      readonly run?: string;
      readonly session?: string;
      /** The run of the nearest stamp above; absent when none is, or none can be read. */
      readonly parent?: string;
      /** When, in epoch milliseconds; not a number when that can't be read. */
      readonly at: number;
    };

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
): ReturnType<typeof scanLog> & { readonly damagedStamps: number } {
  let running: string | undefined;
  let damagedStamps = 0;
  const scanned = scanLog(
    sessionRoot,
    rel,
    ["run_stamp", "sub_agent_start"],
    (event) => {
      const payload = (event.payload ?? {}) as Readonly<Record<string, unknown>>;
      if (event.kind === "run_stamp") {
        const { run, parent } = payload;
        running = isOwnRunId(run) ? run : undefined;
        visit({
          kind: "stamp",
          ...(running !== undefined ? { run: running } : {}),
          ...(isOwnRunId(parent) ? { parent } : {}),
          first: parent === undefined,
        });
      } else if (event.kind === "sub_agent_start") {
        const { childRunId: run, childSessionId: session } = payload;
        visit({
          kind: "child",
          ...(isOwnRunId(run) ? { run } : {}),
          ...(typeof session === "string" && SESSION_ID_RE.test(session) ? { session } : {}),
          ...(running !== undefined ? { parent: running } : {}),
          at: timeOf(event.ts),
        });
      }
    },
    (line) => {
      if (line.includes("run_stamp")) running = undefined;
      if (line.includes("sub_agent_start")) return false;
      damagedStamps += 1;
      return true;
    },
  );
  return { ...scanned, damagedStamps };
}

/** The sub-agents one log's `sub_agent_start` lines name, and when. Reads only. */
function subAgentsIn(
  sessionRoot: string,
  rel: string,
): {
  readonly children: readonly (StartedSubAgent & { readonly at: number })[];
  readonly unread: number;
  readonly truncated: boolean;
  readonly absent: boolean;
} {
  const children: (StartedSubAgent & { readonly at: number })[] = [];
  const { unread, truncated, absent } = scanStarts(sessionRoot, rel, (line) => {
    if (line.kind !== "child" || line.session === undefined) return;
    const { session, run, parent, at } = line;
    children.push({
      session,
      ...(run !== undefined ? { run } : {}),
      ...(parent !== undefined ? { parent } : {}),
      at,
    });
  });
  return { children, unread, truncated, absent };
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
 * `truncated`.
 *
 * First consumer: Home's people check, which decides what a sub-agent wrote by the run that
 * started it. Next: {@link readTouchedSessions} reads the children from it.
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
    for (const { session, runs } of saved.summaries) {
      for (const { run, parent } of runs) {
        if (!isOwnRunId(run)) continue;
        stamped(session, run, isOwnRunId(parent) ? parent : undefined, parent === undefined);
      }
    }
  }
  return { starts, stamps, ranIn, unread, truncated };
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

/** What the summaries in `folders` say of the runs of each conversation that is not in `told`. */
function summariesIn(
  folders: SessionRoots,
  told: ReadonlySet<string>,
): {
  readonly summaries: readonly { readonly session: string; readonly runs: readonly SummaryRun[] }[];
  readonly unread: number;
  readonly truncated: boolean;
} {
  const saved: { folder: string; session: string }[] = [];
  let unread = 0;
  for (const folder of rootsIn(folders)) {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch (cause) {
      if ((cause as { code?: unknown } | null)?.code !== "ENOENT") unread += 1;
      continue;
    }
    for (const name of names.sort()) {
      const session = name.slice(0, -".json".length);
      if (!name.endsWith(".json") || !SESSION_ID_RE.test(session) || told.has(session)) continue;
      saved.push({ folder, session });
    }
  }
  const summaries: { session: string; runs: readonly SummaryRun[] }[] = [];
  let bytes = 0;
  for (const [i, { folder, session }] of saved.entries()) {
    if (i >= SUMMARIES_READ || bytes >= SUMMARIES_MAX_BYTES) {
      return { summaries, unread, truncated: true };
    }
    const read = readRecordFile(folder, `${session}.json`, SUMMARY_MAX_BYTES);
    if (!read.ok) {
      // One removed since the listing says nothing.
      if (read.code !== "not-found") unread += 1;
      continue;
    }
    bytes += Buffer.byteLength(read.text);
    let summary: unknown;
    try {
      summary = read.truncated ? undefined : JSON.parse(read.text);
    } catch {
      // Not a summary: counted with the ones that can't be read whole.
    }
    const { runs, whole } = summaryRunsOf(summary);
    if (!whole) unread += 1;
    summaries.push({ session, runs });
  }
  return { summaries, unread, truncated: false };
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
    let first: boolean | undefined;
    const scanned = scanLog(root, `${session}.jsonl`, [""], ({ kind, payload }) => {
      if (kind === "run_stamp") {
        const { run, parent } = (payload ?? {}) as Readonly<Record<string, unknown>>;
        first = isOwnRunId(run) && (parent === undefined || (isOwnRunId(parent) && isJob(parent)));
      } else if (kind === "user_message" || kind === "assistant_message") first = false;
      return first !== undefined;
    });
    if (scanned.unread > 0 || first === false) return false;
    opens ||= first === true;
  }
  return opens;
}

/**
 * Each run a conversation's own log has a stamp of, with the run the stamp names as the one
 * that started it, and whether the log could be read whole. No log at all has no stamp.
 *
 * First consumer: the reading of what a run in progress holds (`./run-people`).
 */
export function startsInLog(
  sessionRoot: string,
  session: string,
): {
  readonly stamps: readonly { readonly run: string; readonly parent?: string }[];
  readonly whole: boolean;
} {
  const stamps: { readonly run: string; readonly parent?: string }[] = [];
  const { unread, truncated, damagedStamps } = scanStarts(
    sessionRoot,
    `${session}.jsonl`,
    (line) => {
      if (line.kind !== "stamp" || line.run === undefined) return;
      stamps.push({
        run: line.run,
        ...(line.parent !== undefined ? { parent: line.parent } : {}),
      });
    },
  );
  return { stamps, whole: unread === 0 && !truncated && damagedStamps === 0 };
}

/** The logs in the folders of `sessionRoot`, sorted, at most {@link TOUCHED_LOGS} in each. */
function sessionLogsIn(sessionRoot: SessionRoots): {
  readonly logs: readonly { readonly root: string; readonly id: string }[];
  readonly unread: number;
  readonly truncated: boolean;
} {
  const logs: { readonly root: string; readonly id: string }[] = [];
  let unread = 0;
  let truncated = false;
  for (const root of rootsIn(sessionRoot)) {
    if (!existsSync(root)) continue;
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      unread += 1;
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
 * past its byte cap is truncated; an absent log is none.
 */
function scanLog(
  sessionRoot: string,
  rel: string,
  needles: readonly string[],
  visit: (event: {
    readonly kind?: unknown;
    readonly payload?: unknown;
    readonly ts?: unknown;
  }) => unknown,
  damaged: (line: string) => boolean = () => false,
): { readonly unread: number; readonly truncated: boolean; readonly absent: boolean } {
  const opened = openForReadFd(sessionRoot, rel, {
    maxBytes: "in-parts",
    followLeafSymlink: false,
  });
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
  try {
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
      }
    }
  } catch {
    return { unread: unread + 1, truncated: false, absent };
  } finally {
    closeSync(opened.fd);
  }
  return { unread, truncated: false, absent };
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
 * the harness directory with no link followed. Answers whether it was written: a
 * conversation whose row could not be written sends no profile notes.
 *
 * First consumer: the runtime's people seam, at a conversation's first projection and
 * when its grant revision changes.
 */
export async function appendTouchedRow(harnessDir: string, row: TouchedRowInput): Promise<boolean> {
  if (!SESSION_ID_RE.test(row.session) || !isId("pgr", row.grant)) return false;
  if (row.run !== undefined && !isRunId(row.run)) return false;
  if (row.parent !== undefined && !isRunId(row.parent)) return false;
  return appendTouchedLines(harnessDir, () => [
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

/**
 * Append the rows `linesFor` answers to `touched.jsonl`, in one append under the control
 * lock, which is held while they are worked out. No row left to write is written: true.
 */
async function appendTouchedLines(
  harnessDir: string,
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
      const text = linesFor()
        .map((line) => `${JSON.stringify(line)}\n`)
        .join("");
      if (text === "") return true;
      return appendRecord(harnessDir, paths.peopleTouchedFile, text).ok;
    });
  } catch {
    return false;
  }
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
 * opened. What could not be read counts as touched, with `undetermined` set. Never throws
 * and never writes. `sessionRoot` is {@link readTouchedSessions}'s.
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
 * append, as {@link appendTouchedRow} writes one. With no use known, one row a child that
 * names no grant. Each row names the run that started the child, when `children` says it and
 * it is a run's id: that places the child once the logs are gone, and a row without it is one
 * whose start can't be told. A child the file already names under that grant gets no second
 * row, so a conversation resumed for each message writes its earlier sub-agents once. Answers
 * whether every row is there.
 *
 * First consumer: the runtime's people guard, before a sub-agent's first write and at a
 * conversation's first use of a grant.
 */
export async function appendTouchedChildren(
  harnessDir: string,
  uses: readonly PeopleUse[],
  children: readonly StartedSubAgent[],
): Promise<boolean> {
  if (children.length === 0) return true;
  for (const child of children) {
    if (!SESSION_ID_RE.test(child.session)) return false;
    if (child.run !== undefined && !isRunId(child.run)) return false;
  }
  if (uses.some((use) => use.grant !== undefined && !isId("pgr", use.grant))) return false;
  const under: readonly PeopleUse[] = uses.length > 0 ? uses : [{}];
  const keyOf = (row: { session: string; run?: string; grant?: string }): string =>
    `${row.session} ${row.run ?? ""} ${row.grant ?? ""}`;
  return appendTouchedLines(harnessDir, () => {
    const named = new Set(readTouchedRows(harnessDir, "harness").rows.map(keyOf));
    const at = new Date().toISOString();
    return under.flatMap((use) =>
      children
        .map((child) => ({
          v: 1,
          at,
          session: child.session,
          ...(child.run !== undefined ? { run: child.run } : {}),
          ...(isOwnRunId(child.parent) ? { parent: child.parent } : {}),
          ...useOf(use),
          claims: 0,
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
