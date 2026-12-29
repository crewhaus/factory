/**
 * Reading what a harness already wrote: session transcripts, their trace
 * sidecars, and the audit log.
 *
 * Three traps live in this file, each of which has produced a wrong answer
 * somewhere in this repository before:
 *
 *   1. `<id>.events.jsonl` IS A SIDECAR, NOT A SESSION. Both files end in
 *      `.jsonl` and live in the same directory, so a naive `*.jsonl` listing
 *      mines every session twice — once as itself and once as a sidecar whose
 *      records carry no `user_message`, which reads as a session that
 *      produced no candidates.
 *   2. A MISSING SIDECAR IS NOT AN ABSENT SIGNAL. The sidecar is written only
 *      under `CREWHAUS_WATCHME=1`. Without it the in-loop `eval_graded`
 *      signal cannot be evaluated at all, which is a different answer from
 *      "this harness never failed its own judge" — so presence is counted and
 *      reported rather than degraded to an empty list in silence (the CLI
 *      learned this one the hard way and prints the same note).
 *   3. A LINE THAT DOES NOT PARSE IS COUNTED. Dropping malformed lines
 *      quietly turns a torn transcript into a clean one.
 *
 * Listing order is by NAME, not mtime. The CLI orders sessions by recency,
 * which is the friendlier default interactively and is not reproducible: two
 * machines with the same files can disagree, and a `cp -r` reorders the lot.
 * Session ids are time-ordered in practice, so the last N by name is the same
 * set in almost every case — and it is the same set on every host.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { isBesideLogs, isSessionId } from "@crewhaus/control-records";
import { saysPeopleUse } from "@crewhaus/event-log";
import { type SafePath, ToolPermissionError, resolveSafe, toPosix } from "../paths";
import { type Loaded, compareStrings, fail, renderGiven } from "./result";

/** Where a harness keeps its state, by convention. */
export const SESSIONS_REL = ".crewhaus/sessions";
export const AUDIT_REL = ".crewhaus/audit";

/** One transcript. Past this, ask for a narrower session set. */
export const MAX_LOG_BYTES = 64 * 1024 * 1024;

/** The sidecar suffix that is NOT a session — see trap 1. */
const TRACE_SUFFIX = ".events.jsonl";

export type SessionListing = {
  readonly dir: SafePath;
  readonly ids: string[];
  /** How many sessions the directory holds, before the cap. */
  readonly total: number;
  /** True when the cap cut the list — `ids` is a SUBSET, and the counts a
   *  caller derives from it are about that subset only. */
  readonly truncated: boolean;
  /** Names that are neither a session nor a sidecar, with why they were
   *  passed over. Never silently ignored. */
  readonly skipped: string[];
};

/** Resolve a directory argument, or say why it cannot be used. */
export function resolveDir(toolName: string, rel: string): Loaded<SafePath> {
  const shown = renderGiven(rel);
  let safe: SafePath;
  try {
    safe = resolveSafe(toolName, rel);
  } catch (err) {
    if (err instanceof ToolPermissionError) return fail("refused", err.message);
    throw err;
  }
  try {
    if (!statSync(safe.real).isDirectory())
      return fail("bad-input", `"${shown}" is not a directory`);
  } catch {
    return fail("missing", `"${shown}" does not exist or is unreadable`);
  }
  return { ok: true, value: safe };
}

/**
 * The session ids in a sessions directory, sorted by name, capped to the LAST
 * `maxSessions` (the most recent, given time-ordered ids).
 */
export function listSessions(
  toolName: string,
  dirRel: string,
  maxSessions: number,
): Loaded<SessionListing> {
  const dir = resolveDir(toolName, dirRel);
  if (!dir.ok) return dir;
  let names: string[];
  try {
    names = readdirSync(dir.value.real);
  } catch {
    return fail("unreadable", `"${renderGiven(dirRel)}" could not be listed`);
  }
  const ids: string[] = [];
  const skipped: string[] = [];
  for (const name of [...names].sort(compareStrings)) {
    // A sidecar, or what waits for approval: no session.
    if (name.endsWith(TRACE_SUFFIX) || isBesideLogs(name)) continue;
    if (!name.endsWith(".jsonl")) {
      skipped.push(`${name}: not a .jsonl transcript`);
      continue;
    }
    ids.push(name.slice(0, -".jsonl".length));
  }
  const total = ids.length;
  const capped = ids.slice(Math.max(0, ids.length - maxSessions));
  return {
    ok: true,
    value: { dir: dir.value, ids: capped, total, truncated: capped.length < total, skipped },
  };
}

/**
 * A session id as every record writes it: the same one is asked about and names the file, so
 * no other spelling of it, no file name and no path is one.
 */
