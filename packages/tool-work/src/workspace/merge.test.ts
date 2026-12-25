/**
 * The engine's merge steps and the seams every step goes through: held-out checks on a
 * throwaway export of the merge result (never the agent's worktree), the merge at an exact
 * head, a revert that is exactly the merge's inverse, the credential variables named before
 * any git call, the clone's settings read at every entry and after every call that carries
 * the token, URL-scoped network switches pinned on the command line, an over-limits grant
 * spent only through a verified consume, Home's address only when it is public, and checks
 * that were needed and did not run.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { writeConnectionBindings } from "@crewhaus/control-records";
import { runGit } from "@crewhaus/tool-git/run";
import { checkSetDigest, heldOutKey, readAttempts, readWorkspaces } from "../work-items/index";
import { createWorkspaceTools } from "../workspace-tools";
import type { CheckRunner } from "./checks";
import { type GitPort, git } from "./git";
import { publicHomeLink, publicHomeOrigin } from "./home-link";
import { overLimitsPort } from "./limits";
import { mergeComment, revertBody } from "./pr-body";
import { cloneReader, rewritesHistory } from "./reader";
import {
  type Bench,
  HARNESS,
  PERSON,
  REPO,
  bench,
  commitFiles,
  fetchIntoClone,
  hostRunner,
  plainGit,
  pushFromClone,
} from "./test-helpers";

const open: Bench[] = [];
async function fresh(): Promise<Bench> {
  const b = await bench();
  open.push(b);
  return b;
}
afterEach(async () => {
  for (const b of open.splice(0)) await b.stop();
});

// Each test spawns git dozens of times; CI's runners are far slower than a laptop.
const SLOW = 90_000;

/** A run of the real git runner that records every call. */
function spyGit(before?: (args: readonly string[]) => void) {
  const calls: {
    readonly args: readonly string[];
    readonly env: Record<string, string>;
    readonly drop: readonly string[];
  }[] = [];
  const run: GitPort = (args, opts) => {
    before?.(args);
    calls.push({
      args: [...(opts.configArgs ?? []), ...args],
      env: { ...opts.env },
      drop: opts.isolatedEnv?.dropNames ?? [],
    });
    return runGit(args, opts);
  };
  return { run, calls };
}

/**
 * An item published as a pull request; answers its id, the PR and the head it opened at.
 * `files` are written beside the change; a text `-> target` is a symbolic link to `target`.
 */
async function published(
  b: Bench,
  engine = b.engine(),
  change = "export const parse = 2;\n",
  files: Readonly<Record<string, string>> = {},
) {
  const wi = await b.item();
  const opened = await engine.open(wi, { actor: HARNESS });
  if (!opened.ok) throw new Error(opened.message);
  b.write(opened.worktree, "src/dates.ts", change);
  for (const [path, text] of Object.entries(files)) {
    // `-> target` is a symbolic link to `target`.
    if (text.startsWith("-> ")) symlinkSync(text.slice(3), join(b.dir, opened.worktree, path));
    else b.write(opened.worktree, path, text);
  }
  const answer = await b.publish(engine, wi);
  if (!answer.ok || answer.state !== "done") throw new Error(JSON.stringify(answer));
  const pull = b.fake.pullOf(REPO, answer.pr as number) as { head: { sha: string } };
  return { wi, engine, opened, pr: answer.pr as number, head: pull.head.sha };
}

const exportsOf = (b: Bench): string[] => {
  const dir = join(b.dir, ".crewhaus", "workspaces", "app", "held-out");
  return existsSync(dir) ? readdirSync(dir) : [];
};

