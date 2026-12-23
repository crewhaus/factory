/**
 * The lock behind every receipted write, against the real file system, with real
 * contention: eight callers in two processes take and release one lock 300 times each.
 * Here because this package's tests run on Windows, where creating the lock can be refused
 * while the last holder's file is still being deleted, and so can deleting it. A lock that a
 * release left behind is a failure too, not a wait until it is old enough to be stolen.
 */
import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeTempDirs, tempDir } from "./test-helpers";

afterAll(removeTempDirs);

const PROCESSES = 2;
const CALLERS = 4;
const TURNS = 300;

// The declared deadline: 2,400 turns, each a create and a delete while seven callers ask,
// take a few seconds on a laptop, and a Windows runner is many times slower at both.
test("eight callers in two processes take one lock 300 times each, and none of them fails", async () => {
  const dir = tempDir();
  const lockPath = join(dir, "lock");
  const tally = join(dir, "tally");
  writeFileSync(tally, Buffer.alloc(8));
  const children = Array.from({ length: PROCESSES }, () =>
    Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "__test__", "lock-turns.ts"),
        lockPath,
        tally,
        String(CALLERS),
        String(TURNS),
      ],
      { env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    ),
  );
  try {
    const outputs = children.map((child) => {
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let text = "";
      /** Everything written so far, once it holds `wanted` or the process is done. */
      return async (wanted?: string): Promise<string> => {
        while (wanted === undefined || !text.includes(wanted)) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
        return text;
      };
    });
    for (const read of outputs) expect(await read("ready\n")).toContain("ready\n");
    for (const child of children) child.stdin.end();
    const reports = await Promise.all(
      outputs.map(
        async (read) =>
          JSON.parse((await read()).replace("ready\n", "")) as {
            done: number;
            handovers: number;
            failures: string[];
          },
      ),
    );
    expect(reports.flatMap((r) => r.failures)).toEqual([]);
    expect(reports.map((r) => r.done)).toEqual([CALLERS * TURNS, CALLERS * TURNS]);
    // No turn was lost to a second holder, and the two processes did take turns.
    expect(readFileSync(tally).readUInt32LE(0)).toBe(PROCESSES * CALLERS * TURNS);
    expect(reports.reduce((n, r) => n + r.handovers, 0)).toBeGreaterThan(PROCESSES);
    expect(existsSync(lockPath)).toBe(false);
  } finally {
    for (const child of children) child.kill();
    await Promise.all(children.map((child) => child.exited));
  }
}, 120_000);
