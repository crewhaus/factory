import { describe, expect, test } from "bun:test";
import {
  argvFingerprint,
  argvMatchesCommandLine,
  createPosixProcessOps,
  createProcessOps,
  createWindowsProcessOps,
  parseProcBtime,
  parseProcCmdline,
  parseProcStartTime,
  parsePsLstart,
  parseWindowsStartTime,
  processMark,
  startTimesMatch,
} from "./process-ops";
import { START_TIME_TOLERANCE_MS } from "./types";

describe("argvFingerprint", () => {
  test("is stable, and keys on BOTH the cwd and the argv", () => {
    const a = argvFingerprint("/h", ["bun", "dist/daemon.ts"]);
    expect(argvFingerprint("/h", ["bun", "dist/daemon.ts"])).toBe(a);
    expect(argvFingerprint("/other", ["bun", "dist/daemon.ts"])).not.toBe(a);
    expect(argvFingerprint("/h", ["bun", "dist/agent.ts"])).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("start-time parsers", () => {
  test("parses `ps -o lstart=` output", () => {
    const ms = parsePsLstart("Mon Aug  4 00:22:11 2026\n");
    expect(ms).toBe(Date.parse("Mon Aug  4 00:22:11 2026"));
  });

  test("empty or unparseable ps output yields undefined", () => {
    expect(parsePsLstart("")).toBeUndefined();
    expect(parsePsLstart("   \n")).toBeUndefined();
    expect(parsePsLstart("not a date")).toBeUndefined();
  });

  test("parses /proc/<pid>/stat field 22 against /proc/stat btime", () => {
    // A comm field containing spaces AND parentheses is the case a naive
    // whitespace split gets wrong.
    const fields = [
      "S", // 3 state
      "1",
      "1",
      "1",
      "0",
      "-1",
      "4194560",
      "100",
      "0",
      "0",
      "0",
      "5",
      "2",
      "0",
      "0",
      "20",
      "0",
      "1",
      "0",
      "123456", // 22 starttime (ticks since boot)
    ];
    const stat = `4242 (my (weird) proc) ${fields.join(" ")}`;
    const btime = 1_700_000_000;
    expect(parseProcStartTime(stat, btime)).toBe(1_700_000_000_000 + 1_234_560);
  });

  test("a malformed stat line yields undefined", () => {
    expect(parseProcStartTime("no parens here", 1)).toBeUndefined();
    expect(parseProcStartTime("42 (x) S", 1)).toBeUndefined();
  });

  test("parses btime out of /proc/stat", () => {
    expect(parseProcBtime("cpu  1 2 3\nbtime 1700000000\nprocesses 9\n")).toBe(1_700_000_000);
    expect(parseProcBtime("cpu 1 2 3\n")).toBeUndefined();
  });

  test("parses the PowerShell round-trip timestamp", () => {
    const iso = "2026-08-04T00:22:11.1234567Z";
    expect(parseWindowsStartTime(`${iso}\r\n`)).toBe(Date.parse(iso));
    expect(parseWindowsStartTime("")).toBeUndefined();
  });

  test("start times compare with tolerance (ps reports whole seconds)", () => {
    expect(startTimesMatch(1_000, 1_999, START_TIME_TOLERANCE_MS)).toBe(true);
    expect(startTimesMatch(1_000, 9_000, START_TIME_TOLERANCE_MS)).toBe(false);
  });
});

describe("command-line matching", () => {
  test("parses NUL-separated /proc cmdline", () => {
    expect(parseProcCmdline("bun\0dist/daemon.ts\0")).toBe("bun dist/daemon.ts");
    expect(parseProcCmdline("")).toBeUndefined();
  });

  test("matches argv tokens in order", () => {
    expect(argvMatchesCommandLine("bun /h/dist/daemon.ts", ["bun", "/h/dist/daemon.ts"])).toBe(
      true,
    );
    expect(argvMatchesCommandLine("bun /h/dist/daemon.ts", ["bun", "/h/dist/agent.ts"])).toBe(
      false,
    );
    // Order matters: the same tokens in the wrong order is a different run.
    expect(argvMatchesCommandLine("a b", ["b", "a"])).toBe(false);
    expect(argvMatchesCommandLine("", ["bun"])).toBe(false);
  });
});

describe("posix adapter", () => {
  test("isAlive treats EPERM as alive (the process exists, it is just not ours)", () => {
    const ops = createPosixProcessOps({
      kill: (_pid, _signal) => {
        const err = new Error("operation not permitted") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
    });
    expect(ops.isAlive(1)).toBe(true);
  });

  test("isAlive is false for a dead pid and for nonsense pids", () => {
    const ops = createPosixProcessOps({
      kill: () => {
        const err = new Error("no such process") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      },
    });
    expect(ops.isAlive(999_999)).toBe(false);
    expect(ops.isAlive(0)).toBe(false);
    expect(ops.isAlive(-5)).toBe(false);
  });

  test("signals go to the process GROUP first, falling back to the bare pid", () => {
    const sent: Array<[number, string | number]> = [];
    const ops = createPosixProcessOps({
      kill: (pid, signal) => {
        sent.push([pid, signal]);
      },
    });
    ops.terminate(77);
    ops.forceKill(77);
    expect(sent).toEqual([
      [-77, "SIGTERM"],
      [-77, "SIGKILL"],
    ]);
  });

  test("a group signal that throws falls back to the pid", () => {
    const sent: Array<[number, string | number]> = [];
    const ops = createPosixProcessOps({
      kill: (pid, signal) => {
        if (pid < 0) throw new Error("no group");
        sent.push([pid, signal]);
      },
    });
    ops.terminate(77);
    expect(sent).toEqual([[77, "SIGTERM"]]);
  });

  test("linux reads /proc first and falls back to ps", () => {
    const calls: string[] = [];
    const ops = createPosixProcessOps({
      platform: "linux",
      readText: (path) => {
        calls.push(path);
        if (path === "/proc/9/stat") return "9 (bun) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 200";
        if (path === "/proc/stat") return "btime 1700000000\n";
        return undefined;
      },
      run: () => "Mon Aug  4 00:22:11 2026",
    });
    expect(ops.startTimeMs(9)).toBe(1_700_000_000_000 + 2_000);
    expect(calls).toContain("/proc/9/stat");

    const psOnly = createPosixProcessOps({
      platform: "linux",
      readText: () => undefined,
      run: () => "Mon Aug  4 00:22:11 2026",
    });
    expect(psOnly.startTimeMs(9)).toBe(Date.parse("Mon Aug  4 00:22:11 2026"));
  });

  test("commandLine prefers /proc/<pid>/cmdline on linux", () => {
    const ops = createPosixProcessOps({
      platform: "linux",
      readText: (path) => (path === "/proc/9/cmdline" ? "bun\0dist/daemon.ts\0" : undefined),
      run: () => "should not be used",
    });
    expect(ops.commandLine(9)).toBe("bun dist/daemon.ts");
  });

  test("an unavailable probe reports undefined rather than guessing", () => {
    const ops = createPosixProcessOps({ platform: "darwin", run: () => undefined });
    expect(ops.startTimeMs(9)).toBeUndefined();
    expect(ops.commandLine(9)).toBeUndefined();
  });
});

describe("the default runner", () => {
  test.if(process.platform !== "win32")("asks the real `ps`", () => {
    const ops = createPosixProcessOps({ platform: "darwin" });
    expect(ops.startTimeMs(process.pid)).toBeNumber();
    expect(ops.commandLine(process.pid)).toContain("bun");
  });
});

describe("windows adapter", () => {
  test("stops the tree with taskkill /T and escalates with /F", () => {
    const invocations: Array<[string, readonly string[]]> = [];
    const ops = createWindowsProcessOps({
      run: (cmd, args) => {
        invocations.push([cmd, args]);
        return "";
      },
    });
    ops.terminate(1234);
    ops.forceKill(1234);
    expect(invocations).toEqual([
      ["taskkill", ["/PID", "1234", "/T"]],
      ["taskkill", ["/PID", "1234", "/T", "/F"]],
    ]);
  });

  test("liveness and start time come from PowerShell", () => {
    const ops = createWindowsProcessOps({
      run: (_cmd, args) => {
        const command = args[2] ?? "";
        if (command.includes("Get-Process -Id 1234 -ErrorAction SilentlyContinue) { ")) return "1";
        if (command.includes("StartTime")) return "2026-08-04T00:22:11.0000000Z";
        if (command.includes("Win32_Process")) return "bun dist\\daemon.ts";
        return "";
      },
    });
    expect(ops.isAlive(1234)).toBe(true);
    expect(ops.startTimeMs(1234)).toBe(Date.parse("2026-08-04T00:22:11.0000000Z"));
    expect(ops.commandLine(1234)).toBe("bun dist\\daemon.ts");
    expect(ops.platform).toBe("windows");
  });
});

describe("createProcessOps", () => {
  test("picks the adapter for the platform", () => {
    expect(createProcessOps("win32").platform).toBe("windows");
    expect(createProcessOps("darwin").platform).toBe("posix");
    expect(createProcessOps("linux").platform).toBe("posix");
  });
});

describe("processMark", () => {
  const BOOT_ID = "0f8c3c1e-5b7a-4a9e-9c55-2b7d1e6f0a13";
  const stat = (ticks: string) => `4242 (my (weird) proc) S ${"0 ".repeat(18)}${ticks} 0 0\n`;
  const read =
    (files: { stat?: string; bootId?: string }) =>
    (path: string): string | undefined =>
      path === "/proc/4242/stat"
        ? files.stat
        : path === "/proc/sys/kernel/random/boot_id"
          ? files.bootId
          : undefined;
  const markOf = (files: { stat?: string; bootId?: string }, platform = "linux", pid = 4242) =>
    processMark(pid, { platform, readText: read(files) });
  const whole = { stat: stat("123456"), bootId: `${BOOT_ID}\n` };

  test("is the boot's id and field 22 as it is, past a command name with spaces and parentheses", () => {
    expect(markOf(whole)).toEqual({ bootId: BOOT_ID, startTicks: 123_456 });
    // A tick count is kept whole, a computer up for years included.
    for (const ticks of [1, 7, 999, 12_345_678_901]) {
      expect(markOf({ ...whole, stat: stat(String(ticks)) })?.startTicks).toBe(ticks);
    }
  });

  test("either half missing or malformed is no mark", () => {
    for (const files of [
      { bootId: BOOT_ID },
      { stat: whole.stat },
      { ...whole, bootId: "" },
      { ...whole, bootId: "not-a-boot-id" },
      { ...whole, bootId: `${BOOT_ID}0` },
      { ...whole, stat: "" },
      { ...whole, stat: "4242 (x) S 1" },
      { ...whole, stat: stat("soon") },
    ]) {
      expect([files, markOf(files)]).toEqual([files, undefined]);
    }
  });

  test("no other system, and no pid that is not one, is asked", () => {
    let reads = 0;
    const readText = (path: string) => {
      reads++;
      return read(whole)(path);
    };
    for (const platform of ["darwin", "win32", "freebsd"]) {
      expect(processMark(4242, { platform, readText })).toBeUndefined();
    }
    for (const pid of [0, -1, 1.5, Number.NaN]) {
      expect(processMark(pid, { platform: "linux", readText })).toBeUndefined();
    }
    expect(reads).toBe(0);
  });

  test.if(process.platform === "linux")(
    "on Linux: the same each time for one process, and one boot for two",
    () => {
      const own = processMark(process.pid);
      expect(own?.startTicks).toBeGreaterThan(0);
      expect(processMark(process.pid)).toEqual(own as NonNullable<typeof own>);
      const child = Bun.spawn(["sleep", "30"], { stdio: ["ignore", "ignore", "ignore"] });
      try {
        const its = processMark(child.pid);
        expect(its?.bootId).toBe(own?.bootId as string);
        expect(its?.startTicks).toBeGreaterThanOrEqual(own?.startTicks as number);
      } finally {
        child.kill("SIGKILL");
      }
    },
  );
});

describe("a probe that does not answer is not a death", () => {
  /**
   * The Windows liveness probe is `powershell.exe`, which routinely takes one
   * to three seconds just to start and much longer on a loaded host. It used
   * to run under a 5,000ms budget and, on timeout, report the process as GONE
   * — so a slow machine was indistinguishable from a dead daemon. Three
   * callers acted on that: one reported `pid-dead` with `verified: true`, one
   * freed the start lock so a second manager could take the slot, and one
   * declared an adopted run exited.
   *
   * The probe now has three answers, and every caller branches on `=== false`.
   */
  test("windows isAlive says undefined when the probe itself failed", () => {
    // `run` returning undefined is how the runner reports "timed out, or the
    // command was unavailable" — never "the process is gone".
    const ops = createWindowsProcessOps({ run: () => undefined });
    expect(ops.isAlive(4321)).toBeUndefined();
  });

  test("windows isAlive still answers plainly when powershell answers", () => {
    expect(createWindowsProcessOps({ run: () => "1\r\n" }).isAlive(4321)).toBe(true);
    expect(createWindowsProcessOps({ run: () => "0\r\n" }).isAlive(4321)).toBe(false);
  });

  test("windows isAlive says undefined on output it cannot read", () => {
    // A probe that answers something other than 1 or 0 has not answered the
    // question; guessing either way is worse than admitting it.
    expect(createWindowsProcessOps({ run: () => "" }).isAlive(4321)).toBeUndefined();
    expect(
      createWindowsProcessOps({ run: () => "Access is denied." }).isAlive(4321),
    ).toBeUndefined();
  });

  test("an invalid pid is still a definite no, not an unknown", () => {
    const ops = createWindowsProcessOps({ run: () => "1" });
    expect(ops.isAlive(0)).toBe(false);
    expect(ops.isAlive(-1)).toBe(false);
    expect(ops.isAlive(1.5)).toBe(false);
  });

  test("posix isAlive never says undefined — kill(pid, 0) decides", () => {
    // The distinction exists for platforms whose probe can fail to answer.
    // POSIX is not one of them, and callers should not have to wonder.
    const ops = createPosixProcessOps();
    expect(ops.isAlive(process.pid)).toBe(true);
    // A pid that cannot exist: the syscall answers, so the answer is false.
    expect(ops.isAlive(0)).toBe(false);
  });
});