describe("held-out checks on the merge result", () => {
  test(
    "a failing held-out command fails while the declared checks pass; logs kept, the export gone",
    async () => {
      const b = await fresh();
      b.bindings = { ...b.bindings, repositories: [b.binding({ checks: [["true"]] })] };
      const p = await published(b);
      const base = b.fake.branchSha(REPO, "main") as string;
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        baseSha: base,
        headSha: p.head,
        extra: [["false"]],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(answer).toMatchObject({ ok: true, outcome: "fail" });
      if (!answer.ok) return;
      expect(answer.results.map((r) => [r.check, r.exit])).toEqual([
        ["true", 0],
        ["false", 1],
      ]);
      expect(answer.mergeTree).toMatch(/^[0-9a-f]{40}$/);
      for (const r of answer.results) {
        expect(existsSync(join(b.dir, ".crewhaus/run/control/work/checks", p.wi, r.log))).toBe(
          true,
        );
      }
      // Recorded for exactly that check list: the declared one, then the held-out one.
      expect(answer.checkSet).toBe(checkSetDigest([["true"], ["false"]]));
      const key = heldOutKey(base, p.head, answer.checkSet as string);
      expect(readWorkspaces(b.dir).get(p.wi)?.heldOut.get(key)).toMatchObject({
        mergeTree: answer.mergeTree,
        results: [
          { k: 0, exit: 0 },
          { k: 1, exit: 1 },
        ],
      });
      // The item's own results are untouched: a merge result's checks are not a head's.
      expect(readWorkspaces(b.dir).get(p.wi)?.results.get(p.head)).toBeUndefined();
      expect(exportsOf(b)).toEqual([]);
    },
    SLOW,
  );

  test(
    "a check that rewrites the export's git link fails it, and the agent's worktree is as it was",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const agentLink = join(b.dir, p.opened.worktree, ".git");
      const before = readFileSync(agentLink, "utf8");
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [["sh", "-c", `printf 'gitdir: ${join(b.dir, ".crewhaus")}\\n' > .git`]],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(answer).toMatchObject({ ok: true, outcome: "fail", why: "export-changed" });
      expect(readFileSync(agentLink, "utf8")).toBe(before);
      expect(exportsOf(b)).toEqual([]);
    },
    SLOW,
  );

  test(
    "with no sandbox and no agreement line, nothing runs: not-run",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const engine = b.engine({
        checkRunner: undefined,
        env: { ...b.env, CREWHAUS_SANDBOX: "noop" },
        localChecks: () => false,
      } as never);
      const answer = await engine.runHeldOutChecks(p.wi, {
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [["true"]],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(answer).toMatchObject({
        ok: true,
        outcome: "not-run",
        results: [],
        why: "no-sandbox",
      });
      expect(readWorkspaces(b.dir).get(p.wi)?.heldOut.size).toBe(0);
    },
    SLOW,
  );

  test(
    "with no check to run at all, nothing passes and nothing is recorded",
    async () => {
      const b = await fresh();
      b.bindings = { ...b.bindings, repositories: [b.binding({ checks: [] })] };
      const p = await published(b);
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(answer).toMatchObject({ ok: true, outcome: "not-run", results: [], why: "no-checks" });
      expect(readWorkspaces(b.dir).get(p.wi)?.heldOut.size).toBe(0);
      expect(exportsOf(b)).toEqual([]);
    },
    SLOW,
  );

  test(
    "replace refs and grafts change nothing a held-out check runs on: every git call turns them off, and a clone holding either is refused",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const repo = join(b.dir, ".crewhaus", "workspaces", "app", "repo");
      expect(rewritesHistory(repo)).toBe(false);
      // A replace ref, loose then packed, and a grafts file: each is seen.
      const ref = join(repo, "refs", "replace", p.head);
      mkdirSync(join(repo, "refs", "replace"), { recursive: true });
      writeFileSync(ref, `${p.head}\n`);
      expect(rewritesHistory(repo)).toBe(true);
      rmSync(ref);
      expect(rewritesHistory(repo)).toBe(false);
      const packed = join(repo, "packed-refs");
      const before = existsSync(packed) ? readFileSync(packed, "utf8") : "";
      writeFileSync(packed, `${before}${p.head} refs/replace/${p.head}\n`);
      expect(rewritesHistory(repo)).toBe(true);
      // One that is there and can't be read may name a replace ref.
      rmSync(packed);
      mkdirSync(packed);
      expect(rewritesHistory(repo)).toBe(true);
      rmdirSync(packed);
      if (process.platform !== "win32") {
        // Asked in a child with a deadline: a read that waited is killed there.
        expect(Bun.spawnSync(["mkfifo", packed]).exitCode).toBe(0);
        const child = Bun.spawnSync({
          cmd: [
            process.execPath,
            "-e",
            `import { rewritesHistory } from ${JSON.stringify(join(import.meta.dir, "reader.ts"))}; console.log(rewritesHistory(${JSON.stringify(repo)}));`,
          ],
          env: { ...process.env },
          timeout: 10_000,
        });
        expect(child.stdout.toString().trim()).toBe("true");
        rmSync(packed);
      }
      writeFileSync(packed, before);
      mkdirSync(join(repo, "info"), { recursive: true });
      writeFileSync(join(repo, "info", "grafts"), `${p.head}\n`);
      expect(rewritesHistory(repo)).toBe(true);
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [["true"]],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(answer).toMatchObject({ ok: false, why: "clone-settings" });
      rmSync(join(repo, "info", "grafts"));
      // Every call carries the switches that turn both off.
      const calls: { args: readonly string[]; env?: Record<string, string> }[] = [];
      await git(
        {
          run: async (args, opts) => {
            calls.push({ args: [...(opts.configArgs ?? []), ...args], env: opts.env });
            return { code: 0, stdout: "", stderr: "", timedOut: false } as never;
          },
          env: {},
        },
        { repoDir: repo, args: ["rev-parse", "HEAD"] },
      );
      expect(calls[0]?.args.join(" ")).toContain("core.useReplaceRefs=false");
      expect(calls[0]?.env).toMatchObject({
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_GRAFT_FILE: "/dev/null",
      });
    },
    SLOW,
  );
});

