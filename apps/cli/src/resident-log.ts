/**
 * Where the installed service's output goes: `service/resident.log` in Home's directory,
 * which Home opens itself. The unit file names no log, so Home is the only one that opens
 * it, and it writes there only when the file is a regular one with a single name that
 * belongs to this user. Anything else at that name is set aside, never written to and never
 * removed, and a new log is started; `crewhaus hangar status` says so
 * ({@link residentLogReport}).
 *
 * macOS and Linux only, like the service. Side-effect free on import: the caller decides
 * when ({@link outputIsDiscarded}) and which process ({@link sendOutputTo}).
 */
import { FFIType, dlopen } from "bun:ffi";
import {
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { resolveInside } from "@crewhaus/harness-supervisor";
import { ensureDirContained } from "@crewhaus/tool-safety/fs";
import { openRegularForAppend } from "@crewhaus/tool-safety/regular-file";
import { serviceLogProblem } from "./hangar-service";

const SERVICE_DIR = "service";
const LOG_NAME = "resident.log";
/** The names {@link openResidentLog} gives what it sets aside: the UTC time and Home's pid. */
const ASIDE_RE = /^resident\.log\.aside-\d{8}T\d{9}Z-\d+$/;
/** How many set-aside files `hangar status` names. */
const ASIDE_SHOWN = 5;

export type ResidentLog =
  | { readonly ok: true; readonly fd: number; readonly movedAside?: string }
  | { readonly ok: false; readonly reason: string };

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/**
 * What stands at the log's name cannot be it. Any other failure (no descriptor left, a
 * disk error, …) says nothing about the file, so it is left where it is.
 */
class NotOurLog extends Error {}

/** The codes an open answers when what stands at the name is not a file this user may write. */
const WRONG_FILE_CODES: ReadonlySet<unknown> = new Set([
  "ELOOP",
  "EISDIR",
  "ENOTREG",
  "EACCES",
  "EPERM",
]);

/** The log's descriptor, once it is known to be a regular file with one name, owned by `uid`. */
function openChecked(path: string, uid: number | undefined): number {
  let fd: number;
  try {
    fd = openRegularForAppend(path, { followLinks: false, mode: 0o600 });
  } catch (err) {
    if (WRONG_FILE_CODES.has(codeOf(err))) {
      throw new NotOurLog(reasonOf(err));
    }
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new NotOurLog(`${path} is not a regular file`);
    if (st.nlink !== 1) throw new NotOurLog(`${path} is linked to another file`);
    if (uid !== undefined && st.uid !== uid) {
      throw new NotOurLog(`${path} belongs to another user`);
    }
    // A log that was there keeps no wider mode than one made here.
    if ((st.mode & 0o077) !== 0) fchmodSync(fd, 0o600);
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

/**
 * Open `service/resident.log` under `hangarRoot` for adding at its end, making the
 * directory (`0700`) and the file (`0600`) when they are not there, and making a file that
 * is there owner-only. Nothing is written to it here. What cannot be the log (a link, a file
 * with a second name, another user's file, a directory, …) is renamed to
 * `resident.log.aside-<UTC time>-<pid>` once and a new file is opened; the rename moves the
 * name, never what it leads to. The caller closes `fd`.
 *
 * `ok: false` is a Home without a log, never an error: a `service/` that is a link or no
 * directory, or a second attempt that failed as well.
 */
export function openResidentLog(
  hangarRoot: string,
  options: { readonly uid?: number; readonly now?: () => number } = {},
): ResidentLog {
  const uid = options.uid ?? process.getuid?.();
  try {
    mkdirSync(hangarRoot, { recursive: true, mode: 0o700 });
    const dir = ensureDirContained(hangarRoot, SERVICE_DIR, { mode: 0o700, symlinks: "refuse" });
    if (!dir.ok) return { ok: false, reason: dir.reason };
    const path = join(hangarRoot, SERVICE_DIR, LOG_NAME);
    try {
      return { ok: true, fd: openChecked(path, uid) };
    } catch (err) {
      if (!(err instanceof NotOurLog)) throw err;
    }
    const stamp = new Date((options.now ?? Date.now)()).toISOString().replace(/[-:.]/g, "");
    const movedAside = `${path}.aside-${stamp}-${process.pid}`;
    renameSync(path, movedAside);
    return { ok: true, fd: openChecked(path, uid), movedAside };
  } catch (err) {
    return { ok: false, reason: reasonOf(err) };
  }
}

/** Whether this process's output, both streams of it, goes to `/dev/null`. */
export function outputIsDiscarded(): boolean {
  if (process.platform === "win32") return false;
  try {
    const none = statSync("/dev/null");
    return [1, 2].every((fd) => {
      const st = fstatSync(fd);
      return st.isCharacterDevice() && st.rdev === none.rdev;
    });
  } catch {
    return false;
  }
}

/** The C library's names on this system, tried in order. */
function libcNames(): readonly string[] {
  if (process.platform === "darwin") return ["/usr/lib/libSystem.B.dylib"];
  if (process.platform !== "linux") return [];
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  return ["libc.so.6", `libc.musl-${arch}.so.1`, `/lib/ld-musl-${arch}.so.1`];
}

function openLibc() {
  for (const name of libcNames()) {
    try {
      return dlopen(name, { dup2: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    } catch {
      // Not this C library: try the next name.
    }
  }
  return undefined;
}

type WriteDone = (err?: Error | null) => void;

/**
 * Make `stream` write straight to descriptor `target`. A stream already in use holds on to
 * how it wrote before, so its `write` is replaced. A write that fails (a full disk) loses
 * that text and is told to the callback; it never ends Home.
 */
function writeThrough(stream: NodeJS.WriteStream, target: 1 | 2): void {
  const write = (
    chunk: string | Uint8Array,
    encodingOrDone?: BufferEncoding | WriteDone,
    done?: WriteDone,
  ): boolean => {
    const encoding = typeof encodingOrDone === "string" ? encodingOrDone : "utf8";
    const told = typeof encodingOrDone === "function" ? encodingOrDone : done;
    let failed: Error | undefined;
    try {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk;
      let at = 0;
      while (at < bytes.length) at += writeSync(target, bytes, at, bytes.length - at);
    } catch (err) {
      failed = err instanceof Error ? err : new Error(String(err));
    }
    if (told !== undefined) process.nextTick(told, failed ?? null);
    return true;
  };
  stream.write = write as typeof stream.write;
}

/**
 * Point this process's output at the open file `fd`, then close `fd`: descriptors 1 and 2,
 * which `console`, an uncaught error's report and children that inherit them write to, and
 * the `write` of `process.stdout` and `process.stderr`. macOS and Linux only. Answers
 * whether both streams go there now, and never throws: where it cannot, the output stays
 * where it was.
 */
export function sendOutputTo(fd: number): boolean {
  let moved = 0;
  try {
    const libc = openLibc();
    if (libc !== undefined) {
      try {
        for (const target of [1, 2] as const) {
          if (libc.symbols.dup2(fd, target) !== target) continue;
          writeThrough(target === 1 ? process.stdout : process.stderr, target);
          moved += 1;
        }
      } finally {
        libc.close();
      }
    }
  } catch {
    // Home runs on with its output where it was.
  }
  try {
    if (fd > 2) closeSync(fd);
  } catch {
    // Already closed.
  }
  return moved === 2;
}

/** What `crewhaus hangar status` says about the service's log. */
export type ResidentLogReport = {
  /** What Home set aside at the log's name, newest first. */
  readonly movedAside?: readonly string[];
  /** Why the Home that runs as the service may have no log. */
  readonly problem?: string;
};

/**
 * Why a log that is no wrong file may still hold nothing of the Home that runs: it is not
 * there, it is empty (Home says where it listens as it starts), or it can't be looked at.
 * Without a `service/` there is nothing to say.
 */
function missingLogProblem(dir: string): string | undefined {
  let at = dir;
  try {
    lstatSync(at);
    at = join(dir, LOG_NAME);
    return lstatSync(at).size === 0 ? `${at} is empty` : undefined;
  } catch (err) {
    const code = codeOf(err);
    if (code !== "ENOENT") return `${at} cannot be looked at (${String(code ?? reasonOf(err))})`;
    return at === dir ? undefined : `${at} is not there`;
  }
}

/**
 * What there is to say about the service's log, read from Home's directory alone: what was
 * set aside there, and, while the installed service runs (`serviceRuns`), why it may have no
 * log. `undefined` when there is nothing to say. Only names this module gives are answered,
 * and only from a `service/` inside Home's directory.
 */
export function residentLogReport(
  hangarRoot: string,
  serviceRuns: boolean,
): ResidentLogReport | undefined {
  const dir = join(hangarRoot, SERVICE_DIR);
  let names: readonly string[] = [];
  try {
    if (resolveInside(hangarRoot, [SERVICE_DIR]) !== undefined) names = readdirSync(dir);
  } catch {
    // No such directory, or one that cannot be read: nothing to name.
  }
  const movedAside = names
    .filter((name) => ASIDE_RE.test(name))
    .sort()
    .reverse()
    .map((name) => join(dir, name));
  let problem: string | undefined;
  if (serviceRuns) {
    problem = serviceLogProblem(hangarRoot) ?? missingLogProblem(dir);
  }
  if (movedAside.length === 0 && problem === undefined) return undefined;
  return {
    ...(movedAside.length > 0 ? { movedAside } : {}),
    ...(problem !== undefined ? { problem } : {}),
  };
}

/** {@link residentLogReport} as `hangar status` prints it. */
export function residentLogLines(report: ResidentLogReport | undefined): string[] {
  const movedAside = report?.movedAside ?? [];
  const more = movedAside.length - ASIDE_SHOWN;
  return [
    ...movedAside
      .slice(0, ASIDE_SHOWN)
      .map(
        (path) =>
          `log: ${SERVICE_DIR}/${LOG_NAME} was not a file only Home writes, so Home moved it to ${path} and started a new one. Look at it, then delete it.`,
      ),
    ...(more > 0 ? [`log: and ${more} more moved aside beside it`] : []),
    ...(report?.problem !== undefined
      ? [`log: Home may be running without a log: ${report.problem}.`]
      : []),
  ];
}
