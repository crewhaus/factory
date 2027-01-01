/**
 * Signalling a child and what descends from it: which processes get what, in
 * which order, by the table of processes the system gives. Most rows hand in
 * a table and record the signals; a few use this computer's own table and
 * real shells. POSIX only.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChildTree,
  type Proc,
  type ProcTable,
  endTree,
  fromProc,
  fromPs,
  processTable,
  readTable,
  signalTrees,
} from "./process-tree";
import { runToEnd } from "./run-to-end";

const posix = process.platform !== "win32";
const scratch = mkdtempSync(join(tmpdir(), "tool-safety-tree-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

type Row = readonly [pid: number, ppid: number, start?: string];
const table = (...rows: Row[]): ProcTable =>
  new Map(rows.map(([pid, ppid, start = "then"]) => [pid, { pid, ppid, start }]));

/** Records what is sent, and sends nothing. A pid in `gone` answers that there is none. */
function recordSignals(gone: readonly number[] = []): string[] {
  const sent: string[] = [];
  spies.push(
    spyOn(process, "kill").mockImplementation(((pid: number, signal: string | number) => {
      if (gone.includes(pid)) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      if (signal !== 0) sent.push(`${pid} ${signal}`);
      return true;
    }) as typeof process.kill),
  );
  return sent;
}

/** Hands out the tables in turn, then the last one again and again. */
function reads(...tables: Array<ProcTable | undefined>): () => ProcTable | undefined {
  let at = 0;
  return () => tables[Math.min(at++, tables.length - 1)];
}

const child = (pid: number, members: readonly Proc[] = [], unreaped = true): ChildTree => ({
  pid,
  unreaped: () => unreaped,
  members,
  waiting: false,
});

