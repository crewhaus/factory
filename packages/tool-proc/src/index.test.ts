/**
 * Every tool this package registers, exercised against a real world.
 *
 * These tools spawn real processes, open real sockets and watch real files,
 * so the tests do too: a mocked process proves nothing about whether the
 * arguments we hand the OS are right. Each test runs inside its own temp
 * directory — `process.chdir` makes that directory the workspace root, which
 * is also what gives the containment assertions something to escape from —
 * and removes it afterwards. Nothing is ever written into the repo.
 */
import { heapSize } from "bun:jsc";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, Socket, createServer, isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RegisteredTool, ToolExecuteContext } from "@crewhaus/tool-catalog";
import { REGEX_RUN_DEFAULTS } from "@crewhaus/tool-safety/regex";
import {
  PROC_TOOLS,
  __resetRegistryForTest,
  __stopAllForTest,
  _resetProcConfig,
  _setDnsLookup,
  commandExists,
  envInspect,
  processList,
  processOutput,
  processStart,
  processStatus,
  processStop,
  registerProcConfig,
  retry,
  runCommand,
  runPipeline,
  waitForFile,
  waitForOutput,
  waitForPort,
} from "./index";
import { ipv6Dial, portTarget, unspecifiedDial } from "./lib/addr";
import { PORT_HOSTS_KEY } from "./lib/config";
import { _setPlatform, searchPath } from "./lib/which";
import { getProc } from "./registry";

let originalCwd: string;
let tmp: string;
let outside: string;

beforeEach(() => {
  originalCwd = process.cwd();
  // realpath because macOS /var is a symlink to /private/var, and the
  // containment check compares real paths.
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-tool-proc-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-tool-proc-outside-")));
  process.chdir(tmp);
  __resetRegistryForTest();
});

afterEach(async () => {
  await __stopAllForTest();
  process.chdir(originalCwd);
  rmSync(tmp, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

/** Tools return compact JSON on success and a plain string on a refusal. */
// biome-ignore lint/suspicious/noExplicitAny: assertions read the parsed shape directly.
async function call(tool: RegisteredTool, input: unknown, ctx?: ToolExecuteContext): Promise<any> {
  const out = await tool.execute(input, ctx);
  if (typeof out !== "string") throw new Error("expected a string result");
  try {
    return JSON.parse(out);
  } catch {
    return out;
  }
}

/**
 * A test that runs a {@link script} file as the program. Windows cannot
 * execute a `#!/bin/sh` file (CreateProcess knows no shebang), so these run on
 * macOS and Linux only; on Windows the spawn, deadline and kill paths are
 * still exercised by the tests that run `sh -c`, `sleep`, `cat` and `echo`
 * from PATH.
 */
const testScript = test.skipIf(process.platform === "win32");

/** Write an executable shell script into the temp workspace. */
function script(name: string, body: string): string {
  const file = join(tmp, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

/** What {@link watchStdout} saw of the children's stdout. */
type StdoutWatch = {
  /** 64 KiB pieces handed to the code under test. */
  delivered: number;
  /** Bytes read from the children. */
  bytes: number;
  /** The code under test cancelled a stream. */
  cancelled: boolean;
  /** Pieces (and copies made of them) still alive when a stream ended; -1 before one did. */
  heldAtEnd: number;
  /**
   * Bytes of live JS objects gained from the spawn to the stream's end, each
   * read after a full collection; NaN before a stream ended.
   */
  heapGainAtEnd: number;
};

const PIECE_BYTES = 64 * 1024;

/**
 * Spies on `Bun.spawn` so each child's stdout reaches the code under test in
 * 64 KiB pieces of a Uint8Array subclass, each one (and each `slice()` or
 * `subarray()` made of one) kept as a WeakRef. When a stream ends, after a
 * full collection, it counts the pieces still alive: code that keeps only
 * its cap holds a handful, code that reads to the end before capping holds
 * every one. Code that copies the bytes out of the pieces first (into one
 * growing buffer, or a decoded string) lets every piece go but holds the
 * whole stream all the same, so it also reads the bytes of live JS objects
 * gained since the spawn, both after a full collection: what is still
 * reachable, not the process's RSS, which moves with the allocator, with
 * Bun's own pipe buffering and with every other test in the process.
 * Neither sees bytes held outside the JS heap (a `Bun.ArrayBufferSink`). It
 * also counts the bytes read and sees a cancel.
 */
function watchStdout(): { seen: StdoutWatch; restore: () => void } {
  const real = Bun.spawn.bind(Bun);
  const pieces: WeakRef<Uint8Array>[] = [];
  class Piece extends Uint8Array {
    constructor(...args: unknown[]) {
      super(...(args as [ArrayBuffer]));
      pieces.push(new WeakRef(this));
    }
  }
  const seen: StdoutWatch = {
    delivered: 0,
    bytes: 0,
    cancelled: false,
    heldAtEnd: -1,
    heapGainAtEnd: Number.NaN,
  };
  const spy = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof Bun.spawn>) => {
    Bun.gc(true);
    const heapAtSpawn = heapSize();
    const proc = real(...args);
    const source = proc.stdout;
    if (!(source instanceof ReadableStream)) return proc;
    const reader = (source as ReadableStream<Uint8Array>).getReader();
    const counted = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await reader.read();
        if (seen.cancelled) return;
        if (next.done) {
          // A WeakRef keeps its target until the job that made it ends.
          await new Promise((resolve) => setTimeout(resolve, 0));
          Bun.gc(true);
          seen.heldAtEnd = pieces.filter((ref) => ref.deref() !== undefined).length;
          seen.heapGainAtEnd = heapSize() - heapAtSpawn;
          controller.close();
          return;
        }
        seen.bytes += next.value.length;
        for (let at = 0; at < next.value.length; at += PIECE_BYTES) {
          controller.enqueue(new Piece(next.value.subarray(at, at + PIECE_BYTES)));
          seen.delivered += 1;
        }
      },
      cancel(reason) {
        seen.cancelled = true;
        return reader.cancel(reason);
      },
    });
    Object.defineProperty(proc, "stdout", { value: counted });
    return proc;
  }) as typeof Bun.spawn);
  return { seen, restore: () => spy.mockRestore() };
}

/**
 * Runs `body` with the command's deadline held: the first timer armed for
 * exactly `ms` milliseconds is never scheduled, and fires once a whole line
 * of the child's stdout has reached the code under test (`Bun.spawn` is
 * spied on to see it). Every other timer runs as usual. So the deadline
 * lands after the child printed, on any runner; a real one raced the
 * child's start, and a child that took longer to start than the deadline
 * was killed before its first line. The timer's callback runs in a
 * microtask, as it would from the event loop.
 */
async function withDeadlineAfterFirstLine<T>(
  ms: number,
  body: () => Promise<T>,
): Promise<{ result: T; fired: boolean; problem?: string }> {
  const HELD = Symbol("held deadline") as unknown as ReturnType<typeof setTimeout>;
  const deadline: { callback?: () => void; cleared: boolean; fired: boolean; problem?: string } = {
    cleared: false,
    fired: false,
  };
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realSpawn = Bun.spawn.bind(Bun);
  const held = spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...rest: unknown[]
  ) => {
    if (delay !== ms || deadline.callback !== undefined) return realSetTimeout(fn, delay, ...rest);
    deadline.callback = () => fn(...rest);
    return HELD;
  }) as typeof setTimeout);
  const cleared = spyOn(globalThis, "clearTimeout").mockImplementation(((
    id?: ReturnType<typeof setTimeout>,
  ) => {
    if (id === HELD) deadline.cleared = true;
    else realClearTimeout(id);
  }) as typeof clearTimeout);
  const fire = (): void => {
    if (deadline.fired) return;
    deadline.fired = true;
    const callback = deadline.callback;
    if (callback === undefined || deadline.cleared) {
      deadline.problem = "the deadline was not armed while the child ran";
      return;
    }
    queueMicrotask(callback);
  };
  const spawned = spyOn(Bun, "spawn").mockImplementation(((
    ...args: Parameters<typeof Bun.spawn>
  ) => {
    const proc = realSpawn(...args);
    const source = proc.stdout;
    if (!(source instanceof ReadableStream)) return proc;
    const reader = (source as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = "";
    const watched = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await reader.read();
        if (next.done) {
          controller.close();
          return;
        }
        controller.enqueue(next.value);
        text += decoder.decode(next.value, { stream: true });
        if (text.includes("\n")) fire();
      },
      cancel: (reason) => reader.cancel(reason),
    });
    Object.defineProperty(proc, "stdout", { value: watched });
    return proc;
  }) as typeof Bun.spawn);
  try {
    const result = await body();
    return {
      result,
      fired: deadline.fired,
      ...(deadline.problem === undefined ? {} : { problem: deadline.problem }),
    };
  } finally {
    spawned.mockRestore();
    held.mockRestore();
    cleared.mockRestore();
  }
}

/**
 * Runs `body` counting the timers armed and the Workers started while it
 * runs. A wait that sleeps between polls arms a timer, and so does every
 * match in the regex worker (its deadline), whose first in a call starts a
 * worker. A refusal made before any of that arms neither, so a test shows
 * that a refusal came up front by counting, with no clock involved.
 */
async function countTimersAndWorkers<T>(
  body: () => Promise<T>,
): Promise<{ result: T; timers: number; workers: number }> {
  const counted = { timers: 0, workers: 0 };
  const realSetTimeout = globalThis.setTimeout;
  const RealWorker = globalThis.Worker;
  class CountedWorker extends RealWorker {
    constructor(...args: ConstructorParameters<typeof Worker>) {
      super(...args);
      counted.workers += 1;
    }
  }
  const armed = spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...rest: unknown[]
  ) => {
    counted.timers += 1;
    return realSetTimeout(fn, delay, ...rest);
  }) as typeof setTimeout);
  (globalThis as { Worker: unknown }).Worker = CountedWorker;
  try {
    const result = await body();
    return { result, ...counted };
  } finally {
    (globalThis as { Worker: unknown }).Worker = RealWorker;
    armed.mockRestore();
  }
}

/** WaitForOutput's longest match deadline (MATCH_BUDGET_MS in ./index). */
const MATCH_DEADLINE_MS = 2_000;

/** What {@link withWaitClocksHeld} counted. */
type HeldWait<T> = {
  readonly result: T;
  /** Matches the wait asked of the regex worker. */
  readonly runs: number;
  /** Match deadlines held. */
  readonly held: number;
  /** Sleeps between polls, counted when the test moves the clock by them. */
  readonly sleeps: number;
  /** The call outlasted the 10 s valve, which moved the clock and fired the held timers. */
  readonly valveFired: boolean;
};

/**
 * Runs one WaitForOutput call with no clock but the test's deciding its
 * answer. The wait asks the regex worker for every match, and two real
 * clocks around each match could end it as `matched: null`,
 * "undetermined", on a runner that was only slow:
 *
 * - The worker reports a failing exec that took 100 ms as the engine giving
 *   up, never as "no match". Here that threshold is a minute
 *   (REGEX_RUN_DEFAULTS.giveUpMs, restored after), so a worker thread left
 *   without a core for 100 ms inside a no-match still answers "no match".
 * - Each match has a deadline: the time the wait has left, capped at 2 s and
 *   never under 100 ms, armed as a timer on this thread. Every timer armed
 *   for one of `matchDeadlines` is held, never scheduled, so a worker that
 *   answers late still answers. This thread's performance.now stands still
 *   for the call, so screening the pattern charges a match nothing and its
 *   timer is armed for exactly its deadline.
 *
 * Date.now, the wait's own clock, stands still too, so the wait ends on what
 * the process printed (a match, a failure match, its exit), never on its
 * deadline. With `deadlinePassesAfter`, the clock moves a minute on, past
 * the deadline, once the wait has slept that many times between polls
 * (sleeps of exactly `interval` ms), so how many polls fit before the
 * deadline is a count. Should the call not end, after 10 s a valve puts
 * every clock back at once, fires the held timers and aborts the signal
 * `body` hands the call, which the wait honours while matching and between
 * polls. So a broken wait ends "aborted" and fails on the assertions after
 * it, even one that ignores its deadline, and the next test starts on the
 * real clocks. It counts the matches asked of the worker and the timers it
 * held, so a test can show that every match's deadline was held. With
 * `beforeMatch`, a match is sent to the worker only once the promise it
 * returns for that match (counted from 1) settles: the wait has taken that
 * look, and has no answer yet. Every spy is restored before this returns.
 */
