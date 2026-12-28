/**
 * Capped, torn-line-tolerant JSONL reading — the only way this package
 * reads an append-only log. Absolutely no store-library `list()` calls
 * here: raw reads have no eviction or compaction side-effects, which is the
 * non-eviction guarantee the sessions browser is built on.
 *
 * Most readers want the head window (`readJsonlCapped`). A reader whose answer
 * depends on every line (`readJsonlWhole`) gets all of the file or none of it.
 */
import { closeSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import {
  READ_NO_WAIT_FLAGS,
  RegularFileError,
  appendRegularFile,
  openRegularForAppend,
  readRegularHead,
  readRegularTail,
} from "@crewhaus/tool-safety/regular-file";
import { MAX_JSONL_BYTES, MAX_JSONL_LINES } from "./constants";
import { HttpError } from "./http";

export type JsonlRead = {
  /** Parsed objects, in file order, unparseable lines skipped. */
  readonly objects: readonly unknown[];
  /** Raw line texts (same cap window as `objects`, including torn lines). */
  readonly rawLines: readonly string[];
  /** True when the byte or line cap cut the read short. */
  readonly truncated: boolean;
  /** Lines seen within the read window (parseable or not). */
  readonly lineCount: number;
  /** Lines inside the window that failed to parse (torn/garbage). */
  readonly tornCount: number;
};

const EMPTY: JsonlRead = {
  objects: [],
  rawLines: [],
  truncated: false,
  lineCount: 0,
  tornCount: 0,
};

/**
 * Open for reading without waiting: a named pipe with no writer opens at once, and a
 * terminal never becomes this process's controlling terminal.
 */
export const READ_FLAGS = READ_NO_WAIT_FLAGS;

/**
 * At most `maxBytes` from the head of a regular file, or `undefined` when there is none to
 * read: missing, unreadable, or a named pipe, a socket, a device or a directory.
 */
export { readRegularHead };

/** {@link readRegularHead}, with anything that can't be read as empty: absence is not an
 *  error anywhere in this server. */
export function readTextCapped(
  path: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  return readRegularHead(path, maxBytes) ?? { text: "", truncated: false };
}

/** {@link readRegularTail}, with anything that can't be read as empty. */
export function readTextTail(path: string, maxBytes: number): { text: string; truncated: boolean } {
  return readRegularTail(path, maxBytes) ?? { text: "", truncated: false };
}

/**
 * Parse one JSON document read through {@link readTextCapped}: only a regular file
 * is read, the open never waits, and a document past `maxBytes` is never parsed
 * torn. Anything that is not a whole, parseable document reads as `undefined`.
 */
export function readJsonCapped(path: string, maxBytes: number = MAX_JSONL_BYTES): unknown {
  const { text, truncated } = readTextCapped(path, maxBytes);
  if (truncated || text === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Parse a JSONL file under both caps ({@link MAX_JSONL_LINES} lines,
 * {@link MAX_JSONL_BYTES} bytes). A byte-cap cut drops the final partial
 * line instead of parsing it torn; genuinely torn lines inside the window
 * are skipped and counted, never fatal.
 */
export function readJsonlCapped(
  path: string,
  maxLines: number = MAX_JSONL_LINES,
  maxBytes: number = MAX_JSONL_BYTES,
): JsonlRead {
  const { text, truncated: byteTruncated } = readTextCapped(path, maxBytes);
  if (text === "") return EMPTY;
  let lines = text.split("\n");
  if (byteTruncated) lines = lines.slice(0, -1); // the cut tore the last line
  const objects: unknown[] = [];
  const rawLines: string[] = [];
  let lineCount = 0;
  let tornCount = 0;
  let lineTruncated = false;
  for (const line of lines) {
    if (line.trim() === "") continue;
    if (lineCount >= maxLines) {
      lineTruncated = true;
      break;
    }
    lineCount += 1;
    rawLines.push(line);
    try {
      objects.push(JSON.parse(line));
    } catch {
      tornCount += 1; // tolerated — one torn line must not hide the rest
    }
  }
  return { objects, rawLines, truncated: byteTruncated || lineTruncated, lineCount, tornCount };
}

/** A harness's log is `0600` when Home creates it. */
const LOG_OPEN = { mode: 0o600 } as const;

/**
 * Add one record to a harness's log, `0600` when this creates it. A name that is not a
 * regular file, or one that can't be opened for writing, is refused at once, by a 409 that
 * says so.
 */
export function appendJsonLine(path: string, record: unknown): void {
  refusingAppend(path, () => appendRegularFile(path, `${JSON.stringify(record)}\n`, LOG_OPEN));
}

/**
 * Refuse now what {@link appendJsonLine} would refuse later: asked first by a request that
 * does something else before it adds its line, so that nothing is done and then not on
 * record. The log is created when there is none.
 */
export function requireAppendable(path: string): void {
  refusingAppend(path, () => closeSync(openRegularForAppend(path, LOG_OPEN)));
}

/** Make the folder a harness's log goes in, or refuse as {@link appendJsonLine} refuses. */
export function makeLogFolder(path: string, mode?: number): void {
  const options = { recursive: true, ...(mode !== undefined ? { mode } : {}) } as const;
  refusingAppend(path, () => void mkdirSync(dirname(path), options));
}

function refusingAppend(path: string, append: () => void): void {
  try {
    append();
  } catch (err) {
    const why = openRefusal(err);
    if (why === undefined) throw err;
    throw new HttpError(409, `${basename(path)} ${why}, so nothing was added to it`);
  }
}

/**
 * What the open of a log says when it is refused, or the folder it goes in when it can't be made, and
 * `undefined` for any other error: a write that fails has perhaps added a part of the line.
 */
export function openRefusal(err: unknown): string | undefined {
  if (err instanceof RegularFileError) return "is not a regular file";
  const { code, syscall } = err as { code?: unknown; syscall?: unknown };
  if (typeof code !== "string") return undefined;
  if (syscall === "mkdir") return `has no folder, and none can be made (${code})`;
  return syscall === "open" ? `can't be opened for writing (${code})` : undefined;
}

export type JsonlWholeRead = {
  /** Parsed objects, in file order, unparseable lines skipped. */
  readonly objects: readonly unknown[];
  /** Lines that failed to parse (torn/garbage). */
  readonly tornCount: number;
  /** True when the file is over the cap, in which case nothing was read. */
  readonly tooLarge: boolean;
};

/**
 * Parse a whole JSONL file, or refuse. The size is checked before any byte is
 * read, so a file over `maxBytes` costs one `stat`; a file at exactly the cap
 * is read. A missing or unreadable file reads as empty.
 */
export function readJsonlWhole(path: string, maxBytes: number): JsonlWholeRead {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return { objects: [], tornCount: 0, tooLarge: false };
  }
  if (size > maxBytes) return { objects: [], tornCount: 0, tooLarge: true };
  const { text, truncated } = readTextCapped(path, maxBytes);
  // It grew past the cap between the two stats: a partial fold is the one
  // answer this reader exists not to give.
  if (truncated) return { objects: [], tornCount: 0, tooLarge: true };
  const objects: unknown[] = [];
  let tornCount = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      objects.push(JSON.parse(line));
    } catch {
      tornCount += 1;
    }
  }
  return { objects, tornCount, tooLarge: false };
}
