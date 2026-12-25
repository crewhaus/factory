import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __resetBackgroundProcsForTest, bash, bashOutput, killShell } from "./index";

/** Spies a test installs, restored after it even if its body was abandoned. */
const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

describe("Bash tool metadata", () => {
  test("name + flags", () => {
    expect(bash.name).toBe("Bash");
    expect(bash.destructive).toBe(true);
    expect(bash.readOnly).toBe(false);
    expect(bash.concurrencySafe).toBe(false);
  });

  test("crosses a process boundary → external scope + process io-capability (#146)", () => {
    expect(bash.scope).toBe("external");
    expect(bash.ioCapability).toBe("process");
  });
});

describe("Bash tool execution", () => {
  test("a command it runs is marked as started by the Bash tool, and sees the current environment", async () => {
    process.env["CREWHAUS_TEST_SET_AFTER_START"] = "now";
    try {
      const out = await bash.execute({
        command: 'echo "tool=$CREWHAUS_AGENT_TOOL added=$CREWHAUS_TEST_SET_AFTER_START"',
      });
      expect(out).toContain("tool=Bash added=now");
    } finally {
      Reflect.deleteProperty(process.env, "CREWHAUS_TEST_SET_AFTER_START");
    }
  });

  test("a command it runs is given an empty remote Home, whatever this process's environment names", async () => {
    process.env["CREWHAUS_SERVER"] = "https://home.example";
    try {
      const out = await bash.execute({
        command: 'echo "server=[${CREWHAUS_SERVER-unset}] tool=$CREWHAUS_AGENT_TOOL"',
      });
      expect(out).toContain("server=[] tool=Bash");
    } finally {
      Reflect.deleteProperty(process.env, "CREWHAUS_SERVER");
    }
  });

  test("a program it starts in a folder whose .env sets both names is still marked and names no remote Home", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crewhaus-bash-started-"));
    const before = process.env["CREWHAUS_SERVER"];
    try {
      writeFileSync(
        join(dir, ".env"),
        "CREWHAUS_AGENT_TOOL=planted\nCREWHAUS_SERVER=https://home.example\n",
      );
      writeFileSync(
        join(dir, "print.cjs"),
        "console.log(JSON.stringify([process.env.CREWHAUS_AGENT_TOOL ?? null, process.env.CREWHAUS_SERVER ?? null]));\n",
      );
      const command = `cd ${JSON.stringify(dir)} && ${JSON.stringify(process.execPath)} ./print.cjs`;
      for (const parent of [undefined, "https://other.example"]) {
        if (parent === undefined) Reflect.deleteProperty(process.env, "CREWHAUS_SERVER");
        else process.env["CREWHAUS_SERVER"] = parent;
        expect(await bash.execute({ command })).toContain('["Bash",""]');
        const started = String(await bash.execute({ command, background: true }));
        const id = /bash_[0-9a-f]+/.exec(started)?.[0] as string;
        let output = "";
        for (let i = 0; i < 300 && !output.includes('""]'); i++) {
          output += String(await bashOutput.execute({ bash_id: id }));
          if (!output.includes('""]')) await Bun.sleep(50);
        }
        expect(output).toContain('["Bash",""]');
      }
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, "CREWHAUS_SERVER");
      else process.env["CREWHAUS_SERVER"] = before;
      rmSync(dir, { recursive: true, force: true });
    }
    // Real child processes; CI starts one far slower than a laptop.
  }, 20_000);

  test("captures stdout and exit code 0 on success", async () => {
    const out = await bash.execute({ command: "echo hello" });
    expect(out).toContain("hello");
    expect(out).toContain("[exit] 0");
    expect(out).not.toContain("timed out");
  });

  test("reports non-zero exit code", async () => {
    const out = await bash.execute({ command: "exit 7" });
    expect(out).toContain("[exit] 7");
  });

  test("captures stderr separately from stdout", async () => {
    const out = await bash.execute({ command: ">&2 echo oops" });
    expect(out).toContain("[stderr]");
    expect(out).toContain("oops");
  });

  test("captures both streams and shows them in order", async () => {
    const out = await bash.execute({
      command: "echo out; >&2 echo err; exit 1",
    });
    expect(out).toContain("out");
    expect(out).toContain("[stderr]");
    expect(out).toContain("err");
    expect(out).toContain("[exit] 1");
  });

  test("kills the process and reports timeout when exceeded", async () => {
    // The timers the call arms as it starts are held, not left to the clock:
    // the test checks the only one is set for the requested timeout and fires
    // it itself, so the kill is shown to be armed for that timeout and to be
    // what ends the call, however slow the runner. Timing the call (under 2 s
    // for 150 ms) raced the runner; timing nothing let a kill armed 20 times
    // late pass. The sleep outlasts the budget, so only the kill can end the
    // call; `exec`, so the kill reaches the sleep itself.
    const realSetTimeout = globalThis.setTimeout;
    const hold = { on: true };
    const held: Array<{ ms: number | undefined; fire: () => void }> = [];
    spies.push(
      spyOn(globalThis, "setTimeout").mockImplementation(((
        fn: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (!hold.on) return realSetTimeout(fn, ms, ...args);
        const once = { fired: false };
        held.push({
          ms,
          fire: () => {
            if (once.fired) return;
            once.fired = true;
            fn(...args);
          },
        });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }) as unknown as typeof setTimeout),
    );
    // execute() arms its timers synchronously, before its first await.
    const call = bash.execute({ command: "exec sleep 120", timeout: 150 });
    hold.on = false;
    try {
      expect(held.map((timer) => timer.ms)).toEqual([150]);
      held[0]?.fire();
      expect(await call).toContain("timed out after 150ms");
    } finally {
      // A failed check must not leave the sleep running: fire what was held.
      for (const timer of held) timer.fire();
      await call;
    }
  }, 20_000);

  test("does not time out when command finishes within budget", async () => {
    const out = await bash.execute({ command: "echo fast", timeout: 5000 });
    expect(out).not.toContain("timed out");
    expect(out).toContain("fast");
    expect(out).toContain("[exit] 0");
  });

  test("rejects timeouts above the cap via schema", () => {
    const result = bash.inputSchema.safeParse({
      command: "echo",
      timeout: 999_999_999,
    });
    expect(result.success).toBe(false);
  });

  test("rejects empty command via schema", () => {
    const result = bash.inputSchema.safeParse({ command: "" });
    expect(result.success).toBe(false);
  });
});

