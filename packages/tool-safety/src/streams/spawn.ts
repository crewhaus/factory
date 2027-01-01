import { onAbort } from "../signal";
import { type CollectResult, collectBounded } from "./collect";
import { readIgnoredSignals } from "./ignored-signals";
import { byteBudget, deadlineMs, graceMs, optionalByteBudget } from "./limits";
import { type ChildTree, endTree, signalTrees } from "./process-tree";

/**
 * Running a child process with every resource it can consume bounded.
 *
 * The defects this closes, all seen in shipped tools:
 *   - output read to EOF into memory and capped afterwards (a `yes` reached
 *     7 GiB in four seconds);
 *   - a drain that outlived its grace period replaced with "", so a command
 *     whose background grandchild kept the pipe open reported `ok` with empty
 *     output — a definite-looking answer built from nothing;
 *   - a timeout that signalled the child and left its children running.
 *
 * So: output is collected with {@link collectBounded} as it arrives; the
 * child runs in its own process group and a timeout or abort signals the
 * whole group (SIGTERM, then SIGKILL after `killGraceMs`, whether or not
 * the child itself has exited by then); and when the output could not be
 * read to the end, `outputComplete` is false and the bytes that did arrive
 * are returned — never replaced with nothing.
 *
 * Because the child leads its own group, a terminal Ctrl-C that kills the
 * host does not reach it. So the groups of commands still running are
 * killed when the host exits (`process.exit`, or the end of the event loop),
 * and on SIGINT, SIGTERM or SIGHUP when nothing else in the process listens
 * for that signal — the host then dies of it as it would have. A host that
 * handles those signals itself keeps that policy; it should pass the turn's
 * abort signal to every call, and its own exit path is covered by the exit
 * hook. A signal the host was started ignoring (`nohup`, a shell's
 * background job) is never listened for, so it stays ignored. A child that
 * is only a client of the process doing the work (a `docker` CLI attached
 * to a container) registers {@link addHostExitHook} for the work itself.
 * {@link setHostExitCleanup} turns all of this off.
 *
 * With `ends: "tree"` the child stays in the host's own group, so whatever is
 * sent to that group reaches it too. Where the group is signalled above, the
 * child and every program that descends from it are, whatever group they are
 * in (see ./process-tree). A child that has ended by itself is
 * over at that moment: its time limit and its stop end with it.
 *
 * POSIX only for both. On Windows the tree is stopped with
 * `taskkill /T /F`, best effort, and there is no host-exit cleanup.
 *
 * A child that exits normally but leaves a background process holding its
 * pipes is NOT killed — it may be a daemon the command meant to start. The
 * drain is abandoned after `drainGraceMs` and reported incomplete. By default
 * the pipes are closed then, and what that process writes afterwards fails;
 * with `onLeftOpen: "discard"` they are read on, keeping nothing, until they
 * end.
 */

