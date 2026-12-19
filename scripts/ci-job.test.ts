/**
 * The `ci` check: the one the ruleset requires for the types, the lint, everything
 * `bun run test` runs and the tarballs. Its parts run side by side, so a package no part
 * tests, a part the check does not wait for, or a step that may fail quietly would leave
 * `ci` green over less than it stands for. So the parts are held to what `bun run test`
 * runs and that to the packages there are, the commands are held word for word, and the
 * scripts that decide are executed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = dirname(import.meta.dir);

/** The keys that can excuse, skip or rewrite a step, whole or in part. */
type Excuses = { if?: string; "continue-on-error"?: boolean; shell?: string; defaults?: unknown };
type Step = Excuses & {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
};
type Job = Excuses & {
  name?: string;
  needs?: string | string[];
  strategy?: {
    "fail-fast"?: boolean;
    matrix?: { include?: { part?: string; run?: string }[] };
  };
  steps: Step[];
};

const workflow = Bun.YAML.parse(
  readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8"),
) as { defaults?: unknown; jobs: Record<string, Job> };

function job(id: string): Job {
  const found = workflow.jobs[id];
  if (found === undefined) throw new Error(`ci.yml has no job ${id}`);
  return found;
}

type Manifest = { name: string; workspaces?: string[]; scripts?: Record<string, string> };
const manifest = (...path: string[]): Manifest =>
  JSON.parse(readFileSync(join(ROOT, ...path, "package.json"), "utf8")) as Manifest;
const needsOf = (id: string): string[] =>
  job(id).needs === undefined ? [] : ([job(id).needs].flat() as string[]);

