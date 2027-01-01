/**
 * `@crewhaus/tool-safety/run-to-end`: run a program synchronously and read all it printed.
 *
 * On macOS, Bun 1.3.14 can lose the output of a program started synchronously
 * (`Bun.spawnSync`, and `spawnSync` or `execFileSync` of `node:child_process`) while the
 * machine is busy: the answer is exit code 0 and an empty text, never a part of it. A
 * caller then takes "" for "clean", "not a repository" or "no id". It does not happen
 * when the output goes to a file, so on macOS and Linux this sends it to files. They
 * have no name (made with mode 0600 in the temp folder or in `filesIn`, and unlinked before
 * the program starts), and are read back when it has ended. On Windows it reads pipes: an open file
 * can't be unlinked there in the same way, and no loss is known.
 *
 * Which one to use:
 * - `spawnBounded` (`./streams`) for whatever can be awaited. It kills the whole process
 *   group, and it stops when the caller's signal does.
 * - {@link runToEnd} for a caller that has to stay synchronous, and for a program that may
 *   ask the person at the terminal for something: `spawnBounded` gives its child a session
 *   of its own, and there `/dev/tty` can't be opened.
 *
 * It loads `node:*` and two small modules beside it only, so a package that needs no more
 * than this does not load the rest of `./streams`.
 */
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { byteBudget, deadlineMs } from "./limits";
import { decodeHead } from "./utf8";

export type RunToEndOptions = {
  /** The program and its arguments; never a shell. */
  readonly cmd: ReadonlyArray<string>;
  readonly cwd?: string;
  /** The program's whole environment. Left out, it is `process.env` as it is now. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** What the program reads on its standard input. Left out, there is nothing to read. */
  readonly stdin?: string | Uint8Array;
  /** The program is killed (SIGKILL) after this long. `Infinity` for no limit. */
  readonly timeoutMs: number;
  /**
   * The most bytes of each stream that are read into memory. What the program writes to
   * the disk is not bounded by this, only by the time limit.
   */
  readonly maxOutputBytes: number;
  /** The folder the files for the output are made in. Left out, it is the temp folder. */
  readonly filesIn?: string;
};

export type RunToEndResult = {
  /** Null when the program died of a signal or never started. */
  readonly exitCode: number | null;
  /** The signal that ended it, for example "SIGKILL". */
  readonly signal: string | null;
  /** It was killed at `timeoutMs`. */
  readonly timedOut: boolean;
  /** As UTF-8, a byte order mark included. When cut, an incomplete character at the end is dropped. */
  readonly stdout: string;
  readonly stderr: string;
  /**
   * The texts are not all the program printed: a stream held more than `maxOutputBytes`,
   * or could not be read back whole.
   */
  readonly truncated: boolean;
  /** Why the program never started. */
  readonly spawnError?: string;
  /**
   * The system's code for that, when the program itself is the reason: `ENOENT` for one
   * that is not installed, a script whose interpreter is gone, or a `cwd` that does not
   * exist. Absent when no file for the output could be made.
   */
  readonly spawnErrorCode?: string;
};

type Kept = { readonly text: string; readonly cut: boolean };

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function notStarted(spawnError: string, code?: unknown): RunToEndResult {
  return {
    exitCode: null,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    truncated: false,
    spawnError,
    ...(typeof code === "string" ? { spawnErrorCode: code } : {}),
  };
}

/**
 * An open file that no longer has a name. It is in `opened` as soon as it is open. One for
 * output is opened for appending: a program may open its own output again and write from
 * the start, and what comes after must not land on top of that. The cost on Linux is the
 * second of the two lines about it at {@link runToEnd}; it is far rarer.
 */
function namelessFile(opened: number[], flags: "wx+" | "ax+", folder = tmpdir()): number {
  const path = join(folder, `crewhaus-run-${randomBytes(16).toString("hex")}`);
  const fd = openSync(path, flags, 0o600);
  opened.push(fd);
  unlinkSync(path);
  return fd;
}

/** Writes at positions, so whoever is given the descriptor reads from the start. */
function writeWhole(fd: number, bytes: Uint8Array): void {
  for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at, bytes.length - at, at);
}

/** The first `maxBytes` of the file. A read that fails gives what came before it. */
function readBack(fd: number, maxBytes: number): Kept {
  try {
    const { size } = fstatSync(fd);
    const bytes = new Uint8Array(Math.min(size, maxBytes));
    let filled = 0;
    try {
      while (filled < bytes.length) {
        const got = readSync(fd, bytes, filled, bytes.length - filled, filled);
        if (got === 0) break;
        filled += got;
      }
    } catch {
      // `filled` is short, and that is the answer.
    }
    const cut = size > filled;
    return { text: decodeHead(bytes.subarray(0, filled), !cut, true), cut };
  } catch {
    return { text: "", cut: true };
  }
}