export type SpawnBoundedOptions = {
  /** argv, passed to the OS as an array — never through a shell. */
  readonly cmd: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Written to the child's stdin, which is then closed. Omitted: stdin is ignored (EOF). */
  readonly stdin?: string | Uint8Array;
  /**
   * Milliseconds before the group is killed: a number > 0, or `Infinity`
   * for no timeout. NaN, 0 or a negative number throws a `RangeError`.
   */
  readonly timeoutMs: number;
  /**
   * Byte caps, finite numbers >= 0. For a cap in characters (`maxOutputChars`),
   * pass 3 × the characters: no UTF-16 code unit takes more than three bytes
   * of UTF-8. Then cut the decoded text to the character cap, and count
   * what was dropped from `…OmittedBytes` and the bytes of the text cut off.
   */
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  /**
   * What a timeout, an abort, an overflow and the host's exit end: the
   * process group the child is given (`"group"`, the default), or the child
   * and every program that descends from it (`"tree"`), with the child left in
   * the host's own group. `"tree"` goes by the parents: a program whose
   * parent has ended, so that nothing the child started is above it, is out
   * of its reach. Windows ends the tree either way.
   */
  readonly ends?: "group" | "tree";
  /** Aborting kills the process group (or the tree, see `ends`), as a timeout does. */
  readonly signal?: AbortSignal;
  /** Of each cap, bytes kept from the END of the stream when it overflows. Default 0. */
  readonly tailBytes?: number;
  /**
   * What to do when a stream passes its cap: keep draining and discarding
   * (default), or kill the process group — for a producer whose output
   * past the cap is worthless (a verifier whose verdict is one line).
   */
  readonly onOverflow?: "drain" | "kill";
  /** SIGTERM → SIGKILL grace. Default 2000. */
  readonly killGraceMs?: number;
  /** After the child exits, how long its pipes may stay open before reading stops. Default 500. */
  readonly drainGraceMs?: number;
  /**
   * What to do with a pipe that is still open after `drainGraceMs`, because
   * a program the command left running holds it: close it (`"cancel"`, the
   * default), so that program's later writes fail, or read it on and keep
   * nothing (`"discard"`), so they go through until it ends. The result is
   * the same either way, and returned at the same moment. `"discard"` keeps
   * the host's event loop alive as long as a pipe is open. Once a timeout, an
   * abort or an overflow has started the kill, the pipes are always closed.
   */
  readonly onLeftOpen?: "cancel" | "discard";
  /** After SIGKILL, how long to wait for the child to be reaped before giving up on it. Default 1000. */
  readonly reapGraceMs?: number;
  /**
   * Called once when a timeout, an abort or an overflow starts the kill,
   * just before the command is signalled. For a child that is only a client
   * of the process doing the work, this is where that work is stopped: a
   * `docker` CLI attached to a container can be killed while the container
   * runs on, so the sandbox runs `docker kill <name>` from here. Not awaited; a caller that
   * starts something waits for it itself. A throw is ignored.
   */
  readonly onKill?: (reason: "timeout" | "abort" | "overflow") => void;
  /**
   * Each stdout chunk as it arrives, before the cap drops any of it, with
   * the running byte total: for a caller that shows the output live and
   * stops at its own cap. A throw is ignored.
   */
  readonly onStdoutChunk?: (chunk: Uint8Array, totalBytes: number) => void;
  readonly onStderrChunk?: (chunk: Uint8Array, totalBytes: number) => void;
};

export type SpawnBoundedResult = {
  /**
   * The child's pid; absent when it never started. On POSIX also the id of
   * its process group, except with `ends: "tree"`.
   */
  readonly pid?: number;
  /** Null when the child died of a signal, was never reaped, or never started. */
  readonly exitCode: number | null;
  /** The signal that ended the child, e.g. "SIGKILL". */
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  /** Killed because a stream passed its cap (`onOverflow: "kill"`). */
  readonly killedForOverflow: boolean;
  /**
   * Never reaped after SIGKILL (a process in an uninterruptible wait). The
   * result is what had arrived by then.
   */
  readonly abandoned: boolean;
  /** The kept stdout as UTF-8; an incomplete final character is dropped when truncated. */
  readonly stdout: string;
  readonly stderr: string;
  /** The kept stdout bytes, exactly as the child wrote them: for binary output. */
  readonly stdoutRaw: Uint8Array;
  readonly stderrRaw: Uint8Array;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  /** Bytes the child wrote, kept or not. */
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  /** Bytes written but neither in `…Raw` nor in the tail: exactly what was dropped. */
  readonly stdoutOmittedBytes: number;
  readonly stderrOmittedBytes: number;
  /** Present when truncated with `tailBytes`. */
  readonly stdoutTail?: string;
  readonly stderrTail?: string;
  readonly stdoutTailRaw?: Uint8Array;
  readonly stderrTailRaw?: Uint8Array;
  /**
   * Both streams were read to their end. False means the text above is what
   * arrived before reading stopped — possibly all of it, possibly not — and
   * must not be treated as the command's complete output.
   */
  readonly outputComplete: boolean;
  /** The command could not be started at all. */
  readonly spawnError?: string;
  /**
   * The errno code behind `spawnError` when there is one: `ENOENT` for a
   * command that is not installed, `EACCES` for one that may not be run.
   * Bun's message for a missing command does not contain the code.
   */
  readonly spawnErrorCode?: string;
  readonly durationMs: number;
};