describe("which processes are signalled", () => {
  test("all are stopped first, then each gets the signal and goes on, the deepest first and the child last", () => {
    const sent = recordSignals();
    // Listed with the youngest first: the order comes from the parents.
    const now = table([130, 120], [120, 100], [110, 100], [100, 1], [50, 1], [51, 50]);
    const { members, whole } = signalTrees([child(100)], "SIGTERM", reads(now));
    expect(whole).toBe(true);
    expect(sent.slice(0, 4).sort()).toEqual([
      "100 SIGSTOP",
      "110 SIGSTOP",
      "120 SIGSTOP",
      "130 SIGSTOP",
    ]);
    const signalled = sent.slice(4).filter((s) => s.endsWith("SIGTERM"));
    expect(signalled[0]).toBe("130 SIGTERM");
    expect(signalled.slice(1, 3).sort()).toEqual(["110 SIGTERM", "120 SIGTERM"]);
    expect(signalled[3]).toBe("100 SIGTERM");
    // Each goes on before the one above it gets its signal.
    expect(sent.slice(4)).toEqual(signalled.flatMap((s) => [s, s.replace("SIGTERM", "SIGCONT")]));
    expect(members.map((m) => m.pid).sort()).toEqual([100, 110, 120, 130]);
  });

  test("the table is read until it shows nothing new", () => {
    const sent = recordSignals();
    let read = 0;
    const grown = [
      table([100, 1]),
      table([100, 1], [101, 100]),
      table([100, 1], [101, 100], [102, 101]),
    ];
    signalTrees([child(100)], "SIGTERM", () => grown[Math.min(read++, 2)]);
    expect(read).toBe(4);
    expect(sent.filter((s) => s.endsWith("SIGTERM"))).toEqual([
      "102 SIGTERM",
      "101 SIGTERM",
      "100 SIGTERM",
    ]);
  });

  test("a command that never stops growing is signalled all the same", () => {
    const sent = recordSignals();
    let last = 100;
    signalTrees([child(100)], "SIGTERM", () => {
      last++;
      return table(...Array.from({ length: last - 99 }, (_, i): Row => [100 + i, 99 + i]));
    });
    const of = (signal: string): number => sent.filter((s) => s.endsWith(signal)).length;
    expect(of("SIGTERM")).toBeGreaterThan(20);
    expect(of("SIGCONT")).toBe(of("SIGTERM"));
    expect(of("SIGSTOP")).toBe(of("SIGTERM"));
  });

  test("a pid that is another process by the next reading goes on, and gets no signal", () => {
    const sent = recordSignals();
    signalTrees(
      [child(100)],
      "SIGTERM",
      reads(table([100, 1], [101, 100, "a"]), table([100, 1], [101, 1, "b"])),
    );
    expect(sent.filter((s) => s.startsWith("101 "))).toEqual(["101 SIGSTOP", "101 SIGCONT"]);
    expect(sent).toContain("100 SIGTERM");
  });

  test("what an earlier signal went to is found again by its start, with all below it now", () => {
    const sent = recordSignals([102]);
    const earlier: Proc[] = [
      { pid: 100, ppid: 1, start: "a" },
      { pid: 101, ppid: 100, start: "a" },
      { pid: 102, ppid: 100, start: "a" },
      { pid: 103, ppid: 100, start: "a" },
    ];
    // The child has been reaped, 102 has ended, and 103 is another process by now.
    const now = table([101, 1, "a"], [103, 1, "z"], [104, 103], [105, 101]);
    signalTrees([child(100, earlier, false)], "SIGKILL", reads(now));
    expect(sent).toEqual([
      "101 SIGSTOP",
      "105 SIGSTOP",
      "105 SIGKILL",
      "105 SIGCONT",
      "101 SIGKILL",
      "101 SIGCONT",
    ]);
  });

  test("when nothing is left, no table is asked for", () => {
    const sent = recordSignals([101]);
    let read = 0;
    const left: Proc[] = [{ pid: 101, ppid: 100, start: "a" }];
    const { members } = signalTrees([child(100, left, false)], "SIGKILL", () => {
      read++;
      return table();
    });
    expect({ sent, read, members }).toEqual({ sent: [], read: 0, members: [] });
  });

  test("SIGTERM waits for a table: what was found stays stopped and is known", () => {
    const sent = recordSignals();
    const now = table([100, 1], [101, 100]);
    const { members, whole } = signalTrees([child(100)], "SIGTERM", reads(now, undefined));
    expect(whole).toBe(false);
    expect(members.map((m) => m.pid)).toEqual([100, 101]);
    expect(sent).toEqual(["100 SIGSTOP", "101 SIGSTOP"]);
  });

  test("the next table finds them again, with what is new, and all of them go on", () => {
    const sent = recordSignals();
    const found = [...table([100, 1], [101, 100]).values()];
    const now = table([100, 1], [101, 100], [102, 101]);
    const tree = { ...child(100, found), waiting: true };
    expect(signalTrees([tree], "SIGTERM", reads(now)).whole).toBe(true);
    expect(sent).toEqual([
      "100 SIGSTOP",
      "102 SIGSTOP",
      "102 SIGTERM",
      "102 SIGCONT",
      "101 SIGTERM",
      "101 SIGCONT",
      "100 SIGTERM",
      "100 SIGCONT",
    ]);
  });

  test("SIGKILL without a table goes to the child and to what is stopped, and nobody is forgotten", () => {
    const sent = recordSignals();
    const known = [...table([100, 1], [101, 100]).values()];
    // 101 has gone on since it was found, so its pid alone says nothing.
    const running = signalTrees([child(100, known)], "SIGKILL", () => undefined);
    expect(running).toEqual({ members: known, whole: false });
    expect(sent.splice(0)).toEqual(["100 SIGSTOP", "100 SIGKILL", "100 SIGCONT"]);

    const waiting = { ...child(100, known), waiting: true };
    expect(signalTrees([waiting], "SIGKILL", () => undefined).whole).toBe(false);
    expect(sent).toEqual([
      "100 SIGSTOP",
      "101 SIGKILL",
      "101 SIGCONT",
      "100 SIGKILL",
      "100 SIGCONT",
    ]);
  });

  test("a child that has been reaped is not signalled by its pid, whatever waited", () => {
    const sent = recordSignals();
    const known = [...table([100, 1], [101, 100]).values()];
    const waiting = { ...child(100, known, false), waiting: true };
    signalTrees([waiting], "SIGKILL", () => undefined);
    expect(sent).toEqual(["101 SIGKILL", "101 SIGCONT"]);
  });
});

