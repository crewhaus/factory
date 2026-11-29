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
import { closeSync, existsSync, readSync } from "node:fs";
import { join } from "node:path";
import { SESSION_ID_RE, classifyRunId, isId } from "@crewhaus/control-contract";
import { openForReadFd } from "@crewhaus/tool-safety/fs";
import { readRecordFile } from "./io";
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
 * one) instead of a harness directory. Never writes.
 *
 * First consumers: the person erasure's plan, and the readers that leave these conversations
 * out of summaries, captured facts, shared knowledge and the search index.
 */
export function readTouchedSessions(
  root: string,
  options: {
    readonly grants?: readonly string[];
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
  const sessions = new Set<string>();
  const runs = new Set<string>();
  for (const row of touched.rows) {
    if (grants !== undefined && (row.grant === undefined || !grants.has(row.grant))) continue;
    sessions.add(row.session);
    if (row.run !== undefined) runs.add(row.run);
  }
  let unread = touched.unread;
  let truncated = touched.truncated;
  if (sessions.size === 0) {
    return { sessions: [], runs: [], unread, truncated };
  }

  // The run rows, newest first: each run's conversation and the run that started it.
  const rows: { readonly id: string; readonly session?: string; readonly parent?: string }[] = [];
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
    if (row.session !== undefined && sessions.has(row.session)) runs.add(row.id);
  }
  for (let depth = 0; depth < TOUCHED_CHILD_DEPTH; depth += 1) {
    let grew = false;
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

  // The sub-agents each touched conversation started: the runtime writes no run row for
  // one, and its log's `sub_agent_start` line names the child's conversation.
  const sessionRoot =
    options.sessionRoot ??
    join(root, layout === "state" ? "sessions" : join(".crewhaus", "sessions"));
  const children = childSessionsOf(sessionRoot, [...sessions]);
  unread += children.unread;
  truncated ||= children.truncated;
  if (children.found.length > 0) {
    for (const id of children.found) sessions.add(id);
    for (const row of rows) {
      if (row.session !== undefined && sessions.has(row.session)) runs.add(row.id);
    }
  }
  return { sessions: [...sessions].sort(), runs: [...runs].sort(), unread, truncated };
}

/**
 * The conversations the sub-agents of `from` ran in, and theirs, depth-bounded: each log's
 * `sub_agent_start` lines, by validated id only. A log is read inside the session root with
 * no link followed; one that is absent has started none.
 */
function childSessionsOf(
  sessionRoot: string,
  from: readonly string[],
): { readonly found: readonly string[]; readonly unread: number; readonly truncated: boolean } {
  if (!existsSync(sessionRoot)) return { found: [], unread: 0, truncated: false };
  const seen = new Set(from);
  const found: string[] = [];
  let unread = 0;
  let truncated = false;
  let read = 0;
  let level = [...from];
  for (let depth = 0; depth < TOUCHED_CHILD_DEPTH && level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const id of level) {
      if (read >= TOUCHED_LOGS) {
        truncated = true;
        return { found, unread, truncated };
      }
      read += 1;
      const scanned = subAgentsIn(sessionRoot, `${id}.jsonl`);
      unread += scanned.unread;
      truncated ||= scanned.truncated;
      for (const child of scanned.children) {
        if (seen.has(child)) continue;
        seen.add(child);
        found.push(child);
        next.push(child);
      }
    }
    level = next;
  }
  if (level.length > 0) truncated = true;
  return { found, unread, truncated };
}

/** The child conversations one log's `sub_agent_start` lines name. Reads only. */
function subAgentsIn(
  sessionRoot: string,
  rel: string,
): { readonly children: readonly string[]; readonly unread: number; readonly truncated: boolean } {
  const opened = openForReadFd(sessionRoot, rel, { followLeafSymlink: false });
  if (!opened.ok) {
    return { children: [], unread: opened.code === "not-found" ? 0 : 1, truncated: false };
  }
  const children: string[] = [];
  let unread = 0;
  const take = (line: string): void => {
    if (!line.includes("sub_agent_start")) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      unread += 1;
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const event = value as { kind?: unknown; payload?: unknown };
    if (event.kind !== "sub_agent_start") return;
    const child = (event.payload as { childSessionId?: unknown } | null | undefined)
      ?.childSessionId;
    if (typeof child === "string" && SESSION_ID_RE.test(child)) children.push(child);
  };
  try {
    const chunk = Buffer.alloc(LOG_CHUNK_BYTES);
    let carry = Buffer.alloc(0);
    let position = 0;
    for (;;) {
      if (position >= TOUCHED_LOG_MAX_BYTES) return { children, unread, truncated: true };
      const got = readSync(opened.fd, chunk, 0, LOG_CHUNK_BYTES, position);
      if (got === 0) break;
      position += got;
      let data = Buffer.concat([carry, chunk.subarray(0, got)]);
      let at = data.indexOf(0x0a);
      while (at >= 0) {
        take(data.subarray(0, at).toString("utf8"));
        data = data.subarray(at + 1);
        at = data.indexOf(0x0a);
      }
      carry = Buffer.from(data);
    }
    // A final line still being written is not a line yet; a whole one without its newline is.
    if (carry.length > 0) {
      const text = carry.toString("utf8");
      try {
        JSON.parse(text);
        take(text);
      } catch {
        // Torn: not yet a line.
      }
    }
  } catch {
    return { children, unread: unread + 1, truncated: false };
  } finally {
    closeSync(opened.fd);
  }
  return { children, unread, truncated: false };
}
