import {
  constants,
  type Stats,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { type FileHandle, lstat, open, stat } from "node:fs/promises";
import { byteBudget } from "./limits";
import { decodeHead } from "./utf8";

/**
 * Reading at most N bytes of a file, and only if it is a regular file.
 *
 * Two defects this closes:
 *   - `maxBytes` applied after reading the whole file (a 300 MiB log read
 *     with maxBytes 1000 cost 1.5 GiB);
 *   - a path that names a FIFO, a device or a socket. Opening a FIFO for
 *     reading blocks until a writer appears — forever, and on the event loop
 *     when the open is synchronous; `/dev/zero` never ends; `/dev/tty` waits
 *     for a keypress.
 *
 * The type is checked BEFORE the file is opened (opening some devices has
 * side effects, and opening a FIFO unblocks whoever is waiting to write it),
 * then checked again on the open descriptor, which is what is actually read:
 * a path swapped for a FIFO between the two is caught there. The open itself
 * uses `O_NONBLOCK`, so even that swap cannot block the open.
 */

export type FileKind =
  | "file"
  | "directory"
  | "symlink"
  | "fifo"
  | "socket"
  | "character-device"
  | "block-device"
  | "unknown";

export type FileOpenOptions = {
  /**
   * Follow a symlink at the final path component (default true). When
   * false, a symlink is refused with `symlink-refused`, and the open uses
   * `O_NOFOLLOW` so a link swapped in afterwards is refused too.
   */
  readonly followSymlinks?: boolean;
};

export type FileReadOptions = FileOpenOptions & {
  /**
   * Most bytes read: a finite number >= 0. The file is never read past this
   * (plus one byte, to tell if there is more). NaN, a negative number or a
   * missing value throws a `RangeError` rather than reading nothing.
   */
  readonly maxBytes: number;
  /** Byte offset to start reading at. Default 0. */
  readonly position?: number;
};

export type FileReadResult =
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      /** `bytes` as UTF-8; an incomplete final character is dropped when truncated. */
      readonly text: string;
      /** The file has more than `maxBytes` bytes after `position`. */
      readonly truncated: boolean;
      /** The size the open descriptor reported. Zero for some virtual files that still have content. */
      readonly size: number;
    }
  | FileFailure;

export type FileFailure = {
  readonly ok: false;
  readonly code:
    | "not-found"
    | "not-regular-file"
    | "symlink-refused"
    | "changed-while-opening"
    | "permission-denied"
    | "read-error";
  readonly reason: string;
  /** For `not-regular-file`: what the path turned out to be. */
  readonly kind?: FileKind;
};

/**
 * A regular file, open for reading, checked before and after the open.
 * The caller owns `fd` and must close it (`closeSync`).
 */
export type OpenedFile = {
  readonly ok: true;
  readonly fd: number;
  /** `fstat` of the open descriptor. */
  readonly stats: Stats;
};

export function fileKind(st: Stats): FileKind {
  if (st.isFile()) return "file";
  if (st.isDirectory()) return "directory";
  if (st.isSymbolicLink()) return "symlink";
  if (st.isFIFO()) return "fifo";
  if (st.isSocket()) return "socket";
  if (st.isCharacterDevice()) return "character-device";
  if (st.isBlockDevice()) return "block-device";
  return "unknown";
}

const O_NONBLOCK = (constants as Record<string, number | undefined>)["O_NONBLOCK"] ?? 0;
const O_NOFOLLOW = (constants as Record<string, number | undefined>)["O_NOFOLLOW"] ?? 0;
// A terminal swapped in before the open never becomes this process's controlling one.
const O_NOCTTY = (constants as Record<string, number | undefined>)["O_NOCTTY"] ?? 0;

type Failure = FileFailure;

function errorResult(path: string, err: unknown): Failure {
  const code = (err as { code?: string }).code;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return { ok: false, code: "not-found", reason: `${path} does not exist` };
  }
  if (code === "EACCES" || code === "EPERM") {
    return { ok: false, code: "permission-denied", reason: `${path} cannot be read: ${code}` };
  }
  if (code === "ELOOP" || code === "EMLINK") {
    return {
      ok: false,
      code: "symlink-refused",
      reason: `${path} is a symbolic link, and links are not followed here`,
    };
  }
  return {
    ok: false,
    code: "read-error",
    reason: `${path} could not be read: ${err instanceof Error ? err.message : String(err)}`,
  };
}

function notRegular(path: string, kind: FileKind, when: "before" | "after"): Failure {
  return {
    ok: false,
    code: "not-regular-file",
    kind,
    reason:
      when === "before"
        ? `${path} is a ${kind}, not a regular file; it was not opened`
        : `${path} became a ${kind} while it was being opened; it was not read`,
  };
}

