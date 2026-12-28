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
/** The most of one session log read for the sub-agents it started. */
const TOUCHED_LOG_MAX_BYTES = 256 * 1024 * 1024;
const LOG_CHUNK_BYTES = 1024 * 1024;

/** One row of `touched.jsonl`, as far as a reader uses it: ids only. */
type TouchedRow = {
  readonly v: 1;
  readonly at: string;
  readonly session: string;
  readonly run?: string;
  readonly grant?: string;
  readonly rev?: number;
};

export type TouchedSessions = {
  /** Every touched conversation, and every conversation a touched run started, sorted. */
  readonly sessions: readonly string[];
  /** The runs of those conversations, sorted. */
  readonly runs: readonly string[];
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
     * Where the session logs are, absolute: the harness's own session root when it moved.
     * The default is `.crewhaus/sessions` (`sessions` in a state directory).
     */
    readonly sessionRoot?: string;
  } = {},
): TouchedSessions {
  const layout = options.layout ?? "harness";
  const touched = readTouchedRows(root, layout);
  const grants = options.grants !== undefined ? new Set(options.grants) : undefined;
  const sessions = new Set<string>((options.sessions ?? []).filter((id) => SESSION_ID_RE.test(id)));
  const runs = new Set<string>();
  /** The newest time on a conversation's rows, and on the runs and starts that date it. */
  const rowTimes = new Map<string, number>();
  const dated = new Map<string, number>();
  for (const row of touched.rows) {
    newer(rowTimes, row.session, Date.parse(row.at));
    if (grants !== undefined && (row.grant === undefined || !grants.has(row.grant))) continue;
    sessions.add(row.session);
    if (row.run !== undefined) runs.add(row.run);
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
    : { found: [], unread: 0, truncated: false };
  for (const id of projected.found) sessions.add(id);
  unread += projected.unread;
  truncated ||= projected.truncated;
  if (sessions.size === 0) {
    return { sessions: [], runs: [], unread, truncated, lastUsed: new Map() };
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
    if (row.session === undefined) continue;
    newer(dated, row.session, runTimes.get(row.id) ?? Number.NaN);
    if (sessions.has(row.session)) runs.add(row.id);
  }
  let grew = false;
  for (let depth = 0; depth < TOUCHED_CHILD_DEPTH; depth += 1) {
    grew = false;
    for (const row of rows) {
      if (row.parent === undefined || !runs.has(row.parent) || runs.has(row.id)) continue;
      runs.add(row.id);
      if (row.session !== undefined) sessions.add(row.session);
      grew = true;
    }
    if (!grew) break;
    // The run rows of a conversation a child started belong to it too.
    for (const row of rows) {
      if (row.session !== undefined && sessions.has(row.session)) runs.add(row.id);
    }
  }

  // The depth cap ended a walk that was still finding children: more runs may be touched.
  if (grew) truncated = true;

  // The sub-agents each touched conversation started: the runtime writes no run row for
  // one, and its log's `sub_agent_start` line names the child's conversation.
  const children = childSessionsOf(sessionRoot, [...sessions]);
  unread += children.unread;
  truncated ||= children.truncated;
  for (const [child, at] of children.startedAt) newer(dated, child, at);
  if (children.found.length > 0) {
    for (const id of children.found) sessions.add(id);
    for (const row of rows) {
      if (row.session !== undefined && sessions.has(row.session)) runs.add(row.id);
    }
  }
  return {
    sessions: [...sessions].sort(),
    runs: [...runs].sort(),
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

/** A sub-agent as the log that started it names it: its conversation, and the run it had. */
export type StartedSubAgent = { readonly session: string; readonly run?: string };

/**
 * The conversations the sub-agents of `from` ran in, and theirs, depth-bounded: each log's
 * `sub_agent_start` lines, by validated id only, with the run each names in `started` and
 * when each was started in `startedAt`. A log is read inside the session root with no link
 * followed; one that is absent has started none.
 */
function childSessionsOf(
  sessionRoot: string,
  from: readonly string[],
): {
  readonly found: readonly string[];
  readonly started: readonly StartedSubAgent[];
  /** Epoch ms, by conversation: the newest line that starts it. */
  readonly startedAt: ReadonlyMap<string, number>;
  readonly unread: number;
  readonly truncated: boolean;
} {
  const startedAt = new Map<string, number>();
  if (!existsSync(sessionRoot)) {
    return { found: [], started: [], startedAt, unread: 0, truncated: false };
  }
  const seen = new Set(from);
  const found: string[] = [];
  const started: StartedSubAgent[] = [];
  let unread = 0;
  let truncated = false;
  let read = 0;
  let level = [...from];
  for (let depth = 0; depth < TOUCHED_CHILD_DEPTH && level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const id of level) {
      if (read >= TOUCHED_LOGS) {
        truncated = true;
        return { found, started, startedAt, unread, truncated };
      }
      read += 1;
      const scanned = subAgentsIn(sessionRoot, `${id}.jsonl`);
      unread += scanned.unread;
      truncated ||= scanned.truncated;
      for (const { at, ...child } of scanned.children) {
        newer(startedAt, child.session, at);
        if (seen.has(child.session)) continue;
        seen.add(child.session);
        found.push(child.session);
        started.push(child);
        next.push(child.session);
      }
    }
    level = next;
  }
  if (level.length > 0) truncated = true;
  return { found, started, startedAt, unread, truncated };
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
  options: { readonly layout?: TouchedLayout; readonly sessionRoot?: string } = {},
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

/**
 * The conversations under `sessionRoot` whose own log holds a `people_projected` line
 * (naming one of `grants`, when given). Bounded like the child walk: past
 * {@link TOUCHED_LOGS} logs, or a log past its byte cap, the answer is `truncated`.
 * Reads only, with no link followed.
 */
function projectedSessions(
  sessionRoot: string,
  grants: ReadonlySet<string> | undefined,
): { readonly found: readonly string[]; readonly unread: number; readonly truncated: boolean } {
  if (!existsSync(sessionRoot)) return { found: [], unread: 0, truncated: false };
  let names: string[];
  try {
    names = readdirSync(sessionRoot).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return { found: [], unread: 1, truncated: false };
  }
  const found: string[] = [];
  let unread = 0;
  let truncated = false;
  let read = 0;
  for (const name of names.sort()) {
    const id = name.slice(0, -".jsonl".length);
    if (!SESSION_ID_RE.test(id)) continue;
    if (read >= TOUCHED_LOGS) {
      truncated = true;
      break;
    }
    read += 1;
    let hit = false;
    const scanned = scanLog(sessionRoot, name, "people_projected", (event) => {
      if (event.kind !== "people_projected") return;
      const grant = (event.payload as { grant?: unknown } | null | undefined)?.grant;
      if (grants !== undefined && (typeof grant !== "string" || !grants.has(grant))) return;
      hit = true;
    });
    unread += scanned.unread;
    truncated ||= scanned.truncated;
    if (hit) found.push(id);
  }
  return { found, unread, truncated };
}

/** The sub-agents one log's `sub_agent_start` lines name, and when. Reads only. */
function subAgentsIn(
  sessionRoot: string,
  rel: string,
): {
  readonly children: readonly (StartedSubAgent & { readonly at: number })[];
  readonly unread: number;
  readonly truncated: boolean;
} {
  const children: (StartedSubAgent & { readonly at: number })[] = [];
  const scanned = scanLog(sessionRoot, rel, "sub_agent_start", (event) => {
    if (event.kind !== "sub_agent_start") return;
    const { childSessionId: session, childRunId: run } = (event.payload ?? {}) as {
      readonly childSessionId?: unknown;
      readonly childRunId?: unknown;
    };
    if (typeof session !== "string" || !SESSION_ID_RE.test(session)) return;
    const at = typeof event.ts === "number" ? event.ts : Number.NaN;
    children.push({ session, ...(isRunId(run) ? { run } : {}), at });
  });
  return { children, unread: scanned.unread, truncated: scanned.truncated };
}

/**
 * Hand `visit` each event of one log whose line contains `needle`, read in chunks inside
 * the session root with no link followed. A line that does not parse counts unread; a
 * log past its byte cap is truncated; an absent log is none.
 */
function scanLog(
  sessionRoot: string,
  rel: string,
  needle: string,
  visit: (event: {
    readonly ts?: unknown;
    readonly kind?: unknown;
    readonly payload?: unknown;
  }) => void,
): { readonly unread: number; readonly truncated: boolean } {
  const opened = openForReadFd(sessionRoot, rel, {
    maxBytes: "in-parts",
    followLeafSymlink: false,
  });
  if (!opened.ok) {
    return { unread: opened.code === "not-found" ? 0 : 1, truncated: false };
  }
  let unread = 0;
  const take = (line: string): void => {
    if (!line.includes(needle)) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      unread += 1;
      return;
    }
    if (typeof value !== "object" || value === null) return;
    visit(value);
  };
  try {
    scanChunk ??= Buffer.alloc(LOG_CHUNK_BYTES);
    const chunk = scanChunk;
    // The pieces of a line that runs over several chunks, joined once it has ended.
    let pieces: Buffer[] = [];
    let position = 0;
    for (;;) {
      if (position >= TOUCHED_LOG_MAX_BYTES) return { unread, truncated: true };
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
    if (pieces.length > 0) {
      const text = Buffer.concat(pieces).toString("utf8");
      try {
        JSON.parse(text);
        take(text);
      } catch {
        // Torn: not yet a line.
      }
    }
  } catch {
    return { unread: unread + 1, truncated: false };
  } finally {
    closeSync(opened.fd);
  }
  return { unread, truncated: false };
}

/** One row of `touched.jsonl`: ids, counts and a keyed pseudonym; never a note. */
export type TouchedRowInput = {
  readonly at: string;
  readonly session: string;
  readonly run?: string;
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
  return appendTouchedLines(harnessDir, () => [
    {
      v: 1,
      at: row.at,
      session: row.session,
      ...(row.run !== undefined ? { run: row.run } : {}),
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
    const logged = scanLog(sessionRoot, `${session}.jsonl`, "people_projected", (event) => {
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
  const { started, unread, truncated } = childSessionsOf(sessionRoot, [session]);
  return { started, unread, truncated };
}

/**
 * Append one row to `touched.jsonl` for each of `children` under each of `uses`: the
 * sub-agents of a conversation that used a profile are part of it. All of them in one
 * append, as {@link appendTouchedRow} writes one. With no use known, one row a child that
 * names no grant. A child the file already names under that grant gets no second row, so a
 * conversation resumed for each message writes its earlier sub-agents once. Answers whether
 * every row is there.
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