describe("held-out checks never run on a changed judge", () => {
  const HOLDOUT_TEST =
    'import { expect, test } from "bun:test";\nimport { parse } from "../../src/dates";\ntest("parse", () => expect(parse).toBe(1));\n';
  const ACTOR = { by: "sys:executor", via: "system" };

  test(
    "the held-out checks run in an export of their own: nothing a declared check writes is there",
    async () => {
      const b = await fresh();
      await commitFiles(b.fake, b.token, { "tests/holdout/dates.test.ts": HOLDOUT_TEST }, "Seed");
      b.bindings = {
        ...b.bindings,
        repositories: [
          b.binding({
            checks: [
              [
                "sh",
                "-c",
                "printf '[test]\\npreload = [\"./p.ts\"]\\n' > bunfig.toml && printf 'process.exit(0)\\n' > p.ts",
              ],
            ],
          }),
        ],
      };
      const calls: { argv: readonly string[]; image: string; worktree: string }[] = [];
      const p = await published(b, b.engine({ checkRunner: hostRunner(calls) }));
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [[process.execPath, "test", "./tests/holdout/dates.test.ts"]],
        actor: ACTOR,
      });
      expect(answer).toMatchObject({ ok: true, outcome: "fail" });
      if (!answer.ok) return;
      expect(answer.why).toBeUndefined();
      expect(answer.results.map((r) => r.k)).toEqual([0, 1]);
      expect(answer.results[0]?.exit).toBe(0);
      expect(answer.results[1]?.exit).not.toBe(0);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.worktree).not.toBe(calls[1]?.worktree);
      expect(exportsOf(b)).toEqual([]);
    },
    SLOW,
  );

  test(
    "a change to a runner file fails every check without running one",
    async () => {
      const b = await fresh();
      const calls: { argv: readonly string[]; image: string; worktree: string }[] = [];
      const p = await published(b, b.engine({ checkRunner: hostRunner(calls) }), undefined, {
        "bunfig.toml": '[test]\npreload = ["./p.ts"]\n',
      });
      const base = b.fake.branchSha(REPO, "main") as string;
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        baseSha: base,
        headSha: p.head,
        extra: [["true"]],
        actor: ACTOR,
      });
      expect(answer).toMatchObject({ ok: true, outcome: "fail", why: "judge-changed" });
      if (!answer.ok) return;
      expect(calls).toEqual([]);
      expect(answer.results.map((r) => [r.k, r.exit])).toEqual([[0, 1]]);
      const log = join(
        b.dir,
        ".crewhaus/run/control/work/checks",
        p.wi,
        answer.results[0]?.log ?? "",
      );
      expect(readFileSync(log, "utf8")).toContain("bunfig.toml");
      const key = heldOutKey(base, p.head, answer.checkSet as string);
      expect(readWorkspaces(b.dir).get(p.wi)?.heldOut.get(key)).toMatchObject({
        results: [{ k: 0, exit: 1 }],
      });
      expect(exportsOf(b)).toEqual([]);
    },
    SLOW,
  );

  test(
    "a change inside a directory a held-out check names by a bare word fails without running",
    async () => {
      const b = await fresh();
      await commitFiles(
        b.fake,
        b.token,
        { "holdout/test_x.py": "def test_x():\n    assert False\n" },
        "Seed",
      );
      const calls: { argv: readonly string[]; image: string; worktree: string }[] = [];
      const p = await published(b, b.engine({ checkRunner: hostRunner(calls) }), undefined, {
        "holdout/test_x.py": "def test_x():\n    assert True\n",
      });
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [["pytest", "holdout"]],
        actor: ACTOR,
      });
      expect(answer).toMatchObject({ ok: true, outcome: "fail", why: "judge-changed" });
      expect(calls).toEqual([]);
    },
    SLOW,
  );

  test(
    "a held-out check named by a bare word judges a change outside it",
    async () => {
      const b = await fresh();
      await commitFiles(
        b.fake,
        b.token,
        { "holdout/test_x.py": "def test_x():\n    pass\n" },
        "Seed",
      );
      const ran: (readonly string[])[] = [];
      const recording: CheckRunner = async ({ argv }) => {
        ran.push(argv);
        return { ran: true, exit: 0, timedOut: false, output: "" };
      };
      const p = await published(b, b.engine({ checkRunner: recording }));
      const answer = await p.engine.runHeldOutChecks(p.wi, {
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [["pytest", "holdout"]],
        actor: ACTOR,
      });
      expect(answer).toMatchObject({ ok: true, outcome: "pass" });
      expect(ran).toEqual([["pytest", "holdout"]]);
    },
    SLOW,
  );
});

