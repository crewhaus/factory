/**
 * Two records a harness keeps beside its project record (#515, #516; module brief 336).
 *
 * - **The project event log**: `.crewhaus/run/project/events/NNNNNN.jsonl`, on the shared
 *   lock and claims. One closed, content-free line for each thing an event stream reports:
 *   a connection bound, unbound or synced, a discovery, a report written. A line holds an
 *   event type, ids, states, counts and a week: never a binding's name, a repository, a
 *   path, a title or a reason. A command that runs again under its receipt adds nothing.
 * - **The usage file record**: `.crewhaus/run/control/usage.json` (`0600`, under the control
 *   lock): the one file of usage counts a person connected to this harness, and what its
 *   last read found. The file itself stays where it is; only its path is kept here.
 *
 * Both writers take the harness's control lock, which is not re-entrant: never call one
 * while holding a ledger lock.
 */
import { lstatSync, realpathSync, rmSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import {
  CONNECTION_STATES,
  type ConnectionState,
  type EventType,
  ISO_WEEK_RE,
  PROJECT_OMISSION_REASONS,
  PROJECT_USAGE_FORMATS,
  PROJECT_USAGE_PARTS,
  type ProjectUsageFormat,
  type ProjectUsageRead,
  isId,
  isStoredActor,
} from "@crewhaus/control-contract";
import { ensureDirContained, resolveContained, writeFileSafe } from "@crewhaus/tool-safety/fs";
import { projectDirOf } from "./connections";
import { readWholeRecord } from "./fail-closed";
import { withControlLock } from "./io";
import { withLedgerLock } from "./ledger";
import { type Ledger, controlPaths, harnessLedger } from "./paths";
import { readPage } from "./tail";
import { EVENTS_WORDS, troubleOf } from "./trouble";

// ---------------------------------------------------------------------------
// The project event log
// ---------------------------------------------------------------------------

/** The event types this log holds. The other `connection.*` types come from Home's log. */
const LOGGED_TYPES = [
  "connection.bound",
  "connection.unbound",
  "connection.synced",
  "project.discovered",
  "project.report",
] as const satisfies readonly EventType[];

export type ProjectEventType = (typeof LOGGED_TYPES)[number];

/** What a discovery counted. */
export type ProjectEventCounts = {
  readonly included: number;
  readonly omitted: number;
  readonly sources: number;
};

/** One project event line. Every value is a type, an id, a state, a count, a week or a time. */
export type ProjectEventLine = {
  readonly v: 1;
  readonly at: string;
  readonly type: ProjectEventType;
  /** The connection, `con_…`. */
  readonly connection?: string;
  /** Home's state for the connection, after a sync moved it. */
  readonly state?: ConnectionState;
  readonly sync?: "ok" | "failed";
  readonly counts?: ProjectEventCounts;
  /** The report's ISO week. */
  readonly week?: string;
  /** The receipt that caused it, when a command did. */
  readonly cmd?: string;
};

/** What a caller says about an event; the log adds the version, the time and the receipt. */
export type ProjectEvent = Omit<ProjectEventLine, "v" | "at" | "cmd">;

/** How many pages back a receipt's own line is looked for. */
const CMD_LOOKBACK_PAGES = 5;
const CMD_PAGE = 1000;

/**
 * The project event log in a harness (`.crewhaus/run/project/events/`).
 *
 * First consumers: the harness's event stream in Home, and this module's append.
 */
export function projectEventsLedger(harnessDir: string): Ledger {
  return harnessLedger(harnessDir, { dir: join(projectDirOf(harnessDir), "events") });
}

function countsOf(raw: unknown): ProjectEventCounts | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { included, omitted, sources } = raw as Record<string, unknown>;
  const n = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
  return n(included) && n(omitted) && n(sources) ? { included, omitted, sources } : undefined;
}

/**
 * One raw line as the event it is, built field by field, or `undefined` when its type or a
 * field it must have is not one this log writes. A key it does not know is not carried.
 *
 * First consumer: Home's `project` stream source.
 */
