/**
 * The `ci` check: the one the ruleset requires for the types, the lint, every test and
 * the tarballs. Its parts run side by side, so a package no part tests, or a part the
 * check does not wait for, would leave `ci` green over less than it stands for. So the
 * parts are held to what `bun run test` runs, and the check's own script is executed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = dirname(import.meta.dir);

type Step = { name?: string; uses?: string; run?: string; env?: Record<string, string> };
type Job = {
  name?: string;
  needs?: string | string[];
  if?: string;
  "continue-on-error"?: boolean;
  strategy?: {
    "fail-fast"?: boolean;
    matrix?: { include?: { part?: string; run?: string }[] };
  };
  steps: Step[];
};

const workflow = Bun.YAML.parse(
  readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8"),
) as { jobs: Record<string, Job> };

function job(id: string): Job {
  const found = workflow.jobs[id];
  if (found === undefined) throw new Error(`ci.yml has no job ${id}`);
  return found;
}

const manifest = (...path: string[]) =>
  JSON.parse(readFileSync(join(ROOT, ...path, "package.json"), "utf8")) as {
    name: string;
    scripts: Record<string, string>;
  };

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
  const rootTest = manifest().scripts["test"] ?? "";
  const cli = manifest("apps", "cli");
  const parts = (job("tests").strategy?.matrix?.include ?? []).map((p) => p.run ?? "");

  test("every package once, and the command line's files in n parts of n", () => {
    expect(rootTest).toEndWith(" && bun test scripts");
    expect(cli.name).toBe("crewhaus");
    expect(parts.length).toBeGreaterThan(1);
    expect(partProblems(rootTest, cli.name, parts)).toEqual([]);
  });

  test("the command line's tests are one `bun test`, which is what --shard divides", () => {
    expect(cli.scripts["test"]).toBe("bun test src");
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

describe("the order inside `checks`", () => {
  const runs = job("checks").steps.map((s) => s.run ?? s.uses ?? "");
  const at = (needle: string): number => {
    const found = runs.flatMap((run, i) => (run.includes(needle) ? [i] : []));
    expect(found).toHaveLength(1);
    return found[0] as number;
  };

  test("the types are built before anything reads dist/, and the tests run on the runner's own Node", () => {
    expect(at("bun run typecheck")).toBeLessThan(at("bun test scripts"));
    expect(at("bun test scripts")).toBeLessThan(at("actions/setup-node@"));
  });

  test("the step that rewrites every package.json comes after all that reads them", () => {
    const rewrite = at("scripts/release-prep.ts");
    for (const reader of ["bun test scripts", "bun run lint", "bun run typecheck"]) {
      expect(at(reader)).toBeLessThan(rewrite);
    }
    expect(rewrite).toBeLessThan(at("scripts/node-load-smoke.ts"));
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
    expect([aggregate.needs].flat().sort()).toEqual(["checks", "tests"]);
    // A skipped required check reads as success, so this job may never be skipped.
    expect(aggregate.if).toBe("always()");
    expect(aggregate.steps).toHaveLength(1);
    for (const id of ["checks", "tests"]) {
      // Either would turn a red part into a green result.
      expect(job(id)["continue-on-error"]).toBeUndefined();
      expect(job(id).if).toBeUndefined();
    }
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

test("every action is pinned to a commit, and no part takes a secret", () => {
  let uses = 0;
  for (const id of ["ci", "checks", "tests", "windows-supervision"]) {
    expect(JSON.stringify(job(id))).not.toContain("secrets.");
    for (const step of job(id).steps) {
      if (step.uses === undefined) continue;
      uses += 1;
      expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
    }
  }
  // A guard over no steps would hold for anything.
  expect(uses).toBeGreaterThan(5);
});