async function withWaitClocksHeld<T>(
  options: {
    readonly matchDeadlines: readonly number[];
    readonly deadlinePassesAfter?: { readonly sleeps: number; readonly interval: number };
    readonly beforeMatch?: (run: number) => Promise<void> | undefined;
  },
  body: (signal: AbortSignal) => Promise<T>,
): Promise<HeldWait<T>> {
  const counted = { runs: 0, held: 0, sleeps: 0, valveFired: false };
  const defaults = REGEX_RUN_DEFAULTS as { giveUpMs: number };
  const giveUpMs = defaults.giveUpMs;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const RealWorker = globalThis.Worker;
  const heldTimers = new Map<object, () => void>();
  const heldTokens = new WeakSet<object>();
  let passed = false;
  let released = false;
  class CountingWorker extends RealWorker {
    override postMessage(
      message: unknown,
      transfer?: Bun.StructuredSerializeOptions | Bun.Transferable[],
    ): void {
      const send = (): void => {
        super.postMessage(message, transfer as Bun.StructuredSerializeOptions);
      };
      if ((message as { op?: unknown } | null)?.op !== "matchAll") {
        send();
        return;
      }
      counted.runs += 1;
      const hold = options.beforeMatch?.(counted.runs);
      if (hold === undefined) {
        send();
        return;
      }
      void hold.then(() => {
        try {
          send();
        } catch {
          // The worker was stopped meanwhile; the wait has its answer.
        }
      });
    }
  }
  const frozen = Date.now();
  const still = performance.now();
  const clock = spyOn(Date, "now").mockImplementation(() => (passed ? frozen + 60_000 : frozen));
  const thread = spyOn(performance, "now").mockImplementation(() => still);
  const armed = spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...rest: unknown[]
  ) => {
    if (!released && delay !== undefined && options.matchDeadlines.includes(delay)) {
      counted.held += 1;
      const token = {};
      heldTokens.add(token);
      heldTimers.set(token, () => fn(...rest));
      return token as unknown as ReturnType<typeof setTimeout>;
    }
    const between = options.deadlinePassesAfter;
    if (between !== undefined && delay === between.interval) {
      counted.sleeps += 1;
      if (counted.sleeps >= between.sleeps) passed = true;
    }
    return realSetTimeout(fn, delay, ...rest);
  }) as typeof setTimeout);
  const cleared = spyOn(globalThis, "clearTimeout").mockImplementation(((
    id?: ReturnType<typeof setTimeout>,
  ) => {
    const token = id as unknown as object;
    if (heldTokens.has(token)) heldTimers.delete(token);
    else realClearTimeout(id);
  }) as typeof clearTimeout);
  (globalThis as { Worker: unknown }).Worker = CountingWorker;
  defaults.giveUpMs = 60_000;
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    defaults.giveUpMs = giveUpMs;
    (globalThis as { Worker: unknown }).Worker = RealWorker;
    cleared.mockRestore();
    armed.mockRestore();
    thread.mockRestore();
    clock.mockRestore();
  };
  const stop = new AbortController();
  const valve = realSetTimeout(() => {
    counted.valveFired = true;
    released = true;
    passed = true;
    restore();
    for (const fire of heldTimers.values()) queueMicrotask(fire);
    heldTimers.clear();
    stop.abort();
  }, 10_000);
  try {
    const result = await body(stop.signal);
    return { result, ...counted };
  } finally {
    realClearTimeout(valve);
    restore();
  }
}

/**
 * WaitForOutput, for a wait the test means to end on what the process
 * prints: every clock is held ({@link withWaitClocksHeld}). It checks that
 * the wait ended before the valve and that every match's 2 s deadline was
 * held.
 */
// biome-ignore lint/suspicious/noExplicitAny: assertions read the parsed shape directly.
async function waitDefinitely(input: Record<string, unknown>): Promise<any> {
  const { result, runs, held, valveFired } = await withWaitClocksHeld(
    { matchDeadlines: [MATCH_DEADLINE_MS] },
    (signal) => call(waitForOutput, input, { signal }),
  );
  expect({ valveFired, ran: runs > 0, held }).toEqual({
    valveFired: false,
    ran: true,
    held: runs,
  });
  return result;
}

// ---------------------------------------------------------------------------

