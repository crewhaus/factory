import { type Stats, closeSync, lstatSync } from "node:fs";
import * as path from "node:path";
import {
  type FileFailure,
  type FileReadResult,
  openRegularFile,
  openRegularFileAsync,
  readOpenedFile,
  readOpenedFileSync,
} from "../streams/file";
import {
  type DirChain,
  type DirIdentity,
  descriptorPathSupported,
  openedInside,
  recordChain,
} from "./descriptor";
import { type SafeFsFailure, fail, isSymlink, notRegular, quote, requireLimit } from "./failure";
import { type Contained, type Root, prepareRoot, resolveIn } from "./resolve";

/**
 * Reading a caller-named file inside a root: the leaf contained, not just
 * the directory it was joined onto.
 *
 * The recurring defect: a tool contains `dir` and then reads
 * `join(dir.real, "package.json")`. A planted `package.json -> ~/.aws/credentials`
 * is followed, and the parse error or the parsed fields carry the outside
 * file into the transcript (security-9#2, security-7#1, security-7#12,
 * security-5#2, flag-truth-3#6). Here the WHOLE path is resolved physically,
 * links included, and must land inside the root; then the file is opened
 * with `O_NOFOLLOW` and `O_NONBLOCK`, so a FIFO or device is refused before
 * it is opened and a link swapped in at the leaf is refused on the
 * descriptor.
 *
 * A DIRECTORY on the path swapped for a link after the resolution is the
 * one thing the open cannot see, since Node has no `openat`. So the open
 * descriptor is checked afterwards: where the kernel says it is (see
 * `descriptor.ts`) must be inside the root, or nothing is read. The root is
 * a path too: `root` in the answer says which directory it led to, for a
 * caller that means one directory and not whatever has its name.
 */

export type OpenedNames = {
  /**
   * Follow a symlink at the final component when it stays inside the root
   * (default true: an in-workspace `README.md -> docs/README.md` reads
   * normally). False refuses any link at the leaf. A link that leaves the
   * root is refused either way.
   */
  readonly followLeafSymlink?: boolean;
  /**
   * A file with more than one name (a hard link): read it (default), or
   * refuse it as `escapes-root`. The other names need not be inside the
   * root, and no path says where they are.
   */
  readonly hardLinks?: "allow" | "refuse";
};

/**
 * How a reader takes the file it opens. A number: whole, and a larger file is refused as
 * `too-large`. `"in-parts"`: a bounded part at a time (the newest lines, a log line by line),
 * where the reader itself says how far it goes. Required, so every reader names its limit.
 */
export type ReadLimit = number | "in-parts";

export type OpenForReadFdOptions = OpenedNames & {
  readonly maxBytes: ReadLimit;
};

export type OpenForReadOptions = OpenedNames & {
  /** Most bytes returned: a finite number >= 0. The file is never read past this plus one byte. */
  readonly maxBytes: number;
  /** Byte offset to start reading at. Default 0. */
  readonly position?: number;
};

export type ContainedRead =
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      /** UTF-8; an incomplete final character is dropped when truncated. */
      readonly text: string;
      readonly truncated: boolean;
      /** The size the open descriptor reported. */
      readonly size: number;
      /** Physical path that was read (inside the root). */
      readonly real: string;
      /** Slash-separated path relative to the root, as the caller named it. */
      readonly rel: string;
      /** Which directory the root was when the path was resolved. */
      readonly root: DirIdentity;
    }
  | SafeFsFailure;

/** A contained regular file, open for reading. The caller must `closeSync(fd)`. */
export type ContainedFd =
  | {
      readonly ok: true;
      readonly fd: number;
      /** `fstat` of the descriptor. */
      readonly stats: Stats;
      readonly real: string;
      readonly rel: string;
      /** Which directory the root was when the path was resolved. */
      readonly root: DirIdentity;
    }
  | SafeFsFailure;

function replaced(given: string): SafeFsFailure {
  return fail(
    "changed",
    given,
    `${quote(given)} was replaced while it was being opened; it was not read`,
  );
}

