/**
 * How a foreground `Bash` command ends: a stop and the call's own time limit
 * end every program it has started, a host that exits does too, what is sent
 * to the host's process group reaches the command, and a command that ends by
 * itself is reported as it ended.
 *
 * Real shells and real processes, so POSIX only. No clock is asserted: a
 * command writes its pid to a file, the test waits for the file, acts, and
 * polls until the pid is gone. The bounds on those polls only end a hang. A
 * sleeper is never the last command of a line unless the row is about the
 * shell itself: some shells become the last command of a line, and a row is
 * about a shell and a program below it.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunContext } from "@crewhaus/run-context";
import type { TraceEvent } from "@crewhaus/trace-event-bus";
import { bash } from "./index";

const posix = process.platform !== "win32";
const scratch = mkdtempSync(join(tmpdir(), "crewhaus-bash-stop-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Spies a test installs, restored after it even if its body was abandoned. */
const spies: Array<{ mockRestore: () => void }> = [];
/** Pids a test started: ended after it, and it is fine when they are gone. */
const started: number[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const pid of started.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

let dirs = 0;
/** A new folder for one command; its path needs quoting nowhere. */
function newDir(): string {
  const dir = join(scratch, `c${dirs++}`);
  mkdirSync(dir);
  return dir;
}

const pidFile = (dir: string): string => join(dir, "pid");
/** Writes its pid and sleeps far longer than any test. */
const sleeper = (dir: string): string => `sh -c 'echo $$ > "${pidFile(dir)}"; exec sleep 60'`;

const hasPerl = Bun.which("perl") !== null;
/** The same sleeper, in a process group of its own, as `timeout` makes one. */
function ownGroupSleeper(dir: string): string {
  writeFileSync(
    join(dir, "own.pl"),
    'setpgrp(0, 0); open(my $f, ">", $ARGV[0]); print $f "$$\\n"; close($f); sleep 60;\n',
  );
  return `perl ${join(dir, "own.pl")} ${pidFile(dir)}`;
}

/** Whether `pid` leads a process group. */
function leadsGroup(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(what: string, holds: () => boolean): Promise<void> {
  const end = performance.now() + 15_000;
  while (!holds()) {
    if (performance.now() > end) throw new Error(`waited in vain until ${what}`);
    await Bun.sleep(20);
  }
}

/** The pid the command wrote, once the whole line is there. */
async function pidIn(file: string): Promise<number> {
  await until(
    `${file} is written`,
    () => existsSync(file) && /^\d+\n/.test(readFileSync(file, "utf8")),
  );
  const pid = Number(readFileSync(file, "utf8").trim());
  started.push(pid);
  return pid;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const gone = (pid: number): Promise<void> => until(`${pid} is gone`, () => !alive(pid));

/** No timer but the call's own deadline is set for this many milliseconds. */
const LIMIT_MS = 123_456;

/** Holds the timer armed for `LIMIT_MS`; the returned function fires it. */
function holdLimit(): () => void {
  const real = globalThis.setTimeout;
  const held: Array<() => void> = [];
  spies.push(
    spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (ms !== LIMIT_MS) return real(fn, ms, ...args);
      held.push(() => fn(...args));
      return real(() => {}, ms);
    }) as unknown as typeof setTimeout),
  );
  return () => {
    expect(held).toHaveLength(1);
    held[0]?.();
  };
}

/** Starts `command`; `end` stops the turn, or lets the call reach its limit. */
function start(
  command: string,
  how: "stop" | "limit",
): { readonly out: Promise<string>; readonly end: () => void } {
  if (how === "limit") {
    const fire = holdLimit();
    return { out: bash.execute({ command, timeout: LIMIT_MS }).then(String), end: fire };
  }
  const turn = new AbortController();
  return {
    out: bash.execute({ command }, { signal: turn.signal }).then(String),
    end: () => turn.abort(),
  };
}

const exitLine = (code: number, how: "stop" | "limit"): string =>
  how === "stop" ? `[exit] ${code}` : `[exit] ${code} (timed out after ${LIMIT_MS}ms)`;
const lastLine = (out: string): string | undefined => out.split("\n").at(-1);

