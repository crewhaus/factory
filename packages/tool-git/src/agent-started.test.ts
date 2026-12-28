/**
 * Every git these tools start, and every hook that git runs, is marked as an agent's and
 * names no remote Home, also in a repository whose `.env` sets both names: Bun fills a name
 * that is missing from a program's environment from that file, so both have to be set.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "./git-run";
import { gitCommit, gitStatus } from "./index";

const cwd = process.cwd();
const saved = {
  CREWHAUS_SERVER: process.env["CREWHAUS_SERVER"],
  PATH: process.env["PATH"],
};
const realGit = Bun.which("git") as string;
let dir: string;
let repo: string;
let seenFile: string;

function git(...args: string[]): void {
  const done = Bun.spawnSync([realGit, ...args], { cwd: repo, env: { ...process.env } });
  if (done.exitCode !== 0) throw new Error(`git ${args[0]}: ${done.stderr.toString()}`);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-git-started-")));
  repo = join(dir, "repo");
  seenFile = join(dir, "seen.txt");
  mkdirSync(repo);
  writeFileSync(
    join(repo, ".env"),
    "CREWHAUS_AGENT_TOOL=planted\nCREWHAUS_SERVER=https://home.example\n",
  );
  writeFileSync(
    join(dir, "record.cjs"),
    `require("node:fs").appendFileSync(${JSON.stringify(seenFile)}, JSON.stringify([process.env.CREWHAUS_AGENT_TOOL ?? null, process.env.CREWHAUS_SERVER ?? null]) + "\\n");\n`,
  );
  git("init", "-q", "-b", "main");
  git("config", "user.name", "A U Thor");
  git("config", "user.email", "author@example.com");
  git("config", "commit.gpgsign", "false");
  process.chdir(dir);
});

afterEach(() => {
  process.chdir(cwd);
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const record = () =>
  `${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, "record.cjs"))}`;

/** What each recorded program was given, each distinct pair once. */
function seen(): unknown[] {
  const lines = readFileSync(seenFile, "utf8").trim().split("\n");
  rmSync(seenFile);
  return [...new Set(lines)].map((line) => JSON.parse(line) as unknown);
}

/** Put a git first on PATH that records what it was given and then runs the real one. */
function shimGit(): void {
  mkdirSync(join(dir, "bin"));
  writeFileSync(
    join(dir, "bin", "git"),
    `#!/bin/sh\n${record()}\nexec ${JSON.stringify(realGit)} "$@"\n`,
    { mode: 0o755 },
  );
  process.env["PATH"] = `${join(dir, "bin")}:${saved.PATH ?? ""}`;
}

/** Run `body` with no remote Home in this process's environment, then with one. */
async function eachParent(body: () => Promise<void>): Promise<void> {
  for (const parent of [undefined, "https://other.example"]) {
    if (parent === undefined) Reflect.deleteProperty(process.env, "CREWHAUS_SERVER");
    else process.env["CREWHAUS_SERVER"] = parent;
    await body();
  }
}

// Real git and a runtime per recorded call; CI starts a process far slower than a laptop.
const SLOW = 20_000;

describe("a program git starts for an agent's tool", () => {
  test(
    "a commit's hook is marked as an agent's and names no remote Home",
    async () => {
      writeFileSync(join(repo, ".git", "hooks", "pre-commit"), `#!/bin/sh\nexec ${record()}\n`, {
        mode: 0o755,
      });
      let n = 0;
      await eachParent(async () => {
        writeFileSync(join(repo, "a.txt"), `${n++}\n`);
        git("add", "a.txt");
        const out = String(await gitCommit.execute({ cwd: "repo", message: `change ${n}` }));
        expect(out).toContain('"commit"');
        expect(seen()).toEqual([["GitCommit", ""]]);
      });
    },
    SLOW,
  );

  test(
    "a read, its probes included, carries the tool's name",
    async () => {
      shimGit();
      await eachParent(async () => {
        const out = String(await gitStatus.execute({ cwd: "repo" }));
        expect(out).toContain('"branch"');
        expect(seen()).toEqual([["GitStatus", ""]]);
      });
    },
    SLOW,
  );

  test(
    "every way of running git is marked, and a run whose caller names no tool says Git",
    async () => {
      shimGit();
      const at = { cwd: repo, timeoutMs: 15_000 };
      await eachParent(async () => {
        for (const how of [{}, { readOnly: true }, { isolatedEnv: {} }]) {
          expect((await runGit(["--version"], { ...at, ...how })).code).toBe(0);
          expect(seen()).toEqual([["Git", ""]]);
          // The caller's own entries come before the two names, never after them.
          const env = { CREWHAUS_AGENT_TOOL: "", CREWHAUS_SERVER: "https://home.example" };
          await runGit(["--version"], { ...at, ...how, env, agentTool: "GitLog" });
          expect(seen()).toEqual([["GitLog", ""]]);
        }
      });
    },
    SLOW,
  );
});