export const SPAWN_DEFAULTS = {
  killGraceMs: 2_000,
  drainGraceMs: 500,
  reapGraceMs: 1_000,
} as const;

const isWindows = process.platform === "win32";

function killTree(pid: number, sig: "SIGTERM" | "SIGKILL", fallback: (s: string) => void): void {
  if (isWindows) {
    try {
      Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], {
        stdout: "ignore",
        stderr: "ignore",
      });
    } catch {
      fallback(sig);
    }
    return;
  }
  try {
    // Negative pid: the whole process group the detached child leads.
    process.kill(-pid, sig);
  } catch {
    // The group is gone, or was never formed; signal the child itself.
    fallback(sig);
  }
}

// ─── Host-exit cleanup ──────────────────────────────────────────────────────

/** A command still running, or still being killed: its process group, or its tree. */
type Live = number | ChildTree;
const live = new Set<Live>();
/** Synchronous cleanups to run if the host goes away (see {@link addHostExitHook}). */
const exitHooks = new Set<() => void>();
let cleanupEnabled = true;
let hooksInstalled = false;
const HOST_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
/**
 * The host signals the process ignored before this module first listened.
 * Read once: a listener replaces SIG_IGN and removing it leaves SIG_DFL, so
 * after the first install the process's own answer would be ours. Listening
 * for one of these made a `nohup`ed host die of the SIGHUP it asked to
 * ignore, during and after the command.
 */
let ignoredAtStart: ReadonlySet<NodeJS.Signals> | undefined;

/**
 * The host is going away: SIGKILL every live group and tree first, so nothing
 * they run can start more work, then run the registered hooks, each on its own.
 */
function cleanUpForHostExit(): void {
  const trees: ChildTree[] = [];
  for (const command of live) {
    if (typeof command !== "number") {
      trees.push(command);
      continue;
    }
    try {
      process.kill(-command, "SIGKILL");
    } catch {
      // already gone
    }
  }
  signalTrees(trees, "SIGKILL");
  live.clear();
  const hooks = [...exitHooks];
  exitHooks.clear();
  uninstallHooks();
  for (const hook of hooks) {
    try {
      hook();
    } catch {
      // One hook's failure must not stop the others.
    }
  }
}

/** Track a command; the host hooks exist only while some command or hook is registered. */
function track(command: Live): void {
  if (isWindows) return;
  live.add(command);
  installHooks();
}

function untrack(command: Live): void {
  live.delete(command);
  if (live.size === 0 && exitHooks.size === 0) uninstallHooks();
}

const onHostExit = (): void => cleanUpForHostExit();

function onHostSignal(sig: NodeJS.Signals): void {
  // Another listener means the host has its own policy for this signal
  // (a first Ctrl-C that only aborts the turn, say). Leave it alone. This
  // listener is PREPENDED, so it runs first: a host's `process.once`
  // handler is still registered when it is counted — run after it, the
  // once-wrapper has already removed itself and the host looked handler-less.
  if (process.listenerCount(sig) > 1) return;
  cleanUpForHostExit();
  // Die of the signal, as the host would have without this listener.
  process.kill(process.pid, sig);
}

function installHooks(): void {
  if (hooksInstalled || !cleanupEnabled || isWindows) return;
  hooksInstalled = true;
  ignoredAtStart ??= readIgnoredSignals(HOST_SIGNALS);
  process.on("exit", onHostExit);
  for (const sig of HOST_SIGNALS) {
    if (!ignoredAtStart.has(sig)) process.prependListener(sig, onHostSignal);
  }
}