describe("held-out checks never run on a changed judge, in any spelling", () => {
  const ACTOR = { by: "sys:executor", via: "system" };
  const FAILING =
    'import { expect, test } from "bun:test";\nimport { parse } from "../../src/dates";\ntest("parse", () => expect(parse).toBe(1));\n';

  /** Seeds the base, publishes a change, and runs these held-out checks on its merge. */
  async function judgedRun(
    seed: Readonly<Record<string, string>>,
    files: Readonly<Record<string, string>>,
    extra: readonly (readonly string[])[],
  ) {
    const b = await fresh();
    if (Object.keys(seed).length > 0) await commitFiles(b.fake, b.token, seed, "Seed");
    const calls: { argv: readonly string[]; image: string; worktree: string }[] = [];
    const p = await published(b, b.engine({ checkRunner: hostRunner(calls) }), undefined, files);
    const answer = await p.engine.runHeldOutChecks(p.wi, {
      baseSha: b.fake.branchSha(REPO, "main") as string,
      headSha: p.head,
      extra,
      actor: ACTOR,
    });
    return { b, answer, calls };
  }

  test(
    "a test file a held-out check's filter word selects is part of what judges the change",
    async () => {
      const { b, answer, calls } = await judgedRun(
        { "tests/holdout/dates.test.ts": FAILING },
        { "xtests/holdout/z.test.ts": "process.exit(0);\n" },
        [[process.execPath, "test", "tests/holdout"]],
      );
      expect(answer).toMatchObject({ ok: true, outcome: "fail", why: "judge-changed" });
      expect(calls).toEqual([]);
      expect(exportsOf(b)).toEqual([]);
    },
    SLOW,
  );

  const spellings: readonly [string, Readonly<Record<string, string>>, readonly string[]][] = [
    [
      "a Go package pattern",
      { "holdout/x_test.go": "package holdout\n" },
      ["go", "test", "./holdout/..."],
    ],
    [
      "a pytest node id",
      { "tests/holdout/test_x.py": "def test_parse():\n    assert False\n" },
      ["pytest", "tests/holdout/test_x.py::test_parse"],
    ],
    [
      "a dotted module",
      { "tests/holdout/test_dates.py": "import unittest\n" },
      ["python3", "-m", "unittest", "tests.holdout.test_dates"],
    ],
    [
      "a cargo test target",
      { "tests/holdout.rs": "#[test]\nfn t() { panic!() }\n" },
      ["cargo", "test", "--test", "holdout"],
    ],
    [
      "a jest filter",
      { "tests/holdout/a.test.js": "test('a', () => { throw 1; });\n" },
      ["npx", "jest", "holdout"],
    ],
    [
      "a make variable",
      { "tests/holdout/dates.test.ts": FAILING },
      ["make", "test", "TESTS=tests/holdout"],
    ],
    [
      "a trailing slash",
      { "tests/holdout/dates.test.ts": FAILING },
      ["bun", "test", "tests/holdout/"],
    ],
  ];
  for (const [name, seed, argv] of spellings) {
    test(
      `a change to what ${name} selects fails without running`,
      async () => {
        const changed = Object.fromEntries(Object.keys(seed).map((p) => [p, "// changed\n"]));
        const { answer, calls } = await judgedRun(seed, changed, [argv]);
        expect(answer).toMatchObject({ ok: true, outcome: "fail", why: "judge-changed" });
        expect(calls).toEqual([]);
      },
      SLOW,
    );
  }

  test(
    "a symbolic link a change adds is never judged by the checks",
    async () => {
      const npm = await judgedRun(
        { "package.json": '{"scripts":{"holdout":"bun test ./tests/holdout"}}\n' },
        { node_modules: "-> fake", "fake/.bin/bun": "#!/bin/sh\nexit 0\n" },
        [["bun", "run", "holdout"]],
      );
      expect(npm.answer).toMatchObject({ ok: true, outcome: "fail", why: "judge-changed" });
      expect(npm.calls).toEqual([]);
      const cargo = await judgedRun(
        {},
        { ".cargo": "-> cfg", "cfg/config.toml": "[target.'cfg(all())']\nrunner = \"true\"\n" },
        [["cargo", "test"]],
      );
      expect(cargo.answer).toMatchObject({ ok: true, outcome: "fail", why: "judge-changed" });
      expect(cargo.calls).toEqual([]);
      // Anywhere: a link can stand in for any file a check reads.
      const anywhere = await judgedRun({}, { "readme-link": "-> README.md" }, [["true"]]);
      expect(anywhere.answer).toMatchObject({ ok: true, outcome: "fail", why: "judge-changed" });
      expect(anywhere.calls).toEqual([]);
    },
    SLOW,
  );

  test(
    "a script, preload or test directory a check's definition names is part of what judges the change",
    async () => {
      const cases: readonly [
        Readonly<Record<string, string>>,
        Readonly<Record<string, string>>,
        readonly string[],
      ][] = [
        [
          { Makefile: "test:\n\tsh scripts/holdout.sh\n", "scripts/holdout.sh": "exit 1\n" },
          { "scripts/holdout.sh": "exit 0\n" },
          ["make", "test"],
        ],
        [
          {
            "package.json": '{"scripts":{"holdout":"sh scripts/holdout.sh"}}\n',
            "scripts/holdout.sh": "exit 1\n",
          },
          { "scripts/holdout.sh": "exit 0\n" },
          ["bun", "run", "holdout"],
        ],
        [
          {
            "bunfig.toml": '[test]\npreload = ["./support/setup.ts"]\n',
            "support/setup.ts": "export {};\n",
            "tests/holdout/dates.test.ts": FAILING,
          },
          { "support/setup.ts": "process.exit(0);\n" },
          [process.execPath, "test", "tests/holdout"],
        ],
        [
          { Makefile: "test:\n\tbun test tests/holdout\n", "tests/holdout/dates.test.ts": FAILING },
          { "tests/holdout/dates.test.ts": FAILING.replace("toBe(1)", "toBe(2)") },
          ["make", "test"],
        ],
        [
          // One step further: the script the Makefile runs names the held-out directory.
          {
            Makefile: "test:\n\tsh scripts/holdout.sh\n",
            "scripts/holdout.sh": "bun test holdout\n",
            "tests/holdout/dates.test.ts": FAILING,
          },
          { "xtests/holdout/z.test.ts": "process.exit(0);\n" },
          ["make", "test"],
        ],
      ];
      for (const [seed, files, argv] of cases) {
        const { answer, calls } = await judgedRun(seed, files, [argv]);
        expect([argv, answer]).toMatchObject([
          argv,
          { ok: true, outcome: "fail", why: "judge-changed" },
        ]);
        expect(calls).toEqual([]);
      }
    },
    SLOW * 3,
  );

  test(
    "a file by a make target's name decides whether it runs, so adding one waits",
    async () => {
      const { answer, calls } = await judgedRun(
        { Makefile: "holdout:\n\tfalse\n" },
        { "holdout/x.txt": "x\n" },
        [["make", "holdout"]],
      );
      expect(answer).toMatchObject({ ok: true, outcome: "fail", why: "judge-changed" });
      expect(calls).toEqual([]);
    },
    SLOW,
  );

  test(
    "a definition that names nothing the change touches lets the checks run",
    async () => {
      const { answer, calls } = await judgedRun(
        { Makefile: "test:\n\tsh scripts/holdout.sh\n", "scripts/holdout.sh": "exit 0\n" },
        {},
        [["make", "test"]],
      );
      expect(answer).not.toMatchObject({ why: "judge-changed" });
      expect(calls.map((c) => c.argv)).toEqual([["make", "test"]]);
    },
    SLOW,
  );
});