describe.if(posix)("a stop and a time limit end everything a command has started", () => {
  const shapes: ReadonlyArray<readonly [string, (dir: string) => string]> = [
    ["cd x && command", (dir) => `cd ${dir} && ${sleeper(dir)} && touch made`],
    ["a pipe", (dir) => `cd ${dir}; ${sleeper(dir)} | cat`],
    ["a subshell", (dir) => `cd ${dir}; (${sleeper(dir)}; touch made)`],
  ];
  for (const how of ["stop", "limit"] as const) {
    for (const [name, command] of shapes) {
      test(`${name}: a ${how} ends it, and the result holds what was printed`, async () => {
        const dir = newDir();
        const call = start(`echo before; ${command(dir)}`, how);
        const pid = await pidIn(pidFile(dir));
        call.end();
        const out = await call.out;
        await gone(pid);
        expect(out).toContain("before");
        expect(lastLine(out)).toBe(exitLine(143, how));
        expect(existsSync(join(dir, "made"))).toBe(false);
      }, 20_000);
    }

    test(`a shell that ignores the signal is killed after a ${how}: 137`, async () => {
      const dir = newDir();
      const call = start(`trap '' TERM; ${sleeper(dir)}`, how);
      const pid = await pidIn(pidFile(dir));
      call.end();
      expect(lastLine(await call.out)).toBe(exitLine(137, how));
      await gone(pid);
      // Waits for the two seconds between the signal and the kill.
    }, 20_000);

    test(`a shell that catches the signal and ends by itself keeps its code after a ${how}`, async () => {
      const dir = newDir();
      const call = start(
        `trap 'exit 3' TERM; echo $$ > "${pidFile(dir)}"; while :; do sleep 0.1; done`,
        how,
      );
      const pid = await pidIn(pidFile(dir));
      call.end();
      expect(lastLine(await call.out)).toBe(exitLine(3, how));
      await gone(pid);
    }, 20_000);
  }

  for (const how of ["stop", "limit"] as const) {
    test.skipIf(!hasPerl)(
      `a program with a process group of its own: a ${how} ends it`,
      async () => {
        const dir = newDir();
        const call = start(`cd ${dir} && ${ownGroupSleeper(dir)} && touch made`, how);
        const pid = await pidIn(pidFile(dir));
        expect(leadsGroup(pid)).toBe(true);
        call.end();
        expect(lastLine(await call.out)).toBe(exitLine(143, how));
        await gone(pid);
        expect(existsSync(join(dir, "made"))).toBe(false);
      },
      20_000,
    );
  }

  test.skipIf(!hasPerl)(
    "a program with a process group of its own that catches the signal runs its own clean-up",
    async () => {
      const dir = newDir();
      const program = join(dir, "cleans.pl");
      writeFileSync(
        program,
        'setpgrp(0, 0); $SIG{TERM} = sub { open(my $c, ">", "cleaned"); close($c); exit 0 }; open(my $f, ">", "pid"); print $f "$$\\n"; close($f); sleep 60 while 1;\n',
      );
      // Many programs beside it: the more there are, the longer the shell's end takes to follow.
      const call = start(
        `cd ${dir}; n=0; while [ $n -lt 40 ]; do sleep 60 & n=$((n+1)); done; perl ${program}; :`,
        "stop",
      );
      const pid = await pidIn(pidFile(dir));
      call.end();
      expect(lastLine(await call.out)).toBe("[exit] 143");
      await gone(pid);
      expect(existsSync(join(dir, "cleaned"))).toBe(true);
    },
    20_000,
  );

  test("a temp folder that can't be used from the stop on changes nothing", async () => {
    const dir = newDir();
    const call = start(`(trap '' TERM; ${sleeper(dir)}; :); :`, "stop");
    const pid = await pidIn(pidFile(dir));
    const before = process.env["TMPDIR"];
    process.env["TMPDIR"] = join(dir, "no-such-folder");
    try {
      call.end();
      expect(lastLine(await call.out)).toBe("[exit] 143");
      await gone(pid);
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, "TMPDIR");
      else process.env["TMPDIR"] = before;
    }
    // Waits for the two seconds between the signal and the kill.
  }, 20_000);

  test("a program started with & in a command that still works ends with it", async () => {
    const dir = newDir();
    const call = start(`${sleeper(dir)} & sleep 60; touch ${join(dir, "made")}`, "stop");
    const pid = await pidIn(pidFile(dir));
    call.end();
    expect(lastLine(await call.out)).toBe("[exit] 143");
    await gone(pid);
    expect(existsSync(join(dir, "made"))).toBe(false);
  }, 20_000);

  test("a shell that starts programs all the time ends with every one of them", async () => {
    const dir = newDir();
    const file = join(dir, "pids");
    const call = start(
      `n=0; while [ $n -lt 500 ]; do sleep 60 & echo $! >> ${file}; n=$((n+1)); sleep 0.02; done`,
      "stop",
    );
    const listed = (): number[] =>
      existsSync(file) ? (readFileSync(file, "utf8").match(/^\d+(?=\n)/gm) ?? []).map(Number) : [];
    await until("it has started five programs", () => listed().length >= 5);
    call.end();
    expect(lastLine(await call.out)).toBe("[exit] 143");
    const pids = listed();
    started.push(...pids);
    for (const pid of pids) await gone(pid);
  }, 20_000);

  test("a member that ignores the signal is killed once the grace is over", async () => {
    const dir = newDir();
    const call = start(`(trap '' TERM; ${sleeper(dir)}; :) & wait`, "stop");
    const pid = await pidIn(pidFile(dir));
    call.end();
    expect(lastLine(await call.out)).toBe("[exit] 143");
    await gone(pid);
    // Waits for the two seconds between the signal and the kill.
  }, 20_000);

  test("a signal that fired before the call starts nothing: 143, and no program_output", async () => {
    const dir = newDir();
    const runContext = createRunContext();
    const events: TraceEvent[] = [];
    runContext.eventBus.subscribe((e) => {
      events.push(e);
    });
    const spawn = spyOn(Bun, "spawn");
    spies.push(spawn);
    const out = await bash.execute(
      { command: `touch ${join(dir, "made")}` },
      { signal: AbortSignal.abort(), runContext },
    );
    expect(out).toBe("[exit] 143");
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "made"))).toBe(false);
    expect(events.filter((e) => e.kind === "program_output")).toEqual([]);
  });

  test("a stop publishes one program_output, with the code the result shows", async () => {
    const dir = newDir();
    const runContext = createRunContext();
    const events: TraceEvent[] = [];
    runContext.eventBus.subscribe((e) => {
      events.push(e);
    });
    const turn = new AbortController();
    const call = bash.execute(
      { command: `echo before; ${sleeper(dir)}; :` },
      { signal: turn.signal, runContext },
    );
    await pidIn(pidFile(dir));
    turn.abort();
    await call;
    expect(events.filter((e) => e.kind === "program_output")).toMatchObject([
      { exitCode: 143, stdoutBytes: 7 },
    ]);
  }, 20_000);
});

