/**
 * A terminal at an env file's or a spec's name never becomes Home's controlling terminal:
 * each reader opens it, reads nothing from it, and Home outlives it. Each case runs in a
 * child process that leads a session of its own (`__test__/terminal-reads.ts`).
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const PROBE = join(import.meta.dir, "__test__", "terminal-reads.ts");

describe.skipIf(process.platform === "win32")("a link to a terminal in a harness", () => {
  for (const reader of ["env", "env-writer", "preflight", "commit", "head", "tail", "inventory"]) {
    test(`${reader}: the process keeps no terminal, and outlives that one`, async () => {
      const child = Bun.spawn([process.execPath, PROBE, reader], {
        detached: true,
        env: { ...process.env },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
        killSignal: "SIGKILL",
      });
      const [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ signal: child.signalCode, exit: child.exitCode, err }).toEqual({
        signal: null,
        exit: 0,
        err: "",
      });
      expect(JSON.parse(out)).toEqual({ ready: true, after: false });
    }, 30_000); // a child process, bounded by its own deadline
  }
});