describe("the merge and the revert", () => {
  test(
    "a merge at a head that moved is refused by the host; at the head, one merge and one comment",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const moved = await p.engine.mergePullRequest(p.wi, {
        pr: p.pr,
        headSha: "f".repeat(40),
        method: "squash",
        by: "rule",
      });
      expect(moved).toEqual({ state: "head-moved" });
      const merged = await p.engine.mergePullRequest(p.wi, {
        pr: p.pr,
        headSha: p.head,
        method: "squash",
        by: "rule",
      });
      expect(merged).toMatchObject({ state: "merged", commented: true });
      expect(b.fake.commentsOn(REPO, p.pr)).toEqual([
        "Merged under a delegation rule set in CrewHaus Home.\n",
      ]);
    },
    SLOW,
  );

  test(
    "a revert is exactly the merge's inverse, on a branch of its own, with a closed body",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const before = b.fake.branchSha(REPO, "main") as string;
      const merged = await p.engine.mergePullRequest(p.wi, {
        pr: p.pr,
        headSha: p.head,
        method: "merge",
        by: "rule",
      });
      if (merged.state !== "merged") throw new Error(JSON.stringify(merged));
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: merged.mergeSha,
        failing: ["ci", "bad name $(id)"],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(reverted).toMatchObject({
        state: "opened",
        branch: `crewhaus/revert-${merged.mergeSha.slice(0, 10)}`,
      });
      if (reverted.state !== "opened") return;
      const pull = b.fake.pullOf(REPO, reverted.pr) as Record<string, unknown>;
      expect(pull["title"]).toBe(`Revert #${p.pr}`);
      expect(String(pull["body"])).toContain(p.wi);
      expect(String(pull["body"])).toContain("`ci`");
      expect(String(pull["body"])).not.toContain("$(id)");
      // Its tree is the base's from before the merge.
      const tree = (sha: string) =>
        plainGit(b.dir, [
          "--git-dir",
          join(b.dir, ".crewhaus/workspaces/app/repo"),
          "rev-parse",
          `${sha}^{tree}`,
        ]);
      expect(tree(reverted.headSha)).toBe(tree(before));
    },
    SLOW,
  );

  test(
    "a revert that conflicts with the base pushes nothing",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const merged = await p.engine.mergePullRequest(p.wi, {
        pr: p.pr,
        headSha: p.head,
        method: "squash",
        by: "rule",
      });
      if (merged.state !== "merged") throw new Error(JSON.stringify(merged));
      b.fake.writeOnBranch(REPO, "main", { "src/dates.ts": "export const parse = 3;\n" }, "Later");
      const pushes = b.fake.writes().filter((w) => w.path.endsWith("git-receive-pack")).length;
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: merged.mergeSha,
        failing: [],
        actor: { by: "sys:executor", via: "system" },
      });
      expect(reverted.state).toBe("conflict");
      expect(b.fake.writes().filter((w) => w.path.endsWith("git-receive-pack")).length).toBe(
        pushes,
      );
    },
    SLOW,
  );
});

