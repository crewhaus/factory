/**
 * What a folder of session files holds, by name alone, and where a state directory keeps such
 * folders. Reads only, follows no link and opens no file.
 */
import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";
import { SESSION_ID_RE } from "@crewhaus/control-contract";

/**
 * An empty file in a session folder: conversations of this harness may have used a person's
 * profile. It is there before the first of them is on record, and stays when the harness's
 * people directory does not: which ones did can't be told whole then. No session file has its
 * name, and nothing is read from it.
 *
 * First consumers: `holdsPeopleRecords`, and the copies of a state directory, which
 * leave it out with the people records.
 */
export const PEOPLE_MARKER = ".people";

/**
 * The copies a state directory's rehearsals run in, relative to it: one is there while a
 * rehearsal runs, or after one that was killed. No conversation of the harness runs there, and
 * no copy of the state keeps any of it.
 *
 * First consumers: {@link sessionFoldersWithin}, and harness-lifecycle's copies of a state
 * directory.
 */
export const REHEARSAL_COPIES_DIR = "rehearsal-work";

/** The folder saved session summaries are in, beside the usual folder of session logs. */
const SUMMARIES_DIR = "sessions-index";

/** What a session store keeps beside its conversations' own files. */
const SESSION_FOLDER_NAMES: readonly string[] = [PEOPLE_MARKER, "approvals.jsonl", "approvals.d"];

/**
 * Whether `id` is a conversation's id as every record writes it. Any other spelling is no id,
 * also where a disk that ignores case would open the same file for it.
 *
 * First consumers: {@link sessionOfFile}, and the tools that take ids.
 */
export function isSessionId(id: string): boolean {
  return SESSION_ID_RE.test(id);
}

/**
 * The conversation a file is named for: `sess_<16 hex>.<anything>`.
 *
 * First consumer: harness-lifecycle's copies of a state directory.
 */
export function sessionOfFile(name: string): string | undefined {
  const dot = name.indexOf(".");
  const id = dot < 0 ? "" : name.slice(0, dot);
  return isSessionId(id) ? id : undefined;
}

/**
 * Whether a name is that of one conversation's file, or of what lies beside those.
 *
 * First consumers: {@link sessionFoldersWithin}, and harness-lifecycle's `copy-places`.
 */
export function isSessionFileName(name: string): boolean {
  return sessionOfFile(name) !== undefined || isBesideLogs(name);
}

/**
 * Whether a file of this name lies beside the logs and is no conversation's: what waits for a
 * person's approval, say, which has a log's ending.
 *
 * First consumers: the tools that learn from a folder of logs.
 */
export function isBesideLogs(name: string): boolean {
  return SESSION_FOLDER_NAMES.includes(name);
}

/** A lock, a placeholder, and what an operating system leaves in a folder it was shown. */
const LEFT_BEHIND_RE =
  /^(?:(?:.*\.)?lock|\.git(?:ignore|keep)|\.DS_Store|Thumbs\.db|desktop\.ini|\._.*)$/i;

/**
 * Whether a file of this name in a store or beside one is no record of it, whatever it holds:
 * nothing reads it, and a copy needs none.
 *
 * First consumers: harness-lifecycle's copies of a state directory, and the filter of
 * `@crewhaus/knowledge-index/erasure`.
 */
export function isLeftBehind(name: string): boolean {
  return LEFT_BEHIND_RE.test(name);
}

/** What one walk through a state directory finds, relative to it. */
export type SessionFoldersFound = {
  /** Every real folder that holds session files, wherever it is; `""` is the directory itself. */
  readonly folders: readonly string[];
  /** Whether one of them holds {@link PEOPLE_MARKER}. */
  readonly marked: boolean;
  /** Folders that are there and could not be listed. */
  readonly closed: readonly string[];
};

/**
 * Whether an error says that a folder is not there, or no folder any more.
 *
 * First consumers: {@link sessionFoldersWithin}, and harness-lifecycle's `copy-places`.
 */
export function isGone(cause: unknown): boolean {
  const code = (cause as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Where a state directory keeps session files, by what is in it: every real folder with a
 * conversation's file, the people mark or an approvals file in it, under whatever name. So one
 * that an older setting named, or only the daemon's own environment does, is found too. Walks
 * it once, follows no link and opens no file. A folder that goes away meanwhile holds nothing.
 * The copies rehearsals run in ({@link REHEARSAL_COPIES_DIR}) are not looked at.
 *
 * First consumers: harness-lifecycle's copies of a state directory, `touchedInHarness`, and the
 * writer of `touched.jsonl`.
 */
export function sessionFoldersWithin(stateDir: string): SessionFoldersFound {
  const folders: string[] = [];
  const closed: string[] = [];
  let marked = false;
  const waiting = [""];
  for (let rel = waiting.pop(); rel !== undefined; rel = waiting.pop()) {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(stateDir, rel), { withFileTypes: true });
    } catch (cause) {
      if (!isGone(cause)) closed.push(rel === "" ? "." : rel);
      continue;
    }
    // A lock that is named for a conversation may lie in any folder.
    if (entries.some(({ name }) => isSessionFileName(name) && !isLeftBehind(name))) {
      folders.push(rel);
    }
    marked ||= entries.some(({ name }) => name === PEOPLE_MARKER);
    for (const entry of entries) {
      const at = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory() && at !== REHEARSAL_COPIES_DIR) waiting.push(at);
    }
  }
  return { folders: folders.sort(), marked, closed: closed.sort() };
}

/**
 * Each folder of saved session summaries in a state directory, the harness's own and its
 * customers', by the walk `found` ({@link sessionFoldersWithin}). Absolute. Its own is named
 * whether or not it is there, and wherever it leads.
 *
 * First consumers: the readers that ask which conversations used a person's profile.
 */
export function summaryFoldersWithin(
  stateDir: string,
  found: Pick<SessionFoldersFound, "folders"> = sessionFoldersWithin(stateDir),
): readonly string[] {
  const theirs = found.folders.filter(
    (rel) => rel.slice(rel.lastIndexOf("/") + 1) === SUMMARIES_DIR,
  );
  return [...new Set([SUMMARIES_DIR, ...theirs])].map((rel) => join(stateDir, rel));
}
