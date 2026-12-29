import { closeSync } from "node:fs";
/**
 * Whether what a run in progress holds may come from a person's records: for the mark a
 * request it parks is written with (run-context's `peopleStamp`).
 *
 * The runs read model says the same of every run at once (control-service's `runLineageOf`),
 * and Home's people check goes by that. A compiled harness carries neither, so this asks the
 * run ledger and the conversation's own records about one run, when it asks a person
 * something. A run whose lineage holds a marked one, as `runLineageOf` has it, is one here.
 */
import {
  CANONICAL_RUN_ID_RE,
  CROCKFORD,
  SESSION_ID_RE,
  runSensitivityOf,
} from "@crewhaus/control-contract";
import type { LedgerRecord } from "./ledger";
import { classifyLine, scanForward } from "./lines";
import { type Ledger, runsLedger } from "./paths";
import {
  type RunStarters,
  holdsPeopleRecords,
  readTouchedConversation,
  runStartersIn,
  startsInLog,
} from "./people";
import { openSegment, retainedSegments } from "./segments";

/** A run in progress, by what is known of it where it runs. */
export type RunInProgress = {
  /**
   * The run, and the run it is part of: the top run of a sub-agent, a job's root. These may
   * have no row, since where they run says what they came from.
   */
  readonly own: readonly string[];
  /** Each run these were started or continued from. */
  readonly from: readonly string[];
  /** The conversations it goes on in: its own, and the one of the run it is part of. */
  readonly sessions: readonly string[];
  /** Where those conversations' logs are, absolute. */
  readonly sessionRoot: string;
};

/** The fields of a row that name a run its run came from. */
const FROM_FIELDS = ["parent", "attemptOf", "continues"] as const;
/** A row with one of these, or a mark, says something of a run, so it has to name it. */
const LINEAGE_FIELDS = [...FROM_FIELDS, "mark", "execution"] as const;
/** What every row that carries a person's mark holds, as it is written. */
const MARK_BYTES = Buffer.from('"peopleProjection"');
/** How much later than its own time a row may be written: a wait for the lock, then a fold. */
const ROW_TIME_SKEW_MS = 30_000;

/** Visit each line of the ledger, oldest first. False when it can't be read whole. */
function eachLine(ledger: Ledger, visit: (line: Parameters<typeof classifyLine>[0]) => void) {
  const retained = retainedSegments(ledger);
  if (!retained.ok) return retained.code === "not-found";
  for (const seg of retained.segs) {
    const opened = openSegment(ledger, seg);
    if (!opened.ok) {
      if (opened.code === "not-found") continue;
      return false;
    }
    try {
      const { size } = opened.stats;
      const { next, torn } = scanForward(opened.fd, 0, size, Number.POSITIVE_INFINITY, (line) => {
        visit(line);
        return "go";
      });
      // It ends in a line that was never finished.
      if (torn) visit({ off: next, bytes: size - next, data: null });
    } finally {
      closeSync(opened.fd);
    }
  }
  return true;
}

/** What the ledger's rows say of its runs. */
type RunRows = {
  readonly marked: ReadonlySet<string>;
  /** By a run: the runs it came from, and those it started. */
  readonly linked: ReadonlyMap<string, ReadonlySet<string>>;
  readonly bySession: ReadonlyMap<string, ReadonlySet<string>>;
  /** By a run: the conversations its rows name. A job's root names none. */
  readonly sessions: ReadonlyMap<string, ReadonlySet<string>>;
  /** By a run: the time and the place of its first row. */
  readonly first: ReadonlyMap<string, { readonly at: number; readonly line: number }>;
  /** Each line that could not be read, by its place and the time of the row after it. */
  readonly gaps: readonly { readonly line: number; readonly before: number }[];
};

/**
 * When a run was minted, by its id: its rows are written after that, so a line that can't be
 * read may be about it from then on. Any time at all for an id that holds none.
 */
function mintedAt(id: string): number {
  if (!CANONICAL_RUN_ID_RE.test(id)) return Number.NEGATIVE_INFINITY;
  return [...id.slice(4, 14)].reduce((ms, char) => ms * 32 + CROCKFORD.indexOf(char), 0);
}

/** `undefined` when the ledger can't be read. */
function rowsOf(ledger: Ledger): RunRows | undefined {
  const marked = new Set<string>();
  const linked = new Map<string, Set<string>>();
  const bySession = new Map<string, Set<string>>();
  const sessions = new Map<string, Set<string>>();
  const first = new Map<string, { at: number; line: number }>();
  const gaps: { line: number; before: number }[] = [];
  /** How many of the gaps have a row after them. */
  let closed = 0;
  const add = (map: Map<string, Set<string>>, key: string, value: string): void => {
    const held = map.get(key);
    if (held === undefined) map.set(key, new Set([value]));
    else held.add(value);
  };
  const take = (row: LedgerRecord, line: number): boolean => {
    const id = row["id"];
    const about = runSensitivityOf([row]) !== "internal";
    if (typeof id !== "string") {
      return !about && LINEAGE_FIELDS.every((field) => row[field] === undefined);
    }
    const at = Date.parse(String(row["at"]));
    while (!Number.isNaN(at) && closed < gaps.length) {
      const gap = gaps[closed];
      if (gap !== undefined) gap.before = at;
      closed += 1;
    }
    if (!first.has(id)) first.set(id, { at, line });
    if (runSensitivityOf([row]) === "people") marked.add(id);
    if (typeof row["session"] === "string") {
      add(bySession, row["session"], id);
      add(sessions, id, row["session"]);
    }
    for (const field of FROM_FIELDS) {
      const from = row[field];
      if (typeof from !== "string" || !CANONICAL_RUN_ID_RE.test(from)) continue;
      add(linked, id, from);
      // A job's root and its loops are one; a run takes nothing from one that came after it.
      if (field === "parent") add(linked, from, id);
    }
    return true;
  };
  let line = 0;
  const whole = eachLine(ledger, (raw) => {
    line += 1;
    const value = classifyLine(raw);
    if (value.kind === "blank") return;
    if (value.kind === "record" && take(value.record, line)) return;
    gaps.push({ line, before: Number.NaN });
  });
  return whole ? { marked, linked, bySession, sessions, first, gaps } : undefined;
}