function cutTo(bytes: Uint8Array, maxBytes: number): Kept {
  const cut = bytes.length > maxBytes;
  return { text: decodeHead(cut ? bytes.subarray(0, maxBytes) : bytes, !cut, true), cut };
}

/**
 * Runs `cmd`, waits for it and answers with everything it printed.
 *
 * - The command is started once. It is never tried again, whatever comes of it.
 * - It returns when the program itself has ended. A process the program left running in
 *   the background is not waited for and not killed, and what it prints later is not in
 *   the answer.
 * - On Linux, a program that opens `/dev/stdout` or `/dev/stderr` again with `>` empties what
 *   it had printed there before, and can lose more when it goes on printing through both.
 *   `truncated` does not say so.
 * - On Linux, a Bun program that prints 2 MiB or more with one `writeFileSync(1, text)` comes
 *   back with zero bytes in front of the text, as many as the text is long (Bun 1.3.14 makes
 *   room first, and the text lands behind it).
 * - When no file for the output can be made (no such temp folder, a full disk), the
 *   program is not started, and `spawnError` says why.
 * - It throws only for a bad limit (`RangeError`), before anything is started. Whatever
 *   the program or the system does is in the answer.
 */
export function runToEnd(options: RunToEndOptions): RunToEndResult {
  const deadline = deadlineMs("timeoutMs", options.timeoutMs);
  const maxBytes = byteBudget("maxOutputBytes", options.maxOutputBytes);
  const cmd = [...options.cmd];
  const input =
    typeof options.stdin === "string" ? new TextEncoder().encode(options.stdin) : options.stdin;
  const common = {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    // Always given, so that the program gets this process's environment as it is now.
    env: { ...(options.env ?? process.env) },
    ...(deadline === undefined ? {} : { timeout: Math.ceil(deadline) }),
    // A program may ignore SIGTERM, run on past the limit and then report exit code 0.
    killSignal: "SIGKILL",
  } as const;

  if (process.platform === "win32") {
    try {
      const ran = Bun.spawnSync(cmd, {
        ...common,
        stdin: input ?? "ignore",
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
        // One more than is kept, so that exactly `maxBytes` is not over the limit.
        maxBuffer: maxBytes + 1,
      });
      return ended(ran, cutTo(ran.stdout, maxBytes), cutTo(ran.stderr, maxBytes));
    } catch (err) {
      return notStarted(messageOf(err), (err as { code?: unknown }).code);
    }
  }

  const opened: number[] = [];
  try {
    let stdin: number | "ignore" = "ignore";
    let stdout: number;
    let stderr: number;
    try {
      stdout = namelessFile(opened, "ax+", options.filesIn);
      stderr = namelessFile(opened, "ax+", options.filesIn);
      if (input !== undefined) {
        stdin = namelessFile(opened, "wx+", options.filesIn);
        writeWhole(stdin, input);
      }
    } catch (err) {
      // Without its code: an ENOENT of the temp folder is not a program that is missing.
      // And no pipes instead: their empty answer is what the files are for.
      return notStarted(`no file for the program's output could be made: ${messageOf(err)}`);
    }
    let ran: Ended;
    try {
      ran = Bun.spawnSync(cmd, { ...common, stdin, stdout, stderr });
    } catch (err) {
      return notStarted(messageOf(err), (err as { code?: unknown }).code);
    }
    return ended(ran, readBack(stdout, maxBytes), readBack(stderr, maxBytes));
  } finally {
    for (const fd of opened) {
      try {
        closeSync(fd);
      } catch {
        // Nothing is left to do with it.
      }
    }
  }
}

type Ended = {
  readonly exitCode: number | null;
  readonly signalCode?: string | null;
  readonly exitedDueToTimeout?: boolean;
  readonly exitedDueToMaxBuffer?: boolean;
};

function ended(ran: Ended, stdout: Kept, stderr: Kept): RunToEndResult {
  const signal = ran.signalCode ?? null;
  return {
    exitCode: signal === null ? ran.exitCode : null,
    signal,
    timedOut: ran.exitedDueToTimeout === true,
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: stdout.cut || stderr.cut || ran.exitedDueToMaxBuffer === true,
  };
}