export function projectEventOf(
  raw: Readonly<Record<string, unknown>>,
): ProjectEventLine | undefined {
  const { v, at, type, connection, state, sync, week, cmd } = raw;
  if (v !== 1 || typeof at !== "string" || Number.isNaN(Date.parse(at))) return undefined;
  if (!(LOGGED_TYPES as readonly unknown[]).includes(type)) return undefined;
  const base = {
    v: 1 as const,
    at,
    type: type as ProjectEventType,
    ...(typeof cmd === "string" && isId("cmd", cmd) ? { cmd } : {}),
  };
  switch (base.type) {
    case "project.discovered": {
      const counts = countsOf(raw["counts"]);
      return counts === undefined ? undefined : { ...base, counts };
    }
    case "project.report":
      return typeof week === "string" && ISO_WEEK_RE.test(week) ? { ...base, week } : undefined;
    default: {
      if (typeof connection !== "string" || !isId("con", connection)) return undefined;
      const synced = sync === "ok" || sync === "failed" ? sync : undefined;
      if (base.type === "connection.synced" && synced === undefined) return undefined;
      return {
        ...base,
        connection,
        ...((CONNECTION_STATES as readonly unknown[]).includes(state)
          ? { state: state as ConnectionState }
          : {}),
        ...(synced !== undefined ? { sync: synced } : {}),
      };
    }
  }
}

export type ProjectEventsWrite =
  | { readonly ok: true; readonly appended: number }
  | { readonly ok: false; readonly reason: string };

/**
 * Append events to the log, one line each, under its lock. With a receipt (`cmd`), nothing
 * is appended when the log already holds a line of that receipt: an effect that runs again
 * reports once. It never throws: an event that cannot be written is the caller's to mention,
 * never a reason to undo what happened.
 *
 * First consumers: control-service's connection commands, tool-project's `SourcesRefresh`
 * and `ProjectReport`.
 */
export async function appendProjectEvents(
  harnessDir: string,
  events: readonly ProjectEvent[],
  options: { readonly now?: () => number; readonly cmd?: string } = {},
): Promise<ProjectEventsWrite> {
  const at = new Date((options.now ?? Date.now)()).toISOString();
  const lines: ProjectEventLine[] = [];
  for (const event of events) {
    const line = projectEventOf({
      ...event,
      v: 1,
      at,
      ...(options.cmd !== undefined ? { cmd: options.cmd } : {}),
    });
    if (line === undefined) return { ok: false, reason: `not a project event: ${event.type}` };
    lines.push(line);
  }
  if (lines.length === 0) return { ok: true, appended: 0 };
  const ledger = projectEventsLedger(harnessDir);
  try {
    const answer = await withLedgerLock(ledger, (append): { readonly done: ProjectEventsWrite } => {
      if (options.cmd !== undefined && holdsCommand(ledger, options.cmd)) {
        return { done: { ok: true, appended: 0 } };
      }
      let appended = 0;
      for (const line of lines) {
        const written = append(line);
        if (!written.ok) return { done: { ok: false, reason: written.reason } };
        appended += 1;
      }
      return { done: { ok: true, appended } };
    });
    return "done" in answer ? answer.done : { ok: false, ...troubleOf(answer, EVENTS_WORDS) };
  } catch (err) {
    return { ok: false, ...troubleOf(err, EVENTS_WORDS) };
  }
}

function holdsCommand(ledger: Ledger, cmd: string): boolean {
  let before: Parameters<typeof readPage>[1]["before"];
  for (let page = 0; page < CMD_LOOKBACK_PAGES; page += 1) {
    const read = readPage(ledger, {
      limit: CMD_PAGE,
      ...(before !== undefined ? { before } : {}),
    });
    if (read.items.some((item) => item.record["cmd"] === cmd)) return true;
    if (read.next === undefined) return false;
    before = read.next;
  }
  return false;
}

// ---------------------------------------------------------------------------
// The usage file record
// ---------------------------------------------------------------------------

const USAGE_MAX_BYTES = 256 * 1024;

/** The usage file a person connected, and what its last read found. */
export type ProjectUsageFile = {
  readonly v: 1;
  /** Where the file is: absolute, with every link in it resolved when it was connected. */
  readonly path: string;
  readonly format: ProjectUsageFormat;
  readonly boundAt: string;
  readonly boundBy: string;
  /** The receipt that connected it. */
  readonly cmd?: string;
  readonly read?: ProjectUsageRead;
};

export type ProjectUsageFileRead =
  | { readonly state: "absent" }
  | { readonly state: "present"; readonly file: ProjectUsageFile }
  | { readonly state: "unreadable"; readonly reason: string };

