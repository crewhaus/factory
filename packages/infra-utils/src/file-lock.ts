/**
 * Advisory single-writer `.lock` files for update-in-place stores
 * (v0.3.0 design §7.6). ONE implementation of the policy that
 * continuity-store (PR 7) and wiki-store (PR 9) each shipped as a
 * duplicated module while landing on parallel branches — unified here by
 * the composition-root PR (PR 10). The policy is defined, not asserted:
 *
 *   1. try to create the lock file with O_EXCL (`flag: "wx"`) — atomic on
 *      POSIX, so exactly one process wins;
 *   2. on contention, wait up to `waitMs` (default 2 s), polling every
 *      `pollMs`;
 *   3. a lock whose file mtime is older than `staleMs` (default 30 s) is
 *      presumed abandoned (its holder crashed without `release()`): it is
 *      STOLEN — unlinked and re-raced — and a warning naming the dead holder
 *      is recorded via `onWarn`;
 *   4. past the deadline the acquire FAILS with an error naming the holder
 *      pid, so "who has it" is never a mystery;
 *   5. a symlink, FIFO or other non-regular entry at the lock path is not a
 *      lock this policy made: the acquire fails at once, naming the path and
 *      what is there, and never follows, blocks on or removes it (0.7.1);
 *   6. on Windows a file that is being deleted keeps its name until the last
 *      handle on it closes, and until then the system refuses that name with
 *      EPERM, EACCES or EBUSY. A create refused that way waits like any other
 *      waiter, and a refused unlink is tried again, each for at most
 *      {@link DELETE_PENDING_MAX_MS}. A folder one may not write to answers the
 *      same codes, so once they have come for that long with no lock file to be
 *      seen, the system's own error is thrown.
 *
 * The lock is advisory: it serializes cooperating writers (two sessions, a
 * crew of roles, a janitor/dream tick) but does not stop a hostile process.
 * Writers additionally keep every write tmp+rename atomic so a reader never
 * observes a torn file even without the lock.
 *
 * Stores keep their own error identity and message prefix via `label` +
 * `createError` — `ContinuityLockError` / `WikiLockError` and their exact
 * message shapes are pinned by each store's existing lock tests, so this
 * module changes zero observable behavior. infra-utils stays dependency-free:
 * the default error is a plain `Error`; callers wrap.
 */
import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, mkdir, open, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type FileLockPolicy = {
  /** How long to wait for a contended lock before failing. Default 2000. */
  readonly waitMs: number;
  /** A lock older than this (file mtime) is presumed abandoned and stolen.
   *  Default 30_000. */
  readonly staleMs: number;
  /** Poll interval while waiting. Default 50. */
  readonly pollMs: number;
};

export const DEFAULT_FILE_LOCK_POLICY: FileLockPolicy = {
  waitMs: 2_000,
  staleMs: 30_000,
  pollMs: 50,
};

export type AcquireFileLockOptions = Partial<FileLockPolicy> & {
  /** Receives the `lock_stolen` warning line. Default: `console.error`. */
  readonly onWarn?: (message: string) => void;
  /** Message prefix naming the owning store (e.g. "continuity-store").
   *  Default "file-lock". */
  readonly label?: string;
  /** Wrap the deadline-failure message in the caller's error type so
   *  `instanceof` checks in each store keep working. Default: `Error`. */
  readonly createError?: (message: string) => Error;
};

export type FileLockHandle = {
  readonly path: string;
  /** True when this acquisition stole a stale lock from a dead holder. */
  readonly stolen: boolean;
  release(): Promise<void>;
};

type LockFilePayload = { pid?: number; acquiredAt?: string };

/** How long Windows' "still being deleted" answers are waited out. */
export const DELETE_PENDING_MAX_MS = 2_000;

/**
 * The platform, the file calls and the pause the policy uses, in one place a
 * test can replace. Internal: the package's index does not export it.
 */