/** The selectors of a `bun --filter 'x' … test` command, or nothing if it is another command. */
function filters(command: string): string[] | undefined {
  if (!/^bun(?: --filter '[^']+')+ test$/.test(command)) return undefined;
  return [...command.matchAll(/--filter '([^']+)'/g)].map((m) => m[1] as string);
}

/** The part of the command line's files a command runs, or nothing if it is another command. */
function shard(command: string): { index: number; of: number } | undefined {
  const m = /^bun run --cwd apps\/cli test --shard=(\d+)\/(\d+)$/.exec(command);
  return m === null ? undefined : { index: Number(m[1]), of: Number(m[2]) };
}

/** What keeps the parts from being exactly the packages `bun run test` selects. */
function partProblems(rootTest: string, cliName: string, parts: readonly string[]): string[] {
  const problems: string[] = [];
  const wanted = filters(rootTest.replace(/ && bun test scripts$/, "")) ?? [];
  if (wanted.length === 0) problems.push(`\`${rootTest}\` is not a command this guard can read`);
  const have: string[] = [];
  const shards: { index: number; of: number }[] = [];
  for (const run of parts) {
    const selected = filters(run);
    const part = shard(run);
    if (selected !== undefined) have.push(...selected);
    else if (part !== undefined) shards.push(part);
    else problems.push(`\`${run}\` is neither a set of packages nor a part of the command line`);
  }
  const indexes = shards.map((s) => s.index).sort((a, b) => a - b);
  const whole =
    shards.length > 0 &&
    shards.every((s) => s.of === shards.length) &&
    indexes.every((index, i) => index === i + 1);
  if (whole) have.push(cliName);
  else problems.push(`the parts of ${cliName} are not 1 to n of n`);
  for (const name of wanted) {
    if (!have.includes(name)) problems.push(`no part tests ${name}`);
  }
  for (const name of new Set(have)) {
    if (!wanted.includes(name)) problems.push(`\`bun run test\` does not select ${name}`);
    if (have.filter((n) => n === name).length > 1) problems.push(`two parts test ${name}`);
  }
  return problems;
}

describe("the parts together are what `bun run test` runs", () => {
  const rootTest = manifest().scripts?.["test"] ?? "";
  const cli = manifest("apps", "cli");
  const parts = (job("tests").strategy?.matrix?.include ?? []).map((p) => p.run ?? "");

  test("every package once, and the command line's files in n parts of n", () => {
    expect(rootTest).toEndWith(" && bun test scripts");
    expect(cli.name).toBe("crewhaus");
    expect(parts.length).toBeGreaterThan(1);
    expect(partProblems(rootTest, cli.name, parts)).toEqual([]);
  });

  test("the command line's tests are one `bun test`, which is what --shard divides", () => {
    expect(cli.scripts?.["test"]).toBe("bun test src");
  });

  test("every package that has tests has a `test` script, and the root script's selectors find them all", () => {
    expect(manifest().workspaces).toEqual(["packages/*", "apps/*"]);
    const packages = (manifest().workspaces ?? [])
      .flatMap((glob) => [...new Bun.Glob(`${glob}/package.json`).scanSync({ cwd: ROOT })])
      .map((path) => ({ at: dirname(path), ...manifest(dirname(path)) }));
    const tested = packages.filter((m) => m.scripts?.["test"] !== undefined).map((m) => m.name);
    const unrun = packages.filter(
      (m) =>
        !tested.includes(m.name) &&
        !new Bun.Glob("src/**/*.test.{ts,tsx}").scanSync({ cwd: join(ROOT, m.at) }).next().done,
    );
    expect(unrun.map((m) => m.at)).toEqual([]);
    const selectors = (filters(rootTest.replace(/ && bun test scripts$/, "")) ?? []).map(
      (selector) => ({ selector, glob: new Bun.Glob(selector) }),
    );
    expect(tested.length).toBeGreaterThan(100);
    // `bun --filter` says nothing about a selector that finds no package beside one that does.
    expect(tested.filter((name) => !selectors.some((s) => s.glob.match(name)))).toEqual([]);
    expect(selectors.filter((s) => !tested.some((name) => s.glob.match(name)))).toEqual([]);
  });

  test("the repository's own tests run once, in `checks`", () => {
    const runs = Object.entries(workflow.jobs).flatMap(([id, j]) =>
      j.steps.filter((s) => s.run?.includes("bun test scripts")).map((s) => [id, s.run]),
    );
    expect(runs).toEqual([["checks", "bun test scripts"]]);
  });

  test("each part's command is the one its test step runs, and a failed part stops no other", () => {
    const step = job("tests").steps.find((s) => s.name === "Test");
    expect(step?.run).toContain("set -o pipefail\n");
    expect(step?.run).toContain('if ${{ matrix.run }} 2>&1 | tee "$log"; then\n');
    expect(step?.run).toEndWith("exit 1\n");
    expect(job("tests").strategy?.["fail-fast"]).toBe(false);
  });

  describe("planted", () => {
    const root = "bun --filter '@x/*' --filter 'cli' --filter 'e2e' test && bun test scripts";
    const one = "bun run --cwd apps/cli test --shard=1/2";
    const two = "bun run --cwd apps/cli test --shard=2/2";

    test("a complete set has nothing to say", () => {
      const packages = "bun --filter '@x/*' --filter 'e2e' test";
      expect(partProblems(root, "cli", [packages, one, two])).toEqual([]);
      expect(partProblems(root, "cli", [two, packages, one])).toEqual([]);
    });

    test("a selector no part has, and one two parts have, are named", () => {
      expect(partProblems(root, "cli", ["bun --filter '@x/*' test", one, two])).toEqual([
        "no part tests e2e",
      ]);
      const twice = ["bun --filter '@x/*' --filter 'e2e' test", "bun --filter 'e2e' test"];
      expect(partProblems(root, "cli", [...twice, one, two])).toEqual(["two parts test e2e"]);
    });

    test.each([[[one]], [[one, one]], [[one, "bun run --cwd apps/cli test --shard=2/3"]], [[]]])(
      "%j is not the whole command line",
      (shards) => {
        const packages = "bun --filter '@x/*' --filter 'e2e' test";
        expect(partProblems(root, "cli", [packages, ...shards])).toEqual([
          "the parts of cli are not 1 to n of n",
          "no part tests cli",
        ]);
      },
    );

    test("a command this guard cannot read is a problem, never a pass", () => {
      const packages = "bun --filter '@x/*' --filter 'e2e' test || true";
      expect(partProblems(root, "cli", [packages, one, two])[0]).toContain("is neither a set of");
      expect(partProblems("make test", "cli", [one, two])[0]).toBe(
        "`make test` is not a command this guard can read",
      );
    });
  });
});

describe("--shard deals every file to exactly one part", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-shards-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // Three bun processes; slow by construction on a loaded runner.
  test("seven files in three parts", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    writeFileSync(join(dir, "package.json"), '{"name":"shards"}');
    for (const name of names) {
      writeFileSync(
        join(dir, `${name}.test.ts`),
        `import { test } from "bun:test";\ntest("t", () => console.log("ran=${name}="));\n`,
      );
    }
    const ran = [1, 2, 3].map((index) => {
      const done = Bun.spawnSync([process.execPath, "test", `--shard=${index}/3`], {
        cwd: dir,
        env: { PATH: process.env["PATH"] ?? "" },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(done.exitCode).toBe(0);
      return [...`${done.stdout}${done.stderr}`.matchAll(/ran=(\w)=/g)].map((m) => m[1] as string);
    });
    expect(ran.every((part) => part.length > 0)).toBe(true);
    expect(ran.flat().sort()).toEqual(names);
  }, 20_000);
});

describe("the commands, word for word", () => {
  const lines = (id: string): string[] =>
    job(id).steps.flatMap((s) => s.run?.trim().split("\n") ?? [`uses ${s.uses?.split("@")[0]}`]);

  test("`checks`, in this order", () => {
    // The types come first, because they build the dist/ the rest reads. The tests run
    // before setup-node, on the runner's own Node. release-prep rewrites every
    // package.json, so only the two steps about the tarballs come after it.
    expect(lines("checks")).toEqual([
      "uses actions/checkout",
      "uses oven-sh/setup-bun",
      "bun install --frozen-lockfile",
      "bun run typecheck",
      "bun test scripts",
      "bun run lint",
      "uses actions/setup-node",
      "npm install -g npm@^11.15.0",
      "npm --version",
      "bun scripts/release-prep.ts --version 0.0.0-ci --for-publish",
      "bun scripts/publish-workspace.ts --dry-run --no-registry",
      "bun scripts/node-load-smoke.ts",
    ]);
  });

  test("a `tests` part builds before it tests", () => {
    expect(lines("tests").slice(0, 4)).toEqual([
      "uses actions/checkout",
      "uses oven-sh/setup-bun",
      "bun install --frozen-lockfile",
      "bun run typecheck",
    ]);
    expect(job("tests").steps).toHaveLength(5);
  });

  test("the root scripts behind them", () => {
    expect(manifest().scripts?.["typecheck"]).toBe("tsc -b");
    expect(manifest().scripts?.["lint"]).toBe("biome check .");
  });
});

describe("a `tests` part's own script", () => {
  const step = job("tests").steps.find((s) => s.name === "Test");
  const dir = mkdtempSync(join(tmpdir(), "ci-test-step-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Run it the way the runner does, with `part` in place of the part's command. */
  const run = (part: string) => {
    const path = join(dir, "part");
    writeFileSync(path, `#!/bin/bash\n${part}\n`);
    chmodSync(path, 0o755);
    const done = Bun.spawnSync(
      ["bash", "-e", "-c", (step?.run ?? "").replace("${{ matrix.run }}", `"${path}"`)],
      {
        env: { PATH: process.env["PATH"] ?? "", RUNNER_TEMP: dir, GITHUB_ACTIONS: "true" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return { code: done.exitCode, out: `${done.stdout}` };
  };

  /** The lines of the log's "What failed" group, and nothing of the groups after it. */
  const whatFailed = (out: string): string[] => {
    const lines = out.slice(out.indexOf("::group::What failed\n")).split("\n");
    return lines.slice(1, lines.indexOf("::endgroup::"));
  };

  test("a green part is green", () => {
    const { code, out } = run("echo '(pass) a > b'");
    expect(code).toBe(0);
    expect(out).toBe("(pass) a > b\n");
  });

  test("a red part is red, and names the failed test and its package again at the end", () => {
    const { code, out } = run(
      "echo '@x/a test: (fail) a > b'; echo '@x/a test: Exited with code 1'; seq 200; exit 1",
    );
    expect(code).toBe(1);
    expect(whatFailed(out)).toEqual(["@x/a test: (fail) a > b"]);
    expect(out).toContain("::group::@x/a — last 80 lines\n@x/a test: (fail) a > b\n");
  });

  test("a file that did not load is named too, the way bun prints it on GitHub", () => {
    // The error names the module at fault, never the test file, so the name has to come from bun's own line.
    writeFileSync(join(dir, "broken.test.ts"), 'import { gone } from "node:path";\ngone();\n');
    const { code, out } = run(
      `cd "${dir}"; "${process.execPath}" test broken.test.ts; code=$?; seq 200; exit $code`,
    );
    expect(code).toBe(1);
    const named = whatFailed(out);
    expect(named.slice(0, 2)).toEqual(["broken.test.ts:", "# Unhandled error between tests"]);
    expect(named.join("\n")).toContain("'gone'");
    // A reprinted command would act again: a group inside this one, and the annotation twice.
    expect(named.filter((line) => line.startsWith("::"))).toEqual([]);
  });

  test("with several packages' lines mixed, such a file is named with its own package", () => {
    const { out } = run(`cat <<'LOG'
@x/a test: ::group::src/bad.test.ts:
@x/b test: ::group::src/good.test.ts:
@x/a test: 
@x/b test: (pass) fine
@x/a test: # Unhandled error between tests
@x/b test: ::endgroup::
@x/a test: error: boom
@x/a test: ::error title=error: boom::
@x/a test: ::group::src/next.test.ts:
@x/a test: (pass) next
LOG
exit 1`);
    expect(whatFailed(out)).toEqual([
      "@x/a src/bad.test.ts:",
      "@x/a # Unhandled error between tests",
      "@x/a error: boom",
    ]);
  });

  test("a red part whose log names no test says so", () => {
    expect(whatFailed(run("exit 1").out)).toEqual(["(no test reported a failure)"]);
  });

  test("a test that did not fail is not named, whatever its own name says", () => {
    const { out } = run(`cat <<'LOG'
@x/a test: (pass) zero reads as (fail)
@x/a test: (skip) zero reads as (fail)
(todo) zero reads as (fail)
LOG
exit 1`);
    expect(whatFailed(out)).toEqual(["(no test reported a failure)"]);
  });

  test("a part stopped by a signal is red", () => {
    expect(run("kill -9 $$").code).toBe(1);
  });
});

describe("the check itself", () => {
  const aggregate = job("ci");
  const [only] = aggregate.steps;
  const script = only?.run ?? "";

  test("its name is the one the ruleset requires", () => {
    expect(aggregate.name).toBe("ci");
    expect(Object.values(workflow.jobs).filter((j) => j.name === "ci")).toHaveLength(1);
  });

  test("it waits for both parts and runs whatever happened to them", () => {
    expect(needsOf("ci").sort()).toEqual(["checks", "tests"]);
    // A skipped required check reads as success, so this job may never be skipped.
    expect(aggregate.if).toBe("always()");
    expect(aggregate.steps).toHaveLength(1);
  });

  test("no step and no job may fail quietly, be skipped, or run in another shell", () => {
    expect(workflow.defaults).toBeUndefined();
    let looked = 0;
    for (const id of ["ci", "checks", "tests", "windows-supervision"]) {
      const { steps, ...own } = job(id);
      for (const at of [own, ...steps]) {
        for (const key of ["continue-on-error", "if", "shell", "defaults"] as const) {
          looked += 1;
          const allowed = id === "ci" && at === own && key === "if" ? "always()" : undefined;
          expect([id, at.name, key, at[key]]).toEqual([id, at.name, key, allowed]);
        }
      }
    }
    expect(looked).toBeGreaterThan(60);
  });

  test("every job is one a check waits for, or one that reports by itself", () => {
    // A new job lands in one of these on purpose: in the needs of `ci` or `ui-e2e`, or here.
    const byItself = ["windows-supervision", "windows-tools"];
    const known = ["ci", ...needsOf("ci"), "ui-e2e", ...needsOf("ui-e2e"), ...byItself];
    expect(Object.keys(workflow.jobs).sort()).toEqual(known.sort());
  });

  test("it reads results from its environment, not interpolated into the script", () => {
    expect(script).not.toBe("");
    expect(script).not.toContain("${{");
    expect(only?.env).toEqual({
      CHECKS: "${{ needs.checks.result }}",
      TESTS: "${{ needs.tests.result }}",
    });
  });

  const run = (env: { CHECKS: string; TESTS: string }) =>
    Bun.spawnSync(["bash", "-e", "-c", script], {
      env: { PATH: process.env["PATH"] ?? "", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });

  test("both green passes", () => {
    expect(run({ CHECKS: "success", TESTS: "success" }).exitCode).toBe(0);
  });

  test.each(["failure", "cancelled", "skipped", ""])(
    "%p in either part fails and is named",
    (r) => {
      const checks = run({ CHECKS: r, TESTS: "success" });
      expect(checks.exitCode).toBe(1);
      expect(`${checks.stdout}`).toBe(`checks: ${r}\n`);
      const tests = run({ CHECKS: "success", TESTS: r });
      expect(tests.exitCode).toBe(1);
      expect(`${tests.stdout}`).toBe(`tests: ${r}\n`);
      expect(run({ CHECKS: r, TESTS: r }).exitCode).toBe(1);
    },
  );
});

test("every action is pinned to a commit, and no job takes a secret", () => {
  let uses = 0;
  for (const id of Object.keys(workflow.jobs)) {
    expect(JSON.stringify(job(id))).not.toContain("secrets.");
    for (const step of job(id).steps) {
      if (step.uses === undefined) continue;
      uses += 1;
      expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
    }
  }
  // A guard over no steps would hold for anything.
  expect(uses).toBeGreaterThan(15);
});