describe("a tree is ended", () => {
  /** Puts `read` in the place of the system's table. */
  function readsFrom(read: (tries?: number) => ProcTable | undefined): void {
    spies.push(spyOn(processTable, "read").mockImplementation(read));
  }

  test("with no table at all: a few more questions, then the child alone, then it is given up", () => {
    const sent = recordSignals();
    const asked: Array<number | undefined> = [];
    readsFrom((tries) => {
      asked.push(tries);
      return undefined;
    });
    const timers: Array<{ readonly run: () => void; readonly ms: number }> = [];
    spies.push(
      spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => {
        timers.push({ run, ms });
        return 0;
      }) as unknown as typeof setTimeout),
    );
    const said: string[] = [];
    const grace = 600_000;
    endTree(child(100), {
      killGraceMs: grace,
      onSent: (signal) => said.push(signal),
      onOver: () => said.push("over"),
    });
    const waits: number[] = [];
    for (let timer = timers.shift(); timer !== undefined; timer = timers.shift()) {
      waits.push(timer.ms);
      // Only the end of the grace is left when the last question has been asked.
      if (waits.length === 6) expect(sent).toEqual(Array(6).fill("100 SIGSTOP"));
      timer.run();
    }
    expect(waits.slice(0, 5)).toEqual([50, 50, 100, 200, 400]);
    expect(waits[5]).toBeGreaterThan(grace / 2);
    expect(waits[5]).toBeLessThanOrEqual(grace);
    expect(waits.slice(6)).toEqual([1_000, 1_000, 2_000]);
    expect(said).toEqual(["SIGKILL", "over"]);
    expect(sent.slice(-3)).toEqual(["100 SIGSTOP", "100 SIGKILL", "100 SIGCONT"]);
    // The first question of each kind tries as often as it may, a repeat once.
    expect(asked).toEqual([undefined, 1, 1, 1, 1, 1, undefined, 1, 1, 1]);
  });

  const sleeping = (file: string): string => `sh -c 'echo $$ > "${file}"; exec sleep 60'`;
  const exists = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // The bounds on these polls only end a hang.
  async function until(what: string, holds: () => boolean): Promise<void> {
    const end = performance.now() + 15_000;
    while (!holds()) {
      if (performance.now() > end) throw new Error(`waited in vain until ${what}`);
      await Bun.sleep(20);
    }
  }
  const stateOf = async (pid: number): Promise<string> => {
    const ps = Bun.spawn(["ps", "-o", "stat=", "-p", String(pid)], { stdout: "pipe" });
    return (await new Response(ps.stdout).text()).trim();
  };

  /** A real shell that runs `command`, once the program that writes `file` is at work. */
  async function withShell(
    name: string,
    command: (dir: string, file: string) => string,
    then: (at: {
      readonly shell: ReturnType<typeof Bun.spawn>;
      readonly pid: number;
      readonly dir: string;
      readonly end: (onSent?: (signal: string) => void, killGraceMs?: number) => Promise<void>;
    }) => Promise<void>,
  ): Promise<void> {
    const dir = mkdtempSync(join(scratch, `${name}-`));
    const file = join(dir, "pid");
    const shell = Bun.spawn(["sh", "-c", command(dir, file)], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    let pid = 0;
    try {
      await until("the command is at work", () => {
        return existsSync(file) && readFileSync(file, "utf8").endsWith("\n");
      });
      pid = Number(readFileSync(file, "utf8"));
      const tree = {
        ...child(shell.pid),
        unreaped: () => shell.exitCode === null && shell.signalCode === null,
      };
      const end = (onSent: (signal: string) => void = () => {}, killGraceMs = 10_000) =>
        new Promise<void>((onOver) => endTree(tree, { killGraceMs, onSent, onOver }));
      await then({ shell, pid, dir, end });
    } finally {
      shell.kill("SIGKILL");
      if (pid > 0 && exists(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // It ended in between.
        }
      }
    }
  }

  for (const [name, command] of [
    [
      "cd x && command",
      (dir: string, file: string) => `cd ${dir} && ${sleeping(file)} && touch made`,
    ],
    ["command; :", (dir: string, file: string) => `cd ${dir}; ${sleeping(file)}; touch made; :`],
  ] as const) {
    test.if(posix)(
      `${name}, with no table at the first signal: the next one ends all of it`,
      async () => {
        await withShell("late", command, async ({ shell, pid, dir, end }) => {
          let asked = 0;
          readsFrom(() => (++asked <= 3 ? undefined : readTable()));
          const said: string[] = [];
          void end((signal) => said.push(signal));
          expect({ said, exit: shell.signalCode }).toEqual({ said: [], exit: null });
          await shell.exited;
          await until("the program is gone", () => !exists(pid));
          expect(shell.signalCode).toBe("SIGTERM");
          expect(said).toEqual(["SIGTERM"]);
          expect(existsSync(join(dir, "made"))).toBe(false);
        });
      },
      30_000,
    );
  }

  test.if(posix)(
    "with a table for SIGTERM and none for SIGKILL, what ignores SIGTERM is killed by the next one",
    async () => {
      await withShell(
        "ignores",
        (_dir, file) => `(trap '' TERM; ${sleeping(file)}; :); :`,
        async ({ shell, pid, end }) => {
          let none = false;
          let refused = 0;
          readsFrom(() => {
            if (!none) return readTable();
            refused++;
            return undefined;
          });
          await end((signal) => {
            none = signal === "SIGTERM";
            if (signal === "SIGKILL")
              expect({ refused, there: exists(pid) }).toEqual({ refused: 1, there: true });
          }, 200);
          expect(shell.signalCode).toBe("SIGTERM");
          expect(refused).toBe(1);
          await until("the program is gone", () => !exists(pid));
        },
      );
      // Waits for the second between the SIGKILL and the next question.
    },
    30_000,
  );

  test.if(process.platform === "darwin")(
    "with no folder that has room for the listing, a stop ends all of the command",
    async () => {
      await withShell(
        "full",
        (dir, file) => `cd ${dir} && ${sleeping(file)} && touch made`,
        async ({ shell, pid, dir, end }) => {
          // `ps` really runs, and ends as it does on a full disk.
          readsFrom(() =>
            readTable(() => fromPs((options) => ({ ...runToEnd(options), exitCode: 1 }))),
          );
          void end();
          await shell.exited;
          await until("the program is gone", () => !exists(pid));
          expect(shell.signalCode).toBe("SIGTERM");
          expect(existsSync(join(dir, "made"))).toBe(false);
        },
      );
    },
    30_000,
  );

  test.if(posix)(
    "with no table at all the shell ends, and nothing stays stopped",
    async () => {
      await withShell(
        "none",
        (_dir, file) => `${sleeping(file)}; :`,
        async ({ shell, pid, end }) => {
          readsFrom(() => undefined);
          await end(undefined, 200);
          await shell.exited;
          expect(shell.signalCode).toBe("SIGKILL");
          expect(await stateOf(pid)).toMatch(/^[SRID]/);
        },
      );
    },
    30_000,
  );

  test.if(posix)(
    "what one table showed before there were none is killed, not left stopped",
    async () => {
      await withShell(
        "once",
        (_dir, file) => `${sleeping(file)}; :`,
        async ({ pid, end }) => {
          let asked = 0;
          readsFrom(() => (++asked === 1 ? readTable() : undefined));
          const over = end(undefined, 200);
          expect(await stateOf(pid)).toMatch(/^T/);
          await over;
          await until("the program is gone", () => !exists(pid));
        },
      );
    },
    30_000,
  );
});

