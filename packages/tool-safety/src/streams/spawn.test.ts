import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processTable } from "./process-tree";
import { spawnBounded } from "./spawn";

const scratch = mkdtempSync(join(tmpdir(), "tool-safety-spawn-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/**
 * POSIX only: these drive `sh`, `yes`, `sleep` and process groups. The
 * Windows branch of the group kill (`taskkill /T`) is best-effort and not
 * exercised here.
 */
const posix = process.platform !== "win32";

function alive(pid: number): boolean {
  // 0 and negative numbers name process groups: alive(0) asked about the
  // runner's own group, which always answered "alive".
  if (!Number.isInteger(pid) || pid <= 0) throw new RangeError(`not a pid: ${pid}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Alive and not a zombie. A killed child its parent has not reaped yet
 * still answers `kill(pid, 0)`, and a host reaps its command's child on its
 * own event loop, so right after a group kill that child can be dead and
 * still pass for alive.
 */
function running(pid: number): boolean {
  if (!alive(pid)) return false;
  const ps = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const stat = new TextDecoder().decode(ps.stdout).trim();
  return stat !== "" && !stat.startsWith("Z");
}

async function waitGone(pid: number, budgetMs: number): Promise<boolean> {
  const until = performance.now() + budgetMs;
  while (performance.now() < until) {
    if (!alive(pid)) return true;
    await Bun.sleep(20);
  }
  return !alive(pid);
}

/** Whether `signal` has aborted within `ms`, polled without adding a listener. */
async function firesWithin(signal: AbortSignal, ms: number): Promise<boolean> {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    if (signal.aborted) return true;
    await Bun.sleep(20);
  }
  return signal.aborted;
}

/**
 * Runs `run` with spawnBounded's deadline held: the first timer armed for
 * exactly `ms` milliseconds is never scheduled, and fires only when the test
 * calls `fire` — once the child has printed what the test checks (its pid, a
 * line, a flood past the cap). Every other timer runs as usual. So the kill
 * lands after the child started on any runner. A real 300-500 ms deadline
 * raced the start instead: a child that took 300 ms to start was killed
 * before its first line. `fire` hands the timer's callback to a microtask,
 * outside the chunk hook, where a throw would be swallowed.
 */
async function withHeldDeadline<T>(
  ms: number,
  run: (fire: () => void) => Promise<T>,
): Promise<{ r: T; fired: boolean; problem?: string }> {
  const HELD = Symbol("held deadline") as unknown as ReturnType<typeof setTimeout>;
  const deadline: { callback?: () => void; cleared: boolean; fired: boolean; problem?: string } = {
    cleared: false,
    fired: false,
  };
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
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
  try {
    const r = await run(fire);
    return {
      r,
      fired: deadline.fired,
      ...(deadline.problem === undefined ? {} : { problem: deadline.problem }),
    };
  } finally {
    held.mockRestore();
    cleared.mockRestore();
  }
}

/** Collects a stream's text; `push` says whether a whole line has arrived yet. */
function lineWatch(): { push: (chunk: Uint8Array) => boolean } {
  let text = "";
  const decoder = new TextDecoder();
  return {
    push: (chunk) => {
      text += decoder.decode(chunk, { stream: true });
      return text.includes("\n");
    },
  };
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // already gone
  }
}

/**
 * Waits for the file `go`, then prints more than a pipe holds and makes the
 * file `ok` when every line could be written. Run in a folder of its own, and
 * gone when that folder is.
 */
const WRITES_AFTER_GO =
  'until [ -e go ]; do [ -e "$PWD" ] || exit; sleep 0.05; done; i=0; while [ $i -lt 3000 ]; do echo 0123456789012345678901234567890123456789 || exit; i=$((i+1)); done; touch ok';

describe.if(posix)("onLeftOpen: a pipe a program left running still holds", () => {
  /** Starts that program with `&`, lets it write once the result is there, and waits for its end. */
  async function left(
    name: string,
    onLeftOpen: "discard" | undefined,
  ): Promise<{ r: Awaited<ReturnType<typeof spawnBounded>>; seen: number; ok: boolean }> {
    const cwd = join(scratch, name);
    mkdirSync(cwd);
    let seen = 0;
    const r = await spawnBounded({
      cmd: ["sh", "-c", `(${WRITES_AFTER_GO}) & echo $! > pid; echo bg`],
      cwd,
      timeoutMs: 60_000,
      maxStdoutBytes: 1_000,
      maxStderrBytes: 1_000,
      onStdoutChunk: (_chunk, total) => {
        seen = total;
      },
      ...(onLeftOpen === undefined ? {} : { onLeftOpen }),
    });
    try {
      const pid = Number(readFileSync(join(cwd, "pid"), "utf8").trim());
      expect(alive(pid)).toBe(true);
      writeFileSync(join(cwd, "go"), "");
      expect(await waitGone(pid, 15_000)).toBe(true);
      return { r, seen, ok: existsSync(join(cwd, "ok")) };
    } finally {
      killGroup(r.pid);
    }
  }

  test("discard: the result is what had arrived, and the program can go on writing", async () => {
    const { r, seen, ok } = await left("left-discard", "discard");
    expect(r).toMatchObject({ exitCode: 0, stdout: "bg\n", stdoutBytes: 3, outputComplete: false });
    expect(ok).toBe(true);
    // What came after the result was read and kept nowhere.
    expect(seen).toBe(3);
  }, 30_000);

  test("by default the pipe is closed with the result", async () => {
    const { r, ok } = await left("left-default", undefined);
    expect(r).toMatchObject({ exitCode: 0, stdout: "bg\n", stdoutBytes: 3, outputComplete: false });
    expect(ok).toBe(false);
  }, 30_000);

  test("discard: output read to its end is complete, on both streams", async () => {
    const r = await spawnBounded({
      cmd: ["sh", "-c", "echo out; echo err >&2; exit 3"],
      timeoutMs: 60_000,
      maxStdoutBytes: 1_000,
      maxStderrBytes: 1_000,
      onLeftOpen: "discard",
    });
    expect(r).toMatchObject({
      exitCode: 3,
      stdout: "out\n",
      stderr: "err\n",
      outputComplete: true,
    });
  }, 20_000);

  test("discard: once a time limit has started the kill, the pipe is closed", async () => {
    const cwd = join(scratch, "left-killed");
    mkdirSync(cwd);
    // It ignores SIGTERM, so it is still there when the result is. The kill
    // grace is long enough for it to try to write.
    const { r, fired, problem } = await withHeldDeadline(300, (fire) =>
      spawnBounded({
        cmd: [
          "sh",
          "-c",
          `(trap '' TERM; until [ -s pid ]; do sleep 0.05; done; echo ready; ${WRITES_AFTER_GO}) & echo $! > pid; wait`,
        ],
        cwd,
        timeoutMs: 300,
        killGraceMs: 10_000,
        maxStdoutBytes: 1_000,
        maxStderrBytes: 1_000,
        onLeftOpen: "discard",
        onStdoutChunk: fire,
      }),
    );
    try {
      expect({ fired, problem }).toEqual({ fired: true, problem: undefined });
      expect(r).toMatchObject({ timedOut: true, stdout: "ready\n", outputComplete: false });
      const pid = Number(readFileSync(join(cwd, "pid"), "utf8").trim());
      expect(alive(pid)).toBe(true);
      writeFileSync(join(cwd, "go"), "");
      expect(await waitGone(pid, 15_000)).toBe(true);
      expect(existsSync(join(cwd, "ok"))).toBe(false);
    } finally {
      killGroup(r.pid);
    }
  }, 30_000);
});

describe.if(posix)('ends: "tree"', () => {
  /** The pid in `file`, once its whole line is there. */
  async function pidIn(file: string): Promise<number> {
    const until = performance.now() + 15_000;
    while (!existsSync(file) || !readFileSync(file, "utf8").endsWith("\n")) {
      if (performance.now() > until) throw new Error(`nothing wrote ${file}`);
      await Bun.sleep(20);
    }
    return Number(readFileSync(file, "utf8"));
  }
  const end = (pid: number): void => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  };

  test("an overflow kill ends the whole tree, and the child is not in a group of its own", async () => {
    const file = join(scratch, "tree-overflow.pid");
    let led: boolean | undefined;
    const r = await spawnBounded({
      cmd: ["sh", "-c", `sh -c 'echo $$ > ${file}; exec yes'; :`],
      timeoutMs: 60_000,
      maxStdoutBytes: 1_000,
      maxStderrBytes: 1_000,
      onOverflow: "kill",
      ends: "tree",
      onKill: () => {
        const pid = Number(readFileSync(file, "utf8"));
        try {
          process.kill(-pid, 0);
          led = true;
        } catch {
          led = false;
        }
      },
    });
    const pid = await pidIn(file);
    try {
      expect(r).toMatchObject({ killedForOverflow: true, signal: "SIGTERM" });
      expect(led).toBe(false);
      expect(await waitGone(pid, 10_000)).toBe(true);
    } finally {
      end(pid);
    }
  }, 30_000);

  test("a child that ended by itself is over: a stop during the drain changes nothing", async () => {
    const file = join(scratch, "tree-over.pid");
    const shell = join(scratch, "tree-over.shell");
    const stop = new AbortController();
    const run = spawnBounded({
      cmd: ["sh", "-c", `echo $$ > ${shell}; sh -c 'echo $$ > ${file}; exec sleep 60' & echo bg`],
      timeoutMs: 60_000,
      // The program holds the output, so the drain goes on until the test ends it.
      drainGraceMs: 60_000,
      maxStdoutBytes: 1_000,
      maxStderrBytes: 1_000,
      ends: "tree",
      signal: stop.signal,
    });
    const pid = await pidIn(file);
    try {
      expect(await waitGone(await pidIn(shell), 15_000)).toBe(true);
      stop.abort();
      expect(alive(pid)).toBe(true);
    } finally {
      end(pid);
    }
    expect(await run).toMatchObject({
      exitCode: 0,
      signal: null,
      aborted: false,
      timedOut: false,
      stdout: "bg\n",
      outputComplete: true,
    });
  }, 30_000);

  /** A run that is stopped while there is no table. */
  async function withoutTable(file: string): Promise<Awaited<ReturnType<typeof spawnBounded>>> {
    const none = spyOn(processTable, "read").mockImplementation(() => undefined);
    try {
      const stop = new AbortController();
      const run = spawnBounded({
        cmd: ["sh", "-c", `echo before; sh -c 'echo $$ > ${file}; exec sleep 60'; :`],
        timeoutMs: 60_000,
        killGraceMs: 200,
        maxStdoutBytes: 1_000,
        maxStderrBytes: 1_000,
        ends: "tree",
        signal: stop.signal,
      });
      await pidIn(file);
      stop.abort();
      return await run;
    } finally {
      none.mockRestore();
    }
  }

  test("with no table at all the call still ends, and says how", async () => {
    const file = join(scratch, "tree-none.pid");
    const r = await withoutTable(file);
    end(await pidIn(file));
    expect(r).toMatchObject({
      aborted: true,
      abandoned: false,
      signal: "SIGKILL",
      stdout: "before\n",
    });
  }, 30_000);

  /**
   * A host with a command that ignores SIGTERM. `body` stops it; the host exits
   * after the first question that finds no table, and its exit finds one.
   */
  async function hostThatExits(name: string, body: string): Promise<number> {
    const file = join(scratch, `${name}.pid`);
    const script = join(scratch, `${name}.ts`);
    writeFileSync(
      script,
      [
        'import { existsSync, readFileSync } from "node:fs";',
        `import { processTable } from ${JSON.stringify(join(import.meta.dir, "process-tree.ts"))};`,
        `import { spawnBounded } from ${JSON.stringify(join(import.meta.dir, "spawn.ts"))};`,
        "let none = false;",
        "const real = processTable.read;",
        // The first question without a table is the last thing before the host exits.
        "const leave = () => setImmediate(() => { none = false; process.exit(0); });",
        "processTable.read = (tries) => { if (!none) return real(tries); leave(); return undefined; };",
        "const stop = new AbortController();",
        // The short drain: the call has its result before the SIGKILL.
        `void spawnBounded({ drainGraceMs: 10, cmd: ["sh", "-c", ${JSON.stringify(`(trap '' TERM; sh -c 'echo $$ > ${file}; exec sleep 60'; :); :`)}], timeoutMs: 120_000, killGraceMs: 200, maxStdoutBytes: 100, maxStderrBytes: 100, ends: "tree", signal: stop.signal });`,
        `while (!existsSync(${JSON.stringify(file)}) || !readFileSync(${JSON.stringify(file)}, "utf8").endsWith("\\n")) await Bun.sleep(20);`,
        body,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const host = Bun.spawn([process.execPath, script], { stdout: "ignore", stderr: "ignore" });
    try {
      const pid = await pidIn(file);
      expect(await host.exited).toBe(0);
      return pid;
    } finally {
      host.kill("SIGKILL");
    }
  }

  for (const [name, title, body] of [
    [
      "exit-waiting",
      "a host that exits while the first signal waits for a table ends the command",
      "none = true; stop.abort();",
    ],
    [
      "exit-killing",
      "a host that exits after a SIGKILL without a table ends what is left",
      "stop.abort(); none = true;",
    ],
  ] as const) {
    test(title, async () => {
      const pid = await hostThatExits(name, body);
      try {
        expect(await waitGone(pid, 10_000)).toBe(true);
      } finally {
        end(pid);
      }
    }, 30_000);
  }
});

describe.if(posix)("spawnBounded", () => {
  test("stdin in, stdout out, a clean exit reads as complete", async () => {
    const r = await spawnBounded({
      cmd: ["cat"],
      stdin: "hello",
      timeoutMs: 10_000,
      maxStdoutBytes: 1_000,
      maxStderrBytes: 1_000,
    });
    expect(r).toMatchObject({
      exitCode: 0,
      signal: null,
      stdout: "hello",
      stdoutTruncated: false,
      timedOut: false,
      aborted: false,
      outputComplete: true,
    });
  }, 20_000);

  test("security-8#7: a flood is capped as it arrives and reported truncated, not empty", async () => {
    // The deadline fires once 1 MiB, 16 times the cap, has arrived: the
    // flood has passed the cap many times over before the kill, on any
    // runner. A real 300 ms raced `yes`'s start and could land before the cap.
    const CAP = 64 * 1024;
    const FLOOD = 1024 * 1024;
    const { r, fired, problem } = await withHeldDeadline(300, (fire) =>
      spawnBounded({
        cmd: ["yes"],
        timeoutMs: 300,
        maxStdoutBytes: CAP,
        maxStderrBytes: 1_024,
        onStdoutChunk: (_chunk, total) => {
          if (total >= FLOOD) fire();
        },
      }),
    );
    expect({ fired, problem }).toEqual({ fired: true, problem: undefined });
    expect(r.timedOut).toBe(true);
    expect(r.stdoutTruncated).toBe(true);
    expect(r.stdout.length).toBe(CAP);
    expect(r.stdout.startsWith("y\ny\n")).toBe(true);
    expect(r.stdoutBytes).toBeGreaterThanOrEqual(FLOOD);
    expect(r.exitCode).toBeNull();
    expect(r.signal).not.toBeNull();
  }, 30_000);

  test("onOverflow kill stops the producer at the cap instead of at the deadline", async () => {
    const r = await spawnBounded({
      cmd: ["yes"],
      timeoutMs: 60_000,
      maxStdoutBytes: 4_096,
      maxStderrBytes: 1_024,
      onOverflow: "kill",
    });
    expect(r.killedForOverflow).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(r.stdout.length).toBe(4_096);
    expect(r.durationMs).toBeLessThan(30_000);
  }, 60_000);

  test("tailBytes keeps the end of a truncated stream", async () => {
    const r = await spawnBounded({
      cmd: ["sh", "-c", "i=0; while [ $i -lt 2000 ]; do echo line$i; i=$((i+1)); done; echo LAST"],
      timeoutMs: 20_000,
      maxStdoutBytes: 200,
      maxStderrBytes: 100,
      tailBytes: 50,
    });
    expect(r.stdoutTruncated).toBe(true);
    expect(r.stdout.startsWith("line0\nline1\n")).toBe(true);
    expect(r.stdoutTail?.endsWith("LAST\n")).toBe(true);
    expect(r.outputComplete).toBe(true);
  }, 30_000);

  test("security-8#8: a grandchild holding the pipe yields the output that arrived, marked incomplete", async () => {
    const r = await spawnBounded({
      cmd: ["sh", "-c", "echo 'line the caller needs'; sleep 5 &"],
      timeoutMs: 20_000,
      maxStdoutBytes: 1_000,
      maxStderrBytes: 1_000,
      drainGraceMs: 300,
    });
    try {
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("line the caller needs\n");
      // Not "ok with empty output": the text is there, and it says it may not be all.
      // That is also what shows the call did not wait for the grandchild, not a
      // clock: waiting would have read its pipe to the end, and called it complete.
      expect(r.outputComplete).toBe(false);
      expect(r.timedOut).toBe(false);
    } finally {
      killGroup(r.pid);
    }
  }, 30_000);

  test("a timeout kills the whole process group, not just the child", async () => {
    // The deadline fires once the shell has printed its grandchild's pid.
    const printed = lineWatch();
    const { r, fired, problem } = await withHeldDeadline(500, (fire) =>
      spawnBounded({
        cmd: ["sh", "-c", "sleep 30 & echo $!; wait"],
        timeoutMs: 500,
        maxStdoutBytes: 1_000,
        maxStderrBytes: 1_000,
        killGraceMs: 500,
        onStdoutChunk: (chunk) => {
          if (printed.push(chunk)) fire();
        },
      }),
    );
    const grandchild = Number(r.stdout.trim());
    try {
      expect({ fired, problem }).toEqual({ fired: true, problem: undefined });
      expect(r.timedOut).toBe(true);
      expect(Number.isInteger(grandchild) && grandchild > 0).toBe(true);
      expect(await waitGone(grandchild, 10_000)).toBe(true);
    } finally {
      if (Number.isInteger(grandchild) && grandchild > 0 && alive(grandchild)) {
        process.kill(grandchild, "SIGKILL");
      }
    }
  }, 30_000);

  test("an abort kills the group and says so", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const r = await spawnBounded({
      cmd: ["sleep", "30"],
      timeoutMs: 60_000,
      maxStdoutBytes: 1_000,
      maxStderrBytes: 1_000,
      signal: controller.signal,
    });
    expect(r.aborted).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).toBeNull();
    expect(r.durationMs).toBeLessThan(20_000);
  }, 30_000);

  test("an already-aborted signal starts nothing", async () => {
    const controller = new AbortController();
    controller.abort();
    const r = await spawnBounded({
      cmd: ["sh", "-c", "echo should-not-run"],
      timeoutMs: 1_000,
      maxStdoutBytes: 100,
      maxStderrBytes: 100,
      signal: controller.signal,
    });
    expect(r).toMatchObject({ aborted: true, stdout: "", exitCode: null });
    expect(r.pid).toBeUndefined();
  });

  test("a command that cannot start reports spawnError and its errno code, not an exit code", async () => {
    const r = await spawnBounded({
      cmd: ["/definitely/not/a/real/binary"],
      timeoutMs: 1_000,
      maxStdoutBytes: 100,
      maxStderrBytes: 100,
    });
    expect(typeof r.spawnError).toBe("string");
    expect(r.exitCode).toBeNull();
    // A missing backend reads differently from a failed one (tool-desktop).
    expect(r.spawnErrorCode).toBe("ENOENT");
    const onPath = await spawnBounded({
      cmd: ["definitely-not-a-command-xyz"],
      timeoutMs: 1_000,
      maxStdoutBytes: 100,
      maxStderrBytes: 100,
    });
    expect(onPath.spawnErrorCode).toBe("ENOENT");
    expect(onPath.spawnError).not.toContain("ENOENT");
  });

  test("a SIGTERM-ignoring member of the group still gets SIGKILL after the child itself exits", async () => {
    // The child execs `sleep`, which dies of the SIGTERM at once; the helper
    // it started ignores SIGTERM and holds stdout. SIGKILL used to be
    // cancelled the moment the child exited, and the helper lived on. The
    // deadline fires once the helper has printed its pid, which it does
    // after it has started ignoring SIGTERM.
    const printed = lineWatch();
    const { r, fired, problem } = await withHeldDeadline(300, (fire) =>
      spawnBounded({
        cmd: [
          "sh",
          "-c",
          `sh -c 'trap "" TERM; echo $$; while :; do sleep 1; done' & exec sleep 60`,
        ],
        timeoutMs: 300,
        maxStdoutBytes: 1_000,
        maxStderrBytes: 1_000,
        killGraceMs: 2_000,
        drainGraceMs: 200,
        onStdoutChunk: (chunk) => {
          if (printed.push(chunk)) fire();
        },
      }),
    );
    const helper = Number(r.stdout.trim());
    try {
      expect({ fired, problem }).toEqual({ fired: true, problem: undefined });
      expect(r.timedOut).toBe(true);
      expect(r.signal).toBe("SIGTERM");
      expect(Number.isInteger(helper) && helper > 0).toBe(true);
      // spawnBounded returned once the child had exited, normally well within
      // the grace; SIGKILL still reaches the helper when the grace runs out.
      expect(await waitGone(helper, 15_000)).toBe(true);
    } finally {
      if (Number.isInteger(helper) && helper > 0 && alive(helper)) process.kill(helper, "SIGKILL");
    }
  }, 30_000);

  test("every limit is parsed first: NaN, zero or negative throws; Infinity means no timeout", async () => {
    const base = { cmd: ["true"], timeoutMs: 1_000, maxStdoutBytes: 10, maxStderrBytes: 10 };
    const bad: Array<Record<string, unknown>> = [
      { timeoutMs: Number.NaN },
      { timeoutMs: 0 },
      { timeoutMs: -5 },
      { maxStdoutBytes: Number.NaN },
      { maxStderrBytes: undefined },
      { tailBytes: -1 },
      { killGraceMs: Number.NaN },
      { drainGraceMs: Number.POSITIVE_INFINITY },
      { reapGraceMs: -1 },
    ];
    for (const change of bad) {
      await expect(spawnBounded({ ...base, ...change } as typeof base)).rejects.toThrow(RangeError);
    }
    const r = await spawnBounded({
      cmd: ["sh", "-c", "sleep 0.3; echo done"],
      timeoutMs: Number.POSITIVE_INFINITY,
      maxStdoutBytes: 100,
      maxStderrBytes: 100,
    });
    expect(r).toMatchObject({ timedOut: false, exitCode: 0, stdout: "done\n" });
  }, 20_000);

  test("the kept bytes come back raw, and the omitted count is exact", async () => {
    const r = await spawnBounded({
      cmd: ["sh", "-c", "printf '\\377\\376\\000\\001abcdefgh'"],
      timeoutMs: 10_000,
      maxStdoutBytes: 6,
      maxStderrBytes: 10,
      tailBytes: 2,
    });
    expect([...r.stdoutRaw]).toEqual([0xff, 0xfe, 0x00, 0x01]);
    expect([...(r.stdoutTailRaw ?? [])]).toEqual([0x67, 0x68]);
    expect(r.stdoutBytes).toBe(12);
    expect(r.stdoutOmittedBytes).toBe(12 - 4 - 2);
    expect(r.stdoutTruncated).toBe(true);
  }, 20_000);

  test("a caller's AbortSignal.timeout still fires after a call finished with it", async () => {
    const signal = AbortSignal.timeout(500);
    const quick = await spawnBounded({
      cmd: ["true"],
      timeoutMs: 10_000,
      maxStdoutBytes: 10,
      maxStderrBytes: 10,
      signal,
    });
    expect(typeof quick.aborted).toBe("boolean");
    expect(await firesWithin(signal, 15_000)).toBe(true);
  }, 30_000);

  test("stderr has its own cap", async () => {
    const r = await spawnBounded({
      cmd: [
        "sh",
        "-c",
        "printf 'out'; i=0; while [ $i -lt 500 ]; do printf 'e' >&2; i=$((i+1)); done",
      ],
      timeoutMs: 20_000,
      maxStdoutBytes: 1_000,
      maxStderrBytes: 10,
    });
    expect(r.stdout).toBe("out");
    expect(r.stdoutTruncated).toBe(false);
    expect(r.stderr).toBe("e".repeat(10));
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderrBytes).toBe(500);
  }, 30_000);
});

/**
 * The hooks a caller uses when the child is only a client of the process
 * doing the work (the sandbox's `docker run`): `onKill` to stop that work
 * when the kill starts, and the chunk hooks to show output live.
 */
describe.if(posix)("spawnBounded hooks", () => {
  /** A child that prints its pid first, so the chunk hook learns it. */
  const PID_THEN = (rest: string) => ["sh", "-c", `echo $$; ${rest}`];

  /**
   * With `deadlineMs`, that is the run's timeout, held and fired once the
   * child's pid has arrived (see {@link withHeldDeadline}): the kill always
   * finds a child the test knows. Without it, the run has 60 s.
   */
  async function runWithHooks(
    extra: Partial<Parameters<typeof spawnBounded>[0]>,
    rest = "exec sleep 30",
    deadlineMs?: number,
  ): Promise<{
    r: Awaited<ReturnType<typeof spawnBounded>>;
    reasons: string[];
    aliveAtKill: boolean[];
    pid: number;
    fired: boolean;
    problem?: string;
  }> {
    const reasons: string[] = [];
    const aliveAtKill: boolean[] = [];
    let pid = 0;
    let firstLine = "";
    const run = (fire?: () => void) =>
      spawnBounded({
        cmd: PID_THEN(rest),
        timeoutMs: deadlineMs ?? 60_000,
        maxStdoutBytes: 1_000,
        maxStderrBytes: 1_000,
        killGraceMs: 500,
        onStdoutChunk: (chunk) => {
          if (pid !== 0) return;
          firstLine += new TextDecoder().decode(chunk);
          if (!firstLine.includes("\n")) return;
          pid = Number(firstLine.split("\n")[0]);
          fire?.();
        },
        onKill: (why) => {
          reasons.push(why);
          aliveAtKill.push(pid > 0 && alive(pid));
        },
        ...extra,
      });
    if (deadlineMs === undefined) {
      return { r: await run(), reasons, aliveAtKill, pid, fired: false };
    }
    const { r, fired, problem } = await withHeldDeadline(deadlineMs, run);
    return { r, reasons, aliveAtKill, pid, fired, ...(problem === undefined ? {} : { problem }) };
  }

  test("onKill is told the reason once, while the child is still there to stop", async () => {
    const { r, reasons, aliveAtKill, pid, fired, problem } = await runWithHooks({}, undefined, 500);
    try {
      expect({ fired, problem }).toEqual({ fired: true, problem: undefined });
      expect(r.timedOut).toBe(true);
      expect(reasons).toEqual(["timeout"]);
      expect(aliveAtKill).toEqual([true]);
      expect(await waitGone(pid, 10_000)).toBe(true);
    } finally {
      killGroup(r.pid);
    }
  }, 30_000);

  test("onKill says abort for an abort and overflow for an overflow kill", async () => {
    const controller = new AbortController();
    const aborted = runWithHooks({ signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    const a = await aborted;
    const o = await runWithHooks(
      { onOverflow: "kill", maxStdoutBytes: 64 },
      "while :; do echo yyyyyyyyyyyyyyyyyyyy; done",
    );
    try {
      expect(a.reasons).toEqual(["abort"]);
      expect(o.reasons).toEqual(["overflow"]);
      expect(o.r.killedForOverflow).toBe(true);
    } finally {
      killGroup(a.r.pid);
      killGroup(o.r.pid);
    }
  }, 30_000);

  test("a command that exits on its own never calls onKill", async () => {
    const { r, reasons } = await runWithHooks({}, "echo done");
    expect(r.exitCode).toBe(0);
    expect(reasons).toEqual([]);
  }, 30_000);

  test("an onKill that throws does not stop the kill", async () => {
    const t0 = performance.now();
    const { r, pid, fired, problem } = await runWithHooks(
      {
        onKill: () => {
          throw new Error("hook broke");
        },
      },
      undefined,
      300,
    );
    try {
      expect({ fired, problem }).toEqual({ fired: true, problem: undefined });
      expect(r.timedOut).toBe(true);
      expect(await waitGone(pid, 10_000)).toBe(true);
      expect(performance.now() - t0).toBeLessThan(20_000);
    } finally {
      killGroup(r.pid);
    }
  }, 30_000);

  test("the chunk hooks see every byte, past the cap too, with running totals", async () => {
    const seen = { out: 0, err: 0, lastOut: 0, lastErr: 0 };
    const r = await spawnBounded({
      cmd: ["sh", "-c", "head -c 100000 /dev/zero; head -c 5000 /dev/zero >&2"],
      timeoutMs: 20_000,
      maxStdoutBytes: 1_000,
      maxStderrBytes: 10,
      onStdoutChunk: (chunk, total) => {
        seen.out += chunk.length;
        seen.lastOut = total;
      },
      onStderrChunk: (chunk, total) => {
        seen.err += chunk.length;
        seen.lastErr = total;
        throw new Error("a consumer's error must not stop the drain");
      },
    });
    expect(seen).toEqual({ out: 100_000, err: 5_000, lastOut: 100_000, lastErr: 5_000 });
    expect(r).toMatchObject({
      stdoutBytes: 100_000,
      stderrBytes: 5_000,
      stdoutTruncated: true,
      outputComplete: true,
    });
  }, 30_000);
});

/**
 * The host process is a separate Bun process running this child script, so
 * its signals and exit can be driven without touching the test runner.
 */
describe.if(posix)("when the host goes away", () => {
  const spawnModule = join(import.meta.dir, "spawn.ts");

  type Mode = "sigint" | "exit" | "own-handler" | "once-handler" | "hook-exit" | "hook-sigint";

  /** The marker an `addHostExitHook` hook writes, synchronously. */
  const hookMarker = (mode: Mode): string => join(scratch, `${mode}.hook-ran`);

  /**
   * The marker a host's own SIGINT handler writes once every SIGINT listener
   * has run (`setImmediate`). spawnBounded's listener runs in the same emit:
   * when it takes the host for handler-less, it has killed the command's
   * group and re-raised the signal before the marker is written.
   */
  const carriedOn = (mode: Mode): string => join(scratch, `${mode}.carried-on`);
  const handler = (mode: Mode, line: string): string =>
    `() => { console.log(${JSON.stringify(line)}); setImmediate(() => require("node:fs").writeFileSync(${JSON.stringify(carriedOn(mode))}, "ran")); }`;

  /**
   * Resolves once the host has run past its SIGINT handler or has exited,
   * whichever comes first. The bound only ends a hang: a host writes the
   * marker within milliseconds of handling the signal. A fixed sleep here
   * instead let a host that had not been scheduled yet pass for alive.
   */
  async function carriedOnOrExited(h: ReturnType<typeof Bun.spawn>, mode: Mode): Promise<void> {
    const until = performance.now() + 15_000;
    while (!existsSync(carriedOn(mode)) && h.exitCode === null && h.signalCode === null) {
      if (performance.now() > until) throw new Error("the host neither handled SIGINT nor exited");
      await Bun.sleep(20);
    }
  }

  async function host(mode: Mode): Promise<{
    host: ReturnType<typeof Bun.spawn>;
    sleeper: number;
  }> {
    const pidFile = join(scratch, `${mode}.pid`);
    const script = join(scratch, `${mode}-host.ts`);
    const exits = mode === "exit" || mode === "hook-exit";
    writeFileSync(
      script,
      [
        `import { addHostExitHook, spawnBounded } from ${JSON.stringify(spawnModule)};`,
        mode === "own-handler" ? `process.on("SIGINT", ${handler(mode, "host handles it")});` : "",
        mode === "once-handler"
          ? `process.once("SIGINT", ${handler(mode, "host handles it once")});`
          : "",
        mode.startsWith("hook-")
          ? `addHostExitHook(() => require("node:fs").writeFileSync(${JSON.stringify(hookMarker(mode))}, "ran"));`
          : "",
        `void spawnBounded({ cmd: ["sh", "-c", ${JSON.stringify(`echo $$ > ${pidFile}; exec sleep 60`)}], timeoutMs: 120_000, maxStdoutBytes: 100, maxStderrBytes: 100 });`,
        exits
          ? // The whole line: the shell makes the file before it writes its pid.
            `const fs = require("node:fs"); setInterval(() => { if (fs.existsSync(${JSON.stringify(pidFile)}) && fs.readFileSync(${JSON.stringify(pidFile)}, "utf8").endsWith("\\n")) process.exit(0); }, 20);`
          : "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const proc = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "ignore" });
    const until = performance.now() + 15_000;
    while (!existsSync(pidFile) || readFileSync(pidFile, "utf8").trim() === "") {
      if (performance.now() > until) throw new Error("the host never started its command");
      await Bun.sleep(20);
    }
    return { host: proc, sleeper: Number(readFileSync(pidFile, "utf8").trim()) };
  }

  test("a Ctrl-C the host does not handle kills the command's group, and the host dies of it", async () => {
    const { host: h, sleeper } = await host("sigint");
    try {
      await Bun.sleep(100);
      h.kill("SIGINT");
      await h.exited;
      expect(h.signalCode).toBe("SIGINT");
      // The command leads its own group, so the SIGINT never reached it.
      expect(await waitGone(sleeper, 10_000)).toBe(true);
    } finally {
      if (alive(sleeper)) process.kill(sleeper, "SIGKILL");
    }
  }, 30_000);

  test("process.exit in the host kills the command's group", async () => {
    const { host: h, sleeper } = await host("exit");
    try {
      await h.exited;
      expect(h.exitCode).toBe(0);
      expect(await waitGone(sleeper, 10_000)).toBe(true);
    } finally {
      if (alive(sleeper)) process.kill(sleeper, "SIGKILL");
    }
  }, 30_000);

  // eval-runner's pattern. The once-wrapper removes itself before later
  // listeners run, so a listener added after it counted the host as having
  // no handler of its own, killed the group and re-raised: the host died.
  test("a host whose handler is process.once keeps its policy too", async () => {
    const { host: h, sleeper } = await host("once-handler");
    try {
      await Bun.sleep(100);
      h.kill("SIGINT");
      await carriedOnOrExited(h, "once-handler");
      expect({
        exitCode: h.exitCode,
        signal: h.signalCode,
        carriedOn: existsSync(carriedOn("once-handler")),
      }).toEqual({ exitCode: null, signal: null, carriedOn: true });
      expect(running(sleeper)).toBe(true);
    } finally {
      h.kill("SIGKILL");
      await h.exited;
      if (alive(sleeper)) process.kill(sleeper, "SIGKILL");
    }
    expect(await new Response(h.stdout).text()).toContain("host handles it once");
  }, 60_000);

  test("addHostExitHook: process.exit runs the hook, after the group is killed", async () => {
    const { host: h, sleeper } = await host("hook-exit");
    try {
      await h.exited;
      expect(h.exitCode).toBe(0);
      expect(existsSync(hookMarker("hook-exit"))).toBe(true);
      expect(await waitGone(sleeper, 10_000)).toBe(true);
    } finally {
      if (alive(sleeper)) process.kill(sleeper, "SIGKILL");
    }
  }, 30_000);

  test("addHostExitHook: a hook registered while nothing runs is still run on exit", async () => {
    const marker = join(scratch, "hook-only.hook-ran");
    const script = join(scratch, "hook-only-host.ts");
    writeFileSync(
      script,
      [
        `import { addHostExitHook } from ${JSON.stringify(spawnModule)};`,
        `const remove = addHostExitHook(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"));`,
        `addHostExitHook(() => require("node:fs").writeFileSync(${JSON.stringify(`${marker}.removed`)}, "ran"))();`,
        "setTimeout(() => process.exit(0), 20);",
      ].join("\n"),
    );
    const h = Bun.spawn([process.execPath, script], { stdout: "ignore", stderr: "ignore" });
    await h.exited;
    expect(h.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(true);
    // Unregistered, it does not run.
    expect(existsSync(`${marker}.removed`)).toBe(false);
  }, 30_000);

  test("addHostExitHook: a SIGINT the host does not handle runs the hook before the host dies of it", async () => {
    const { host: h, sleeper } = await host("hook-sigint");
    try {
      await Bun.sleep(100);
      h.kill("SIGINT");
      await h.exited;
      expect(h.signalCode).toBe("SIGINT");
      expect(existsSync(hookMarker("hook-sigint"))).toBe(true);
    } finally {
      if (alive(sleeper)) process.kill(sleeper, "SIGKILL");
    }
  }, 30_000);

  test("a host with its own SIGINT handler keeps its policy: nothing is killed for it", async () => {
    const { host: h, sleeper } = await host("own-handler");
    try {
      await Bun.sleep(100);
      h.kill("SIGINT");
      // Checked once the handler has run: before it, the host is alive
      // whatever the policy.
      await carriedOnOrExited(h, "own-handler");
      expect({
        exitCode: h.exitCode,
        signal: h.signalCode,
        carriedOn: existsSync(carriedOn("own-handler")),
      }).toEqual({ exitCode: null, signal: null, carriedOn: true });
      expect(running(sleeper)).toBe(true);
    } finally {
      h.kill("SIGKILL");
      await h.exited;
      if (alive(sleeper)) process.kill(sleeper, "SIGKILL");
    }
    expect(await new Response(h.stdout).text()).toContain("host handles it");
  }, 60_000);
});

