/**
 * `@crewhaus/tool-safety/regular-file`: reading one file whole or not at all, and writing one,
 * without ever waiting for it.
 *
 * The file is opened once, without waiting, and its kind, its size and its bytes all come
 * from that one descriptor. So a named pipe, a socket or a device at the path is refused at
 * once, a terminal there never becomes this process's controlling terminal, and a file
 * swapped for another between a check and the open changes nothing. Links are followed
 * unless a caller says otherwise. A write goes the same way: through one descriptor, once it
 * is known to be a regular file's.
 *
 * For a long-lived process that reads and writes files another process may replace at any
 * time: a manager with a harness's own records. It is a module of its own, on Node's own
 * modules alone, so a package near the bottom of the graph can use it. For what a tool does
 * for a model, with a path to contain, use `@crewhaus/tool-safety/fs`.
 */
import { randomBytes } from "node:crypto";
import {
  constants,
  type Stats,
  closeSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  read,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";

const flag = (name: string): number => (constants as Record<string, number | undefined>)[name] ?? 0;

/** Added to any open, for reading or writing, that must not wait. Zero on Windows. */
export const NO_WAIT_FLAGS = flag("O_NONBLOCK") | flag("O_NOCTTY");

/** Open for reading without waiting. */
export const READ_NO_WAIT_FLAGS = constants.O_RDONLY | NO_WAIT_FLAGS;

/** The most a small JSON record or a spec may hold to be read. */
export const RECORD_MAX_BYTES = 16 * 1024 * 1024;

/** The most an append-only log may hold to be read whole. */
export const LOG_MAX_BYTES = 256 * 1024 * 1024;

/** The most one line of a log may hold, for a reader that takes the log a line at a time. */
export const LINE_MAX_BYTES = 64 * 1024 * 1024;

/** For a file its own reader writes, where a limit would lose the history. */
export const NO_LIMIT_BYTES = Number.MAX_SAFE_INTEGER - 1;

/** `absent` is only "there is no file at that path". */
export type AbsentFile = { readonly kind: "absent"; readonly error: unknown };

/** Something is there and it was not read, with why. */
export type UnreadableFile = {
  readonly kind: "unreadable";
  readonly why: "directory" | "not-regular" | "too-large" | "error";
  /** The filesystem's own error, when `why` is `error`. */
  readonly error?: unknown;
  /** How large the file is, as far as that is known, when `why` is `too-large`. */
  readonly size?: number;
};

export type RegularFileRead =
  | AbsentFile
  | UnreadableFile
  | { readonly kind: "read"; readonly bytes: Buffer; readonly text: string };

/** An open regular file. The caller owns `fd` and must close it. */
export type OpenRegularFile = { readonly kind: "open"; readonly fd: number; readonly size: number };

export type RegularFileOptions = {
  /**
   * Follow a link at the path's last name. Default true. Where the system has no open that
   * refuses a link (Windows), the name is looked at right before the open instead.
   */
  readonly followLinks?: boolean;
};

type Hooks = {
  /** Runs right before the open: the moment a file may be swapped for something else. */
  beforeOpen?: (path: string) => void;
  /** The flag that makes an open refuse a link: 0 acts as a system that has none. */
  noFollowFlag?: number;
  /** How a write opens: for reading only acts as a system that opens a directory for writing. */
  writeFlags?: number;
  /** Runs after the size is known and before the first byte is read; for lines, before each piece. */
  beforeRead?: (fd: number) => void;
};
let hooks: Hooks = {};

/** Test seam: act at an exact moment of a read, or as another system would. `{}` restores. */
export function _setRegularFileHooksForTest(next: Hooks): void {
  hooks = next;
}

/** A path of this many bytes is one past the longest the system takes. */
const PATH_TOO_LONG_BYTES = process.platform === "darwin" ? 1024 : 4096;

/**
 * Whether "nothing there" is only the length talking: for a path of exactly this many
 * bytes the runtime answers `ENOENT` without asking the system, whatever is there.
 */
const isTooLong = (path: string): boolean =>
  process.platform !== "win32" && Buffer.byteLength(path) === PATH_TOO_LONG_BYTES;

/** Why an open failed: nothing there, a directory, something that is no file, or an error. */
function openFailure(path: string, error: unknown): AbsentFile | UnreadableFile {
  switch ((error as { code?: unknown } | null)?.code) {
    case "ENOENT":
      if (isTooLong(path)) return { kind: "unreadable", why: "error", error: tooLong(path) };
      return { kind: "absent", error };
    case "ENOTDIR":
      return { kind: "absent", error };
    case "EISDIR":
      return { kind: "unreadable", why: "directory" };
    // What opening a socket (or a device nothing serves) answers.
    case "ENXIO":
    case "EOPNOTSUPP":
      return { kind: "unreadable", why: "not-regular" };
    default:
      return { kind: "unreadable", why: "error", error };
  }
}

/** What was opened and is no regular file. */
function noFile(stats: Stats): UnreadableFile {
  return { kind: "unreadable", why: stats.isDirectory() ? "directory" : "not-regular" };
}

function tooLong(path: string): Error {
  return Object.assign(new Error(`ENAMETOOLONG: file name too long, open '${path}'`), {
    code: "ENAMETOOLONG",
  });
}

/** What an open that refuses links answers for one, for a system whose open can't. */
function linkRefused(path: string): Error {
  return Object.assign(new Error(`ELOOP: too many symbolic links encountered, open '${path}'`), {
    code: "ELOOP",
  });
}

/** Open `path` for reading when it is a regular file. Never waits, never throws. */
export function openRegularFileNoWait(
  path: string,
  options: RegularFileOptions = {},
): OpenRegularFile | AbsentFile | UnreadableFile {
  hooks.beforeOpen?.(path);
  let fd: number;
  try {
    fd = openSync(path, READ_NO_WAIT_FLAGS | refuseLinkFlag(path, options));
  } catch (error) {
    return openFailure(path, error);
  }
  try {
    const stats = fstatSync(fd);
    if (stats.isFile()) return { kind: "open", fd, size: stats.size };
    closeSync(fd);
    return noFile(stats);
  } catch (error) {
    closeSync(fd);
    return { kind: "unreadable", why: "error", error };
  }
}

/**
 * The flag that makes an open refuse a link where `options` say so. Where the system has none,
 * a link at `path` is refused here.
 */
function refuseLinkFlag(path: string, options: RegularFileOptions): number {
  if (options.followLinks !== false) return 0;
  const refuse = hooks.noFollowFlag ?? flag("O_NOFOLLOW");
  if (refuse === 0 && lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
    throw linkRefused(path);
  }
  return refuse;
}

/**
 * Up to `limit` bytes of an open file from `from`, read until the file ends: the size it
 * reported only sizes the first buffer. Some filesystems report 0 for a file that has
 * content, and a file may grow while it is read.
 */
export function readFrom(fd: number, from: number, limit: number, expected: number): Buffer {
  hooks.beforeRead?.(fd);
  // One byte more than expected, so the end of the file is seen without growing.
  let buffer = Buffer.alloc(Math.min(limit, expected > 0 ? expected + 1 : 64 * 1024));
  let filled = 0;
  while (filled < limit) {
    if (filled === buffer.length) {
      const grown = Buffer.alloc(Math.min(limit, Math.max(64 * 1024, buffer.length * 2)));
      buffer.copy(grown, 0, 0, filled);
      buffer = grown;
    }
    const got = readSync(fd, buffer, filled, buffer.length - filled, from + filled);
    if (got === 0) break;
    filled += got;
  }
  return buffer.subarray(0, filled);
}

/** Read `path` whole when it is a regular file of at most `maxBytes`. Never waits, never throws. */
export function readRegularFile(
  path: string,
  maxBytes: number,
  options: RegularFileOptions = {},
): RegularFileRead {
  const opened = openRegularFileNoWait(path, options);
  if (opened.kind !== "open") return opened;
  const { fd, size } = opened;
  try {
    if (size > maxBytes) return { kind: "unreadable", why: "too-large", size };
    const bytes = readFrom(fd, 0, maxBytes + 1, size);
    // It holds more than its size said: a part of it is never answered as the whole.
    if (bytes.length > maxBytes) {
      return { kind: "unreadable", why: "too-large", size: Math.max(bytes.length, sizeNow(fd)) };
    }
    let text: string | undefined;
    return {
      kind: "read",
      bytes,
      // Decoded on first use: a caller that hashes the bytes never pays for a string.
      get text(): string {
        text ??= bytes.toString("utf8");
        return text;
      },
    };
  } catch (error) {
    return { kind: "unreadable", why: "error", error };
  } finally {
    closeSync(fd);
  }
}

function sizeNow(fd: number): number {
  try {
    return fstatSync(fd).size;
  } catch {
    return 0;
  }
}

/**
 * At most `maxBytes` from the head of a regular file, or `undefined` when there is none to
 * read. `truncated` says the file holds more.
 */
export function readRegularHead(
  path: string,
  maxBytes: number,
  options: RegularFileOptions = {},
): { text: string; truncated: boolean } | undefined {
  const opened = openRegularFileNoWait(path, options);
  if (opened.kind !== "open") return undefined;
  try {
    const bytes = readFrom(opened.fd, 0, maxBytes + 1, opened.size);
    return {
      text: bytes.subarray(0, maxBytes).toString("utf8"),
      truncated: bytes.length > maxBytes,
    };
  } catch {
    return undefined;
  } finally {
    closeSync(opened.fd);
  }
}

/**
 * At most `maxBytes` from the END of a regular file, or `undefined` when there is none to
 * read. A cut read drops its first, partial line, so every line it answers is whole;
 * `truncated` says older lines were left out. What is added after the open is not read.
 */
export function readRegularTail(
  path: string,
  maxBytes: number,
  options: RegularFileOptions = {},
): { text: string; truncated: boolean } | undefined {
  const opened = openRegularFileNoWait(path, options);
  if (opened.kind !== "open") return undefined;
  try {
    const take = Math.min(opened.size, maxBytes);
    const start = opened.size - take;
    const text = readFrom(opened.fd, start, take, take).toString("utf8");
    if (start === 0) return { text, truncated: false };
    const firstBreak = text.indexOf("\n");
    return { text: firstBreak < 0 ? "" : text.slice(firstBreak + 1), truncated: true };
  } catch {
    return undefined;
  } finally {
    closeSync(opened.fd);
  }
}

const LINE_CHUNK_BYTES = 64 * 1024;
/** What a chunk grows to while one line fills chunk after chunk. */
const LINE_CHUNK_MAX_BYTES = 1024 * 1024;

function readInto(fd: number, chunk: Buffer, position: number): Promise<number> {
  hooks.beforeRead?.(fd);
  return new Promise((resolve, reject) => {
    read(fd, chunk, 0, chunk.length, position, (error, got) => {
      if (error) reject(error);
      else resolve(got);
    });
  });
}

/**
 * The lines of the open file `fd`, first to last, as UTF-8 and without the `\n` or `\r\n`
 * that ends each; what follows the last one is a line too. For a log of any size: one line and
 * one chunk are held at a time, and other work gets its turn between two chunks. A line of
 * more than `maxLineBytes` ends the walk with a {@link RegularFileError} (`EFBIG`), and a
 * read that fails ends it with the filesystem's own error. `name` is what the message calls
 * the file. The caller must close `fd`, after the walk.
 */
export async function* readLines(
  fd: number,
  name: string,
  maxLineBytes: number = LINE_MAX_BYTES,
): AsyncGenerator<string, void, undefined> {
  let chunk = Buffer.allocUnsafe(LINE_CHUNK_BYTES);
  // The pieces of a line that runs over several chunks, joined once it has ended.
  let pieces: Buffer[] = [];
  let held = 0;
  let position = 0;
  const line = (last: Buffer): string => {
    if (held + last.length > maxLineBytes) throw lineTooLong(name, maxLineBytes);
    const bytes = pieces.length === 0 ? last : Buffer.concat([...pieces, last]);
    pieces = [];
    held = 0;
    return bytes.toString("utf8", 0, bytes.length - (bytes.at(-1) === 0x0d ? 1 : 0));
  };
  for (;;) {
    const got = await readInto(fd, chunk, position);
    if (got === 0) break;
    position += got;
    const filled = chunk.subarray(0, got);
    let start = 0;
    for (let end = filled.indexOf(0x0a); end !== -1; end = filled.indexOf(0x0a, start)) {
      yield line(filled.subarray(start, end));
      start = end + 1;
    }
    if (start === got) continue;
    held += got - start;
    if (held > maxLineBytes) throw lineTooLong(name, maxLineBytes);
    pieces.push(Buffer.from(filled.subarray(start)));
    // No line ended in all of it: a long one is read in larger pieces, so in fewer turns.
    if (start === 0 && chunk.length < LINE_CHUNK_MAX_BYTES) {
      chunk = Buffer.allocUnsafe(chunk.length * 2);
    }
  }
  if (held > 0) yield Buffer.concat(pieces).toString("utf8");
}

function lineTooLong(name: string, maxLineBytes: number): RegularFileError {
  return new RegularFileError(`${name} has a line of more than ${maxLineBytes} bytes`, "EFBIG");
}

/** Why there is no regular file to read or write, when the filesystem gave no error. */
export class RegularFileError extends Error {
  override readonly name = "RegularFileError";
  constructor(
    message: string,
    /** Shaped as a system error's, so a caller that sorts errors by code needs no new case. */
    readonly code: "EISDIR" | "ENOTREG" | "EFBIG",
  ) {
    super(message);
  }
}

/** The error that says why a read has no text: the filesystem's own where there is one. */
export function regularFileError(path: string, read: AbsentFile | UnreadableFile): unknown {
  if (read.kind === "absent" || read.error !== undefined) return read.error;
  if (read.why === "directory") return new RegularFileError(`${path} is a directory`, "EISDIR");
  if (read.why === "too-large") {
    return new RegularFileError(`${path} is larger than is read here`, "EFBIG");
  }
  return new RegularFileError(`${path} is not a regular file`, "ENOTREG");
}

/**
 * {@link readRegularFile}, throwing where there is nothing to answer: a drop-in for
 * `readFileSync(path, "utf8")` that never waits and is bounded. A missing file throws the
 * filesystem's own `ENOENT`.
 */
export function readRegularText(
  path: string,
  maxBytes: number,
  options: RegularFileOptions = {},
): string {
  const read = readRegularFile(path, maxBytes, options);
  if (read.kind !== "read") throw regularFileError(path, read);
  return read.text;
}

export type WriteRegularOptions = RegularFileOptions & {
  /** The mode of a file made here, less what the process's umask takes. Default `0o666`. */
  readonly mode?: number;
};

/**
 * The descriptor of the regular file at `path`, open for adding at its end, and made when
 * there is none. Never waits. Throws the filesystem's own error, or a {@link RegularFileError}
 * where something else is there, which is left as it was. The caller must close it.
 */
export function openRegularForAppend(path: string, options: WriteRegularOptions = {}): number {
  return openForWriting(path, constants.O_APPEND, options);
}

function openForWriting(path: string, how: number, options: WriteRegularOptions): number {
  hooks.beforeOpen?.(path);
  let fd: number;
  try {
    fd = openSync(
      path,
      (hooks.writeFlags ?? constants.O_WRONLY | constants.O_CREAT | how) |
        NO_WAIT_FLAGS |
        refuseLinkFlag(path, options),
      options.mode ?? 0o666,
    );
  } catch (error) {
    throw regularFileError(path, openFailure(path, error));
  }
  try {
    // On Windows a directory opens for writing too.
    const stats = fstatSync(fd);
    if (stats.isFile()) return fd;
    throw regularFileError(path, noFile(stats));
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Write all of `data` where `fd` writes. */
function writeWhole(fd: number, data: string | Uint8Array): void {
  // Not `writeFileSync(fd)`: past 2 MiB the runtime sets the room aside first on Linux, and
  // what is appended then lands behind a gap.
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  let done = 0;
  while (done < bytes.length) done += writeSync(fd, bytes, done, bytes.length - done);
}

/**
 * Add `data` at the end of the regular file at `path` ({@link openRegularForAppend}): a drop-in
 * for `appendFileSync` that never waits.
 */
export function appendRegularFile(
  path: string,
  data: string | Uint8Array,
  options: WriteRegularOptions = {},
): void {
  const fd = openRegularForAppend(path, options);
  try {
    writeWhole(fd, data);
  } finally {
    closeSync(fd);
  }
}

/**
 * Write `data` in place of what the regular file at `path` holds, with that file's own mode, or
 * in a new one: a drop-in for `writeFileSync` that never waits. What is there is emptied only
 * once it is known to be a regular file.
 */
export function writeRegularFile(
  path: string,
  data: string | Uint8Array,
  options: WriteRegularOptions = {},
): void {
  const fd = openForWriting(path, 0, options);
  try {
    ftruncateSync(fd, 0);
    writeWhole(fd, data);
  } finally {
    closeSync(fd);
  }
}

/**
 * Put `data` at `path` in one step: it goes into a new file beside it, which only this call can
 * have made and whose name nobody knows before, and that takes the place of whatever is there. A
 * reader sees the one or the other, never a part. Never waits.
 */
export function replaceFile(path: string, data: string | Uint8Array, mode = 0o600): void {
  const made = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  hooks.beforeOpen?.(made);
  const fd = openSync(made, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  try {
    try {
      writeWhole(fd, data);
    } finally {
      closeSync(fd);
    }
    renameSync(made, path);
  } catch (error) {
    rmSync(made, { force: true });
    throw error;
  }
}
