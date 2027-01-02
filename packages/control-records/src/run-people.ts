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
  type RunStart,
  type RunStarters,
  holdsPeopleRecords,
  readTouchedConversation,
  runStartersIn,
  saysHowItBegan,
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
 *
 * First consumers: the reading below, and Home's people check, for a run that has no rows.
 */
export function mintedAt(id: string): number {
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
 * the run that started it held, so that one is asked, with what its conversation held by then;
 * the conversation the line that started it is in is asked too, and answers alone for a line
 * under no run. A conversation whose own log does not say how it began is looked up in those of
 * the others: a sub-agent's conversation that is carried on has what its first run left there.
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
    let logs: RunStarters | undefined;
    /** What every log says of who started what; `undefined` when they can't be read whole. */
    const starters = (): RunStarters | undefined => {
      logs ??= runStartersIn(sessionRoot);
      return logs.unread > 0 || logs.truncated ? undefined : logs;
    };
    let subAgents: ReadonlyMap<string, readonly string[]> | undefined;
    /** The runs a line in some log says ran in a conversation, as a sub-agent's. */
    const subAgentsOf = (session: string, { ranIn }: RunStarters): readonly string[] => {
      if (subAgents === undefined) {
        const runsIn = new Map<string, string[]>();
        for (const [id, in_] of ranIn) {
          for (const each of in_) {
            const held = runsIn.get(each);
            if (held === undefined) runsIn.set(each, [id]);
            else held.push(id);
          }
        }
        subAgents = runsIn;
      }
      return subAgents.get(session) ?? [];
    };
    const reached = new Set([...run.own, ...run.from]);
    /** The runs whose own stamp, in a log read here, says that nothing started them. */
    const startedAlone = new Set<string>();
    /** By a run that has a stamp in a log read here: the conversations of those logs. */
    const stampedIn = new Map<string, Set<string>>();
    /** By a run: the run a stamp in a log read here names as the one that started it. */
    const started = new Map<string, string>();
    const startOf = ({ run: by, session }: RunStart): string => `${by ?? ""} ${session}`;
    const beginnings = new Map<string, boolean>();
    /** Whether a conversation's own log says how it began; its beginning is read once. */
    const beganSaid = (session: string): boolean => {
      const said = beginnings.get(session) ?? saysHowItBegan(sessionRoot, session);
      beginnings.set(session, said);
      return said;
    };
    /**
     * Reach the runs of a conversation, up to a time, and what it came from. `told`: whether its
     * log could be read whole, and how it began, told by it or by the log that started it.
     * `known`: whether any run was in it by then, or any record says what started it.
     */
    const reachThose = (
      session: string,
      until = Number.POSITIVE_INFINITY,
    ): { readonly told: boolean; readonly known: boolean } => {
      let known = false;
      const reach = (id: string): boolean => {
        if (mintedAt(id) > until) return false;
        known = true;
        // What the run in progress came from is named where it runs.
        if (run.own.includes(id)) return false;
        reached.add(id);
        return true;
      };
      for (const id of rows.bySession.get(session) ?? []) reach(id);
      const log = startsInLog(sessionRoot, session);
      for (const { run: id, parent, first } of log.stamps) {
        if (mintedAt(id) <= until) {
          const held = stampedIn.get(id);
          if (held === undefined) stampedIn.set(id, new Set([session]));
          else held.add(session);
        }
        if (!reach(id)) continue;
        if (first) startedAlone.add(id);
        if (parent === undefined) continue;
        reached.add(parent);
        started.set(id, parent);
      }
      if (!log.whole) return { told: false, known };
      if (beganSaid(session)) return { told: true, known };
      const all = starters();
      if (all === undefined) return { told: false, known };
      const theirs = subAgentsOf(session, all);
      for (const id of theirs) reach(id);
      // A line that names no run of its own says no time: what started it is asked whenever.
      const named = new Set(theirs.flatMap((id) => (all.starts.get(id) ?? []).map(startOf)));
      const unnamed = (all.starts.get(session) ?? []).filter((by) => !named.has(startOf(by)));
      return {
        told: unnamed.every(reachStart),
        known: known || unnamed.length > 0,
      };
    };
    const startsReached = new Map<string, boolean>();
    /** Reach what started a conversation at a time no record says: all its starter's holds. */
    const reachStart = (by: RunStart): boolean => {
      const key = startOf(by);
      const before = startsReached.get(key);
      if (before !== undefined) return before;
      // Two that started each other can't be told.
      startsReached.set(key, false);
      if (by.run !== undefined) reached.add(by.run);
      const { told, known } = reachThose(by.session);
      const answer = told && (known || by.run !== undefined);
      startsReached.set(key, answer);
      return answer;
    };
    if (!sessions.every((each) => reachThose(each).told)) return true;
    /** What started a run no row tells about; `undefined` when that can't be told. */
    const startersOf = (id: string): readonly Partial<RunStart>[] | undefined => {
      // An id that holds no time places its run nowhere in a conversation.
      if (!CANONICAL_RUN_ID_RE.test(id)) return undefined;
      const named = started.get(id);
      if (named !== undefined) return [{ run: named }];
      // No log is read to ask for more; a line of one that was read all the same counts.
      if (startedAlone.has(id) && logs === undefined) return undefined;
      return starters()?.starts.get(id);
    };
    /**
     * The conversations a run no row tells about ran in: as a log read here says, else as any log
     * does. None when that can't be told.
     */
    const ranIn = (id: string): readonly string[] => {
      const here = stampedIn.get(id);
      if (here !== undefined) return [...here];
      const all = starters();
      return [...(all?.stamps.get(id)?.sessions ?? []), ...(all?.ranIn.get(id) ?? [])];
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
      const all = startersOf(id)?.every(({ run: by, session }) => {
        const reachBy = (each: string): boolean => {
          const those = reachThose(each, mintedAt(id));
          return those.told && those.known;
        };
        // The conversation the line is in answers, as it was by then: what ran there last may
        // have left no stamp above the line, or there is none at all.
        if (session !== undefined && !reachBy(session)) return false;
        if (by === undefined) return session !== undefined;
        reached.add(by);
        // One with no row carried on what was in its own conversation by then, too.
        if (!rows.first.has(by)) return ranIn(by).every(reachBy) && reachStarters(by);
        // A job's root holds no conversation: what it started is a loop, which has rows.
        const talks = [...(rows.sessions.get(by) ?? [])];
        return talks.length > 0 && talks.every((each) => reachThose(each, mintedAt(id)).told);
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