export type ProjectUsageWrite =
  | { readonly ok: true; readonly changed: boolean }
  | { readonly ok: false; readonly reason: string };

/**
 * `.crewhaus/run/control/usage.json`, relative to the harness.
 *
 * First consumer: {@link readProjectUsage}.
 */
export function projectUsageFileOf(harnessDir: string): string {
  return join(controlPaths(harnessDir).controlDir, "usage.json");
}

function readProblem(raw: unknown): string | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "read";
  const r = raw as Record<string, unknown>;
  const day = (v: unknown) =>
    v === null || (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v));
  if (typeof r["at"] !== "string" || (r["okAt"] !== null && typeof r["okAt"] !== "string")) {
    return "read.at";
  }
  if (r["state"] !== "ok" && r["state"] !== "failed") return "read.state";
  if (r["why"] !== undefined && typeof r["why"] !== "string") return "read.why";
  if (!Number.isSafeInteger(r["events"]) || (r["events"] as number) < 0) return "read.events";
  if (!day(r["newest"])) return "read.newest";
  if (!Array.isArray(r["omitted"])) return "read.omitted";
  for (const line of r["omitted"] as unknown[]) {
    const o = line as Record<string, unknown> | null;
    if (
      typeof o !== "object" ||
      o === null ||
      !(PROJECT_USAGE_PARTS as readonly unknown[]).includes(o["of"]) ||
      !(PROJECT_OMISSION_REASONS as readonly unknown[]).includes(o["reason"]) ||
      (o["count"] !== undefined && !Number.isSafeInteger(o["count"])) ||
      (o["name"] !== undefined && typeof o["name"] !== "string")
    ) {
      return "read.omitted";
    }
  }
  return undefined;
}

function usageProblem(b: Readonly<Record<string, unknown>>): string | undefined {
  if (b["v"] !== 1) return "v";
  const path = b["path"];
  if (typeof path !== "string" || !isAbsolute(path) || path.length > 4096) return "path";
  if (!(PROJECT_USAGE_FORMATS as readonly unknown[]).includes(b["format"])) return "format";
  if (typeof b["boundAt"] !== "string" || Number.isNaN(Date.parse(b["boundAt"]))) return "boundAt";
  if (!isStoredActor(b["boundBy"])) return "boundBy";
  if (b["cmd"] !== undefined && typeof b["cmd"] !== "string") return "cmd";
  return b["read"] === undefined ? undefined : readProblem(b["read"]);
}

/**
 * The usage file record, read whole. Absent is not an error; anything that is not a good
 * record is unreadable, naming the file and the field, never a value from it.
 *
 * First consumers: tool-project's discovery and notes, and Home's usage read.
 */
export function readProjectUsage(harnessDir: string): ProjectUsageFileRead {
  const rel = projectUsageFileOf(harnessDir);
  const read = readWholeRecord(harnessDir, rel, USAGE_MAX_BYTES);
  if (read.state !== "body") return read;
  const problem = usageProblem(read.body);
  return problem === undefined
    ? { state: "present", file: read.body as unknown as ProjectUsageFile }
    : { state: "unreadable", reason: `${rel} is not a usage record: ${problem}` };
}