function mapFailure(given: string, r: FileFailure): SafeFsFailure {
  // The stream reader's reasons name the physical path it opened; only its
  // code and kind are carried over, under the caller's spelling.
  switch (r.code) {
    case "not-found":
      return fail("not-found", given, `${quote(given)} does not exist`);
    case "not-regular-file":
      return notRegular(given, r.kind ?? "unknown");
    case "symlink-refused":
      return isSymlink(given, "links are not followed at the leaf here, so it was not read");
    case "changed-while-opening":
      return replaced(given);
    case "permission-denied":
      return fail("permission-denied", given, `${quote(given)} cannot be read: permission denied`);
    default:
      return fail("io-error", given, `${quote(given)} could not be read`);
  }
}

function mapRead(target: Contained, root: DirIdentity, r: FileReadResult): ContainedRead {
  if (!r.ok) return mapFailure(target.given, r);
  return {
    ok: true,
    bytes: r.bytes,
    // Still decoded on first use only (see streams/file.ts).
    get text(): string {
      return r.text;
    },
    truncated: r.truncated,
    size: r.size,
    real: target.real,
    rel: target.rel,
    root,
  };
}

function swapped(given: string): SafeFsFailure {
  return fail(
    "changed",
    given,
    `a directory on the path of ${quote(given)} changed while it was being opened; it was not read`,
  );
}

type Located = {
  readonly root: Root;
  readonly at: Contained;
  /** The root first. Below it only where the open file can't be asked. Undefined: one is no directory now. */
  readonly chain: DirChain | undefined;
};

function locate(root: string, given: string, followLeaf: boolean): Located | SafeFsFailure {
  const prepared = prepareRoot(root, given);
  if ("ok" in prepared) return prepared;
  hooks.rootResolved?.(prepared.physical);
  const at = resolveIn(prepared, given, { followLeaf });
  if (!at.ok) return at;
  // The fallback check needs the directories as they were before the open.
  const chain = recordChain(
    prepared.physical,
    descriptorPathSupported(prepared.physical) ? prepared.physical : path.dirname(at.real),
  );
  return { root: prepared, at, chain };
}

type OpenHooks = {
  rootResolved?: (physical: string) => void;
  beforeOpen?: (real: string) => void;
  afterOpen?: (real: string) => void;
};
let hooks: OpenHooks = {};

/**
 * Test seam: run code between finding the root and resolving the path in it,
 * between the resolution and the open, and between the open and the check, to
 * swap a directory exactly there. Pass `{}` to restore.
 */
export function _setOpenHooksForTest(next: OpenHooks): void {
  hooks = next;
}

/**
 * Why a file is not known to have the one name it was opened by, or
 * undefined when it has: it has one name, and the name it was opened by
 * leads to the open file when the names are counted.
 */
function notOneName(given: string, real: string, opened: Stats): SafeFsFailure | undefined {
  let names = opened.nlink;
  if (names <= 1) {
    try {
      const now = lstatSync(real);
      if (now.dev !== opened.dev || now.ino !== opened.ino) return replaced(given);
      names = now.nlink;
    } catch {
      return replaced(given);
    }
  }
  if (names <= 1) return undefined;
  return fail(
    "escapes-root",
    given,
    `${quote(given)} is a hard link (the file has ${names} names), and the others need not be inside the workspace, so it was not read`,
  );
}

/** Every check made once a file is open. The root it was found from, or why it is not read. */
function checkOpened(
  { root, at, chain }: Located,
  given: string,
  fd: number,
  stats: Stats,
  hardLinks: OpenedNames["hardLinks"],
): { readonly root: DirIdentity } | SafeFsFailure {
  // Before the descriptor's path: for a file with more than one name that can
  // be any of them, and the refusal would be another one each time.
  const linked = hardLinks === "refuse" ? notOneName(given, at.real, stats) : undefined;
  if (linked !== undefined) return linked;
  const from = chain?.[0];
  return from !== undefined && openedInside(fd, stats, root.physical, at.real, chain)
    ? { root: from }
    : swapped(given);
}