/** Whether the ledger holds a person's mark at all; `undefined` when it can't be read. */
function anyMark(ledger: Ledger): boolean | undefined {
  let found = false;
  const whole = eachLine(ledger, ({ data }) => {
    found ||= data?.includes(MARK_BYTES) === true;
  });
  return whole ? found : undefined;
}

/**
 * Whether what `run` holds may come from a person's records, or that can't be told. It may
 * when a conversation it goes on in used profile notes, or when a run is marked as having read
 * a person's records that is one of those named, a run of those conversations, or, over any
 * number of steps, the run one of these came from, a job's root or a loop it started.
 *
 * One of them that no row tells about counts as marked, but for `run.own` and for a
 * sub-agent's run, which never has a row: the session logs say what started it. It holds what
 * the run that started it held, so that one is asked, with what its conversation held by then.
 * A line of the ledger that can't be read counts only where it may be about one of them.
 *
 * On a harness that holds no people records and no marked run the answer is no, and nothing
 * but the ledger's bytes is looked at. Reads only, and never throws.
 *
 * First consumer: the runtime's run rows, for the mark of a parked request.
 */
export function runMayHoldPeople(harnessDir: string, run: RunInProgress): boolean {
  try {
    const ledger = runsLedger(harnessDir);
    const held = holdsPeopleRecords(harnessDir);
    if (!held) {
      const some = anyMark(ledger);
      if (some !== true) return some === undefined;
    }
    const { sessionRoot } = run;
    const sessions = [...new Set(run.sessions)].filter((each) => SESSION_ID_RE.test(each));
    if (sessions.some((each) => readTouchedConversation(harnessDir, each, { sessionRoot }).touched))
      return true;
    const rows = rowsOf(ledger);
    if (rows === undefined) return true;
    if (!held && rows.marked.size === 0) return false;
    const reached = new Set([...run.own, ...run.from]);
    /** By a run: the run a stamp in a log read here names as the one that started it. */
    const started = new Map<string, string>();
    /** Reach the runs of a conversation, up to a time. False when its log can't be read whole. */
    const reachThose = (session: string, until = Number.POSITIVE_INFINITY): boolean => {
      for (const id of rows.bySession.get(session) ?? [])
        if (mintedAt(id) <= until) reached.add(id);
      const log = startsInLog(sessionRoot, session);
      for (const { run: id, parent } of log.stamps) {
        // What the run in progress came from is named where it runs.
        if (run.own.includes(id) || mintedAt(id) > until) continue;
        reached.add(id);
        if (parent === undefined) continue;
        reached.add(parent);
        started.set(id, parent);
      }
      return log.whole;
    };
    if (!sessions.every((each) => reachThose(each))) return true;
    let logs: RunStarters | undefined;
    /** The runs that started a run no row tells about; `undefined` when that can't be told. */
    const startersOf = (id: string): readonly string[] | undefined => {
      // An id that holds no time places its run nowhere in a conversation.
      if (!CANONICAL_RUN_ID_RE.test(id)) return undefined;
      const named = started.get(id);
      if (named !== undefined) return [named];
      logs ??= runStartersIn(sessionRoot);
      if (logs.unread > 0 || logs.truncated) return undefined;
      const by = (logs.starts.get(id) ?? []).map((start) => start.run);
      const runs = [...new Set(by.filter((each) => each !== undefined))];
      return runs.length > 0 && !by.includes(undefined) ? runs : undefined;
    };
    const told = new Map<string, boolean>();
    /**
     * Reach what a sub-agent's run came from, up to a run with rows. False for any other run,
     * and where it can't be told, as in a circle of them.
     */
    const reachStarters = (id: string): boolean => {
      const known = told.get(id);
      if (known !== undefined) return known;
      told.set(id, false);
      const all = startersOf(id)?.every((by) => {
        reached.add(by);
        if (!rows.first.has(by)) return reachStarters(by);
        // A job's root holds no conversation: what it started is a loop, which has rows.
        const talks = [...(rows.sessions.get(by) ?? [])];
        return talks.length > 0 && talks.every((each) => reachThose(each, mintedAt(id)));
      });
      told.set(id, all === true);
      return all === true;
    };
    let since = { at: Number.POSITIVE_INFINITY, line: Number.POSITIVE_INFINITY };
    for (const id of reached) {
      if (rows.marked.has(id)) return true;
      for (const each of rows.linked.get(id) ?? []) reached.add(each);
      const from = rows.first.get(id);
      if (from === undefined && !run.own.includes(id) && !reachStarters(id)) return true;
      const at = from === undefined ? mintedAt(id) : Math.min(from.at, mintedAt(id));
      since = {
        at: Number.isNaN(at) ? Number.NEGATIVE_INFINITY : Math.min(since.at, at),
        line: Math.min(since.line, from?.line ?? since.line),
      };
    }
    return rows.gaps.some(
      ({ line, before }) =>
        line > since.line || Number.isNaN(before) || before + ROW_TIME_SKEW_MS >= since.at,
    );
  } catch {
    return true;
  }
}