function uninstallHooks(): void {
  if (!hooksInstalled) return;
  hooksInstalled = false;
  process.off("exit", onHostExit);
  for (const sig of HOST_SIGNALS) process.off(sig, onHostSignal);
}

/**
 * Registers synchronous work to do if the host goes away while something is
 * in flight: on `process.exit` (or the end of the event loop), and on
 * SIGINT, SIGTERM or SIGHUP when the host does not handle that signal
 * itself (nor ignores it) — the same moments a live command is killed, and
 * after it is. For work a killed child cannot stop on its own: the sandbox
 * stops the containers its `docker` clients were attached to. The hook must be synchronous
 * and bounded (`Bun.spawnSync` with a `timeout`); a throw is ignored. It
 * runs at most once. Returns a function that unregisters it. POSIX only,
 * like the rest of the host-exit cleanup; a no-op while
 * {@link setHostExitCleanup} is off.
 */
export function addHostExitHook(hook: () => void): () => void {
  if (isWindows) return () => undefined;
  exitHooks.add(hook);
  installHooks();
  return () => {
    exitHooks.delete(hook);
    if (live.size === 0 && exitHooks.size === 0) uninstallHooks();
  };
}

/**
 * Whether the commands still running are killed, and the
 * {@link addHostExitHook} hooks run, when the host exits (default true; see
 * the module comment). The listeners exist only while a command runs or a
 * hook is registered. Turning this off removes them; turning it on again
 * installs them at once if anything is registered, else at the next spawn.
 */
export function setHostExitCleanup(enabled: boolean): void {
  cleanupEnabled = enabled;
  if (enabled && (live.size > 0 || exitHooks.size > 0)) installHooks();
  if (!enabled) uninstallHooks();
}

const sleep = (ms: number): { promise: Promise<void>; cancel: () => void } => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
};

type Read = { done: true; value: undefined } | { done: false; value: Uint8Array };

/**
 * `stream` for {@link collectBounded}, in a form that can be left before its
 * end. `return()` ends a `next()` that is still waiting; then the stream is
 * read on in the background and dropped when `readsOn()` says so, and
 * cancelled otherwise. An async generator can't do this: its `return()` waits
 * behind the `next()` that is pending.
 */
function leavable(
  stream: ReadableStream<Uint8Array>,
  readsOn: () => boolean,
): AsyncIterable<Uint8Array> {
  const reader = stream.getReader();
  const end: Read = { done: true, value: undefined };
  let left = false;
  // Replaced by each `next()`, so a long stream leaves nothing behind per chunk.
  let endWaiting: () => void = () => undefined;
  const readToEnd = async (): Promise<void> => {
    try {
      while (!(await reader.read()).done) {
        // Dropped: only the reading matters to the program that writes.
      }
    } catch {
      // The pipe failed; there is nothing left to read.
    }
  };
  return {
    [Symbol.asyncIterator]: () => ({
      next: () =>
        new Promise<Read>((resolve, reject) => {
          if (left) {
            resolve(end);
            return;
          }
          endWaiting = () => resolve(end);
          reader
            .read()
            .then((r) => resolve(r.done ? end : { done: false, value: r.value }), reject);
        }),
      return: async () => {
        if (!left) {
          left = true;
          endWaiting();
          if (readsOn()) void readToEnd();
          else await reader.cancel().catch(() => undefined);
        }
        return end;
      },
    }),
  };
}