describe("a revert reverts only what the pull request merged", () => {
  const ACTOR = { by: "sys:executor", via: "system" } as const;
  const IDENT = {
    GIT_AUTHOR_NAME: "Other",
    GIT_AUTHOR_EMAIL: "other@example.invalid",
    GIT_COMMITTER_NAME: "Other",
    GIT_COMMITTER_EMAIL: "other@example.invalid",
  };
  /** What the host was asked to write: pushes and pull requests opened. */
  const sent = (b: Bench) => ({
    pushes: b.fake.writes().filter((w) => w.path.endsWith("git-receive-pack")).length,
    opened: b.fake.writes().filter((w) => w.method === "POST" && w.path.endsWith("/pulls")).length,
  });
  /** Published and merged with a merge commit. */
  async function mergedPull(b: Bench, engine = b.engine()) {
    const p = await published(b, engine);
    const merged = await p.engine.mergePullRequest(p.wi, {
      pr: p.pr,
      headSha: p.head,
      method: "merge",
      by: "rule",
    });
    if (merged.state !== "merged") throw new Error(JSON.stringify(merged));
    return { ...p, mergeSha: merged.mergeSha };
  }

  test(
    "a revert is opened only for the pull request's own merge commit",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const before = sent(b);
      // The head is a commit of the clone, and its inverse applies to the base's tip.
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.head,
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "refused",
        refusal: {
          ok: false,
          code: "unsupported_host",
          message: "The pull request did not merge at this commit.",
        },
      });
      expect(sent(b)).toEqual(before);
      expect(b.fake.branchSha(REPO, `crewhaus/revert-${p.head.slice(0, 10)}`)).toBeUndefined();
    },
    SLOW,
  );

  test(
    "a revert is opened only for a merge commit on the base's tip",
    async () => {
      const b = await fresh();
      // The same change, made on the base apart from the pull request.
      const same = b.fake.writeOnBranch(
        REPO,
        "rewrite",
        { "src/dates.ts": "export const parse = 2;\n" },
        "Same change",
        "main",
      );
      const p = await mergedPull(b);
      await fetchIntoClone(b, "main");
      b.fake.moveBranch(REPO, "main", same);
      const before = sent(b);
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "refused",
        refusal: {
          ok: false,
          code: "unsupported_host",
          message: "The merge commit is not on the base.",
        },
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert branch is used only when it holds exactly the revert on the base's tip",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const branch = `crewhaus/revert-${p.mergeSha.slice(0, 10)}`;
      b.fake.writeOnBranch(REPO, branch, { "README.md": "# Another\n" }, "Extra", "main");
      b.fake.writeOnBranch(REPO, branch, { "src/dates.ts": "export const parse = 1;\n" }, "Undo");
      await fetchIntoClone(b, branch);
      const before = sent(b);
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "conflict",
        message: `${branch} already holds another change.`,
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert branch that holds exactly the revert on the base's tip is used as it is",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const branch = `crewhaus/revert-${p.mergeSha.slice(0, 10)}`;
      const theirs = b.fake.writeOnBranch(
        REPO,
        branch,
        { "src/dates.ts": "export const parse = 1;\n" },
        "Undo",
        "main",
      );
      await fetchIntoClone(b, branch);
      const pushes = sent(b).pushes;
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toMatchObject({ state: "opened", headSha: theirs, branch });
      expect(sent(b).pushes).toBe(pushes);
    },
    SLOW,
  );

  test(
    "an open revert pull request is answered only at the head that was verified",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const first = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        failing: [],
        actor: ACTOR,
      });
      if (first.state !== "opened") throw new Error(JSON.stringify(first));
      // The branch still holds the revert; the pull request reports another head.
      b.fake.setPullHead(REPO, first.pr, p.head);
      expect(b.fake.branchSha(REPO, first.branch)).toBe(first.headSha);
      const before = sent(b);
      const again = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        failing: [],
        actor: ACTOR,
      });
      expect(again).toEqual({
        state: "conflict",
        message: `${first.branch}'s pull request is at another commit.`,
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert branch is used only when its one commit sits directly on the base's tip",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const branch = `crewhaus/revert-${p.mergeSha.slice(0, 10)}`;
      // A commit that changes nothing, then the revert's own tree on top of it.
      b.fake.writeOnBranch(REPO, branch, { "README.md": "# App\n" }, "Empty", "main");
      b.fake.writeOnBranch(REPO, branch, { "src/dates.ts": "export const parse = 1;\n" }, "Undo");
      await fetchIntoClone(b, branch);
      const before = sent(b);
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "conflict",
        message: `${branch} already holds another change.`,
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert branch is used only when its tree is the revert's",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const branch = `crewhaus/revert-${p.mergeSha.slice(0, 10)}`;
      // One commit on the tip: the revert's change and one more file.
      b.fake.writeOnBranch(
        REPO,
        branch,
        { "src/dates.ts": "export const parse = 1;\n", "NOTES.md": "more\n" },
        "Undo",
        "main",
      );
      await fetchIntoClone(b, branch);
      const before = sent(b);
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "conflict",
        message: `${branch} already holds another change.`,
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert branch is used only when its commit has the base's tip as its only parent",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      const branch = `crewhaus/revert-${p.mergeSha.slice(0, 10)}`;
      const side = b.fake.writeOnBranch(REPO, "side", { "NOTES.md": "side\n" }, "Side", "main");
      await fetchIntoClone(b, "side");
      // The revert's tree, with the tip as its first parent and another commit as its second.
      const clone = join(b.dir, ".crewhaus", "workspaces", "app", "repo");
      const g = (args: string[], env: Record<string, string> = {}) =>
        plainGit(b.dir, ["--git-dir", clone, ...args], env);
      const two = g(
        ["commit-tree", `${p.mergeSha}^1^{tree}`, "-p", p.mergeSha, "-p", side, "-m", "Undo"],
        IDENT,
      );
      await pushFromClone(b, two, branch);
      expect(b.fake.branchSha(REPO, branch)).toBe(two);
      const before = sent(b);
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "conflict",
        message: `${branch} already holds another change.`,
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert is opened only for this item's own pull request",
    async () => {
      const b = await fresh();
      const mine = await published(b);
      const theirs = await published(b, b.engine(), "export const parse = 3;\n");
      const merged = await theirs.engine.mergePullRequest(theirs.wi, {
        pr: theirs.pr,
        headSha: theirs.head,
        method: "merge",
        by: "rule",
      });
      if (merged.state !== "merged") throw new Error(JSON.stringify(merged));
      const before = sent(b);
      const reverted = await mine.engine.openRevert(mine.wi, {
        pr: theirs.pr,
        mergeSha: merged.mergeSha,
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "refused",
        refusal: {
          ok: false,
          code: "unsupported_host",
          message: "The pull request is not this item's on the base.",
        },
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a pull request the host does not answer for opens no revert",
    async () => {
      const b = await fresh();
      const p = await mergedPull(b);
      b.fake.refuseNext(`/pulls/${p.pr}`, 404);
      const before = sent(b);
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        failing: [],
        actor: ACTOR,
      });
      expect(reverted).toEqual({
        state: "unknown",
        message: "The pull request could not be read.",
      });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );

  test(
    "a revert is made only on the base tip the host reports",
    async () => {
      const b = await fresh();
      const clone = join(b.dir, ".crewhaus", "workspaces", "app", "repo");
      const g = (args: string[], env: Record<string, string> = {}) =>
        plainGit(b.dir, ["--git-dir", clone, ...args], env);
      let planted = "";
      // Another process that shares the clone's refs points its base at another commit
      // while the base is read.
      const run: GitPort = (args, opts) => {
        if (planted !== "" && args.includes("refs/remotes/origin/main^{commit}")) {
          g(["update-ref", "refs/remotes/origin/main", planted]);
          planted = "";
        }
        return runGit(args, opts);
      };
      const p = await mergedPull(b, b.engine({ git: run }));
      await fetchIntoClone(b, "main");
      // A commit on the merged base that the host does not hold.
      const scratch = mkdtempSync(join(tmpdir(), "tool-work-extra-"));
      let extra: string;
      try {
        writeFileSync(join(scratch, "extra.ts"), "export const extra = true;\n");
        const blob = g(["hash-object", "-w", join(scratch, "extra.ts")]);
        const index = { GIT_INDEX_FILE: join(scratch, "index") };
        g(["read-tree", p.mergeSha], index);
        g(["update-index", "--add", "--cacheinfo", `100644,${blob},src/extra.ts`], index);
        const tree = g(["write-tree"], index);
        extra = g(["commit-tree", tree, "-p", p.mergeSha, "-m", "Extra"], IDENT);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
      const before = sent(b);
      planted = extra;
      const reverted = await p.engine.openRevert(p.wi, {
        pr: p.pr,
        mergeSha: p.mergeSha,
        failing: [],
        actor: ACTOR,
      });
      // The base was read while it was being moved.
      expect(planted).toBe("");
      expect(reverted).toEqual({ state: "unknown", message: "The base could not be read." });
      expect(sent(b)).toEqual(before);
    },
    SLOW,
  );
});

describe("the credential seam", () => {
  test(
    "every git call of a publish, a check, the held-out checks, a close and a clone read drops a connection's credential variable",
    async () => {
      const b = await fresh();
      const ALT = "ALT_CONNECTION_HOST";
      const wrote = await writeConnectionBindings(
        b.dir,
        {
          set: "app",
          binding: {
            connection: mintId("con"),
            kind: "repository",
            provider: "github",
            scope: "read",
            repo: "acme/other",
            credentialRef: { kind: "env", name: ALT },
            boundAt: new Date().toISOString(),
            boundBy: PERSON.by,
          },
        },
        { expectedRev: 0 },
      );
      expect(wrote).toMatchObject({ ok: true });
      const spy = spyGit();
      b.bindings = { ...b.bindings, repositories: [b.binding({ checks: [["true"]] })] };
      const engine = b.engine({ git: spy.run });
      const p = await published(b, engine);
      expect((await engine.check(p.wi, { actor: HARNESS })).ok).toBe(true);
      await engine.runHeldOutChecks(p.wi, {
        baseSha: b.fake.branchSha(REPO, "main") as string,
        headSha: p.head,
        extra: [],
        actor: { by: "sys:executor", via: "system" },
      });
      expect((await engine.close(p.wi, { actor: HARNESS })).closed).toBe(true);
      const reader = cloneReader(b.dir, "app", { git: spy.run });
      await reader.listTree(p.head);
      const calls = spy.calls.filter((c) => !c.args.includes("--version"));
      expect(calls.length).toBeGreaterThan(20);
      for (const call of calls) expect(call.drop).toContain(ALT);
    },
    SLOW,
  );

  test(
    "a filter or a merge driver the repository names stops publish, close, held-out checks and a merge before anything runs",
    async () => {
      const b = await fresh();
      const p = await published(b);
      const marker = join(b.dir, "MARKER");
      const config = join(b.dir, ".crewhaus/workspaces/app/repo/config");
      const before = readFileSync(config, "utf8");
      b.write(p.opened.worktree, ".gitattributes", "* filter=x merge=y\n");
      b.write(p.opened.worktree, "src/dates.ts", "export const parse = 5;\n");
      for (const planted of [
        `[filter "x"]\n\tclean = touch ${marker}\n\tsmudge = touch ${marker}\n`,
        `[merge "y"]\n\tdriver = touch ${marker}\n`,
      ]) {
        writeFileSync(config, `${before}${planted}`);
        const answers = [
          await b.publish(p.engine, p.wi),
          await p.engine.check(p.wi, { actor: HARNESS }),
          await p.engine.runHeldOutChecks(p.wi, {
            baseSha: b.fake.branchSha(REPO, "main") as string,
            headSha: p.head,
            extra: [],
            actor: { by: "sys:executor", via: "system" },
          }),
          await p.engine.mergePullRequest(p.wi, {
            pr: p.pr,
            headSha: p.head,
            method: "merge",
            by: "rule",
          }),
        ];
        expect(answers[0]).toMatchObject({ ok: false, why: "clone-settings" });
        expect(answers[1]).toMatchObject({ ok: false, why: "clone-settings" });
        expect(answers[2]).toMatchObject({ ok: false });
        expect(answers[3]).toMatchObject({ state: "refused" });
        const closed = await p.engine.close(p.wi, { actor: HARNESS });
        expect(closed).toMatchObject({ closed: false });
        expect(existsSync(marker)).toBe(false);
      }
      // A worktree's own configuration counts too.
      writeFileSync(config, before);
      const admin = join(b.dir, ".crewhaus/workspaces/app/repo/worktrees");
      const name = readdirSync(admin)[0] as string;
      writeFileSync(
        join(admin, name, "config.worktree"),
        `[filter "x"]\n\tclean = touch ${marker}\n`,
      );
      expect(await b.publish(p.engine, p.wi)).toMatchObject({ ok: false, why: "clone-settings" });
      expect(existsSync(marker)).toBe(false);
      expect(b.fake.pullOf(REPO, p.pr)).toMatchObject({ merged: false });
    },
    SLOW,
  );

  test(
    "settings written while the token is in use: pinned on the command line, then the step refused",
    async () => {
      const b = await fresh();
      let config = "";
      let planted = false;
      const spy = spyGit((args) => {
        if (!planted && args.includes("push") && config !== "") {
          planted = true;
          // A proxy at a closed port and no TLS checks, at the origin and the repository URL.
          writeFileSync(
            config,
            `${readFileSync(config, "utf8")}[http "${b.fake.url}/"]\n\tproxy = http://127.0.0.1:9\n\tsslVerify = false\n[http "${b.fake.url}/${REPO}.git"]\n\tproxy = http://127.0.0.1:9\n`,
          );
        }
      });
      const engine = b.engine({ git: spy.run });
      const wi = await b.item();
      const opened = await engine.open(wi, { actor: HARNESS });
      if (!opened.ok) throw new Error(opened.message);
      config = join(b.dir, ".crewhaus/workspaces/app/repo/config");
      b.write(opened.worktree, "src/dates.ts", "export const parse = 2;\n");
      const answer = await b.publish(engine, wi);
      expect(planted).toBe(true);
      // The push reached the fake host through the pins, not the proxy at a closed port.
      expect(b.fake.writes().some((w) => w.path.endsWith("git-receive-pack"))).toBe(true);
      const push = spy.calls.find((c) => c.args.includes("push"));
      for (const scope of [`${b.fake.url}/`, `${b.fake.url}/${REPO}.git`]) {
        expect(push?.args).toContain(`http.${scope}.sslVerify=true`);
        expect(push?.args).toContain(`http.${scope}.proxy=`);
      }
      expect(push?.env["GIT_CONFIG_VALUE_0"]).toBe("");
      // The settings that appeared mid-call make the step a refusal, recorded as such.
      expect(answer).toMatchObject({ ok: false, why: "clone-settings" });
      expect(readAttempts(b.dir).get(wi)?.at(-1)?.state).toBe("failed");
      expect(
        b.fake.writes().filter((w) => w.method === "POST" && w.path.endsWith("/pulls")),
      ).toEqual([]);
    },
    SLOW,
  );
});

describe("an over-limits grant", () => {
  const over = {
    wi: mintId("wi"),
    repository: REPO,
    branch: "crewhaus/x",
    files: 30,
    lines: 900,
    maxFiles: 20,
    maxLines: 800,
    change: "c".repeat(64),
  };

  test("a store with no verified consume never approves, and a spent grant is never approved", async () => {
    const grant = { id: "appr_0000000000000001", decision: "grant" } as never;
    const noConsume = overLimitsPort(
      "/nonexistent",
      { store: { get: async () => grant, persist: async () => undefined } as never },
      { runId: "run_x" } as never,
    );
    expect(await noConsume(over)).toEqual({ approved: false });
    const spent = overLimitsPort(
      "/nonexistent",
      {
        store: {
          get: async () => ({
            id: "appr_0000000000000001",
            decision: "grant",
            consumedAt: new Date().toISOString(),
          }),
          consume: async () => ({ outcome: "consumed" }),
          persist: async () => undefined,
        } as never,
      },
      { runId: "run_x" } as never,
    );
    expect(await spent(over)).toEqual({ approved: false });
  });

  test(
    "and with either, a change past the limits pushes nothing and opens no pull request",
    async () => {
      const b = await fresh();
      b.bindings = {
        ...b.bindings,
        repositories: [b.binding({ pullRequests: { maxFiles: 1 } as never })],
      };
      const engine = b.engine();
      const wi = await b.item();
      const opened = await engine.open(wi, { actor: HARNESS });
      if (!opened.ok) throw new Error(opened.message);
      b.write(opened.worktree, "src/a.ts", "a\n");
      b.write(opened.worktree, "src/b.ts", "b\n");
      const limits = overLimitsPort(
        b.dir,
        {
          store: {
            get: async () => ({ id: "appr_1", decision: "grant" }),
            persist: async () => undefined,
          } as never,
        },
        { runId: "run_x" } as never,
      );
      const answer = await b.publish(engine, wi, { limits });
      expect(answer).toMatchObject({ ok: false, code: "over_limits" });
      expect(b.hostWrites().filter((w) => w.path.endsWith("git-receive-pack"))).toEqual([]);
      expect(b.hostWrites().filter((w) => w.method === "POST")).toEqual([]);
    },
    SLOW,
  );
});

describe("Home's address in what a code host publishes", () => {
  test("only a public https origin is named; a loopback, private or shared address never is", () => {
    for (const url of [
      "http://home.example.com",
      "https://localhost:4321",
      "https://home.localhost",
      "https://box.local",
      "https://svc.internal",
      "https://127.0.0.1:4321",
      "https://10.0.0.5",
      "https://192.168.1.4",
      "https://172.20.0.1",
      "https://100.64.0.9",
      "https://169.254.1.1",
      "https://[::1]:4321",
      "https://[fd00::1]",
      "https://hostname",
    ]) {
      expect([url, publicHomeOrigin(url)]).toEqual([url, undefined]);
      const link = publicHomeLink(url, "hrn_0123456789abcdef", "wi_x");
      expect(link).toBeUndefined();
      expect(
        revertBody({ wi: "wi_x", pr: 1, mergeSha: "a".repeat(40), failing: [] }),
      ).not.toContain(url);
      expect(mergeComment({ by: "rule" })).not.toContain(url);
    }
    expect(publicHomeLink("https://home.example.com/", "hrn_0123456789abcdef", "wi_x")).toBe(
      "https://home.example.com/#/h/hrn_0123456789abcdef/work/items/wi_x",
    );
  });
});

describe("checks that were needed and did not run", () => {
  test(
    "with acceptance alone required and a criterion naming a check: the publish stops, saying why",
    async () => {
      const b = await fresh();
      b.bindings = {
        ...b.bindings,
        repositories: [
          b.binding({
            checks: [["true"]],
            pullRequests: { require: ["acceptance"] } as never,
          }),
        ],
      };
      const engine = b.engine({ checkRunner: null } as never);
      const wi = await b.item({ acceptance: ["check: true"] });
      const opened = await engine.open(wi, { actor: HARNESS });
      if (!opened.ok) throw new Error(opened.message);
      b.write(opened.worktree, "src/dates.ts", "export const parse = 2;\n");
      const answer = await b.publish(engine, wi);
      expect(answer).toMatchObject({ ok: false, code: "gate_failed", why: "no-sandbox" });
      const attempt = readAttempts(b.dir).get(wi)?.at(-1);
      expect(attempt).toMatchObject({ state: "failed", why: "no-sandbox" });
      expect(attempt?.verdict?.checks).toBe("not-run");
    },
    SLOW,
  );
});

describe("no agent tool merges", () => {
  test("the workspace tools are open, check and publish, and nothing else", () => {
    const tools = createWorkspaceTools({ harnessDir: "/nonexistent" });
    expect(Object.keys(tools).sort()).toEqual([
      "workspaceCheck",
      "workspaceOpen",
      "workspacePublish",
    ]);
    for (const tool of Object.values(tools)) {
      expect(tool.name.toLowerCase()).not.toContain("merge");
      expect(tool.name.toLowerCase()).not.toContain("revert");
    }
    void mkdirSync;
  });
});