async function underControlLock(
  harnessDir: string,
  fn: () => ProjectUsageWrite,
): Promise<ProjectUsageWrite> {
  const rel = projectUsageFileOf(harnessDir);
  const paths = controlPaths(harnessDir);
  const dir = ensureDirContained(harnessDir, paths.controlDir, { mode: 0o700 });
  if (!dir.ok) return { ok: false, reason: `${rel} can't be written: ${dir.reason}` };
  try {
    return await withControlLock(join(dir.real, basename(paths.lockFile)), async () => fn());
  } catch (err) {
    return {
      ok: false,
      reason: `${rel} can't be written: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function writeUsage(harnessDir: string, file: ProjectUsageFile): ProjectUsageWrite {
  const rel = projectUsageFileOf(harnessDir);
  const written = writeFileSafe(harnessDir, rel, `${JSON.stringify(file, null, 2)}\n`, {
    overwrite: true,
    mode: 0o600,
  });
  return written.ok
    ? { ok: true, changed: true }
    : { ok: false, reason: `${rel} can't be written: ${written.reason}` };
}

/** The kind of usage file a name says it is. */
function usageFormatOf(path: string): ProjectUsageFormat | undefined {
  const ext = extname(path).toLowerCase();
  if (ext === ".jsonl" || ext === ".ndjson") return "jsonl";
  return ext === ".csv" ? "csv" : undefined;
}

export type ProjectUsageFileCheck =
  | { readonly ok: true; readonly path: string; readonly format: ProjectUsageFormat }
  | { readonly ok: false; readonly reason: string };

/**
 * Whether a person can connect the file at `path`: an absolute path to a regular `.jsonl`,
 * `.ndjson` or `.csv` file that is not itself a link and lies outside the harness, where its
 * tools cannot write. Answers the real path to record. It reads no byte of the file.
 *
 * First consumer: control-service's `project.usage.connect`.
 */
export function projectUsageFileAt(harnessDir: string, path: string): ProjectUsageFileCheck {
  const no = (reason: string): ProjectUsageFileCheck => ({ ok: false, reason });
  if (!isAbsolute(path)) return no("Name the file by its whole path.");
  const format = usageFormatOf(path);
  if (format === undefined) return no("A usage file ends in .jsonl, .ndjson or .csv.");
  let real: string;
  let root: string;
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return no("That path is a link. Name the file itself.");
    if (!st.isFile()) return no("That path is not a file.");
    real = realpathSync(path);
    root = realpathSync(harnessDir);
  } catch {
    return no("There is no file at that path.");
  }
  const inside = relative(root, real);
  if (inside === "" || (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))) {
    return no(
      "The file is inside the harness, where the harness can change it. Keep it elsewhere.",
    );
  }
  return { ok: true, path: real, format };
}

/**
 * Record the file a person connected, in place of any before it. Connecting the file that
 * is already connected changes nothing and keeps its last read.
 *
 * First consumer: control-service's `project.usage.connect`.
 */
export async function connectProjectUsage(
  harnessDir: string,
  file: Omit<ProjectUsageFile, "v" | "read">,
): Promise<ProjectUsageWrite> {
  const next: ProjectUsageFile = { v: 1, ...file };
  const problem = usageProblem(next);
  if (problem !== undefined) return { ok: false, reason: `not a usage record: ${problem}` };
  return underControlLock(harnessDir, () => {
    const before = readProjectUsage(harnessDir);
    if (
      before.state === "present" &&
      before.file.path === next.path &&
      before.file.format === next.format
    ) {
      return { ok: true, changed: false };
    }
    return writeUsage(harnessDir, next);
  });
}

/**
 * Keep what one read of the usage file found, only while the file connected is still the one
 * that was read. A read that failed keeps the time of the last one that went well.
 *
 * First consumer: tool-project's discovery.
 */
export async function recordProjectUsageRead(
  harnessDir: string,
  of: Pick<ProjectUsageFile, "path" | "boundAt">,
  read: Omit<ProjectUsageRead, "okAt">,
): Promise<ProjectUsageWrite> {
  return underControlLock(harnessDir, () => {
    const current = readProjectUsage(harnessDir);
    if (current.state === "unreadable") return { ok: false, reason: current.reason };
    if (
      current.state === "absent" ||
      current.file.path !== of.path ||
      current.file.boundAt !== of.boundAt
    ) {
      return { ok: true, changed: false };
    }
    const okAt = read.state === "ok" ? read.at : (current.file.read?.okAt ?? null);
    return writeUsage(harnessDir, { ...current.file, read: { ...read, okAt } });
  });
}

/**
 * Forget the connected usage file, contained and never through a link. The file itself is
 * left alone, and so is what was read from it.
 *
 * First consumers: control-service's `project.usage.disconnect`, and a harness's retirement.
 */
export async function disconnectProjectUsage(harnessDir: string): Promise<ProjectUsageWrite> {
  const at = resolveContained(harnessDir, projectUsageFileOf(harnessDir), { followLeaf: false });
  if (!at.ok) {
    return at.code === "not-found"
      ? { ok: true, changed: false }
      : { ok: false, reason: at.reason };
  }
  return underControlLock(harnessDir, () => {
    try {
      lstatSync(at.real);
    } catch {
      return { ok: true, changed: false };
    }
    try {
      rmSync(at.real, { force: true });
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    return { ok: true, changed: true };
  });
}