export async function spawnBounded(options: SpawnBoundedOptions): Promise<SpawnBoundedResult> {
  const started = performance.now();
  const elapsed = (): number => Math.round(performance.now() - started);
  // Parse every limit before anything starts: a NaN here used to become an
  // empty "complete" output, or a kill on the spot.
  const timeoutDelay = deadlineMs("timeoutMs", options.timeoutMs);
  const maxStdoutBytes = byteBudget("maxStdoutBytes", options.maxStdoutBytes);
  const maxStderrBytes = byteBudget("maxStderrBytes", options.maxStderrBytes);
  const tailBytes = optionalByteBudget("tailBytes", options.tailBytes, 0);
  const killGraceMs = graceMs("killGraceMs", options.killGraceMs, SPAWN_DEFAULTS.killGraceMs);
  const drainGraceMs = graceMs("drainGraceMs", options.drainGraceMs, SPAWN_DEFAULTS.drainGraceMs);
  const reapGraceMs = graceMs("reapGraceMs", options.reapGraceMs, SPAWN_DEFAULTS.reapGraceMs);

  const empty = {
    exitCode: null,
    signal: null,
    timedOut: false,
    aborted: false,
    killedForOverflow: false,
    abandoned: false,
    stdout: "",
    stderr: "",
    stdoutRaw: new Uint8Array(0),
    stderrRaw: new Uint8Array(0),
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutOmittedBytes: 0,
    stderrOmittedBytes: 0,
    outputComplete: true,
  } as const;

  if (options.signal?.aborted === true) {
    return { ...empty, aborted: true, durationMs: elapsed() };
  }

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([...options.cmd], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: { ...options.env } }),
      stdin:
        options.stdin === undefined
          ? "ignore"
          : typeof options.stdin === "string"
            ? new TextEncoder().encode(options.stdin)
            : options.stdin,
      stdout: "pipe",
      stderr: "pipe",
      detached: !isWindows && options.ends !== "tree",
    });
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return {
      ...empty,
      spawnError: err instanceof Error ? err.message : String(err),
      ...(typeof code === "string" ? { spawnErrorCode: code } : {}),
      durationMs: elapsed(),
    };
  }
  const tree: ChildTree | undefined =
    options.ends === "tree"
      ? {
          pid: proc.pid,
          unreaped: () => proc.exitCode === null && proc.signalCode === null,
          members: [],
          waiting: false,
        }
      : undefined;
  const command: Live = tree ?? proc.pid;
  track(command);
  /** With `ends: "tree"`, a child that has ended by itself: there is nothing left to end. */
  const over = (): boolean => tree !== undefined && !tree.unreaped();

  let timedOut = false;
  let aborted = false;
  let killedForOverflow = false;
  let killStarted = false;
  let reapTimer: ReturnType<typeof setTimeout> | undefined;
  let onReapGivenUp: () => void = () => undefined;
  const reapGivenUpP = new Promise<void>((resolve) => {
    onReapGivenUp = resolve;
  });
  /** How long the child may still take to be reaped, counted from now. */
  const giveUpAfter = (ms: number): void => {
    clearTimeout(reapTimer);
    reapTimer = setTimeout(onReapGivenUp, ms);
  };
  let onKillStarted: () => void = () => undefined;
  const killStartedP = new Promise<void>((resolve) => {
    onKillStarted = resolve;
  });

  const signalChild = (s: string): void => {
    try {
      proc.kill(s as NodeJS.Signals);
    } catch {
      // Already gone.
    }
  };
  const beginKill = (reason: "timeout" | "abort" | "overflow"): void => {
    if (killStarted) return;
    killStarted = true;
    try {
      options.onKill?.(reason);
    } catch {
      // The caller's hook must not stop the kill.
    }
    // The SIGKILL is not called off when the child exits: another program of
    // the command may ignore SIGTERM, and "then SIGKILL" is the promise. Its
    // timer is unref'd, and the command stays registered for host-exit
    // cleanup until it is over.
    if (tree === undefined || isWindows) {
      killTree(proc.pid, "SIGTERM", signalChild);
      setTimeout(() => {
        killTree(proc.pid, "SIGKILL", signalChild);
        untrack(command);
      }, killGraceMs).unref?.();
      giveUpAfter(killGraceMs + reapGraceMs);
    } else {
      endTree(tree, {
        killGraceMs,
        onSent: (sent) => {
          // Counted from the signal: finding what to send it to can take a while.
          if (over()) return;
          giveUpAfter(sent === "SIGTERM" ? killGraceMs + reapGraceMs : reapGraceMs);
        },
        onOver: () => untrack(command),
      });
    }
    onKillStarted();
  };

  const drainStop = new AbortController();
  const discardsLeft = options.onLeftOpen === "discard";
  const collect = (
    stream: ReadableStream<Uint8Array>,
    maxBytes: number,
    onChunk: ((chunk: Uint8Array, totalBytes: number) => void) | undefined,
  ): Promise<CollectResult> =>
    collectBounded(discardsLeft ? leavable(stream, () => !killStarted) : stream, {
      maxBytes,
      tailBytes,
      signal: drainStop.signal,
      onChunk: (chunk, total) => {
        if (onChunk !== undefined) {
          try {
            onChunk(chunk, total);
          } catch {
            // A consumer's error must not stop the drain.
          }
        }
        if (total > maxBytes && options.onOverflow === "kill" && !killStarted && !over()) {
          killedForOverflow = true;
          beginKill("overflow");
        }
      },
    });
  const stdoutP = collect(
    proc.stdout as ReadableStream<Uint8Array>,
    maxStdoutBytes,
    options.onStdoutChunk,
  );
  const stderrP = collect(
    proc.stderr as ReadableStream<Uint8Array>,
    maxStderrBytes,
    options.onStderrChunk,
  );

  const deadline =
    timeoutDelay === undefined
      ? undefined
      : setTimeout(() => {
          if (over()) return;
          timedOut = true;
          beginKill("timeout");
        }, timeoutDelay);
  const unsubscribe = onAbort(options.signal, () => {
    if (over()) return;
    aborted = true;
    beginKill("abort");
  });

  let abandoned = false;
  try {
    // Wait for the child — but once a kill has started, not past the reap
    // grace: SIGKILL cannot interrupt an uninterruptible kernel wait, and
    // every other bound here is downstream of this await.
    const first = await Promise.race([
      proc.exited.then(() => "exited" as const),
      killStartedP.then(() => "killing" as const),
    ]);
    if (first === "killing") {
      const second = await Promise.race([
        proc.exited.then(() => "exited" as const),
        reapGivenUpP.then(() => "gave-up" as const),
      ]);
      abandoned = second === "gave-up";
    }

    if (over() && !killStarted) {
      if (deadline !== undefined) clearTimeout(deadline);
      unsubscribe();
      untrack(command);
    }

    // The child is gone (or given up on). Its pipes may still be held by a
    // grandchild; give the drain a bounded window, then stop reading.
    const grace = sleep(abandoned ? 0 : drainGraceMs);
    const drained = await Promise.race([
      Promise.all([stdoutP, stderrP]).then(() => true),
      grace.promise.then(() => false),
    ]);
    grace.cancel();
    if (!drained) drainStop.abort();
    const [out, err] = await Promise.all([stdoutP, stderrP]);

    return {
      pid: proc.pid,
      exitCode: abandoned ? null : proc.exitCode,
      signal: abandoned ? null : (proc.signalCode ?? null),
      timedOut,
      aborted,
      killedForOverflow,
      abandoned,
      stdout: out.text,
      stderr: err.text,
      stdoutRaw: out.bytes,
      stderrRaw: err.bytes,
      stdoutTruncated: out.truncated,
      stderrTruncated: err.truncated,
      stdoutBytes: out.totalBytes,
      stderrBytes: err.totalBytes,
      stdoutOmittedBytes: out.omittedBytes,
      stderrOmittedBytes: err.omittedBytes,
      ...(out.tail === undefined ? {} : { stdoutTail: out.tailText, stdoutTailRaw: out.tail }),
      ...(err.tail === undefined ? {} : { stderrTail: err.tailText, stderrTailRaw: err.tail }),
      outputComplete: out.complete && err.complete,
      durationMs: elapsed(),
    };
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    // A kill in progress takes the command off the list itself (see
    // beginKill); otherwise the command is over and what it left is no longer
    // ours to clean up.
    if (!killStarted) untrack(command);
    clearTimeout(reapTimer);
    unsubscribe();
    if (!drainStop.signal.aborted) drainStop.abort();
  }
}