function tooLarge(given: string, maxBytes: number): SafeFsFailure {
  const mib = maxBytes / (1024 * 1024);
  const most = Number.isInteger(mib) && mib > 0 ? `${mib} MiB` : `${maxBytes} bytes`;
  return fail("too-large", given, `${quote(given)} is larger than the ${most} that are read of it`);
}

/**
 * Open `given` (relative to `root`, or absolute inside it) for reading, with
 * every check {@link openForRead} makes, and hand over the descriptor: for
 * a reader that streams (`ReadLines` to line N, `TailFile`) or reads the file
 * whole; `maxBytes` says which ({@link ReadLimit}). The caller must
 * `closeSync(fd)`.
 */
export function openForReadFd(
  root: string,
  given: string,
  options: OpenForReadFdOptions,
): ContainedFd {
  const { maxBytes } = options;
  if (maxBytes !== "in-parts") requireLimit("maxBytes", maxBytes, true);
  const located = locate(root, given, options.followLeafSymlink ?? true);
  if ("ok" in located) return located;
  const { at } = located;
  hooks.beforeOpen?.(at.real);
  const opened = openRegularFile(at.real, { followSymlinks: false });
  if (!opened.ok) return mapFailure(given, opened);
  hooks.afterOpen?.(at.real);
  const { fd, stats } = opened;
  const checked = checkOpened(located, given, fd, stats, options.hardLinks);
  if ("ok" in checked) {
    closeSync(fd);
    return checked;
  }
  // Last, so a file that is not to be read at all says nothing about its size.
  if (maxBytes !== "in-parts" && stats.size > maxBytes) {
    closeSync(fd);
    return tooLarge(given, maxBytes);
  }
  return { ok: true, fd, stats, real: at.real, rel: at.rel, root: checked.root };
}

/**
 * Read at most `maxBytes` of `given` (relative to `root`, or absolute inside
 * it). Refuses a path whose physical location is outside the root, a leaf
 * that is not a regular file, (with `followLeafSymlink: false`) a leaf that
 * is a link, (with `hardLinks: "refuse"`) a file with more than one name, and
 * a file that turns out, once open, to be outside the root.
 */
export async function openForRead(
  root: string,
  given: string,
  options: OpenForReadOptions,
): Promise<ContainedRead> {
  requireLimit("maxBytes", options.maxBytes, true);
  const located = locate(root, given, options.followLeafSymlink ?? true);
  if ("ok" in located) return located;
  const { at } = located;
  hooks.beforeOpen?.(at.real);
  const opened = await openRegularFileAsync(at.real, { followSymlinks: false });
  if (!opened.ok) return mapFailure(given, opened);
  try {
    hooks.afterOpen?.(at.real);
    const { handle, stats } = opened;
    const checked = checkOpened(located, given, handle.fd, stats, options.hardLinks);
    if ("ok" in checked) return checked;
    return mapRead(
      at,
      checked.root,
      await readOpenedFile(opened.handle, opened.stats, {
        maxBytes: options.maxBytes,
        ...(options.position === undefined ? {} : { position: options.position }),
      }),
    );
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

/** {@link openForRead}, synchronously, for code paths that cannot await. */
export function openForReadSync(
  root: string,
  given: string,
  options: OpenForReadOptions,
): ContainedRead {
  requireLimit("maxBytes", options.maxBytes, true);
  const opened = openForReadFd(root, given, { ...options, maxBytes: "in-parts" });
  if (!opened.ok) return opened;
  try {
    const r = readOpenedFileSync(
      { ok: true, fd: opened.fd, stats: opened.stats },
      {
        maxBytes: options.maxBytes,
        ...(options.position === undefined ? {} : { position: options.position }),
      },
    );
    if (!r.ok) return mapFailure(given, r);
    return {
      ok: true,
      bytes: r.bytes,
      // Still decoded on first use only (see streams/file.ts).
      get text(): string {
        return r.text;
      },
      truncated: r.truncated,
      size: r.size,
      real: opened.real,
      rel: opened.rel,
      root: opened.root,
    };
  } finally {
    closeSync(opened.fd);
  }
}
