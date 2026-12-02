/**
 * Capped, torn-line-tolerant JSONL reading — the only way this package
 * touches an append-only log. Absolutely no store-library `list()` calls
 * here: raw reads have no eviction or compaction side-effects, which is the
 * non-eviction guarantee the sessions browser is built on.
 *
 * Most readers want the head window (`readJsonlCapped`). A reader whose answer
 * depends on every line (`readJsonlWhole`) gets all of the file or none of it.
 */
import { constants, closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { MAX_JSONL_BYTES, MAX_JSONL_LINES } from "./constants";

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

/** Open for reading without waiting: a named pipe with no writer opens at once. */
const READ_NONBLOCK = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

/** Read at most `maxBytes` from the head of a file. Missing/unreadable
 *  files read as empty — absence is not an error anywhere in this server.
 *  Only a regular file is read: the open never waits, and a named pipe, a
 *  socket, a device or a directory reads as empty. The size is the open
 *  descriptor's own. */
export function readTextCapped(
  path: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  let fd: number;
  try {
    fd = openSync(path, READ_NONBLOCK);
  } catch {
    return { text: "", truncated: false };
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return { text: "", truncated: false };
    const size = stats.size;
    const take = Math.min(size, maxBytes);
    const buf = Buffer.alloc(take);
    let read = 0;
    while (read < take) {
      const got = readSync(fd, buf, read, take - read, read);
      if (got === 0) break;
      read += got;
    }
    return { text: buf.subarray(0, read).toString("utf8"), truncated: size > maxBytes };
  } catch {
    return { text: "", truncated: false };
  } finally {
    closeSync(fd);
  }
}

/**
 * Read at most `maxBytes` from the END of a file, as {@link readTextCapped} reads its
 * head: only a regular file, an open that never waits, the descriptor's own size. A cut
 * read drops its first, partial line, so every line it answers is whole. `truncated`
 * says older lines were left out.
 */
export function readTextTail(path: string, maxBytes: number): { text: string; truncated: boolean } {
  let fd: number;
  try {
    fd = openSync(path, READ_NONBLOCK);
  } catch {
    return { text: "", truncated: false };
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return { text: "", truncated: false };
    const size = stats.size;
    const take = Math.min(size, maxBytes);
    const start = size - take;
    const buf = Buffer.alloc(take);
    let read = 0;
    while (read < take) {
      const got = readSync(fd, buf, read, take - read, start + read);
      if (got === 0) break;
      read += got;
    }
    const text = buf.subarray(0, read).toString("utf8");
    if (start === 0) return { text, truncated: false };
    const firstBreak = text.indexOf("\n");
    return { text: firstBreak < 0 ? "" : text.slice(firstBreak + 1), truncated: true };
  } catch {
    return { text: "", truncated: false };
  } finally {
    closeSync(fd);
  }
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