/**
 * A host started with a signal ignored — `nohup` for SIGHUP, a shell's
 * background job for SIGINT — used to die of it once a command had run: the
 * host-exit listener replaced SIG_IGN, and removing it left SIG_DFL. The
 * host here is a Bun process exec'd by perl with the signal ignored.
 */
const hasPerl = posix && Bun.spawnSync(["perl", "-e", "exit 0"]).exitCode === 0;

function startedIgnoring(perlName: string, argv: ReadonlyArray<string>) {
  return Bun.spawnSync(["perl", "-e", `$SIG{${perlName}}="IGNORE"; exec @ARGV`, "--", ...argv], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
}

/** The property is only meaningful where the runtime keeps a signal it was started ignoring. */
function runtimeKeepsIgnored(perlName: string, sig: string): boolean {
  if (!hasPerl) return false;
  const r = startedIgnoring(perlName, [
    process.execPath,
    "-e",
    `process.kill(process.pid, ${JSON.stringify(sig)}); setTimeout(() => console.log("alive"), 100);`,
  ]);
  return r.exitCode === 0 && new TextDecoder().decode(r.stdout).includes("alive");
}

for (const [sig, perlName] of [
  ["SIGHUP", "HUP"],
  ["SIGINT", "INT"],
] as const) {
  describe.if(runtimeKeepsIgnored(perlName, sig))(`a host started ignoring ${sig}`, () => {
    const spawnModule = join(import.meta.dir, "spawn.ts");
    const ignoredModule = join(import.meta.dir, "ignored-signals.ts");

    test("is read as ignoring it, and only it", () => {
      const script = join(scratch, `read-ignored-${sig}.ts`);
      writeFileSync(
        script,
        [
          `import { readIgnoredSignals } from ${JSON.stringify(ignoredModule)};`,
          `console.log(JSON.stringify([...readIgnoredSignals(["SIGHUP", "SIGINT", "SIGTERM"])]));`,
        ].join("\n"),
      );
      const ignoring = startedIgnoring(perlName, [process.execPath, script]);
      expect(JSON.parse(new TextDecoder().decode(ignoring.stdout))).toEqual([sig]);
      const plain = Bun.spawnSync([process.execPath, script], { stdout: "pipe" });
      expect(JSON.parse(new TextDecoder().decode(plain.stdout))).toEqual([]);
    }, 30_000);

    test("keeps ignoring it while a command runs and after: the command finishes, the host lives", () => {
      const started = join(scratch, `ignored-${sig}.started`);
      const script = join(scratch, `ignored-${sig}-host.ts`);
      writeFileSync(
        script,
        [
          `import { existsSync } from "node:fs";`,
          `import { spawnBounded } from ${JSON.stringify(spawnModule)};`,
          "const [sig, started] = process.argv.slice(2);",
          `const run = spawnBounded({ cmd: ["sh", "-c", 'echo > "$0"; sleep 1; echo work-finished', started], timeoutMs: 20_000, maxStdoutBytes: 1000, maxStderrBytes: 1000 });`,
          // Mid-run: the signal arrives while the command runs (the terminal went away).
          "const poll = setInterval(() => { if (existsSync(started)) { clearInterval(poll); process.kill(process.pid, sig); } }, 10);",
          "const r = await run;",
          // After: the listener is gone again, and the signal must still be ignored.
          "process.kill(process.pid, sig);",
          "await Bun.sleep(200);",
          "console.log(`${r.stdout.trim()} exit=${r.exitCode} signalled=${existsSync(started)}`);",
        ].join("\n"),
      );
      const h = startedIgnoring(perlName, [process.execPath, script, sig, started]);
      expect({
        exitCode: h.exitCode,
        signal: h.signalCode ?? null,
        out: new TextDecoder().decode(h.stdout).trim(),
      }).toEqual({ exitCode: 0, signal: null, out: "work-finished exit=0 signalled=true" });
    }, 30_000);
  });
}