export const lockCalls = {
  platform: process.platform as NodeJS.Platform,
  writeFile: (path: string, text: string): Promise<void> =>
    writeFile(path, text, { flag: "wx", mode: 0o600 }),
  lstat: (path: string): Promise<Stats> => lstat(path),
  unlink: (path: string): Promise<void> => unlink(path),
  open: (path: string, flags: number): Promise<FileHandle> => open(path, flags),
  sleep: (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
};

/**
 * Whether `err` is Windows refusing a name whose file is still being deleted, or
 * is held open for a moment. The file is then still there: such an answer never
 * reads as "gone". Always false on another platform.
 */
export function isDeletePending(
  err: unknown,
  platform: NodeJS.Platform = lockCalls.platform,
): boolean {
  if (platform !== "win32") return false;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/**
 * Run `call`, and on Windows run it again every `pollMs` while it is refused
 * because a file is still being deleted, for at most
 * {@link DELETE_PENDING_MAX_MS}; then its last error is thrown. The first run
 * happens before this function returns. Anywhere else, and for any other error,
 * `call` runs once. For the locks other packages make by hand. A `call` that
 * removes a file checks, from its second run on, that the file is still the one
 * it meant: another process may have put its own there meanwhile. A refusal of
 * that check is thrown on (see {@link isDeletePending}), so it is waited out too.
 */
export async function waitOutDelete<T>(
  call: () => T | Promise<T>,
  pollMs: number = DEFAULT_FILE_LOCK_POLICY.pollMs,
): Promise<T> {
  let since: number | undefined;
  for (;;) {
    try {
      return await call();
    } catch (err) {
      if (!isDeletePending(err)) throw err;
      const now = Date.now();
      since ??= now;
      if (now - since >= DELETE_PENDING_MAX_MS) throw err;
    }
    await lockCalls.sleep(pollMs);
  }
}

/**
 * Unlink the lock file. False only when Windows refused for as long as a refusal
 * is waited out; any other error is ignored, as "gone already". Before a further
 * try `isMeant` looks at what is there now, and another waiter's lock is left
 * alone. It throws when it cannot look: no file is done, and a refusal means the
 * file is still there, so it is waited out like the unlink's own.
 */
async function removeLock(
  lockPath: string,
  pollMs: number,
  isMeant: () => Promise<boolean>,
): Promise<boolean> {
  let refused = false;
  try {
    await waitOutDelete(async () => {
      if (refused && !(await isMeant())) return;
      refused = true;
      await lockCalls.unlink(lockPath);
    }, pollMs);
    return true;
  } catch (err) {
    return !isDeletePending(err);
  }
}

/** A holder payload is one short JSON line; nothing past this is read. */
const HOLDER_MAX_BYTES = 4096;

/**
 * The holder a lock file names, read without following a link at the leaf,
 * without blocking on a FIFO, and never past {@link HOLDER_MAX_BYTES}. The
 * lock sits in a store directory any agent with a write tool can reach, and
 * `readFile` used to follow a link planted there (a `/dev/zero` target reads
 * for ever) and to block on a planted FIFO. Anything but a regular file
 * reads as an unknown holder.
 */
async function readHolder(lockPath: string): Promise<LockFilePayload> {
  try {
    return await readPayload(lockPath);
  } catch {
    // Unreadable: the pid is simply unknown.
    return {};
  }
}

/** {@link readHolder}, but a file that cannot be opened or read throws the system's error. */
async function readPayload(lockPath: string): Promise<LockFilePayload> {
  const handle = await lockCalls.open(
    lockPath,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  let text: string;
  try {
    if (!(await handle.stat()).isFile()) return {};
    const buf = Buffer.alloc(HOLDER_MAX_BYTES);
    const { bytesRead } = await handle.read(buf, 0, HOLDER_MAX_BYTES, 0);
    text = buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === "object" && parsed !== null) return parsed as LockFilePayload;
  } catch {
    // Torn or oversized: it names nobody.
  }
  return {};
}

/** What a non-regular entry at the lock path is, for the refusal. */
function describeKind(st: Stats): string {
  if (st.isSymbolicLink()) return "a symbolic link";
  if (st.isFIFO()) return "a FIFO";
  if (st.isDirectory()) return "a directory";
  if (st.isSocket()) return "a socket";
  if (st.isCharacterDevice() || st.isBlockDevice()) return "a device";
  return "not a regular file";
}

/**
 * Acquire the advisory lock at `lockPath` under the §7.6 policy. Resolves to
 * a handle whose `release()` unlinks the file; rejects with the caller's
 * error type (naming the holder pid) when the lock stays held past `waitMs`
 * without going stale.
 */
export async function acquireFileLock(
  lockPath: string,
  opts: AcquireFileLockOptions = {},
): Promise<FileLockHandle> {
  const waitMs = opts.waitMs ?? DEFAULT_FILE_LOCK_POLICY.waitMs;
  const staleMs = opts.staleMs ?? DEFAULT_FILE_LOCK_POLICY.staleMs;
  const pollMs = opts.pollMs ?? DEFAULT_FILE_LOCK_POLICY.pollMs;
  const onWarn = opts.onWarn ?? ((message: string) => console.error(message));
  const label = opts.label ?? "file-lock";
  const createError = opts.createError ?? ((message: string) => new Error(message));

  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + waitMs;
  let stolen = false;
  /** Since when the create has been refused with no lock file to be seen. */
  let refusedSince: number | undefined;

  for (;;) {
    let refusal: unknown;
    const payload: LockFilePayload = {
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
    };
    try {
      await lockCalls.writeFile(lockPath, `${JSON.stringify(payload)}\n`);
      return {
        path: lockPath,
        stolen,
        async release(): Promise<void> {
          await removeLock(lockPath, pollMs, async () => {
            // By what this holder wrote. A lock is stolen only once it is older
            // than `staleMs`, so the one that follows it has a later time.
            const now = await readPayload(lockPath);
            return now.pid === payload.pid && now.acquiredAt === payload.acquiredAt;
          });
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") refusedSince = undefined;
      else if (isDeletePending(err)) refusal = err;
      else throw err;
    }

    // Contended. Stale-steal check first so an abandoned lock never forces
    // the deadline failure. lstat, never stat: the entry itself is judged.
    let entry: Stats | undefined;
    try {
      entry = await lockCalls.lstat(lockPath);
    } catch (err) {
      // The holder released between our create attempt and the stat — retry
      // the create immediately. A refusal, of the create or of this look, is a
      // file still being deleted: that is waited for below.
      if (refusal === undefined && !isDeletePending(err)) continue;
    }
    if (entry === undefined) {
      if (refusal !== undefined) {
        const now = Date.now();
        refusedSince ??= now;
        if (now - refusedSince >= DELETE_PENDING_MAX_MS || now >= deadline) throw refusal;
        await lockCalls.sleep(pollMs);
        continue;
      }
    } else {
      refusedSince = undefined;
      // A lock is a regular file this policy created with O_EXCL. A link, FIFO
      // or other special file at its name was put there by something else:
      // waiting on it, stealing it or reading its holder would follow it or
      // block on it, so it is refused, naming the path and what it is.
      if (!entry.isFile()) {
        throw createError(
          `${label}: ${lockPath} is ${describeKind(entry)}, not a lock file — refusing to wait on it, remove it or read it. If nothing should be there, delete it and retry.`,
        );
      }
      const mtimeMs = entry.mtimeMs;
      const ageMs = Date.now() - mtimeMs;
      if (ageMs > staleMs) {
        const holder = await readHolder(lockPath);
        onWarn(
          `${label}: lock_stolen — ${lockPath} was held by pid ${holder.pid ?? "unknown"} ` +
            `for ${Math.round(ageMs / 1000)}s (> ${Math.round(staleMs / 1000)}s stale threshold); stealing.`,
        );
        const judged = entry;
        const removed = await removeLock(lockPath, pollMs, async () => {
          const now = await lockCalls.lstat(lockPath);
          return now.ino === judged.ino && now.mtimeMs === judged.mtimeMs;
        });
        if (removed) {
          stolen = true;
          continue; // re-race the create — another waiter may legitimately win.
        }
      }
    }
    if (Date.now() >= deadline) {
      const holder = await readHolder(lockPath);
      throw createError(
        `${label}: ${lockPath} is held by pid ${holder.pid ?? "unknown"}${holder.acquiredAt !== undefined ? ` since ${holder.acquiredAt}` : ""} — waited ${waitMs}ms. If that process is gone, delete the lock file and retry.`,
      );
    }
    await lockCalls.sleep(pollMs);
  }
}

/** Run `fn` while holding the lock at `lockPath`; always releases. */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  opts: AcquireFileLockOptions = {},
): Promise<T> {
  const handle = await acquireFileLock(lockPath, opts);
  try {
    return await fn();
  } finally {
    await handle.release();
  }
}