describe.if(posix)("a command that ends by itself", () => {
  test("its code and both streams, in the form the model reads", async () => {
    expect(await bash.execute({ command: "echo out; echo err >&2; exit 7" })).toBe(
      "out\n[stderr]\nerr\n[exit] 7",
    );
  });

  test("a command a signal ended reads as 128 + the signal's number", async () => {
    expect(lastLine(String(await bash.execute({ command: "kill -9 $$" })))).toBe("[exit] 137");
  });

  test("all it printed is in the result, on both streams", async () => {
    const mega = 3_000_000;
    const out = String(
      await bash.execute({
        command: `head -c ${mega} /dev/zero | tr '\\0' a; head -c ${mega} /dev/zero | tr '\\0' b >&2`,
      }),
    );
    const [first, label, second, exit, ...more] = out.split("\n");
    expect({ first: first?.length, label, second: second?.length, exit, more }).toEqual({
      first: mega,
      label: "[stderr]",
      second: mega,
      exit: "[exit] 0",
      more: [],
    });
    expect([/^a+$/.test(first ?? ""), /^b+$/.test(second ?? "")]).toEqual([true, true]);
  }, 20_000);

  for (const how of ["stop", "limit"] as const) {
    test(`its ${how} ends with it: what it left with & is not touched`, async () => {
      const dir = newDir();
      const shell = join(dir, "shell");
      const call = start(`echo $$ > ${shell}; ${sleeper(dir)} & echo bg`, how);
      const pid = await pidIn(pidFile(dir));
      await gone(await pidIn(shell));
      // The program holds the output, so the call is still waiting for the rest of it.
      call.end();
      expect(await call.out).toBe("bg\n[exit] 0");
      expect(alive(pid)).toBe(true);
    }, 20_000);
  }

  test("a program it left running with & can go on writing after the call", async () => {
    // More than a pipe holds, so it ends well only while somebody reads.
    const dir = newDir();
    const line = "0123456789012345678901234567890123456789";
    const left = `echo started; until [ -e go ]; do [ -e "$PWD" ] || exit; sleep 0.05; done; i=0; while [ $i -lt 3000 ]; do echo ${line} || exit; i=$((i+1)); done; touch ok`;
    const out = await bash.execute({
      command: `cd ${dir}; (${left}) & echo $! > pid; echo bg`,
    });
    const pid = await pidIn(pidFile(dir));
    expect(String(out).split("\n")).toContain("bg");
    expect(lastLine(String(out))).toBe("[exit] 0");
    expect(alive(pid)).toBe(true);
    writeFileSync(join(dir, "go"), "");
    await gone(pid);
    expect(existsSync(join(dir, "ok"))).toBe(true);
  }, 20_000);
});