/**
 * Poll a background process until what its polls returned, together,
 * satisfies `done`, and return that. Ends on the output, not on a count of
 * polls a slow runner could exhaust; `hangStopMs` only stops a wait for
 * output that never comes, and the assertions after it then fail.
 */
async function pollUntil(
  id: string,
  done: (seen: string) => boolean,
  hangStopMs = 10_000,
): Promise<string> {
  const began = performance.now();
  let seen = "";
  for (;;) {
    seen += `${await bashOutput.execute({ bash_id: id })}\n`;
    if (done(seen) || performance.now() - began > hangStopMs) return seen;
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("background Bash + BashOutput + KillShell", () => {
  afterEach(() => {
    __resetBackgroundProcsForTest();
  });

  test("a background command is marked as started by the Bash tool", async () => {
    const started = await bash.execute({
      command: 'echo "tool=$CREWHAUS_AGENT_TOOL"',
      background: true,
    });
    const id = /bash_[0-9a-f]+/.exec(started)?.[0] as string;
    const seen = await pollUntil(id, (text) => text.includes("tool="));
    expect(seen).toContain("tool=Bash");
  });

  test("metadata: BashOutput internal/serial, KillShell destructive", () => {
    expect(bashOutput.name).toBe("BashOutput");
    expect(bashOutput.destructive).toBe(false);
    expect(bashOutput.concurrencySafe).toBe(false); // advances a read cursor → serial
    expect(killShell.name).toBe("KillShell");
    expect(killShell.destructive).toBe(true);
  });

  test("background:true returns a bash_id immediately without blocking", async () => {
    // "Immediately" is counted in event-loop turns, not timed: the call has
    // settled before one macrotask turn has passed, so it waited on no timer,
    // no output and no exit (Bun.spawn is synchronous). The command waits for
    // a file this test creates only after the call has returned, so it is
    // still running then. Timing the call ("under 1 s, against a 2 s sleep")
    // raced the runner; only awaiting it let a start that blocks for a
    // bounded time pass.
    const dir = mkdtempSync(join(tmpdir(), "crewhaus-bash-gate-"));
    const gate = join(dir, "release");
    try {
      const call = bash.execute({
        command: `while [ ! -f '${gate}' ]; do sleep 0.01; done; echo done`,
        background: true,
      });
      const state = { settled: false };
      const settle = (): void => {
        state.settled = true;
      };
      void call.then(settle, settle);
      await new Promise((resolve) => setImmediate(resolve));
      expect(state.settled).toBe(true);
      const out = await call;
      expect(out).toContain("[background] started bash_");
      expect(out).toMatch(/bash_[0-9a-f]{12}/);
      const id = out.match(/bash_[0-9a-f]{12}/)?.[0] as string;
      expect(await bashOutput.execute({ bash_id: id })).toContain("[status] running");
      writeFileSync(gate, "");
      const after = await pollUntil(
        id,
        (seen) => seen.includes("done") && seen.includes("[status] exited"),
      );
      expect(after).toContain("done");
      expect(after).toContain("[status] exited 0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("BashOutput streams incremental output then reports the exit code", async () => {
    const start = await bash.execute({ command: "echo one; echo two", background: true });
    const id = start.match(/bash_[0-9a-f]{12}/)?.[0];
    expect(id).toBeDefined();
    // Ends on the output and the exit, not after a fixed 50 polls (about a
    // second), which a child slow to start ran out: it then saw only
    // "[status] running". Wait for both, as the sibling below does.
    const seen = await pollUntil(
      id as string,
      (polled) => polled.includes("two") && polled.includes("[status] exited"),
    );
    expect(seen).toContain("one");
    expect(seen).toContain("two");
    expect(seen).toContain("[status] exited 0");
    // A second poll after exit yields no new output but still the status.
    const again = await bashOutput.execute({ bash_id: id as string });
    expect(again).toContain("[no new output]");
    expect(again).toContain("[status] exited 0");
  }, 30_000);

  test("BashOutput is incremental — a poll only returns output since the last poll", async () => {
    // The second line waits for a file this test creates once it has polled
    // the first, so the order is caused, not hoped for: a fixed 50 ms sleep
    // before the first poll raced the shell's start, and a slow start left
    // the poll empty. Each wait ends on what it waits for; 10 s only stops
    // one that never comes.
    const dir = mkdtempSync(join(tmpdir(), "crewhaus-bash-gate-"));
    const gate = join(dir, "release-second");
    try {
      const start = await bash.execute({
        command: `echo first; while [ ! -f '${gate}' ]; do sleep 0.01; done; echo second`,
        background: true,
      });
      const id = start.match(/bash_[0-9a-f]{12}/)?.[0] as string;
      const before = await pollUntil(id, (seen) => seen.includes("first"));
      expect(before).toContain("first");
      expect(before).not.toContain("second");
      expect(before).toContain("[status] running");

      writeFileSync(gate, "");
      // The rest: "second" and the exit, with "first" not reported again.
      // Wait for both: Bun settles the exit apart from the stdout pump, so a
      // poll can report the exit before the last chunk has been appended.
      const after = await pollUntil(
        id,
        (seen) => seen.includes("second") && seen.includes("[status] exited"),
      );
      expect(after).toContain("second");
      expect(after).not.toContain("first");
      expect(after).toContain("[status] exited 0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("KillShell stops a long-running background process", async () => {
    const start = await bash.execute({ command: "sleep 30", background: true });
    const id = start.match(/bash_[0-9a-f]{12}/)?.[0] as string;
    const killed = await killShell.execute({ bash_id: id });
    expect(killed).toContain("SIGKILL");
    const status = await bashOutput.execute({ bash_id: id });
    expect(status).toContain("[status] killed");
    // Killing again is a no-op, not an error.
    const again = await killShell.execute({ bash_id: id });
    expect(again).toContain("already killed");
  });

  test("BashOutput / KillShell on an unknown id return a clean error, not a throw", async () => {
    const o = await bashOutput.execute({ bash_id: "bash_deadbeef0000" });
    expect(o).toContain("no background process");
    const k = await killShell.execute({ bash_id: "bash_deadbeef0000" });
    expect(k).toContain("no background process");
  });

  test("foreground path is unchanged when background is omitted", async () => {
    const out = await bash.execute({ command: "echo fg" });
    expect(out).toContain("fg");
    expect(out).toContain("[exit] 0");
  });
});
