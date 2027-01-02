/**
 * The control-plane packages that take file locks or exclusive-create claims are
 * tested on Windows, where those primitives behave differently (a held file
 * cannot be renamed or removed, and `startsWith(root + "/")` containment never
 * matches a `D:\` path). ci.yml's `windows-supervision` job runs their suites,
 * gating, on several runners: most by a `--filter` per package, and the control
 * service's files dealt out to runners of their own with `--shard`.
 *
 * The list below is the written-down set, and this test holds the runners'
 * commands, taken together, equal to it, with no package tested twice and every
 * listed package present. A control-plane package with locks or O_EXCL claims adds
 * itself here and to one runner's filters in the same PR.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = dirname(import.meta.dir);

const WINDOWS_CONTROL_PLANE = [
  "harness-supervisor",
  "hangar-server",
  "control-records",
  "control-service",
  "people",
  "people-service",
] as const;

type Workflow = {
  jobs: Record<
    string,
    {
      name?: string;
      strategy?: {
        "fail-fast"?: boolean;
        matrix?: { include?: { name?: string; run?: string }[] };
      };
      steps?: { run?: string }[];
    }
  >;
};

/** The package names in a command's `--filter '@crewhaus/<x>'` tokens; nothing for another command. */
const filterNames = (run: string): string[] =>
  /^bun(?: --filter '@crewhaus\/[^']+')+ test$/.test(run)
    ? [...run.matchAll(/--filter '@crewhaus\/([^']+)'/g)].map((m) => m[1] as string)
    : [];

/** The part of one package's test files a command runs, or nothing if it is another command. */
function shard(run: string): { name: string; part: string; of: number } | undefined {
  const m = /^bun run --cwd packages\/([a-z0-9-]+) test --shard=(\d+)\/(\d+)$/.exec(run);
  return m === null ? undefined : { name: m[1] as string, part: m[2] as string, of: Number(m[3]) };
}

/** What keeps the runners' commands from being exactly the list, each problem naming the package. */
function windowsGateProblems(
  runs: readonly string[],
  list: readonly string[],
  packageExists: (name: string) => boolean,
): string[] {
  const problems: string[] = [];
  const tested: string[] = [];
  const shards = new Map<string, { part: string; of: number }[]>();
  for (const run of runs) {
    const names = filterNames(run);
    const one = shard(run);
    if (one !== undefined) shards.set(one.name, [...(shards.get(one.name) ?? []), one]);
    else if (names.length > 0) tested.push(...names);
    else problems.push(`\`${run}\` is neither a set of packages nor a part of one`);
  }
  for (const [name, parts] of shards) {
    const all = parts.map((_, i) => `${i + 1}`);
    const whole =
      parts.every((p) => p.of === parts.length) &&
      all.every((n) => parts.some((p) => p.part === n));
    if (whole) tested.push(name);
    else problems.push(`the parts of @crewhaus/${name} are not 1 to n of n`);
  }
  for (const name of list) {
    if (!tested.includes(name)) {
      problems.push(
        `@crewhaus/${name} is on the Windows control-plane list, but windows-supervision does not test it`,
      );
    }
    if (!packageExists(name)) problems.push(`packages/${name} is not @crewhaus/${name}`);
  }
  for (const name of new Set(tested)) {
    if (!list.includes(name)) {
      problems.push(
        `windows-supervision tests @crewhaus/${name}, which the control-plane list does not name`,
      );
    }
    if (tested.filter((n) => n === name).length > 1) {
      problems.push(`windows-supervision tests @crewhaus/${name} twice`);
    }
  }
  return problems;
}

/** Whether `packages/<name>` is the package the filter selects: the filter goes by the manifest's name. */
const exists = (name: string): boolean => {
  const path = join(ROOT, "packages", name, "package.json");
  if (!existsSync(path)) return false;
  return (JSON.parse(readFileSync(path, "utf8")) as { name?: string }).name === `@crewhaus/${name}`;
};