describe("a shell that can't be started", () => {
  test("the call rejects with the reason, and publishes no program_output", async () => {
    const runContext = createRunContext();
    const events: TraceEvent[] = [];
    runContext.eventBus.subscribe((e) => {
      events.push(e);
    });
    spies.push(
      spyOn(Bun, "spawn").mockImplementation((() => {
        throw new Error('Executable not found in $PATH: "sh"');
      }) as unknown as typeof Bun.spawn),
    );
    const call = Promise.resolve(bash.execute({ command: "echo hi" }, { runContext }));
    await expect(call).rejects.toThrow('Executable not found in $PATH: "sh"');
    expect(events.filter((e) => e.kind === "program_output")).toEqual([]);
  });
});

/** Starts a program that runs `command` with `Bash` and then does `then`, in a group of its own. */
function startHost(dir: string, command: string, then: string): ReturnType<typeof Bun.spawn> {
  const script = join(dir, "host.ts");
  writeFileSync(
    script,
    [
      'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
      `import { bash } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};`,
      `const call = Promise.resolve(bash.execute({ command: ${JSON.stringify(command)} }));`,
      then,
    ].join("\n"),
  );
  return Bun.spawn([process.execPath, script], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });
}

describe.if(posix)("the host of a command", () => {
  for (const [name, program] of [
    ["what stands after cd x &&", sleeper],
    ["a program with a process group of its own", ownGroupSleeper],
  ] as const) {
    test.skipIf(program === ownGroupSleeper && !hasPerl)(
      `process.exit in the host ends ${name}`,
      async () => {
        const dir = newDir();
        const file = JSON.stringify(pidFile(dir));
        const host = startHost(
          dir,
          `cd ${dir} && ${program(dir)} && touch made`,
          `setInterval(() => { if (existsSync(${file}) && readFileSync(${file}, "utf8").endsWith("\\n")) process.exit(130); }, 20);`,
        );
        try {
          const pid = await pidIn(pidFile(dir));
          expect(await host.exited).toBe(130);
          await gone(pid);
          expect(existsSync(join(dir, "made"))).toBe(false);
        } finally {
          host.kill("SIGKILL");
        }
      },
      30_000,
    );
  }

  // The host lets running work finish when it is told to stop, as a worker
  // does, so only what reaches the command itself can end it here.
  const DRAINS = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';

  for (const signal of ["SIGTERM", "SIGKILL", "SIGQUIT"] as const) {
    test(`${signal} to the host's process group ends a command at work`, async () => {
      const dir = newDir();
      const host = startHost(dir, `cd ${dir} && ${sleeper(dir)} && touch made`, DRAINS);
      try {
        const pid = await pidIn(pidFile(dir));
        process.kill(-host.pid, signal);
        await gone(pid);
        expect(existsSync(join(dir, "made"))).toBe(false);
      } finally {
        host.kill("SIGKILL");
      }
    }, 30_000);
  }

  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    test(`${signal} to the host's process group ends what a finished command left`, async () => {
      const dir = newDir();
      const returned = join(dir, "returned");
      const host = startHost(
        dir,
        `${sleeper(dir)} > /dev/null 2>&1 & echo bg`,
        `${DRAINS} void call.then(() => writeFileSync(${JSON.stringify(returned)}, ""));`,
      );
      try {
        const pid = await pidIn(pidFile(dir));
        await until("the call has returned", () => existsSync(returned));
        expect(alive(pid)).toBe(true);
        process.kill(-host.pid, signal);
        await gone(pid);
      } finally {
        host.kill("SIGKILL");
      }
    }, 30_000);
  }

  test("the command is in its host's process group", async () => {
    const out = String(
      await bash.execute({ command: "ps -o pgid= -p $$; ps -o pgid= -p $PPID; echo $$" }),
    );
    const [own, host, pid] = out.split("\n").map((line) => line.trim());
    expect(own).toMatch(/^\d+$/);
    expect(own).toBe(host as string);
    expect(own).not.toBe(pid as string);
  }, 20_000);
});