/** The pre-open check. Exported for the regression test of the post-open one. */
export function checkBeforeOpen(
  path: string,
  st: Stats,
  followSymlinks: boolean,
): Failure | undefined {
  const kind = fileKind(st);
  if (kind === "symlink" && !followSymlinks) {
    return {
      ok: false,
      code: "symlink-refused",
      reason: `${path} is a symbolic link, and links are not followed here`,
    };
  }
  return kind === "file" ? undefined : notRegular(path, kind, "before");
}

function checkAfterOpen(path: string, pre: Stats, post: Stats): Failure | undefined {
  const kind = fileKind(post);
  if (kind !== "file") return notRegular(path, kind, "after");
  if (pre.dev !== post.dev || pre.ino !== post.ino) {
    return {
      ok: false,
      code: "changed-while-opening",
      reason: `${path} was replaced between being checked and being opened; it was not read`,
    };
  }
  return undefined;
}

function openFlags(followSymlinks: boolean): number {
  return constants.O_RDONLY | O_NONBLOCK | O_NOCTTY | (followSymlinks ? 0 : O_NOFOLLOW);
}

/** Unused capacity a result may keep rather than copy its bytes out. */
const KEEP_SLACK = 64 * 1024;

function finish(
  buffer: Uint8Array,
  filled: number,
  maxBytes: number,
  size: number,
): FileReadResult {
  const truncated = filled > maxBytes;
  const kept = Math.min(filled, maxBytes);
  // A view when the buffer is (nearly) all used, which it is whenever the
  // size was known: copying it doubled the peak for every read.
  const bytes =
    buffer.length - kept <= Math.max(KEEP_SLACK, kept >>> 3)
      ? buffer.subarray(0, kept)
      : buffer.slice(0, kept);
  let text: string | undefined;
  return {
    ok: true,
    bytes,
    // Decoded on first use. A caller that needs only the bytes (a size, a
    // hash, a PDF, a BOM-keeping decode of its own) never pays for a string
    // of the whole file: BundleSizeCheck's measure grew 3.5x the file and
    // ran 25-40x slower on a large binary when this was eager (bounds
    // review).
    get text(): string {
      text ??= decodeHead(bytes, !truncated);
      return text;
    },
    truncated,
    size,
  };
}

/** Initial buffer: what the size claims, but never more than the cap allows. */
function initialCapacity(size: number, limit: number): number {
  return Math.max(1, Math.min(limit, size > 0 ? size + 1 : 64 * 1024));
}

type Budget = { readonly maxBytes: number; readonly position: number };

function budgetOf(options: FileReadOptions): Budget {
  const maxBytes = byteBudget("maxBytes", options.maxBytes);
  const position = options.position === undefined ? 0 : byteBudget("position", options.position);
  return { maxBytes, position };
}

