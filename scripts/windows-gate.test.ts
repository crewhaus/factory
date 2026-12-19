/**
 * The control-plane packages that take file locks or exclusive-create claims are
 * tested on Windows, where those primitives behave differently (a held file
 * cannot be renamed or removed, and `startsWith(root + "/")` containment never
 * matches a `D:\` path). ci.yml's `windows-supervision` job runs their suites,
 * gating, by a `--filter` per package, on two runners.
 *
 * The list below is the written-down set, and this test holds the two runners'
 * filters, taken together, equal to it, with no package on both and every listed
 * package present. A control-plane package with locks or O_EXCL claims adds itself
 * here and to one runner's filters in the same PR.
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
        matrix?: { include?: { name?: string; filters?: string }[] };
      };
      steps?: { run?: string }[];
    }
  >;
};

/** The package names in a command's `--filter '@crewhaus/<x>'` tokens. */
const filterNames = (run: string): string[] =>
  [...run.matchAll(/--filter '@crewhaus\/([^']+)'/g)].map((m) => m[1] as string);

/** What keeps the job's filters from being exactly the list, each problem naming the package. */
function windowsGateProblems(
  filterRun: string,
  list: readonly string[],
  packageExists: (name: string) => boolean,
): string[] {
  const filtered = filterNames(filterRun);
  const problems: string[] = [];
  for (const name of list) {
    if (!filtered.includes(name)) {
      problems.push(
        `@crewhaus/${name} is on the Windows control-plane list, but windows-supervision does not test it`,
      );
    }
    if (!packageExists(name)) problems.push(`packages/${name} is not @crewhaus/${name}`);
  }
  for (const name of filtered) {
    if (!list.includes(name)) {
      problems.push(
        `windows-supervision tests @crewhaus/${name}, which the control-plane list does not name`,
      );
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
  const all = runners.map((r) => r.filters ?? "").join(" ");

  test("one test step, which each runner takes with its own filters", () => {
    const tests = (job?.steps ?? []).filter((s) => / test$/.test(s.run ?? ""));
    expect(tests.map((s) => s.run)).toEqual(["bun ${{ matrix.filters }} test"]);
    // Nothing but `--filter '…'` selectors, so no runner's command can swallow a failure.
    for (const { filters } of runners)
      expect(filters).toMatch(/^--filter '[^']+'( --filter '[^']+')*$/);
    expect(job?.strategy?.["fail-fast"]).toBe(false);
  });

  test("each runner's check has its own name", () => {
    expect(job?.name).toBe("${{ matrix.name }}");
    expect(runners.every((r) => (r.name ?? "") !== "")).toBe(true);
    expect(new Set(runners.map((r) => r.name)).size).toBe(runners.length);
  });

  test("the runners' filters are together exactly the list, none twice, every package present", () => {
    expect(filterNames(all)).toHaveLength(WINDOWS_CONTROL_PLANE.length);
    expect(windowsGateProblems(all, WINDOWS_CONTROL_PLANE, exists)).toEqual([]);
  });

  test("planted: a filter with one name removed names it", () => {
    const without = all.replace(" --filter '@crewhaus/control-records'", "");
    expect(without).not.toBe(all);
    expect(windowsGateProblems(without, WINDOWS_CONTROL_PLANE, exists)).toEqual([
      "@crewhaus/control-records is on the Windows control-plane list, but windows-supervision does not test it",
    ]);
  });

  test("planted: a listed package that does not exist, and a filtered one the list does not name", () => {
    const run = "bun --filter '@crewhaus/a' --filter '@crewhaus/b' test";
    expect(windowsGateProblems(run, ["a", "gone"], (n) => n === "a")).toEqual([
      "@crewhaus/gone is on the Windows control-plane list, but windows-supervision does not test it",
      "packages/gone is not @crewhaus/gone",
      "windows-supervision tests @crewhaus/b, which the control-plane list does not name",
    ]);
  });
});