describe("the windows-supervision job tests the control-plane list", () => {
  const ci = Bun.YAML.parse(
    readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8"),
  ) as Workflow;
  const job = ci.jobs["windows-supervision"];
  const runners = job?.strategy?.matrix?.include ?? [];
  const runs = runners.map((r) => r.run ?? "");

  test("one test step, which is each runner's own command and nothing else", () => {
    const steps = (job?.steps ?? []).flatMap((s) => (s.run === undefined ? [] : [s.run]));
    expect(steps).toEqual(["bun install --frozen-lockfile", "${{ matrix.run }}"]);
    expect(job?.strategy?.["fail-fast"]).toBe(false);
  });

  test("each runner's check has its own name", () => {
    expect(job?.name).toBe("${{ matrix.name }}");
    expect(runners.every((r) => (r.name ?? "") !== "")).toBe(true);
    expect(new Set(runners.map((r) => r.name)).size).toBe(runners.length);
  });

  test("the runners' commands are together exactly the list, none twice, every package present", () => {
    expect(windowsGateProblems(runs, WINDOWS_CONTROL_PLANE, exists)).toEqual([]);
  });

  test("a package in parts has one `bun test` as its `test` script, which is what --shard divides", () => {
    const names = new Set(runs.flatMap((run) => shard(run)?.name ?? []));
    expect([...names]).toEqual(["control-service"]);
    for (const name of names) {
      const manifest = readFileSync(join(ROOT, "packages", name, "package.json"), "utf8");
      expect(JSON.parse(manifest).scripts.test).toBe("bun test src");
    }
  });

  test("planted: a filter with one name removed names it", () => {
    const without = runs.map((run) => run.replace(" --filter '@crewhaus/control-records'", ""));
    expect(without).not.toEqual(runs);
    expect(windowsGateProblems(without, WINDOWS_CONTROL_PLANE, exists)).toEqual([
      "@crewhaus/control-records is on the Windows control-plane list, but windows-supervision does not test it",
    ]);
  });

  test("planted: a listed package that does not exist, and a filtered one the list does not name", () => {
    const run = "bun --filter '@crewhaus/a' --filter '@crewhaus/b' test";
    expect(windowsGateProblems([run], ["a", "gone"], (n) => n === "a")).toEqual([
      "@crewhaus/gone is on the Windows control-plane list, but windows-supervision does not test it",
      "packages/gone is not @crewhaus/gone",
      "windows-supervision tests @crewhaus/b, which the control-plane list does not name",
    ]);
  });

  const part = (spec: string) => `bun run --cwd packages/a test --shard=${spec}`;

  test("planted: all the parts of a package are the package, in any order", () => {
    expect(windowsGateProblems([part("2/2"), part("1/2")], ["a"], () => true)).toEqual([]);
  });

  test.each([[["1/2"]], [["1/2", "1/2"]], [["1/2", "2/3"]], [["0/2", "1/2"]]])(
    "planted: the parts %j are not the whole package",
    (parts) => {
      expect(windowsGateProblems(parts.map(part), ["a"], () => true)).toEqual([
        "the parts of @crewhaus/a are not 1 to n of n",
        "@crewhaus/a is on the Windows control-plane list, but windows-supervision does not test it",
      ]);
    },
  );

  test("planted: a package two runners test is named, whole or in parts", () => {
    const whole = "bun --filter '@crewhaus/a' test";
    const twice = ["windows-supervision tests @crewhaus/a twice"];
    expect(windowsGateProblems([whole, whole], ["a"], () => true)).toEqual(twice);
    expect(windowsGateProblems([whole, part("1/1")], ["a"], () => true)).toEqual(twice);
  });

  test.each([
    "bun --filter '@crewhaus/a' test || true",
    "bun run --cwd packages/a test --shard=1/1 || true",
    "",
  ])("planted: a command that could hide a failure is a problem, never a pass: %j", (run) => {
    expect(windowsGateProblems([run], ["a"], () => true)[0]).toBe(
      `\`${run}\` is neither a set of packages nor a part of one`,
    );
  });
});