describe("package-wide contract", () => {
  /**
   * The safety flags are the part of a tool the runtime trusts without
   * reading the code, so they are asserted per tool rather than in a loop
   * that could pass vacuously.
   */
  const EXPECTED: Record<
    string,
    {
      readOnly: boolean;
      destructive: boolean;
      concurrencySafe: boolean;
      scope: string;
      io: string | undefined;
    }
  > = {
    RunCommand: {
      readOnly: false,
      destructive: true,
      concurrencySafe: false,
      scope: "external",
      io: "process",
    },
    RunPipeline: {
      readOnly: false,
      destructive: true,
      concurrencySafe: false,
      scope: "external",
      io: "process",
    },
    Retry: {
      readOnly: false,
      destructive: true,
      concurrencySafe: false,
      scope: "external",
      io: "process",
    },
    ProcessStart: {
      readOnly: false,
      destructive: true,
      concurrencySafe: false,
      scope: "external",
      io: "process",
    },
    ProcessStop: {
      readOnly: false,
      destructive: true,
      concurrencySafe: false,
      scope: "external",
      io: "process",
    },
    ProcessOutput: {
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      scope: "internal",
      io: undefined,
    },
    ProcessStatus: {
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      scope: "internal",
      io: undefined,
    },
    ProcessList: {
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      scope: "internal",
      io: undefined,
    },
    WaitForPort: {
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      scope: "external",
      io: "network",
    },
    WaitForFile: {
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      scope: "internal",
      io: undefined,
    },
    WaitForOutput: {
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      scope: "internal",
      io: undefined,
    },
    CommandExists: {
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      scope: "internal",
      io: undefined,
    },
    EnvInspect: {
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      scope: "internal",
      io: undefined,
    },
  };

  test("PROC_TOOLS holds every tool, once", () => {
    expect(PROC_TOOLS.length).toBe(13);
    const names = PROC_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.slice().sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  test("the array is frozen, so a consumer cannot mutate the catalog", () => {
    expect(Object.isFrozen(PROC_TOOLS)).toBe(true);
  });

  test("every name is PascalCase", () => {
    for (const t of PROC_TOOLS) expect(t.name).toMatch(/^[A-Z][A-Za-z0-9]*$/);
  });

  test("each tool carries exactly the flags its behaviour earns", () => {
    for (const t of PROC_TOOLS) {
      expect({ name: t.name, ...EXPECTED[t.name] }).toEqual({
        name: t.name,
        readOnly: t.readOnly,
        destructive: t.destructive,
        concurrencySafe: t.concurrencySafe,
        scope: t.scope,
        io: t.ioCapability,
      });
    }
  });

  test("everything that spawns a process declares it", () => {
    for (const t of PROC_TOOLS) {
      if (t.ioCapability !== undefined)
        expect({ n: t.name, s: t.scope }).toEqual({ n: t.name, s: "external" });
    }
  });

  /**
   * The check above only runs on tools that already declare a capability, so
   * a tool that declares nothing passes it for free — which is precisely the
   * failure it is meant to catch. This names the tools that touch an OS
   * process and requires the declaration from them.
   */
  test("every tool that touches an OS process declares the process capability", () => {
    const touchesAProcess = ["RunCommand", "RunPipeline", "Retry", "ProcessStart", "ProcessStop"];
    for (const name of touchesAProcess) {
      const t = PROC_TOOLS.find((x) => x.name === name);
      expect({ name, io: t?.ioCapability, scope: t?.scope }).toEqual({
        name,
        io: "process",
        scope: "external",
      });
    }
  });

  /**
   * The permission engine auto-allows a read-only tool, so a mislabelled one
   * is a silent grant rather than a visible bug.
   */
  test("nothing that changes the world outside this process claims to be read-only", () => {
    for (const t of PROC_TOOLS) {
      if (t.ioCapability === "process")
        expect({ n: t.name, ro: t.readOnly, d: t.destructive }).toEqual({
          n: t.name,
          ro: false,
          d: true,
        });
    }
  });

  test("no tool claims to be both read-only and destructive", () => {
    for (const t of PROC_TOOLS) expect(t.readOnly && t.destructive).toBe(false);
  });

  test("nothing here runs untrusted code, so nothing requires the sandbox", () => {
    for (const t of PROC_TOOLS)
      expect({ n: t.name, s: t.requiresSandbox }).toEqual({ n: t.name, s: false });
  });

  test("every description says what the tool is for, in a second sentence", () => {
    for (const t of PROC_TOOLS) {
      expect(t.description.length).toBeGreaterThan(60);
      expect(t.description).toMatch(/\.\s+Use /);
    }
  });

  test("every waiting tool requires a deadline — it cannot be omitted", async () => {
    for (const t of [waitForPort, waitForFile, waitForOutput]) {
      const parsed = t.inputSchema.safeParse(
        t.name === "WaitForPort"
          ? { port: 1 }
          : t.name === "WaitForFile"
            ? { path: "x" }
            : { id: "proc_1", pattern: "x" },
      );
      expect({ name: t.name, ok: parsed.success }).toEqual({ name: t.name, ok: false });
    }
  });
});

// ---------------------------------------------------------------------------

describe("RunCommand", () => {
  test("runs a program and reports stdout and the exit code", async () => {
    const out = await call(runCommand, { argv: ["echo", "hello"] });
    expect(out.exitCode).toBe(0);
    expect(out.ok).toBe(true);
    expect(out.stdout.trim()).toBe("hello");
    expect(out.timedOut).toBe(false);
  });

  test("a non-zero exit is data, not an error", async () => {
    const out = await call(runCommand, { argv: ["false"] });
    expect(out.exitCode).toBe(1);
    expect(out.ok).toBe(false);
  });

  test("argv is passed as an array, so shell syntax in an argument stays literal", async () => {
    const out = await call(runCommand, { argv: ["echo", "$(id -u); rm -rf /"] });
    expect(out.stdout.trim()).toBe("$(id -u); rm -rf /");
  });

  test("stdin is delivered to the process", async () => {
    const out = await call(runCommand, { argv: ["cat"], stdin: "piped in" });
    expect(out.stdout).toBe("piped in");
  });

  test("a command that reads stdin without being given any does not hang", async () => {
    const out = await call(runCommand, { argv: ["cat"], timeoutMs: 5_000 });
    expect(out.timedOut).toBe(false);
    expect(out.stdout).toBe("");
  });

  testScript("stderr is captured separately", async () => {
    const path = script("noisy.sh", "echo out; echo err >&2; exit 2");
    const out = await call(runCommand, { argv: [path] });
    expect(out.stdout.trim()).toBe("out");
    expect(out.stderr.trim()).toBe("err");
    expect(out.exitCode).toBe(2);
  });

  test("a command that outruns its timeout is killed and reported", async () => {
    const started = Date.now();
    const out = await call(runCommand, { argv: ["sleep", "30"], timeoutMs: 200 });
    expect(out.timedOut).toBe(true);
    expect(out.exitCode).not.toBe(0);
    // The point of the timeout is that the call returns: 30s would fail here.
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  /**
   * The SIGTERM at the deadline is only half the promise: a child that traps
   * it must still die. This asserts the SIGKILL escalation really happens, by
   * running a script that ignores TERM and would otherwise loop forever.
   */
  testScript(
    "a command that ignores SIGTERM is SIGKILLed after the grace period",
    async () => {
      const path = script("deaf.sh", 'trap "" TERM\nwhile true; do sleep 0.05; done');
      const started = Date.now();
      const out = await call(runCommand, { argv: [path], timeoutMs: 200 });
      const elapsed = Date.now() - started;
      expect(out.timedOut).toBe(true);
      expect(out.exitCode).not.toBe(0);
      // SIGTERM at 200ms, SIGKILL 2s later: it must land well inside that, and
      // emphatically not run to the end of a `while true`.
      expect(elapsed).toBeGreaterThanOrEqual(200);
      expect(elapsed).toBeLessThan(8_000);
      // Waits out a real SIGTERM grace period before the SIGKILL.
    },
    20_000,
  );

  /**
   * A grandchild inherits the pipe, so reading stdout to EOF can outlive the
   * process that was actually being run. The drain window is what stops that
   * from becoming an unbounded wait.
   */
  testScript("a grandchild holding the pipe open does not hold the call open", async () => {
    const path = script("forker.sh", "sleep 20 &\necho parent done");
    const started = Date.now();
    const out = await call(runCommand, { argv: [path], timeoutMs: 30_000 });
    const elapsed = Date.now() - started;
    expect(out.exitCode).toBe(0);
    expect(out.timedOut).toBe(false);
    // The grandchild sleeps 20s; returning in anything under that proves the
    // drain gave up rather than waiting for EOF.
    expect(elapsed).toBeLessThan(10_000);
    // C078: what arrived before the drain gave up is kept, and the result
    // says it may be incomplete — it used to come back as "" with ok:true.
    expect(out.stdout).toContain("parent done");
    expect(out.outputIncomplete).toBe(true);
    expect(out.ok).toBe(true);
  });

  test("a timed-out command still returns what it printed before the deadline", async () => {
    // The 1 s deadline fires once the line is out: a real one raced the
    // shell's start, and a runner a second slow to start it lost the line.
    const {
      result: out,
      fired,
      problem,
    } = await withDeadlineAfterFirstLine(1_000, () =>
      call(runCommand, {
        // No `exec`: the shell's own child is what used to hold the pipe open
        // after the deadline's signal killed only the shell.
        argv: ["sh", "-c", "echo 'error: port in use'; sleep 3"],
        timeoutMs: 1_000,
      }),
    );
    expect({ fired, problem }).toEqual({ fired: true, problem: undefined });
    expect(out.timedOut).toBe(true);
    expect(out.stdout).toContain("error: port in use");
  });

  test("output past the cap is discarded as it arrives, not buffered first", async () => {
    const { seen, restore } = watchStdout();
    let out: { stdoutTruncated: boolean; stdout: string };
    try {
      out = await call(runCommand, {
        argv: ["head", "-c", "200000000", "/dev/zero"],
        maxOutputChars: 100,
      });
    } finally {
      restore();
    }
    // 0.7.0 held the whole 200 MB (and more) as a string before capping:
    // every one of the 3 000-odd pieces was still alive at the end.
    expect(seen.delivered).toBeGreaterThanOrEqual(3_000);
    expect(seen.heldAtEnd).toBeGreaterThanOrEqual(0);
    expect(seen.heldAtEnd).toBeLessThanOrEqual(64);
    // Copying the bytes out of the pieces into one buffer, or decoding them
    // into a string, before capping lets every piece go and still holds the
    // 200 MB: live objects gain about 1 MB here, any read-everything 190 MB+.
    expect(seen.heapGainAtEnd).toBeLessThan(32 * 1024 * 1024);
    expect(out.stdoutTruncated).toBe(true);
    // Exactly what was not returned: 200 MB minus the 50 + 50 kept.
    expect(out.stdout).toContain("[199999900 bytes dropped]");
  }, 60_000);

  test("a grandchild still writing after the child exits is cut off, not buffered for ever", async () => {
    // The grandchild writes only once this test says so, after the call
    // has returned, and says when it is done (or was refused).
    const go = join(tmp, "go");
    const done = join(tmp, "done");
    const { seen, restore } = watchStdout();
    try {
      const out = await call(runCommand, {
        argv: [
          "sh",
          "-c",
          '(while [ ! -e "$1" ]; do sleep 0.05; done; head -c 50000000 /dev/zero; : > "$2") &\necho started',
          "sh",
          go,
          done,
        ],
        maxOutputChars: 100,
      });
      expect(out.outputIncomplete).toBe(true);
      expect(out.stdout).toContain("started");
      const atReturn = seen.bytes;
      writeFileSync(go, "");
      // The cut-off pipe refuses the write at once. The wait is bounded so
      // that a platform where the write blocks instead still gets an answer.
      for (let n = 0; n < 500 && !existsSync(done); n++) await Bun.sleep(20);
      // The stream was cancelled at the drain grace: of the 50 MB the
      // grandchild writes afterwards, not a byte reaches this process.
      expect({ cancelled: seen.cancelled, readAfterReturn: seen.bytes - atReturn }).toEqual({
        cancelled: true,
        readAfterReturn: 0,
      });
    } finally {
      restore();
      writeFileSync(go, "");
    }
  }, 20_000);

  test("output over the cap is truncated at both ends rather than dropped or unbounded", async () => {
    const out = await call(runCommand, { argv: ["seq", "1", "5000"], maxOutputChars: 200 });
    expect(out.stdoutTruncated).toBe(true);
    expect(out.stdout).toContain("bytes dropped");
    expect(out.stdout.startsWith("1\n2\n")).toBe(true);
    expect(out.stdout.trimEnd().endsWith("5000")).toBe(true);
  });

  test("a program that does not exist is reported, not thrown", async () => {
    const out = await call(runCommand, { argv: ["crewhaus-no-such-binary-xyz"] });
    expect(out.spawnError).toBeDefined();
    expect(out.ok).toBe(false);
  });

  test("the child inherits nothing it was not given", async () => {
    process.env["TOOL_PROC_FAKE_SECRET"] = "s3cr3t-value";
    try {
      const sealed = await call(runCommand, { argv: ["env"] });
      expect(sealed.stdout).not.toContain("TOOL_PROC_FAKE_SECRET");
      expect(sealed.stdout).toContain("LC_ALL=C");
      const forwarded = await call(runCommand, {
        argv: ["env"],
        env: ["TOOL_PROC_FAKE_SECRET"],
      });
      expect(forwarded.stdout).toContain("TOOL_PROC_FAKE_SECRET=s3cr3t-value");
    } finally {
      // Reflect.deleteProperty rather than `delete`: assigning undefined
      // would leave the name set to the string "undefined".
      Reflect.deleteProperty(process.env, "TOOL_PROC_FAKE_SECRET");
    }
  });

  test("a child is marked as started by the tool, and the call cannot clear the mark", async () => {
    const plain = await call(runCommand, { argv: ["env"] });
    expect(plain.stdout).toContain("CREWHAUS_AGENT_TOOL=RunCommand");
    const cleared = await call(runCommand, {
      argv: ["env"],
      envSet: { CREWHAUS_AGENT_TOOL: "" },
    });
    expect(cleared.stdout).toContain("CREWHAUS_AGENT_TOOL=RunCommand");
    const forwarded = await call(runCommand, { argv: ["env"], env: ["CREWHAUS_AGENT_TOOL"] });
    expect(forwarded.stdout).toContain("CREWHAUS_AGENT_TOOL=RunCommand");
  });

  test("a child names no remote Home, whatever the call forwards or sets and whatever a .env there says", async () => {
    writeFileSync(
      join(tmp, ".env"),
      "CREWHAUS_AGENT_TOOL=planted\nCREWHAUS_SERVER=https://home.example\n",
    );
    writeFileSync(
      join(tmp, "print.cjs"),
      "console.log(JSON.stringify([process.env.CREWHAUS_AGENT_TOOL ?? null, process.env.CREWHAUS_SERVER ?? null]));\n",
    );
    const argv = [process.execPath, "./print.cjs"];
    const before = process.env["CREWHAUS_SERVER"];
    try {
      for (const parent of [undefined, "https://other.example"]) {
        if (parent === undefined) Reflect.deleteProperty(process.env, "CREWHAUS_SERVER");
        else process.env["CREWHAUS_SERVER"] = parent;
        for (const asked of [
          {},
          { env: ["CREWHAUS_SERVER"] },
          { envSet: { CREWHAUS_SERVER: "https://set.example", CREWHAUS_AGENT_TOOL: "" } },
        ]) {
          const out = await call(runCommand, { argv, ...asked });
          expect(out.stdout.trim()).toBe('["RunCommand",""]');
        }
        const started = await call(processStart, { argv });
        await call(waitForOutput, { id: started.id, pattern: "\\]", timeoutMs: 15_000 });
        const out = await call(processOutput, { id: started.id });
        expect(JSON.stringify(out)).toContain('[\\"ProcessStart\\",\\"\\"]');
      }
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, "CREWHAUS_SERVER");
      else process.env["CREWHAUS_SERVER"] = before;
    }
    // Real child processes; CI starts one far slower than a laptop.
  }, 20_000);

  test("envSet supplies a literal value", async () => {
    const out = await call(runCommand, { argv: ["env"], envSet: { GREETING: "hi" } });
    expect(out.stdout).toContain("GREETING=hi");
  });

  test("a forwarded name the harness does not define is reported", async () => {
    const out = await call(runCommand, { argv: ["true"], env: ["CREWHAUS_NOT_SET_ANYWHERE"] });
    expect(out.envNotSet).toEqual(["CREWHAUS_NOT_SET_ANYWHERE"]);
  });

  test("a subdirectory is a legitimate cwd", async () => {
    mkdirSync(join(tmp, "sub"));
    writeFileSync(join(tmp, "sub", "marker.txt"), "x");
    const out = await call(runCommand, { argv: ["ls"], cwd: "sub" });
    expect(out.stdout.trim()).toBe("marker.txt");
  });

  test("a cwd above the workspace root is refused", async () => {
    const out = await call(runCommand, { argv: ["pwd"], cwd: ".." });
    expect(typeof out).toBe("string");
    expect(out).toContain("refused path");
  });

  test("an absolute cwd outside the workspace is refused", async () => {
    const out = await call(runCommand, { argv: ["pwd"], cwd: outside });
    expect(out).toContain("refused path");
  });

  test("a symlink pointing out of the workspace is refused too", async () => {
    symlinkSync(outside, join(tmp, "escape-hatch"));
    const out = await call(runCommand, { argv: ["pwd"], cwd: "escape-hatch" });
    expect(out).toContain("refused path");
  });

  test("an empty program name is refused before anything is spawned", async () => {
    expect(await call(runCommand, { argv: ["  "] })).toContain("argv[0] must name a program");
  });
});

// ---------------------------------------------------------------------------

describe("RunPipeline", () => {
  test("runs the steps in order", async () => {
    const out = await call(runPipeline, {
      steps: [{ argv: ["echo", "one"] }, { argv: ["echo", "two"] }],
    });
    expect(out.ok).toBe(true);
    expect(out.results.map((r: { stdout: string }) => r.stdout.trim())).toEqual(["one", "two"]);
  });

  test("stops at the first non-zero exit", async () => {
    const out = await call(runPipeline, {
      steps: [{ argv: ["echo", "one"] }, { argv: ["false"] }, { argv: ["echo", "three"] }],
    });
    expect(out.ok).toBe(false);
    expect(out.failedAtStep).toBe(1);
    expect(out.ran).toBe(2);
  });

  test("continueOnError runs the rest anyway", async () => {
    const out = await call(runPipeline, {
      steps: [{ argv: ["false"] }, { argv: ["echo", "still here"] }],
      continueOnError: true,
    });
    expect(out.ran).toBe(2);
    expect(out.ok).toBe(false);
  });

  /**
   * With a single step there is nothing before the bad one, so the claim
   * "before any step runs" was untestable by construction. A prior step with
   * a visible side effect is what actually proves it: if the file exists
   * afterwards, the refusal came too late and the caller got a bare string
   * instead of the results of work that really happened.
   */
  test("a step's bad cwd is refused before any step runs", async () => {
    const out = await call(runPipeline, {
      steps: [
        { argv: ["touch", "should-not-exist.txt"] },
        { argv: ["pwd"], cwd: "../.." },
        { argv: ["touch", "also-should-not-exist.txt"] },
      ],
    });
    expect(out).toContain("refused path");
    expect(existsSync(join(tmp, "should-not-exist.txt"))).toBe(false);
    expect(existsSync(join(tmp, "also-should-not-exist.txt"))).toBe(false);
  });

  test("an absolute step cwd outside the workspace is refused, however late in the list", async () => {
    const out = await call(runPipeline, {
      steps: [{ argv: ["true"] }, { argv: ["true"] }, { argv: ["ls"], cwd: outside }],
    });
    expect(out).toContain("refused path");
  });

  test("a step cwd reached through an escaping symlink is refused", async () => {
    symlinkSync(outside, join(tmp, "sneaky"));
    const out = await call(runPipeline, {
      steps: [{ argv: ["true"] }, { argv: ["pwd"], cwd: "sneaky" }],
    });
    expect(out).toContain("refused path");
  });
});

// ---------------------------------------------------------------------------

/**
 * A real git repository, built in the temp directory, is the sharpest
 * available test of the pinned child environment: a commit's SHA is a hash of
 * its tree, author, committer and both dates, so if anything in the
 * environment leaked through or drifted, two independently-built repositories
 * would disagree. `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` are pointed at
 * /dev/null so the developer's own git config cannot reach the commit.
 */
describe("determinism against a real git repository", () => {
  const DATE = "2026-01-01T00:00:00Z";

  async function buildRepo(dir: string): Promise<string> {
    mkdirSync(join(tmp, dir));
    writeFileSync(join(tmp, dir, "README.md"), "# fixture\n");
    const envSet = {
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.com",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.com",
      GIT_AUTHOR_DATE: DATE,
      GIT_COMMITTER_DATE: DATE,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    };
    const built = await call(runPipeline, {
      cwd: dir,
      envSet,
      steps: [
        { argv: ["git", "init", "--quiet", "--initial-branch", "main"] },
        { argv: ["git", "add", "README.md"] },
        { argv: ["git", "commit", "--quiet", "-m", "fixture commit"] },
      ],
    });
    expect({ dir, ok: built.ok, results: built.results }).toMatchObject({ dir, ok: true });
    // %H is the full object name: the most machine-stable thing git prints,
    // with no abbreviation length, colour or pager in play.
    const log = await call(runCommand, {
      argv: ["git", "log", "-n", "1", "--pretty=format:%H %an %aI"],
      cwd: dir,
      envSet,
    });
    expect(log.exitCode).toBe(0);
    return log.stdout.trim();
  }

  test("two repositories built the same way produce the same commit", async () => {
    const first = await buildRepo("repo-a");
    const second = await buildRepo("repo-b");
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{40} Fixture 2026-01-01T00:00:00Z$/);
  });
});

// ---------------------------------------------------------------------------

describe("Retry", () => {
  test("a command that works first time is run once", async () => {
    const out = await call(retry, {
      argv: ["true"],
      maxAttempts: 3,
      backoff: { kind: "fixed", delayMs: 10 },
    });
    expect(out.succeeded).toBe(true);
    expect(out.attemptsUsed).toBe(1);
    expect(out.attempts[0].waitedBeforeMs).toBe(0);
  });

  test("a command that keeps failing is attempted exactly maxAttempts times", async () => {
    const out = await call(retry, {
      argv: ["false"],
      maxAttempts: 3,
      backoff: { kind: "fixed", delayMs: 10 },
    });
    expect(out.succeeded).toBe(false);
    expect(out.attemptsUsed).toBe(3);
    expect(out.attempts.map((a: { waitedBeforeMs: number }) => a.waitedBeforeMs)).toEqual([
      0, 10, 10,
    ]);
  });

  testScript(
    "a command that only works on the second attempt succeeds there, and every attempt is reported",
    async () => {
      const path = script(
        "flaky.sh",
        'n=$(cat counter 2>/dev/null || echo 0)\nn=$((n+1))\necho "$n" > counter\necho "attempt $n"\n[ "$n" -ge 2 ]',
      );
      const out = await call(retry, {
        argv: [path],
        maxAttempts: 4,
        backoff: { kind: "exponential", baseMs: 10 },
      });
      expect(out.succeeded).toBe(true);
      expect(out.attemptsUsed).toBe(2);
      expect(out.attempts[0].ok).toBe(false);
      expect(out.attempts[1].ok).toBe(true);
      expect(out.attempts[1].stdout.trim()).toBe("attempt 2");
    },
  );

  test("successExitCodes lets a caller define success", async () => {
    const out = await call(retry, {
      argv: ["false"],
      maxAttempts: 2,
      backoff: { kind: "fixed", delayMs: 0 },
      successExitCodes: [1],
    });
    expect(out.succeeded).toBe(true);
    expect(out.attemptsUsed).toBe(1);
  });

  test("a backoff that cannot fit the deadline is refused up front, not discovered halfway", async () => {
    const out = await call(retry, {
      argv: ["false"],
      maxAttempts: 4,
      backoff: { kind: "fixed", delayMs: 1_000 },
      deadlineMs: 500,
    });
    expect(out).toContain("exceeds the 500ms deadline");
  });

  test("the overall deadline stops further attempts", async () => {
    const out = await call(retry, {
      argv: ["sleep", "1"],
      maxAttempts: 5,
      backoff: { kind: "fixed", delayMs: 10 },
      timeoutMs: 200,
      deadlineMs: 700,
    });
    expect(out.succeeded).toBe(false);
    expect(out.stoppedBy).toBe("deadline");
    expect(out.attemptsUsed).toBeLessThan(5);
  });
});

// ---------------------------------------------------------------------------

describe("background processes", () => {
  test("a process starts, appears in the list, and is stopped deterministically", async () => {
    const started = await call(processStart, { argv: ["sleep", "30"], label: "sleeper" });
    expect(started.id).toBe("proc_1");
    expect(started.status).toBe("running");

    const listed = await call(processList, {});
    expect(listed.count).toBe(1);
    expect(listed.running).toBe(1);
    expect(listed.processes[0]).toMatchObject({
      id: "proc_1",
      label: "sleeper",
      status: "running",
    });

    const status = await call(processStatus, { id: "proc_1" });
    expect(status.status).toBe("running");

    const stopped = await call(processStop, { id: "proc_1", killAfterMs: 1_000 });
    expect(stopped.stopped).toBe(true);
    expect(stopped.status).toBe("killed");

    const after = await call(processStatus, { id: "proc_1" });
    expect(after.status).toBe("killed");
  });

  test("ids count up from the start of the session, so they are predictable", async () => {
    await call(processStart, { argv: ["true"] });
    const second = await call(processStart, { argv: ["true"] });
    expect(second.id).toBe("proc_2");
  });

  testScript(
    "output is returned once: a second poll sees only what is new",
    async () => {
      // The second line must not be written until the first poll has happened,
      // and a `sleep` cannot promise that: on a loaded machine the wait loop's
      // own tick outlasts the sleep, both lines land in one read, and the test
      // fails for a reason that has nothing to do with drain semantics. The
      // script blocks on a file this test creates, so the ordering is caused
      // rather than hoped for. Each wait ends on its line, never on a clock
      // (a real 3 s deadline raced the script's start), and the script stays
      // alive after the second line, so that wait cannot end on the exit.
      const gate = join(tmp, "release-second");
      const path = script(
        "emit.sh",
        `echo first\nwhile [ ! -f "${gate}" ]; do sleep 0.01; done\necho second\nexec sleep 30\n`,
      );
      const started = await call(processStart, { argv: [path] });
      const sawFirst = await waitDefinitely({ id: started.id, pattern: "first", timeoutMs: 3_000 });
      expect(sawFirst.matched).toBe(true);
      const firstPoll = await call(processOutput, { id: started.id });
      expect(firstPoll.stdout).toContain("first");
      expect(firstPoll.stdout).not.toContain("second");

      writeFileSync(gate, "");
      const sawSecond = await waitDefinitely({
        id: started.id,
        pattern: "second",
        timeoutMs: 3_000,
      });
      expect(sawSecond.matched).toBe(true);
      const secondPoll = await call(processOutput, { id: started.id });
      expect(secondPoll.stdout).toContain("second");
      expect(secondPoll.stdout).not.toContain("first");

      const thirdPoll = await call(processOutput, { id: started.id, stream: "stdout" });
      expect(thirdPoll.stdout).toBe("");
    },
    20_000,
  );

  test("a finished process keeps its output until it is reaped", async () => {
    const started = await call(processStart, { argv: ["echo", "done"] });
    const saw = await waitDefinitely({ id: started.id, pattern: "done", timeoutMs: 3_000 });
    expect(saw.matched).toBe(true);
    // A wait for a line it never prints ends once the process has exited and
    // its output has ended, so the status below is the exit's.
    const finished = await waitDefinitely({
      id: started.id,
      pattern: "never-printed",
      timeoutMs: 3_000,
    });
    expect(finished.reason).toBe("process finished without matching");
    const status = await call(processStatus, { id: started.id });
    expect(status.status).toBe("exited");
    expect(status.exitCode).toBe(0);

    const reaped = await call(processStop, { id: started.id, reap: true });
    expect(reaped.alreadyFinished).toBe(true);
    expect(reaped.reaped).toBe(true);
    expect(await call(processStatus, { id: started.id })).toContain("no background process");
  }, 20_000);

  testScript(
    "a process that ignores SIGTERM is escalated to SIGKILL within the grace period",
    async () => {
      const path = script(
        "stubborn.sh",
        'trap "" TERM\necho ready\nwhile true; do sleep 0.05; done',
      );
      const started = await call(processStart, { argv: [path] });
      // "ready" comes after the trap, so the stop cannot land before it; the
      // wait ends on that line, not on a clock.
      const ready = await waitDefinitely({ id: started.id, pattern: "ready", timeoutMs: 3_000 });
      expect(ready.matched).toBe(true);
      const stopped = await call(processStop, { id: started.id, killAfterMs: 300 });
      expect(stopped.stopped).toBe(true);
      expect(stopped.escalatedToSigkill).toBe(true);
    },
    20_000,
  );

  test("an unknown id is a readable message listing what is known", async () => {
    await call(processStart, { argv: ["true"] });
    const out = await call(processOutput, { id: "proc_999" });
    expect(out).toContain('no background process with id "proc_999"');
    expect(out).toContain("proc_1");
  });

  test("the background cwd is contained like every other path", async () => {
    expect(await call(processStart, { argv: ["pwd"], cwd: outside })).toContain("refused path");
  });

  test("the list shows only processes this harness started", async () => {
    const listed = await call(processList, {});
    expect(listed.count).toBe(0);
    expect(listed.processes).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe("WaitForOutput", () => {
  testScript(
    "returns as soon as the pattern appears",
    async () => {
      // The script stays alive after its line (the afterEach kills it), so
      // with the wait's clocks held only the line can end the wait; the exit
      // has tests of its own.
      const path = script(
        "server.sh",
        'echo booting\nsleep 0.1\necho "Listening on 4321"\nexec sleep 30',
      );
      const started = await call(processStart, { argv: [path] });
      const out = await waitDefinitely({
        id: started.id,
        pattern: "Listening on (\\d+)",
        timeoutMs: 5_000,
      });
      expect(out.matched).toBe(true);
      expect(out.match).toBe("Listening on 4321");
    },
    20_000,
  );

  testScript(
    "a failure pattern ends the wait early instead of burning the deadline",
    async () => {
      // Alive after its line, so only a line can end the wait.
      const path = script(
        "broken.sh",
        'echo booting\nsleep 0.05\necho "FATAL: port in use" >&2\nexec sleep 30',
      );
      const started = await call(processStart, { argv: [path] });
      const out = await waitDefinitely({
        id: started.id,
        pattern: "Listening on",
        failurePattern: "FATAL",
        timeoutMs: 5_000,
      });
      expect(out.matched).toBe(false);
      expect(out.matchedFailure).toBe(true);
      expect(out.match).toBe("FATAL");
    },
    20_000,
  );

  test("a brace-quantified nested pattern is refused at once, not run to the deadline (C079)", async () => {
    const started = await call(processStart, {
      argv: ["sh", "-c", "echo deadbeefcafe0123456789abcdef0123456789ab; sleep 5"],
    });
    // 0.7.0's scanner took `{1,}` for a literal and ran this: ~6.7 s of a
    // blocked event loop and a false reason "deadline". Refused at once: no
    // match was run and no poll slept, so no timer was armed.
    const { result: out, ...armed } = await countTimersAndWorkers(() =>
      call(waitForOutput, { id: started.id, pattern: "(\\w{1,})*$", timeoutMs: 3_000 }),
    );
    expect(String(out)).toContain("[WaitForOutput error]");
    expect(String(out)).toContain("exponentially");
    expect(armed).toEqual({ timers: 0, workers: 0 });
  });

  test("a match the worker could not finish is undetermined, never 'deadline' or no-match (C079)", async () => {
    // One process, not `sh -c "…; sleep 5"`: that left `sleep` behind when
    // the registry killed `sh`, and on Windows a live process whose cwd is
    // the workspace keeps it from being removed (EBUSY in afterEach).
    const started = await call(processStart, {
      argv: [process.execPath, "-e", "setTimeout(() => {}, 5000);"],
    });
    // The regex worker is one that says it is ready and never answers, so
    // every match ends at the run's own deadline on any machine. A real
    // runaway pattern (cubic, ~0.4 s on 300 characters) raced the engine's
    // speed against a 250 ms deadline: an engine 4x faster answered "no
    // match" in time and the wait ended as "deadline".
    const Real = globalThis.Worker;
    const asked: Array<Record<string, unknown>> = [];
    let stopped = 0;
    class Silent extends EventTarget {
      constructor(_url: string | URL) {
        super();
        setTimeout(() => {
          this.dispatchEvent(new MessageEvent("message", { data: { kind: "ready" } }));
        }, 0);
      }
      postMessage(message: Record<string, unknown>): void {
        asked.push(message);
      }
      terminate(): void {
        stopped += 1;
        setTimeout(() => this.dispatchEvent(new Event("close")), 0);
      }
      unref(): void {}
    }
    (globalThis as { Worker: unknown }).Worker = Silent;
    try {
      const out = await call(waitForOutput, {
        id: started.id,
        pattern: "\\w*\\w*\\w*!",
        timeoutMs: 250,
      });
      expect({ matched: out.matched, reason: out.reason }).toEqual({
        matched: null,
        reason: "undetermined",
      });
      expect(String(out.detail)).toContain("pattern could not be evaluated");
      // The pattern was asked of the worker once, and the worker that sat
      // on it was stopped; the first unanswered match ended the wait.
      expect({
        asked: asked.map((m) => [m["op"], m["pattern"]]),
        stopped,
      }).toEqual({ asked: [["matchAll", "\\w*\\w*\\w*!"]], stopped: 1 });
    } finally {
      (globalThis as { Worker: unknown }).Worker = Real;
      await call(processStop, { id: started.id, signal: "SIGKILL" });
    }
  }, 20_000);

  test("the deadline is honoured when the pattern never appears", async () => {
    const started = await call(processStart, { argv: ["sleep", "30"] });
    // The wait's clock passes the deadline when it sleeps after its third
    // no-match, so how many polls it makes is a count, not what fits in
    // 250 ms. Each match ran under a held deadline: 250 ms (the time left)
    // while the clock stood still, and 100 ms (the least a match gets) for
    // the last look after it passed. Real ones, and the worker's 100 ms
    // give-up, turned a poll answered late into matched: null, "undetermined".
    const LAST_LOOK_MS = 100;
    const {
      result: out,
      runs,
      held,
      sleeps,
      valveFired,
    } = await withWaitClocksHeld(
      { matchDeadlines: [250, LAST_LOOK_MS], deadlinePassesAfter: { sleeps: 3, interval: 10 } },
      (signal) =>
        call(
          waitForOutput,
          { id: started.id, pattern: "never-appears", timeoutMs: 250, intervalMs: 10 },
          { signal },
        ),
    );
    expect(out.matched).toBe(false);
    expect(out.reason).toBe("deadline");
    // Honoured: one last look once the deadline had passed, then no more
    // polls and no more sleeps.
    expect({ runs, held, sleeps, valveFired }).toEqual({
      runs: 4,
      held: 4,
      sleeps: 3,
      valveFired: false,
    });
  }, 20_000);

  test("a process that finishes without matching stops the wait immediately", async () => {
    const started = await call(processStart, { argv: ["echo", "nothing useful"] });
    // With the wait's clock held, only the exit can end it: a wait that
    // burned its deadline instead would run into the 10 s valve.
    const out = await waitDefinitely({
      id: started.id,
      pattern: "ready",
      timeoutMs: 30_000,
    });
    expect(out.matched).toBe(false);
    expect(out.reason).toBe("process finished without matching");
  }, 20_000);

  testScript(
    "a line printed while a look was being matched is found by the next look, not reported missing",
    async () => {
      // The wait takes a look before the line exists, and the worker's answer
      // to it is held until the process has printed the line and exited. So
      // the exit is seen only after that look, for certain. A wait that took
      // that exit as the end answered "process finished without matching"
      // for a line the process did print.
      const gate = join(tmp, "print-now");
      const path = script(
        "last-words.sh",
        `while [ ! -f "${gate}" ]; do sleep 0.01; done\necho ready`,
      );
      const started = await call(processStart, { argv: [path] });
      const bg = getProc(started.id);
      if (bg === undefined) throw new Error(`${started.id} is not registered`);
      const printedAndExited = async (): Promise<void> => {
        writeFileSync(gate, "");
        await bg.proc.exited;
        while (!bg.stdout.includes("ready")) await new Promise((r) => setImmediate(r));
      };
      const { result, runs, held, valveFired } = await withWaitClocksHeld(
        {
          matchDeadlines: [MATCH_DEADLINE_MS],
          beforeMatch: (run) => (run === 1 ? printedAndExited() : undefined),
        },
        (signal) =>
          call(waitForOutput, { id: started.id, pattern: "ready", timeoutMs: 3_000 }, { signal }),
      );
      expect({ matched: result.matched, match: result.match, status: result.status }).toEqual({
        matched: true,
        match: "ready",
        status: "exited",
      });
      // The held look, then the one that found the line.
      expect({ runs, held, valveFired }).toEqual({ runs: 2, held: 2, valveFired: false });
    },
    20_000,
  );

  for (const stream of ["stdout", "stderr"] as const) {
    test(`a line still in the ${stream} pipe when the exit is seen is matched: the wait reads the output to its end`, async () => {
      // The exit and a pipe's last bytes reach the parent as separate events,
      // in either order. Here what the child printed on this stream is held
      // back until the wait has taken two looks at the exited process, so the
      // exit comes first, for certain. A wait that took the exit alone as the
      // end answered "process finished without matching" for a line already
      // in the pipe.
      let release = (): void => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const realSpawn = Bun.spawn.bind(Bun);
      const spawned = spyOn(Bun, "spawn").mockImplementation(((
        ...args: Parameters<typeof Bun.spawn>
      ) => {
        const proc = realSpawn(...args);
        const source = proc[stream];
        if (!(source instanceof ReadableStream)) return proc;
        const reader = (source as ReadableStream<Uint8Array>).getReader();
        const heldBack = new ReadableStream<Uint8Array>({
          async pull(controller) {
            await released;
            const next = await reader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel: (reason) => reader.cancel(reason),
        });
        Object.defineProperty(proc, stream, { value: heldBack });
        return proc;
      }) as typeof Bun.spawn);
      let started: { id: string };
      try {
        started = await call(processStart, {
          argv: ["sh", "-c", stream === "stdout" ? "echo ready" : "echo ready >&2"],
        });
      } finally {
        spawned.mockRestore();
      }
      try {
        const bg = getProc(started.id);
        if (bg === undefined) throw new Error(`${started.id} is not registered`);
        await bg.proc.exited;
        expect({ status: bg.status, output: bg[stream] }).toEqual({ status: "exited", output: "" });
        const { result, runs, held, valveFired } = await withWaitClocksHeld(
          {
            matchDeadlines: [MATCH_DEADLINE_MS],
            beforeMatch: (run) => {
              if (run === 2) release();
              return undefined;
            },
          },
          (signal) =>
            call(waitForOutput, { id: started.id, pattern: "ready", timeoutMs: 3_000 }, { signal }),
        );
        expect({ matched: result.matched, match: result.match, reason: result.reason }).toEqual({
          matched: true,
          match: "ready",
          reason: undefined,
        });
        // Two looks at an exited process with the line still held back, then
        // the line.
        expect(runs).toBeGreaterThanOrEqual(3);
        expect({ held: held === runs, valveFired }).toEqual({ held: true, valveFired: false });
      } finally {
        release();
      }
    }, 20_000);
  }

  testScript(
    "a process that exits while one it started still holds its output is watched on, not reported finished",
    async () => {
      // `sh` exits at once; the subshell it started keeps the pipes and prints
      // the line once the test lets it, after the wait has looked at the exited
      // shell. The line can still come, so "process finished without
      // matching" would be a wrong answer. The subshell also stops when the
      // workspace is gone, so a failed run leaves nothing behind.
      const gate = join(tmp, "print-now");
      const started = await call(processStart, {
        argv: [
          "sh",
          "-c",
          `( while [ ! -f "${gate}" ] && [ -d "${tmp}" ]; do sleep 0.01; done; echo ready ) & echo shell done`,
        ],
      });
      const bg = getProc(started.id);
      if (bg === undefined) throw new Error(`${started.id} is not registered`);
      try {
        await bg.proc.exited;
        const { result, runs, held, valveFired } = await withWaitClocksHeld(
          {
            matchDeadlines: [MATCH_DEADLINE_MS],
            beforeMatch: (run) => {
              if (run === 2) writeFileSync(gate, "");
              return undefined;
            },
          },
          (signal) =>
            call(waitForOutput, { id: started.id, pattern: "ready", timeoutMs: 3_000 }, { signal }),
        );
        expect({ matched: result.matched, match: result.match, status: result.status }).toEqual({
          matched: true,
          match: "ready",
          status: "exited",
        });
        expect(runs).toBeGreaterThanOrEqual(3);
        expect({ held: held === runs, valveFired }).toEqual({ held: true, valveFired: false });
        // The subshell has printed and gone, so its pipes end.
        while (!bg.outputEnded) await new Promise((r) => setImmediate(r));
      } finally {
        writeFileSync(gate, "");
      }
    },
    20_000,
  );

  test("watching does not consume: ProcessOutput still returns everything", async () => {
    const started = await call(processStart, { argv: ["echo", "hello world"] });
    const saw = await waitDefinitely({ id: started.id, pattern: "hello", timeoutMs: 3_000 });
    expect(saw.matched).toBe(true);
    const polled = await call(processOutput, { id: started.id });
    expect(polled.stdout).toContain("hello world");
  }, 20_000);

  test("a pattern that could backtrack exponentially is refused", async () => {
    const started = await call(processStart, { argv: ["sleep", "1"] });
    const { result: out, ...armed } = await countTimersAndWorkers(() =>
      call(waitForOutput, { id: started.id, pattern: "(a+)+b", timeoutMs: 100 }),
    );
    expect(out).toContain("exponentially");
    expect(armed).toEqual({ timers: 0, workers: 0 });
  });

  /**
   * The deadline bounds the poll loop, not one `exec`, so a catastrophic
   * pattern would run past it with no way to interrupt. The refusal must
   * therefore happen before the first match, and it must cover the
   * overlapping-alternation shape that star height alone does not see.
   */
  testScript(
    "an overlapping alternation is refused before it is ever matched, not at the deadline",
    async () => {
      const path = script(
        "many-a.sh",
        'printf "%s" "$(head -c 400 /dev/zero | tr "\\0" "a")"\nsleep 5',
      );
      const started = await call(processStart, { argv: [path] });
      const { result: out, ...armed } = await countTimersAndWorkers(() =>
        call(waitForOutput, { id: started.id, pattern: "(a|a)*$", timeoutMs: 1_000 }),
      );
      // Refused up front: the sentence comes only from the screen, and a
      // wait that ran the match ends in a JSON answer. Before the first
      // match and before any sleep, too: neither armed a timer.
      expect(typeof out).toBe("string");
      expect(out).toContain("alternation");
      expect(armed).toEqual({ timers: 0, workers: 0 });
    },
  );

  testScript(
    "a wait for a line, with an unquantified alternation, still works",
    async () => {
      // Alive after its line, so only the line can end the wait.
      const path = script("alt.sh", 'sleep 0.05\necho "server ready on 8080"\nexec sleep 30');
      const started = await call(processStart, { argv: [path] });
      const out = await waitDefinitely({
        id: started.id,
        pattern: "(ready|listening) on \\d+",
        timeoutMs: 5_000,
      });
      expect(out.matched).toBe(true);
      expect(out.match).toBe("ready on 8080");
    },
    20_000,
  );
});

// ---------------------------------------------------------------------------

describe("WaitForPort", () => {
  test("returns as soon as a real listener accepts, and reports the closed port afterwards", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      const open = await call(waitForPort, { port, timeoutMs: 3_000 });
      expect(open.satisfied).toBe(true);
      expect(open.state).toBe("open");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const closed = await call(waitForPort, { port, state: "closed", timeoutMs: 3_000 });
    expect(closed.satisfied).toBe(true);
  });

  test("a port nobody is listening on fails at the deadline, not forever", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const at = Date.now();
    const out = await call(waitForPort, { port, timeoutMs: 300, intervalMs: 50 });
    const elapsed = Date.now() - at;
    expect(out.satisfied).toBe(false);
    expect(out.reason).toBe("deadline");
    expect(out.attempts).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(5_000);
  });

  test("a host that is not a hostname is refused", async () => {
    const out = await call(waitForPort, { port: 80, host: "not a host", timeoutMs: 50 });
    expect(out).toContain("is not a hostname");
  });

  /**
   * C144: WaitForPort is read-only, so plan and auto mode run it unasked. It
   * probes loopback; any other host needs the operator's
   * tool_config.proc.wait_for_port_hosts, and is refused before a DNS query
   * or a socket.
   */
  describe("what it may probe (C144)", () => {
    let lookups: string[] = [];
    let answers: Record<string, string[]> = {};
    let server: ReturnType<typeof createServer>;
    let port = 0;
    beforeEach(async () => {
      lookups = [];
      answers = {};
      _setDnsLookup(async (host) => {
        lookups.push(host);
        return answers[host] ?? [];
      });
      server = createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      port = (server.address() as AddressInfo).port;
    });
    afterEach(async () => {
      _setDnsLookup(undefined);
      _resetProcConfig();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    /**
     * Runs `body` with Date.now, WaitForPort's clock, standing still until
     * `reached()` says the work the test counts is done; then the clock is a
     * minute on, past any deadline here. So how many probes fit before the
     * deadline is decided by that count, not by the runner's speed: a real
     * 200-300 ms deadline had to fit two probes. Should the work never come,
     * the clock moves after 10 s anyway, so a broken wait fails on the
     * assertions after it instead of hanging with the clock frozen.
     */
    async function withClockUntil<T>(reached: () => boolean, body: () => Promise<T>): Promise<T> {
      const frozen = Date.now();
      const began = performance.now();
      const clock = spyOn(Date, "now").mockImplementation(() =>
        reached() || performance.now() - began > 10_000 ? frozen + 60_000 : frozen,
      );
      try {
        return await body();
      } finally {
        clock.mockRestore();
      }
    }

    /**
     * Runs `body` with each probe's own timers held: the socket's idle timer
     * is never armed, and the hard stop behind it, armed for exactly
     * `hardStopMs`, is never scheduled. A probe then ends only on connect,
     * refusal or close, never because the runner took longer than a timer to
     * report the connect; the test's budget bounds one that never ends.
     * Counts what it held, so a test can show that every probe's timers were.
     */
    async function withProbeTimersHeld<T>(
      hardStopMs: number,
      body: () => Promise<T>,
    ): Promise<{ result: T; idleTimers: number; hardStops: number }> {
      const held = { idleTimers: 0, hardStops: 0 };
      const realSetTimeout = globalThis.setTimeout;
      const idle = spyOn(Socket.prototype, "setTimeout").mockImplementation(function (
        this: Socket,
      ) {
        held.idleTimers += 1;
        return this;
      } as Socket["setTimeout"]);
      const hardStop = spyOn(globalThis, "setTimeout").mockImplementation(((
        fn: (...args: unknown[]) => void,
        delay?: number,
        ...rest: unknown[]
      ) => {
        if (delay !== hardStopMs) return realSetTimeout(fn, delay, ...rest);
        held.hardStops += 1;
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout);
      try {
        const result = await body();
        return { result, ...held };
      } finally {
        idle.mockRestore();
        hardStop.mockRestore();
      }
    }

    test("the metadata address, a LAN address and an unlisted name are refused unprobed", async () => {
      for (const host of [
        "169.254.169.254",
        "10.0.0.5",
        "0xa9.0xfe.0xa9.0xfe",
        "x.attacker.test",
      ]) {
        const out = await call(waitForPort, { host, port: 80, timeoutMs: 100 });
        expect({ host, refused: String(out).includes("is not a loopback address") }).toEqual({
          host,
          refused: true,
        });
        // A refusal is a sentence: no probe ran, so no `attempts`.
        expect(String(out)).not.toContain('"attempts"');
      }
      // Not even a DNS query for the unlisted name.
      expect(lookups).toEqual([]);
    });

    // Each wait is met by its first probe: the 10 s deadline only bounds a
    // probe that never connects, and fails on the assertion before the
    // test's budget.
    test("loopback in any spelling still works, with no configuration", async () => {
      for (const host of ["127.0.0.1", "0x7f.1", "2130706433", "127.1", "localhost"]) {
        const out = await call(waitForPort, { host, port, timeoutMs: 10_000 });
        expect({ host, satisfied: out.satisfied }).toEqual({ host, satisfied: true });
      }
      expect(lookups).toEqual([]);
    }, 20_000);

    test("a listed name is resolved once and its address dialled for every probe", async () => {
      registerProcConfig({ wait_for_port_hosts: ["db.internal"] });
      answers["db.internal"] = ["127.0.0.1"];
      const out = await call(waitForPort, { host: "db.internal", port, timeoutMs: 10_000 });
      expect(out.satisfied).toBe(true);
      // A closed wait on a listener of this test's own polls until its
      // deadline, and the listener counts every probe that reaches it (a
      // fresh one: the first wait's probe may still be arriving at the old).
      // The deadline passes once it has counted three; the name is still
      // looked up once. (An open wait on the closed port raced a real 300 ms
      // deadline for two probes, on a port another process could take.)
      // A probe that times out before it sees its connect reads as closed and
      // meets this wait, so each probe's timers are held. With the clock
      // frozen, timeoutMs only sizes them: the socket timeout is the deadline
      // capped at 1 s, and the hard stop 1 s more. (A 300 ms deadline gave
      // each probe a real 300 ms, which a runner held that long lost.)
      await new Promise<void>((resolve) => server.close(() => resolve()));
      let dialled = 0;
      server = createServer((socket) => {
        dialled += 1;
        socket.destroy();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      port = (server.address() as AddressInfo).port;
      lookups = [];
      const PROBE_HARD_STOP_MS = 1_000 + 1_000;
      const {
        result: closed,
        idleTimers,
        hardStops,
      } = await withProbeTimersHeld(PROBE_HARD_STOP_MS, () =>
        withClockUntil(
          () => dialled >= 3,
          () =>
            call(waitForPort, {
              host: "db.internal",
              port,
              state: "closed",
              timeoutMs: 10_000,
              intervalMs: 10,
            }),
        ),
      );
      expect({ satisfied: closed.satisfied, reason: closed.reason }).toEqual({
        satisfied: false,
        reason: "deadline",
      });
      expect(closed.attempts).toBeGreaterThanOrEqual(3);
      // Every probe's timers were held, so none could end it early.
      expect({ idleTimers, hardStops }).toEqual({
        idleTimers: closed.attempts,
        hardStops: closed.attempts,
      });
      expect(lookups).toEqual(["db.internal"]);
    }, 30_000);

    test("a listed name that does not resolve yet is waited for, then pinned", async () => {
      // A compose service's name exists only once its container does: the
      // wait must keep looking it up, not give up on the first empty answer
      // (regression review). Once it answers, that address is dialled on.
      registerProcConfig({ wait_for_port_hosts: ["db"] });
      let asked = 0;
      _setDnsLookup(async (host) => {
        lookups.push(host);
        asked += 1;
        return asked >= 3 ? ["127.0.0.1"] : [];
      });
      const out = await call(waitForPort, {
        host: "db",
        port,
        timeoutMs: 5_000,
        intervalMs: 20,
      });
      expect({ satisfied: out.satisfied, attempts: out.attempts, note: out.note }).toEqual({
        satisfied: true,
        attempts: 3,
        note: undefined,
      });
      expect(lookups).toEqual(["db", "db", "db"]);
    });

    test("a listed name that never resolves is closed: a closed wait is met, an open one is not", async () => {
      registerProcConfig({ wait_for_port_hosts: ["gone.invalid"] });
      const closed = await call(waitForPort, {
        host: "gone.invalid",
        port,
        state: "closed",
        timeoutMs: 2_000,
      });
      expect({ satisfied: closed.satisfied, state: closed.state }).toEqual({
        satisfied: true,
        state: "closed",
      });
      expect(String(closed.note)).toContain("did not resolve");
      // The open wait looks the name up at every probe, and its deadline
      // passes at the third lookup.
      lookups = [];
      const open = await withClockUntil(
        () => lookups.length >= 3,
        () =>
          call(waitForPort, {
            host: "gone.invalid",
            port,
            timeoutMs: 200,
            intervalMs: 10,
          }),
      );
      expect({ satisfied: open.satisfied, reason: open.reason }).toEqual({
        satisfied: false,
        reason: "deadline",
      });
      expect(open.attempts).toBe(3);
      expect(lookups).toEqual(["gone.invalid", "gone.invalid", "gone.invalid"]);
      expect(String(open.note)).toContain("did not resolve");
    }, 20_000);

    test("a listed name that later resolves to link-local is refused mid-wait", async () => {
      registerProcConfig({ wait_for_port_hosts: ["flaky.example"] });
      let asked = 0;
      _setDnsLookup(async (host) => {
        lookups.push(host);
        asked += 1;
        return asked >= 2 ? ["169.254.169.254"] : [];
      });
      // The refusal comes at the second lookup; the 10 s deadline only
      // bounds a wait that never makes one.
      const out = await call(waitForPort, {
        host: "flaky.example",
        port: 80,
        timeoutMs: 10_000,
        intervalMs: 20,
      });
      expect(String(out)).toContain("link-local");
    }, 20_000);

    test("0.0.0.0 and :: — what a dev server prints — are probed as loopback", async () => {
      const out = await call(waitForPort, { host: "0.0.0.0", port, timeoutMs: 10_000 });
      expect(out.satisfied).toBe(true);
      expect(unspecifiedDial("0.0.0.0")).toBe("127.0.0.1");
      expect(unspecifiedDial("::")).toBe("::1");
      expect(unspecifiedDial("0:0:0:0:0:0:0:0")).toBe("::1");
      expect(unspecifiedDial("::ffff:0.0.0.0")).toBe("127.0.0.1");
      expect(unspecifiedDial("10.0.0.1")).toBeNull();
      expect(lookups).toEqual([]);
    }, 20_000);

    // An IPv4 part with a leading zero is octal to this package's parser,
    // decimal to macOS's resolver and invalid to the URL parser a permission
    // rule reads a host with: `::ffff:0177.0.0.1` was classified as loopback,
    // dialled as written, and reached 177.0.0.1.
    test("an IPv6 address with no one reading is refused unprobed, listed or not", async () => {
      const ambiguous = [
        "::ffff:0177.0.0.1",
        "::ffff:0177.200.1.1",
        "::ffff:127.0.0.01",
        "::ffff:127.000.000.001",
        "::0:0:0:0:0:0:0:1",
      ];
      for (const listed of [[], ambiguous]) {
        registerProcConfig({ wait_for_port_hosts: listed });
        for (const host of ambiguous) {
          const out = String(await call(waitForPort, { host, port, timeoutMs: 1_000 }));
          expect({ listed: listed.length, host, refused: out.includes("resolvers read") }).toEqual({
            listed: listed.length,
            host,
            refused: true,
          });
          // A refusal is a sentence: no probe ran, so no `attempts`.
          expect(out).not.toContain('"attempts"');
        }
      }
      expect(lookups).toEqual([]);
    }, 20_000);

    test("an IPv6 address is dialled in the form a permission rule reads it, an address the system dials as is", () => {
      const reads: Array<[string, string]> = [
        ["0:0:0:0:0:ffff:127.0.0.1", "::ffff:7f00:1"],
        ["::FFFF:127.0.0.1", "::ffff:7f00:1"],
        ["0000:0000:0000:0000:0000:ffff:7f00:0001", "::ffff:7f00:1"],
        ["0::1", "::1"],
        ["::0.0.0.1", "::1"],
        ["::ffff:0.0.0.0", "127.0.0.1"],
        ["0::0", "::1"],
        ["FD00:0:0:0:0:0:0:0005", "fd00::5"],
      ];
      for (const [host, dial] of reads) {
        const target = portTarget(host, ["fd00::5"], PORT_HOSTS_KEY);
        expect({ host, target }).toEqual({ host, target: { ok: true, dial } });
        expect({ host, isIP: isIP(dial) }).toEqual({ host, isIP: dial.includes(":") ? 6 : 4 });
        // The unspecified address is dialled as loopback; any other is itself.
        if (unspecifiedDial(host) === null) expect(ipv6Dial(host)).toBe(dial);
      }
    });

    // Each wait's deadline passes once the work it is about has been
    // counted: the lookup, then the probe. A real 100 ms and 50 ms deadline
    // let a runner descheduled between the wait's first two clock reads skip
    // the loop, so nothing was looked up or probed at all.
    test("a listed name that resolves to link-local is refused; a listed literal is probed", async () => {
      registerProcConfig({ wait_for_port_hosts: ["meta.example", "10.255.255.1"] });
      answers["meta.example"] = ["169.254.169.254"];
      const meta = await withClockUntil(
        () => lookups.length >= 1,
        () => call(waitForPort, { host: "meta.example", port: 80, timeoutMs: 100 }),
      );
      expect(String(meta)).toContain("link-local");
      expect(lookups).toEqual(["meta.example"]);
      // Each probe sets its socket's timeout once; counted, still armed.
      let probes = 0;
      const realSetTimeout = Socket.prototype.setTimeout;
      const counted = spyOn(Socket.prototype, "setTimeout").mockImplementation(function (
        this: Socket,
        ...args: Parameters<Socket["setTimeout"]>
      ) {
        probes += 1;
        return realSetTimeout.apply(this, args);
      } as Socket["setTimeout"]);
      try {
        const listed = await withClockUntil(
          () => probes >= 1,
          () => call(waitForPort, { host: "10.255.255.1", port: 80, timeoutMs: 50 }),
        );
        expect({ attempts: listed.attempts, probes }).toEqual({ attempts: 1, probes: 1 });
      } finally {
        counted.mockRestore();
      }
      // A literal is dialled as written, never looked up.
      expect(lookups).toEqual(["meta.example"]);
    }, 20_000);

    test("a model pool candidate's own block replaces the boot list for its calls", async () => {
      registerProcConfig({ wait_for_port_hosts: ["10.255.255.1"] });
      const out = await waitForPort.execute(
        { host: "10.255.255.1", port: 80, timeoutMs: 50 },
        { toolConfig: { wait_for_port_hosts: [] } },
      );
      expect(String(out)).toContain("is not a loopback address");
    });

    test("the registrar refuses a malformed host list, naming the key", () => {
      expect(() => registerProcConfig({ wait_for_port_hosts: "db" })).toThrow(
        "tool_config.proc.wait_for_port_hosts",
      );
      expect(() => registerProcConfig({ wait_for_port_hosts: ["has space"] })).toThrow(
        "tool_config.proc.wait_for_port_hosts",
      );
    });
  });
});

// ---------------------------------------------------------------------------

/**
 * Regression review: RunCommand's child is spawned detached (setsid), so it
 * has no controlling terminal — sudo, ssh and gpg prompts fail instead of
 * waiting. That is the chosen behaviour (a model-run command must not read or
 * inject into the operator's terminal), so it is pinned here under a real
 * pty: the same shell run directly under `script` opens /dev/tty, and run
 * through RunCommand inside that same pty it cannot.
 */
describe("RunCommand runs without a terminal", () => {
  const script = ["/usr/bin/script", "/bin/script"].find((p) => existsSync(p));
  const probe = "if (exec 3</dev/tty) 2>/dev/null; then echo TTY-OK; else echo TTY-NONE; fi";
  const underPty = (argv: string[]): string => {
    const quoted = argv.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
    const cmd =
      process.platform === "darwin"
        ? [script as string, "-q", "/dev/null", ...argv]
        : [script as string, "-qec", quoted, "/dev/null"];
    const r = Bun.spawnSync(cmd, { cwd: tmp, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return r.stdout.toString().replaceAll("\r", "");
  };

  test.skipIf(process.platform === "win32" || script === undefined)(
    "a child of RunCommand cannot open the terminal its harness runs in",
    () => {
      // The pty is live: a shell started in it opens /dev/tty.
      expect(underPty(["/bin/sh", "-c", probe])).toContain("TTY-OK");
      const child = join(tmp, "run-in-pty.ts");
      writeFileSync(
        child,
        [
          `import { runCommand } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};`,
          `const out = await runCommand.execute({ argv: ["/bin/sh", "-c", ${JSON.stringify(probe)}], timeoutMs: 10000 });`,
          'console.log("RESULT", String(out));',
        ].join("\n"),
      );
      const out = underPty([process.execPath, child]);
      const line = out.split("\n").find((l) => l.includes("RESULT {")) ?? "";
      const result = JSON.parse(line.slice(line.indexOf("{"))) as { ok: boolean; stdout: string };
      expect({ ok: result.ok, stdout: result.stdout }).toEqual({ ok: true, stdout: "TTY-NONE\n" });
    },
    30_000,
  );
});

/**
 * Runs one WaitForFile call on a clock that moves only when the wait sleeps
 * between polls, by exactly the time it asked for, and the sleep ends on the
 * next turn of the event loop, with no timer. `between(n)` runs as the wait
 * starts its nth sleep, after its nth poll, so a file appears, goes or grows
 * between two counted polls instead of on a real timer racing the wait's
 * real deadline: a runner whose timers ran late made the change land after
 * it. The deadline is a number of polls too. Should a broken wait run on
 * past twice its deadline, the clocks are put back and the call's signal is
 * aborted, which the wait honours, so it fails on its own assertions and the
 * next test starts on the real clocks.
 */
async function waitForFileBetweenPolls(
  input: { readonly timeoutMs: number; readonly intervalMs: number } & Record<string, unknown>,
  between: (sleep: number) => void,
  // biome-ignore lint/suspicious/noExplicitAny: assertions read the parsed shape directly.
): Promise<any> {
  const realSetTimeout = globalThis.setTimeout;
  const frozen = Date.now();
  let elapsed = 0;
  let sleeps = 0;
  const stop = new AbortController();
  const clock = spyOn(Date, "now").mockImplementation(() => frozen + elapsed);
  const asleep = spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...rest: unknown[]
  ) => {
    if (delay === undefined || delay > input.intervalMs) return realSetTimeout(fn, delay, ...rest);
    sleeps += 1;
    elapsed += delay;
    between(sleeps);
    if (elapsed > 2 * input.timeoutMs) {
      restore();
      stop.abort();
    }
    return setImmediate(() => fn(...rest)) as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout);
  let restored = false;
  function restore(): void {
    if (restored) return;
    restored = true;
    asleep.mockRestore();
    clock.mockRestore();
  }
  try {
    return await call(waitForFile, input, { signal: stop.signal });
  } finally {
    restore();
  }
}

describe("WaitForFile", () => {
  test("returns once the file appears", async () => {
    const target = join(tmp, "artifact.bin");
    const out = await waitForFileBetweenPolls(
      { path: "artifact.bin", timeoutMs: 3_000, intervalMs: 20 },
      (sleep) => {
        if (sleep === 1) writeFileSync(target, "built");
      },
    );
    // The first poll found nothing; the one after the file appeared returned.
    expect(out).toMatchObject({ satisfied: true, sizeBytes: 5, attempts: 2 });
  });

  test("waits for a file to disappear", async () => {
    const target = join(tmp, "lock");
    writeFileSync(target, "held");
    const out = await waitForFileBetweenPolls(
      { path: "lock", condition: "absent", timeoutMs: 3_000, intervalMs: 20 },
      (sleep) => {
        if (sleep === 1) rmSync(target, { force: true });
      },
    );
    expect(out).toMatchObject({ satisfied: true, exists: false, attempts: 2 });
  });

  test("'stable' waits for the size to stop moving", async () => {
    const target = join(tmp, "growing.log");
    writeFileSync(target, "a");
    const out = await waitForFileBetweenPolls(
      {
        path: "growing.log",
        condition: "stable",
        stableForMs: 150,
        timeoutMs: 5_000,
        intervalMs: 20,
      },
      (sleep) => {
        if (sleep === 3) writeFileSync(target, "aaaaaa");
      },
    );
    // The size moved at the 4th poll (60 ms in), and the wait returned at the
    // first poll 150 ms after that: 11 sleeps of 20 ms.
    expect(out).toMatchObject({ satisfied: true, sizeBytes: 6, attempts: 12, waitedMs: 220 });
  });

  test("a file that never appears fails at the deadline", async () => {
    const at = Date.now();
    const out = await call(waitForFile, { path: "never.txt", timeoutMs: 250, intervalMs: 25 });
    expect(out.satisfied).toBe(false);
    expect(out.reason).toBe("deadline");
    expect(Date.now() - at).toBeGreaterThanOrEqual(200);
    expect(Date.now() - at).toBeLessThan(5_000);
  });

  test("a path outside the workspace is refused", async () => {
    expect(await call(waitForFile, { path: "../secret", timeoutMs: 50 })).toContain("refused path");
    expect(await call(waitForFile, { path: "/etc/passwd", timeoutMs: 50 })).toContain(
      "refused path",
    );
  });

  test("a symlink out of the workspace is refused, not followed", async () => {
    writeFileSync(join(outside, "target.txt"), "secret");
    symlinkSync(join(outside, "target.txt"), join(tmp, "innocent.txt"));
    const out = await call(waitForFile, { path: "innocent.txt", timeoutMs: 50 });
    expect(out).toContain("refused path");
  });

  /**
   * The escape the up-front check cannot see. A symlink to a path that does
   * not exist YET resolves to nothing, so containment is decided on its
   * parent and the link is admitted — and then the tool polls it for as long
   * as the deadline allows. Create the target outside meanwhile and, before
   * the fix, the wait reported `satisfied` with the outside file's size:
   * a working existence-and-size oracle for any path the workspace does not
   * contain. Containment is therefore re-checked on every poll.
   */
  test("a DANGLING symlink whose target appears outside later is refused, not reported on", async () => {
    const target = join(outside, "appears-later.txt");
    expect(existsSync(target)).toBe(false);
    symlinkSync(target, join(tmp, "dangling"));
    const appear = setTimeout(() => writeFileSync(target, "22-bytes-of-secrets!!!"), 100);
    try {
      const out = await call(waitForFile, {
        path: "dangling",
        timeoutMs: 2_000,
        intervalMs: 20,
      });
      expect(typeof out).toBe("string");
      expect(out).toContain("refused path");
      // Neither what the outside file holds nor that it is there, with a size.
      expect(out).not.toContain("22-bytes-of-secrets");
      expect(out).not.toContain("satisfied");
    } finally {
      clearTimeout(appear);
    }
  });

  test("a symlink swapped in mid-wait cannot escape either", async () => {
    const out = await waitForFileBetweenPolls(
      { path: "swapped.txt", timeoutMs: 2_000, intervalMs: 20 },
      (sleep) => {
        if (sleep !== 1) return;
        writeFileSync(join(outside, "late.txt"), "secret");
        symlinkSync(join(outside, "late.txt"), join(tmp, "swapped.txt"));
      },
    );
    expect(out).toContain("refused path");
    // Refused by the per-poll recheck, at the poll after the swap.
    expect(out).toContain("now resolves outside");
  });

  test("a dangling symlink to a path INSIDE the workspace still works normally", async () => {
    symlinkSync(join(tmp, "built-later.txt"), join(tmp, "link-to-artifact"));
    const out = await waitForFileBetweenPolls(
      { path: "link-to-artifact", timeoutMs: 2_000, intervalMs: 20 },
      (sleep) => {
        if (sleep === 1) writeFileSync(join(tmp, "built-later.txt"), "ok!");
      },
    );
    expect(out).toMatchObject({ satisfied: true, sizeBytes: 3, attempts: 2 });
  });
});

// ---------------------------------------------------------------------------

describe("CommandExists", () => {
  test("finds a program that is on PATH and resolves it", async () => {
    const out = await call(commandExists, { name: "sh" });
    expect(out.found).toBe(true);
    // `…/bin/sh` on POSIX; on Windows the PATHEXT match, e.g. `…\\usr\\bin\\sh.exe`.
    expect(out.path).toMatch(process.platform === "win32" ? /\\sh(\.exe)?$/i : /\/sh$/);
  });

  test("reports a missing program as an answer, not an error", async () => {
    const out = await call(commandExists, { name: "crewhaus-no-such-binary-xyz" });
    expect(out.found).toBe(false);
    expect(out.path).toBeNull();
  });

  test("a path is refused: this looks up names, it does not stat wherever it is pointed", async () => {
    expect(await call(commandExists, { name: "/etc/passwd" })).toContain("is a path");
    expect(await call(commandExists, { name: "../sh" })).toContain("is a path");
  });

  describe("on Windows (C125)", () => {
    const saved = { path: process.env["PATH"], pathext: process.env["PATHEXT"] };
    afterEach(() => {
      _setPlatform(undefined);
      for (const [key, value] of [
        ["PATH", saved.path],
        ["PATHEXT", saved.pathext],
      ] as const) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
    });

    test("a bare name finds the program through PATHEXT, as RunCommand's spawn would", async () => {
      const dir = join(tmp, "bin");
      mkdirSync(dir);
      // No execute bit: Windows has none, and the POSIX check must not apply.
      writeFileSync(join(dir, "tool.exe"), "");
      process.env["PATH"] = dir;
      process.env["PATHEXT"] = ".COM;.EXE;.BAT;.CMD";
      _setPlatform("win32");
      const out = await call(commandExists, { name: "tool" });
      expect({ found: out.found, path: out.path }).toEqual({
        found: true,
        path: join(dir, "tool.exe"),
      });
      // Control: the same directory on POSIX has no program called "tool".
      _setPlatform("linux");
      expect((await call(commandExists, { name: "tool" })).found).toBe(false);
    });

    test("PATHEXT order, PATH order, a spelled-out extension and an extensionless file", () => {
      const a = join(tmp, "a");
      const b = join(tmp, "b");
      mkdirSync(a);
      mkdirSync(b);
      writeFileSync(join(a, "git"), "");
      writeFileSync(join(b, "git.exe"), "");
      writeFileSync(join(b, "git.com"), "");
      writeFileSync(join(a, "npm.cmd"), "");
      const win = { pathValue: `"${a}";${b}`, platform: "win32" as const, pathext: ".COM;.EXE" };
      // An extensionless `git` in an earlier directory is not a program there.
      expect(searchPath("git", win)).toEqual({ path: join(b, "git.com"), searchedDirs: 2 });
      expect(searchPath("git.exe", win).path).toBe(join(b, "git.exe"));
      // .CMD is not in this PATHEXT, so npm is not found; with the default it is.
      expect(searchPath("npm", win).path).toBeNull();
      expect(searchPath("npm", { ...win, pathext: undefined }).path).toBe(join(a, "npm.cmd"));
    });
  });

  test("the answer is stable across calls", async () => {
    const a = await commandExists.execute({ name: "sh" });
    const b = await commandExists.execute({ name: "sh" });
    expect(a).toBe(b);
  });
});

// ---------------------------------------------------------------------------

describe("EnvInspect", () => {
  beforeEach(() => {
    process.env["TOOL_PROC_TOKEN"] = "sk-0123456789";
  });
  afterEach(() => {
    Reflect.deleteProperty(process.env, "TOOL_PROC_TOKEN");
  });

  test("reports presence and length without revealing the value", async () => {
    const out = await call(envInspect, { names: ["TOOL_PROC_TOKEN"] });
    expect(out.variables).toEqual([{ name: "TOOL_PROC_TOKEN", present: true, chars: 13 }]);
    expect(JSON.stringify(out)).not.toContain("sk-0123456789");
  });

  // C052: before 0.7.1 the CALL chose what to reveal, so a model could read
  // any key into its own context from a read-only tool plan mode runs unasked.
  describe("a value is shown only where the operator allowed it", () => {
    const KEY = ["sk-ant-api03-", "0123456789abcdef", "ABCDEFGH"].join("");
    beforeEach(() => {
      process.env["TOOL_PROC_API_KEY"] = KEY;
      process.env["TOOL_PROC_MODE"] = "staging";
      process.env["TOOL_PROC_PGPASSWORD"] = "hunter2";
      process.env["TOOL_PROC_DATABASE_URL"] = "postgres://u:p@h/db";
      process.env["TOOL_PROC_GITHUB_PAT"] = "ghp-lookalike-value";
    });
    afterEach(() => {
      _resetProcConfig();
      for (const n of [
        "TOOL_PROC_API_KEY",
        "TOOL_PROC_MODE",
        "TOOL_PROC_PGPASSWORD",
        "TOOL_PROC_DATABASE_URL",
        "TOOL_PROC_GITHUB_PAT",
      ]) {
        Reflect.deleteProperty(process.env, n);
      }
    });

    test("with no tool_config, a reveal shows nothing and says why", async () => {
      const out = await call(envInspect, {
        names: ["TOOL_PROC_API_KEY", "TOOL_PROC_MODE"],
        reveal: ["TOOL_PROC_API_KEY", "TOOL_PROC_MODE"],
      });
      expect(JSON.stringify(out)).not.toContain(KEY);
      expect(JSON.stringify(out)).not.toContain("staging");
      expect(out.variables).toEqual([
        {
          name: "TOOL_PROC_API_KEY",
          present: true,
          chars: KEY.length,
          withheld: "credential-shaped",
        },
        { name: "TOOL_PROC_MODE", present: true, chars: 7, withheld: "not-allowed" },
      ]);
      expect(out.note).toContain("tool_config.proc.env_reveal");
    });

    test("a listed, ordinary name is shown", async () => {
      registerProcConfig({ env_reveal: ["TOOL_PROC_MODE"] });
      const out = await call(envInspect, { names: ["TOOL_PROC_MODE"], reveal: ["TOOL_PROC_MODE"] });
      expect(out.variables).toEqual([
        { name: "TOOL_PROC_MODE", present: true, chars: 7, value: "staging" },
      ]);
    });

    test("a credential-shaped name is never shown, and cannot be listed", async () => {
      // Names the old suffix-only heuristics missed are caught too.
      const secretNames = [
        "TOOL_PROC_API_KEY",
        "TOOL_PROC_PGPASSWORD",
        "TOOL_PROC_DATABASE_URL",
        "TOOL_PROC_GITHUB_PAT",
      ];
      for (const name of secretNames) {
        expect(() => registerProcConfig({ env_reveal: [name] })).toThrow("looks like a credential");
      }
      const out = await call(envInspect, { names: secretNames, reveal: secretNames });
      for (const secret of [KEY, "hunter2", "postgres://u:p@h/db", "ghp-lookalike-value"]) {
        expect(JSON.stringify(out)).not.toContain(secret);
      }
      expect(out.variables.map((v: { withheld?: string }) => v.withheld)).toEqual([
        "credential-shaped",
        "credential-shaped",
        "credential-shaped",
        "credential-shaped",
      ]);
    });

    test("a model pool candidate's own block replaces the boot list for its calls", async () => {
      registerProcConfig({ env_reveal: ["TOOL_PROC_MODE"] });
      const input = { names: ["TOOL_PROC_MODE"], reveal: ["TOOL_PROC_MODE"] };
      const narrowed = JSON.parse(
        String(await envInspect.execute(input, { toolConfig: { env_reveal: [] } } as never)),
      );
      expect(narrowed.variables[0].withheld).toBe("not-allowed");
      const broken = JSON.parse(
        String(await envInspect.execute(input, { toolConfig: { env_reveal: "x" } } as never)),
      );
      expect(broken.variables[0].withheld).toBe("not-allowed");
    });

    test("the registrar refuses a block it cannot read, naming the key", () => {
      expect(() => registerProcConfig({ env_reveal: "NODE_ENV" })).toThrow(
        "tool_config.proc.env_reveal",
      );
      expect(() => registerProcConfig({ env_reveal: ["not a name"] })).toThrow(
        "not an environment",
      );
      expect(() => registerProcConfig({ env_reveal: ["A"], envReveal: ["B"] })).toThrow("both");
      expect(() => registerProcConfig({})).not.toThrow();
      expect(() => registerProcConfig({ allowed_origins: ["https://a.example"] })).not.toThrow();
    });
  });

  test("revealing something that was not inspected is refused", async () => {
    const out = await call(envInspect, { names: ["PATH"], reveal: ["TOOL_PROC_TOKEN"] });
    expect(out).toContain("which names does not");
  });

  test("an unset variable is reported as absent", async () => {
    const out = await call(envInspect, { names: ["CREWHAUS_DEFINITELY_UNSET"] });
    expect(out.variables[0]).toEqual({
      name: "CREWHAUS_DEFINITELY_UNSET",
      present: false,
      chars: 0,
    });
  });

  test("there is no way to ask for the whole environment", () => {
    const parsed = envInspect.inputSchema.safeParse({ names: [] });
    expect(parsed.success).toBe(false);
  });

  test("the same request twice returns the same bytes", async () => {
    const a = await envInspect.execute({ names: ["PATH", "HOME"] });
    const b = await envInspect.execute({ names: ["HOME", "PATH"] });
    expect(a).toBe(b);
  });
});

// ---------------------------------------------------------------------------

/**
 * Regression — the DANGLING-symlink hole in `resolveSafe` itself.
 *
 * The containment walk used to probe for the deepest existing ancestor with
 * `existsSync`, which FOLLOWS symlinks: a link whose target is missing
 * answers false, so the walk strode past it, treated it as a plain missing
 * leaf, and re-appended the name to the realpath'd parent. Containment was
 * then decided on a path that pointed back into the workspace while the link
 * pointed anywhere at all. Nothing in this package writes through a resolved
 * path today — `WaitForFile` only polls for a size — so the hole was latent
 * rather than live here, and `recheckContainment` caught the escape at the
 * moment the outside target appeared. But "the tool that uses it is
 * read-only" is not a property of the resolver, and the next tool to be
 * handed a resolved path would inherit the hole. `resolveSafe` now refuses
 * an outward dangling link UP FRONT; `recheckContainment` stays as the
 * at-use guard for links planted or swapped after the check.
 */
describe("dangling-symlink containment in resolveSafe", () => {
  test("an outward dangling symlink is refused up front, as a containment failure", async () => {
    const target = join(outside, "appears-never.txt");
    expect(existsSync(target)).toBe(false);
    symlinkSync(target, join(tmp, "dangling.bin"));

    const { result: out, timers } = await countTimersAndWorkers(() =>
      call(waitForFile, { path: "dangling.bin", timeoutMs: 2_000, intervalMs: 20 }),
    );

    // The specific refusal matters. Before the fix the path was admitted and
    // the tool polled it to the deadline (returning `satisfied: false`), and
    // the only thing standing between a caller and an outside oracle was the
    // per-poll recheck, whose wording is different ("it NOW resolves
    // outside…"). This asserts the up-front check did the refusing, and no
    // poll slept before it, so it came before the polling, not at the
    // deadline.
    expect(typeof out).toBe("string");
    expect(out).toMatch(/a symlink on it leads outside the workspace root/);
    expect(timers).toBe(0);
    // A read-only tool cannot have created the target, but assert it anyway:
    // this is the assertion that would fail first if a writing tool were ever
    // wired to `resolveSafe`. The planted link is left exactly as it was.
    expect(existsSync(target)).toBe(false);
    expect(lstatSync(join(tmp, "dangling.bin")).isSymbolicLink()).toBe(true);
  });

  test("a dangling symlinked DIRECTORY on the way out is refused too", async () => {
    // The escape does not need the leaf to be the link: a link standing in
    // for a directory that does not exist yet was walked past the same way,
    // and everything under it inherited the parent's verdict.
    symlinkSync(join(outside, "not-made-yet"), join(tmp, "dlink"));
    const { result: out, timers } = await countTimersAndWorkers(() =>
      call(waitForFile, { path: "dlink/artifact.bin", timeoutMs: 2_000, intervalMs: 20 }),
    );
    expect(typeof out).toBe("string");
    expect(out).toMatch(/a symlink on it leads outside the workspace root/);
    expect(timers).toBe(0);
    expect(existsSync(join(outside, "not-made-yet"))).toBe(false);
  });

  test("a dangling symlink pointing INSIDE the workspace is still honoured", async () => {
    // The mirror of the tests above: refusing every dangling link would also
    // "pass" them. Waiting on a link whose target is not built yet is the
    // whole point of WaitForFile, so it must survive the fix.
    mkdirSync(join(tmp, "sub"));
    const realTarget = join(tmp, "sub", "built-later.bin");
    symlinkSync(realTarget, join(tmp, "inside-link.bin"));
    const out = await waitForFileBetweenPolls(
      { path: "inside-link.bin", timeoutMs: 2_000, intervalMs: 20 },
      (sleep) => {
        if (sleep === 1) writeFileSync(realTarget, "built");
      },
    );
    // Admitted and polled while it dangled, then found.
    expect(out).toMatchObject({ satisfied: true, sizeBytes: 5, attempts: 2 });
  });

  test("an in-workspace target NAMED through an outside path is honoured, not refused", async () => {
    /**
     * The macOS wrinkle, made portable. There, a link written as
     * /var/folders/… lands inside a workspace whose real root is
     * /private/var/folders/… — the link target's SPELLING is outside the
     * root even though the place it leads is inside. Here the same shape is
     * built by hand: a directory symlink living outside the workspace that
     * points back at it. Following one `readlink` hop and RECURSING resolves
     * the target to its real in-workspace path; returning the raw readlink
     * target instead would compare the outside spelling against the root and
     * refuse a perfectly legitimate wait.
     */
    mkdirSync(join(tmp, "sub"));
    symlinkSync(tmp, join(outside, "alias"));
    const realTarget = join(tmp, "sub", "via-alias.bin");
    symlinkSync(join(outside, "alias", "sub", "via-alias.bin"), join(tmp, "aliased-link.bin"));
    const out = await waitForFileBetweenPolls(
      { path: "aliased-link.bin", timeoutMs: 2_000, intervalMs: 20 },
      (sleep) => {
        if (sleep === 1) writeFileSync(realTarget, "ok!");
      },
    );
    expect(out).toMatchObject({ satisfied: true, sizeBytes: 3, attempts: 2 });
  });

  test("a RELATIVE dangling target is measured from where the link really lives", async () => {
    /**
     * A relative symlink target is resolved by the kernel against the
     * directory that actually CONTAINS the link — not against the lexical
     * spelling of the path used to reach it. Here `dirlink` is an
     * in-workspace link to a directory OUTSIDE the root, and `l` inside that
     * directory dangles at `../escape.bin`, i.e. at `<outside>/escape.bin`.
     * Resolving `../escape.bin` from the LEXICAL parent (`<tmp>/dirlink`)
     * instead reads it as `<tmp>/escape.bin` and admits the path, so the
     * containment verdict is passed on a location the path does not lead to.
     */
    mkdirSync(join(outside, "realdir"));
    symlinkSync(join(outside, "realdir"), join(tmp, "dirlink"));
    symlinkSync("../escape.bin", join(outside, "realdir", "l"));

    // The up-front check's sentence, and no poll slept before it.
    const { result: out, timers } = await countTimersAndWorkers(() =>
      call(waitForFile, { path: "dirlink/l", timeoutMs: 2_000, intervalMs: 20 }),
    );
    expect(typeof out).toBe("string");
    expect(out).toMatch(/a symlink on it leads outside the workspace root/);
    expect(timers).toBe(0);
    expect(existsSync(join(outside, "escape.bin"))).toBe(false);
  });

  test("a relative dangling target that really lands inside is still honoured", async () => {
    // The mirror of the test above, and the reason the parent has to be made
    // REAL rather than simply dropped: `inlink` leads deeper into the
    // workspace, so `../../legit.bin` climbs back to `<tmp>/legit.bin`, which
    // is inside. Measured lexically it reads as `<tmp>/../legit.bin` — the
    // root's parent — and a legitimate wait is refused.
    mkdirSync(join(tmp, "deep", "inner"), { recursive: true });
    symlinkSync(join(tmp, "deep", "inner"), join(tmp, "inlink"));
    symlinkSync("../../legit.bin", join(tmp, "deep", "inner", "m"));
    const realTarget = join(tmp, "legit.bin");
    const out = await waitForFileBetweenPolls(
      { path: "inlink/m", timeoutMs: 2_000, intervalMs: 20 },
      (sleep) => {
        if (sleep === 1) writeFileSync(realTarget, "yes");
      },
    );
    expect(out).toMatchObject({ satisfied: true, sizeBytes: 3, attempts: 2 });
  });
});