describe("the table of processes", () => {
  test("one without this process is asked for again, three times at most", () => {
    const own = table([process.pid, 1]);
    let tries = 0;
    const answer = readTable(() => {
      tries++;
      if (tries === 1) return table();
      if (tries === 2) throw new Error("no room for another program");
      return own;
    });
    expect(answer).toBe(own);
    expect(tries).toBe(3);

    let read = 0;
    const none = readTable(() => {
      read++;
      return table([1, 0]);
    });
    expect({ none, read }).toEqual({ none: undefined, read: 3 });
  });

  test.if(posix)(
    "this computer's own shows a child under this process, twice with one start",
    () => {
      const proc = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore" });
      try {
        const first = readTable()?.get(proc.pid);
        expect(first?.ppid).toBe(process.pid);
        expect(first?.start).not.toBe("");
        expect(readTable()?.get(proc.pid)).toEqual(first as Proc);
      } finally {
        proc.kill("SIGKILL");
      }
    },
    20_000,
  );

  /** What `ps` answers, with this process and one below it in the listing. */
  const listing = {
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: `${process.pid} 1 Tue Dec 29 10:00:00 2026\n  7 ${process.pid} Tue Dec 29 10:00:01 2026 \n`,
    stderr: "",
    truncated: false,
  };

  test("a listing is read into pid, parent and start", () => {
    expect(fromPs(() => listing).get(7)).toEqual({
      pid: 7,
      ppid: process.pid,
      start: "Tue Dec 29 10:00:01 2026",
    });
  });

  const nothing = { text: "", whole: false, stopped: false };

  test.each([
    ["ended by a signal", { exitCode: null, signal: "SIGINT" }],
    ["at its time limit", { exitCode: null, signal: "SIGKILL", timedOut: true }],
    ["with an error", { exitCode: 1 }],
    ["cut", { truncated: true }],
  ])("a listing with this process in it is none when it is %s", (_how, end) => {
    const list = () =>
      fromPs(
        () => ({ ...listing, ...end }),
        () => nothing,
      );
    expect(list().size).toBe(0);
    expect(readTable(list)).toBeUndefined();
  });

  test.each([
    ["no file can be made", { exitCode: null, stdout: "", spawnError: "no file could be made" }],
    ["the listing does not fit", { exitCode: 1 }],
    ["the listing can't be read back whole", { truncated: true }],
    ["the listing is without this process", { stdout: "1 0 Tue Dec 29 10:00:00 2026\n" }],
  ])("where %s, the next folder is tried, and a pipe after the last", (_how, end) => {
    const asked: Array<string | undefined> = [];
    const list = (folders: number): ProcTable => {
      asked.length = 0;
      return fromPs(
        ({ filesIn }) => {
          asked.push(filesIn);
          return asked.length <= folders ? { ...listing, ...end } : listing;
        },
        () => {
          asked.push("a pipe");
          return { text: listing.stdout, whole: true, stopped: false };
        },
      );
    };
    expect(list(1).has(7)).toBe(true);
    expect(asked).toEqual([undefined, "/tmp"]);
    expect(list(2).has(7)).toBe(true);
    expect(asked).toEqual([undefined, "/tmp", "/var/tmp"]);
    expect(list(3).has(7)).toBe(true);
    expect(asked).toEqual([undefined, "/tmp", "/var/tmp", "a pipe"]);
  });

  test.each([
    ["at its time limit", { exitCode: null, signal: "SIGKILL", timedOut: true }],
    ["ended by a signal", { exitCode: null, signal: "SIGINT" }],
  ])("a listing that is %s is not followed by another way", (_how, end) => {
    let ways = 0;
    const got = fromPs(
      () => {
        ways++;
        return { ...listing, ...end };
      },
      () => {
        ways++;
        return { text: listing.stdout, whole: true, stopped: false };
      },
    );
    expect({ ways, size: got.size }).toEqual({ ways: 1, size: 0 });
  });

  test("a listing through a pipe counts only when it is whole and has this process in it", () => {
    const list = (text: string, whole: boolean): number =>
      fromPs(
        () => ({ ...listing, exitCode: 1 }),
        () => ({ text, whole, stopped: false }),
      ).size;
    expect(list(listing.stdout, true)).toBe(2);
    expect(list(listing.stdout, false)).toBe(0);
    expect(list("", true)).toBe(0);
    expect(list("1 0 Tue Dec 29 10:00:00 2026\n", true)).toBe(0);
  });

  test.if(posix)(
    "a process whose file can't be read makes no table; one that has ended does",
    () => {
      const root = mkdtempSync(join(scratch, "proc-"));
      const stat = (pid: number, ppid: number): void => {
        mkdirSync(join(root, String(pid)));
        const rest = ["S", ppid, ...Array(17).fill(0), 4711, 0].join(" ");
        writeFileSync(join(root, String(pid), "stat"), `${pid} (a ) b) ${rest}\n`);
      };
      symlinkSync(String(process.pid), join(root, "self"));
      stat(process.pid, 1);
      stat(7, process.pid);
      mkdirSync(join(root, "8"));
      const table = fromProc(root);
      expect([...table.keys()].sort()).toEqual([7, process.pid].sort());
      expect(table.get(7)).toEqual({ pid: 7, ppid: process.pid, start: "4711" });
      // Not a file, so reading it fails for a reason that is not its end.
      mkdirSync(join(root, "9", "stat"), { recursive: true });
      expect(() => fromProc(root)).toThrow();
      expect(readTable(() => fromProc(root))).toBeUndefined();
    },
  );
});