/** Read up to `maxBytes` (plus one, to tell if there is more) from `position`. */
async function readHandle(
  handle: FileHandle,
  size: number,
  budget: Budget,
): Promise<FileReadResult> {
  const limit = budget.maxBytes + 1;
  let buffer = new Uint8Array(initialCapacity(Math.max(0, size - budget.position), limit));
  let filled = 0;
  while (filled < limit) {
    if (filled === buffer.length) {
      const grown = new Uint8Array(Math.min(limit, buffer.length * 2));
      grown.set(buffer);
      buffer = grown;
    }
    const { bytesRead } = await handle.read(
      buffer,
      filled,
      buffer.length - filled,
      budget.position + filled,
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return finish(buffer, filled, budget.maxBytes, size);
}

function readFdSync(fd: number, size: number, budget: Budget): FileReadResult {
  const limit = budget.maxBytes + 1;
  let buffer = new Uint8Array(initialCapacity(Math.max(0, size - budget.position), limit));
  let filled = 0;
  while (filled < limit) {
    if (filled === buffer.length) {
      const grown = new Uint8Array(Math.min(limit, buffer.length * 2));
      grown.set(buffer);
      buffer = grown;
    }
    const read = readSync(fd, buffer, filled, buffer.length - filled, budget.position + filled);
    if (read === 0) break;
    filled += read;
  }
  return finish(buffer, filled, budget.maxBytes, size);
}

/**
 * Open an already-checked path and read it. Split out so the post-open
 * check can be tested on its own with a stale pre-open `Stats`.
 */
export async function openCheckedAndRead(
  path: string,
  pre: Stats,
  options: FileReadOptions,
): Promise<FileReadResult> {
  const budget = budgetOf(options);
  const opened = await openCheckedAsync(path, pre, options.followSymlinks ?? true);
  if (!opened.ok) return opened;
  try {
    return await readHandle(opened.handle, opened.stats.size, budget);
  } catch (err) {
    return errorResult(path, err);
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

async function openCheckedAsync(
  path: string,
  pre: Stats,
  followSymlinks: boolean,
): Promise<{ ok: true; handle: FileHandle; stats: Stats } | Failure> {
  let handle: FileHandle;
  try {
    handle = await open(path, openFlags(followSymlinks));
  } catch (err) {
    return errorResult(path, err);
  }
  try {
    const post = await handle.stat();
    const changed = checkAfterOpen(path, pre, post);
    if (changed === undefined) return { ok: true, handle, stats: post };
    await handle.close().catch(() => undefined);
    return changed;
  } catch (err) {
    await handle.close().catch(() => undefined);
    return errorResult(path, err);
  }
}

/**
 * Open `path` for reading only if it is a regular file: the same checks
 * {@link readFileBounded} makes (the kind checked before the open, the open
 * non-blocking, the descriptor checked to be that same regular file), for a
 * caller that streams from the descriptor itself — reads lines up to N,
 * tails, splits. The caller owns `fd` and must close it.
 */
export function openRegularFile(
  path: string,
  options: FileOpenOptions = {},
): OpenedFile | FileFailure {
  const followSymlinks = options.followSymlinks ?? true;
  let pre: Stats;
  try {
    pre = followSymlinks ? statSync(path) : lstatSync(path);
  } catch (err) {
    return errorResult(path, err);
  }
  const refused = checkBeforeOpen(path, pre, followSymlinks);
  if (refused !== undefined) return refused;
  let fd: number;
  try {
    fd = openSync(path, openFlags(followSymlinks));
  } catch (err) {
    return errorResult(path, err);
  }
  try {
    const post = fstatSync(fd);
    const changed = checkAfterOpen(path, pre, post);
    if (changed === undefined) return { ok: true, fd, stats: post };
    closeSync(fd);
    return changed;
  } catch (err) {
    closeSync(fd);
    return errorResult(path, err);
  }
}

/** {@link openRegularFile}, returning a `FileHandle` the caller must close. */
export async function openRegularFileAsync(
  path: string,
  options: FileOpenOptions = {},
): Promise<
  { readonly ok: true; readonly handle: FileHandle; readonly stats: Stats } | FileFailure
> {
  const followSymlinks = options.followSymlinks ?? true;
  let pre: Stats;
  try {
    pre = followSymlinks ? await stat(path) : await lstat(path);
  } catch (err) {
    return errorResult(path, err);
  }
  const refused = checkBeforeOpen(path, pre, followSymlinks);
  if (refused !== undefined) return refused;
  return openCheckedAsync(path, pre, followSymlinks);
}

/** Read at most `maxBytes` of an already-open regular file, from `position`. */
export function readOpenedFileSync(
  opened: OpenedFile,
  options: { readonly maxBytes: number; readonly position?: number },
): FileReadResult {
  const budget = budgetOf(options);
  try {
    return readFdSync(opened.fd, opened.stats.size, budget);
  } catch (err) {
    return errorResult("the file", err);
  }
}

/** {@link readOpenedFileSync} for a `FileHandle` from {@link openRegularFileAsync}. */
export async function readOpenedFile(
  handle: FileHandle,
  stats: Stats,
  options: { readonly maxBytes: number; readonly position?: number },
): Promise<FileReadResult> {
  const budget = budgetOf(options);
  try {
    return await readHandle(handle, stats.size, budget);
  } catch (err) {
    return errorResult("the file", err);
  }
}

export async function readFileBounded(
  path: string,
  options: FileReadOptions,
): Promise<FileReadResult> {
  const budget = budgetOf(options);
  const opened = await openRegularFileAsync(path, options);
  if (!opened.ok) return opened;
  try {
    return await readHandle(opened.handle, opened.stats.size, budget);
  } catch (err) {
    return errorResult(path, err);
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

/** {@link readFileBounded}, synchronously, for code paths that cannot await. */
export function readFileBoundedSync(path: string, options: FileReadOptions): FileReadResult {
  const budget = budgetOf(options);
  const opened = openRegularFile(path, options);
  if (!opened.ok) return opened;
  try {
    return readFdSync(opened.fd, opened.stats.size, budget);
  } catch (err) {
    return errorResult(path, err);
  } finally {
    closeSync(opened.fd);
  }
}
