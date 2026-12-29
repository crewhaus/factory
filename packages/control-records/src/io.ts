/**
 * The one place this package opens and reads a record file, so a test can count
 * the work. The count is taken here, one step before tool-safety's own open hooks
 * (`_setOpenHooksForTest` in `./fs`), which a test uses to change a directory between
 * the check and the open.
 */
import { type BigIntStats, type Stats, fstatSync, lstatSync, readSync } from "node:fs";
import { type AcquireFileLockOptions, withFileLock } from "@crewhaus/infra-utils";
import {
  type AppendResult,
  type ContainedFd,
  type ContainedRead,
  type ReadLimit,
  type SafeFsCode,
  type SafeFsFailure,
  appendContained,
  openForReadFd,
  openForReadSync,
  quotePath,
} from "@crewhaus/tool-safety/fs";

/** What a test can watch: every open by the path it named, every read by where and how much. */
export type IoTap = {
  readonly open?: (given: string) => void;
  readonly read?: (position: number, length: number) => void;
};

let tap: IoTap = {};

/**
 * Test seam: count opens and reads. Pass `undefined` to restore.
 *
 * First consumer: this package's tests, then Home's read-model tests, which count the
 * segments a read opens.
 */
export function _setIoTapForTest(next: IoTap | undefined): void {
  tap = next ?? {};
}

/**
 * Open a record to read through its descriptor: contained to `root`, without waiting, a
 * regular file only. `maxBytes` says how the caller takes it: a number for a record it reads
 * whole (a larger one is refused as `too-large`), `"in-parts"` for one it reads a bounded part
 * of at a time. The caller must `closeSync(fd)`.
 *
 * First consumers: this package's segment readers, then harness-supervisor's run records
 * (`runs.jsonl`, `settings.json`).
 */
export function openRecordFd(
  root: string,
  given: string,
  maxBytes: ReadLimit,
  followLeafSymlink = false,
): ContainedFd {
  tap.open?.(given);
  return openForReadFd(root, given, { maxBytes, followLeafSymlink });
}

/**
 * Read at most `maxBytes` of a small whole-file record. A link at the leaf is refused.
 *
 * First consumers: this package's small records, then harness-supervisor's `daemon.json`
 * and `supervision.json`.
 */
export function readRecordFile(root: string, given: string, maxBytes: number): ContainedRead {
  tap.open?.(given);
  return openForReadSync(root, given, { maxBytes, followLeafSymlink: false });
}

/**
 * Append `text` to a record contained to `root`: a link at the name, or one on the way
 * there that leads out of the root, is refused, and so is a file with another name (a
 * hard link). A file this creates is `mode` (default `0600`). Its parent must exist.
 *
 * First consumer: harness-supervisor's per-execution run index (`<exec>.runs.jsonl`).
 */
export function appendRecord(
  root: string,
  given: string,
  text: string,
  mode = 0o600,
): AppendResult {
  return appendContained(root, given, text, { mode, hardLinks: "refuse" });
}

/**
 * Read `length` bytes at `position`, fewer only at the end of the file.
 *
 * First consumers: this package's segment readers, then harness-supervisor's run records.
 */
export function readAt(fd: number, into: Uint8Array, length: number, position: number): number {
  tap.read?.(position, length);
  let done = 0;
  while (done < length) {
    const got = readSync(fd, into, done, length - done, position + done);
    if (got === 0) break;
    done += got;
  }
  return done;
}

/**
 * Which file this is and as of when: its device, inode, size and both its times, so another
 * file at the name, more of it, or a change that kept its size and time each say another.
 */
function identityOf(stats: BigIntStats): string {
  const { dev, ino, size, mtimeNs, ctimeNs } = stats;
  return [dev, ino, size, mtimeNs, ctimeNs].join(":");
}

/** {@link identityOf} an open file. */
export function descriptorIdentity(fd: number): string {
  return identityOf(fstatSync(fd, { bigint: true }));
}

/**
 * {@link identityOf} the regular file at `path`, by one `lstat`; `undefined` for a link or
 * anything else there, for nothing, and when it can't be looked at. Opens nothing.
 *
 * First consumers: this package's readers that keep what a file said, and ask here whether it
 * is still that file.
 */
export function fileIdentity(path: string): string | undefined {
  try {
    const stats = lstatSync(path, { bigint: true });
    return stats.isFile() ? identityOf(stats) : undefined;
  } catch {
    return undefined;
  }
}

/** A refusal in tool-safety's own shape, for the reasons only this package can give. */
export function refusal(code: SafeFsCode, path: string, reason: string): SafeFsFailure {
  return { ok: false, code, path, reason };
}

/**
 * A thrown `node:fs` error as a refusal, by its code alone: Node's message quotes
 * the path the syscall used, and a refusal names only the caller's path.
 */
export function ioFailure(path: string, err: unknown, doing: string): SafeFsFailure {
  const code = (err as { code?: unknown }).code;
  const suffix = typeof code === "string" ? `: ${code}` : "";
  return refusal(
    code === "EACCES" || code === "EPERM" ? "permission-denied" : "io-error",
    path,
    `${quotePath(path)} could not be ${doing}${suffix}`,
  );
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/** The bytes as text, or `undefined` when they are not UTF-8. */
export function decodeStrict(bytes: Uint8Array): string | undefined {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    return undefined;
  }
}

/** The value as a plain JSON object, or `undefined`. An array or `null` is not one. */
export function asObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** The text parsed to a JSON object, or `undefined`. */
export function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    return asObject(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** A caller's cap: a programming error when it is not a number of things. */
export function requireCap(name: string, value: number): void {
  if (typeof value !== "number" || Number.isNaN(value) || value < 0) {
    throw new RangeError(`control-records: ${name} must be a number >= 0, got ${String(value)}`);
  }
}

const LOCK_LABEL = "control-records";

/**
 * A lock another process held for as long as this one waits. Its message names the lock and
 * the holder, so it is for a log; an answer is worded by the error's type.
 */
export class RecordsBusyError extends Error {
  override readonly name = "RecordsBusyError";
}

function describeEntry(entry: Stats): string {
  if (entry.isSymbolicLink()) return "a symbolic link";
  if (entry.isFIFO()) return "a FIFO";
  if (entry.isDirectory()) return "a directory";
  if (entry.isSocket()) return "a socket";
  if (entry.isCharacterDevice() || entry.isBlockDevice()) return "a device";
  return "not a regular file";
}

/**
 * `withFileLock` at `lockPath`, the physical path inside a directory the caller made
 * contained. Anything but a regular file at the lock's name is refused BEFORE the lock
 * is created, with file-lock's own wording: file-lock judges the name only after its
 * exclusive create fails, and on Windows that create follows a dangling link and makes
 * the file the link points at, outside the root.
 *
 * First consumers: this package's own ledgers; outside it, control-service's delegation
 * audit sink, whose writers (Home, the command line) take turns on one chain.
 */
export async function withControlLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: AcquireFileLockOptions = {},
): Promise<T> {
  let entry: Stats | undefined;
  try {
    entry = lstatSync(lockPath);
  } catch {
    // Nothing there (or nothing judgeable): file-lock's exclusive create decides.
  }
  if (entry !== undefined && !entry.isFile()) {
    const label = options.label ?? LOCK_LABEL;
    throw new Error(
      `${label}: ${lockPath} is ${describeEntry(entry)}, not a lock file — refusing to wait on it, remove it or read it. If nothing should be there, delete it and retry.`,
    );
  }
  return withFileLock(lockPath, fn, {
    label: LOCK_LABEL,
    createError: (message) => new RecordsBusyError(message),
    ...options,
  });
}
