/**
 * `RunOptions.signal`: a run whose signal has already aborted starts no git at all, for a
 * read, a write and an isolated run alike, and says so in a failed answer.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunOptions, STOPPED_EXIT, failure, runGit } from "./git-run";

const root = realpathSync(mkdtempSync(join(tmpdir(), "tool-git-stopped-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Run git with every process start counted. */
async function counted(args: readonly string[], opts: Partial<RunOptions> & { cwd: string }) {
  const spawn = spyOn(Bun, "spawn");
  try {
    const run = await runGit(args, { timeoutMs: 15_000, ...opts });
    return { run, starts: spawn.mock.calls.length };
  } finally {
    spawn.mockRestore();
  }
}

describe("a run whose signal has already aborted", () => {
  const KINDS: readonly (readonly [string, Partial<RunOptions>])[] = [
    ["a write", {}],
    ["a read", { readOnly: true }],
    ["an isolated run", { isolatedEnv: {} }],
    ["a run with stdin", { stdin: "text" }],
  ];
  for (const [name, opts] of KINDS) {
    test(`${name} starts nothing and answers a stopped run`, async () => {
      const { run, starts } = await counted(["--version"], {
        cwd: root,
        signal: AbortSignal.abort(),
        ...opts,
      });
      expect(starts).toBe(0);
      expect(run).toMatchObject({
        code: STOPPED_EXIT,
        stdout: "",
        timedOut: false,
        truncated: false,
        args: ["--version"],
      });
      expect(failure("GitLog", run)).toContain("stopped before it began");
      // The count sees a run that does start.
      const live = await counted(["--version"], {
        cwd: root,
        signal: new AbortController().signal,
        ...opts,
      });
      expect(live.starts).toBe(1);
      expect(live.run.code).toBe(0);
    });
  }

  test("a write leaves nothing behind", async () => {
    const dir = join(root, "repo");
    mkdirSync(dir);
    const init = (signal: AbortSignal) => counted(["init", "--quiet", "."], { cwd: dir, signal });
    expect((await init(AbortSignal.abort())).starts).toBe(0);
    expect(existsSync(join(dir, ".git"))).toBe(false);
    expect((await init(new AbortController().signal)).run.code).toBe(0);
    expect(existsSync(join(dir, ".git"))).toBe(true);
  });
});