export function checkSessionId(sessionId: string): Loaded<string> {
  if (isSessionId(sessionId)) return { ok: true, value: sessionId };
  return fail(
    "refused",
    `"${renderGiven(sessionId)}" is not a session id — one is sess_ and 16 lowercase hex digits`,
  );
}

export type JsonlRead = {
  readonly records: unknown[];
  /** Lines that did not parse. Counted, never dropped in silence. */
  readonly malformed: number;
  /** True when the record cap cut the read short. */
  readonly truncated: boolean;
  /** Whether any line of the file, read or cut, says that a person's profile was used. */
  readonly usedProfile: boolean;
};

/** Read one contained `.jsonl` as objects, counting the lines that were not. */
export function readJsonl(toolName: string, rel: string, maxRecords: number): Loaded<JsonlRead> {
  const shown = renderGiven(rel);
  let safe: SafePath;
  try {
    safe = resolveSafe(toolName, rel);
  } catch (err) {
    if (err instanceof ToolPermissionError) return fail("refused", err.message);
    throw err;
  }
  let size: number;
  try {
    const stat = statSync(safe.real);
    if (!stat.isFile()) return fail("bad-input", `"${shown}" is not a file`);
    size = stat.size;
  } catch {
    return fail("missing", `"${shown}" does not exist or is unreadable`);
  }
  // Checked against the size ON DISK, before a byte is read: a cap applied
  // after the read is not a cap.
  if (size > MAX_LOG_BYTES) {
    return fail(
      "too-large",
      `"${shown}" is ${size} bytes, over the ${MAX_LOG_BYTES} limit for this tool`,
    );
  }
  let text: string;
  try {
    text = readFileSync(safe.real, "utf8");
  } catch {
    // The node message carries the ABSOLUTE path, which is workspace layout
    // the caller did not supply and does not need.
    return fail("unreadable", `"${shown}" could not be read`);
  }
  const records: unknown[] = [];
  let malformed = 0;
  let truncated = false;
  for (const line of text.split("\n")) {
    const raw = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (raw.trim() === "") continue;
    if (records.length >= maxRecords) {
      truncated = true;
      break;
    }
    try {
      records.push(JSON.parse(raw));
    } catch {
      malformed += 1;
    }
  }
  const usedProfile = saysPeopleUse(text);
  return { ok: true, value: { records, malformed, truncated, usedProfile } };
}

/** The path of a session transcript inside the sessions directory. */
export function sessionRel(dirRel: string, id: string): string {
  return toPosix(path.join(dirRel, `${id}.jsonl`));
}

/** The path of a session's trace sidecar. */
export function traceRel(dirRel: string, id: string): string {
  return toPosix(path.join(dirRel, `${id}${TRACE_SUFFIX}`));
}

/**
 * What one audit-directory read produced. `filesRead` and `filesSkipped` are
 * the difference between "the log says nothing was blocked" and "nobody could
 * open the log": a directory whose every file is unreadable yields zero
 * records, and zero records is an ANSWER only when something was read.
 */
export type AuditRead = Omit<JsonlRead, "usedProfile"> & {
  /** Audit files opened successfully. */
  readonly filesRead: number;
  /** Audit files that are there and could not be read, with why. Never folded
   *  into `malformed` — a file nobody can open is not a torn line. */
  readonly filesSkipped: string[];
};

/** Every `.jsonl` under an audit directory, concatenated in name order. */
export function readAuditRecords(
  toolName: string,
  dirRel: string,
  maxRecords: number,
): Loaded<AuditRead> {
  const dir = resolveDir(toolName, dirRel);
  if (!dir.ok) return dir;
  let names: string[];
  try {
    names = readdirSync(dir.value.real).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return fail("unreadable", `"${renderGiven(dirRel)}" could not be listed`);
  }
  const records: unknown[] = [];
  const filesSkipped: string[] = [];
  let filesRead = 0;
  let malformed = 0;
  let truncated = false;
  for (const name of names.sort(compareStrings)) {
    if (records.length >= maxRecords) {
      truncated = true;
      break;
    }
    const read = readJsonl(toolName, toPosix(path.join(dirRel, name)), maxRecords - records.length);
    if (!read.ok) {
      // One unreadable audit file must not be reported as an audit log with
      // no blocks in it, and it is not a malformed LINE either — it is a file
      // that was never opened. The caller surfaces it as a named skip and, if
      // no file at all was opened, as an unavailable signal.
      filesSkipped.push(`${renderGiven(name)}: ${read.message}`);
      continue;
    }
    filesRead += 1;
    records.push(...read.value.records);
    malformed += read.value.malformed;
    if (read.value.truncated) truncated = true;
  }
  return { ok: true, value: { records, malformed, truncated, filesRead, filesSkipped } };
}
