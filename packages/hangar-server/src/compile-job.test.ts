/** Home's compile leaves the build a harness runs in place while one is active. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activateBuildForTest } from "../../harness-supervisor/src/testkit";
import { advisorJobArgv, deriveAdvisorItems } from "./advisor";
import { compileJobArgv } from "./compile-job";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const INTO_DIST = ["compile", "crewhaus.yaml", "-o", "dist"];
const STAGED = ["compile", "crewhaus.yaml", "--stage"];

function harness(settings?: object): string {
  const dir = mkdtempSync(join(tmpdir(), "compile-job-"));
  roots.push(dir);
  mkdirSync(join(dir, "dist"));
  mkdirSync(join(dir, ".crewhaus"));
  writeFileSync(join(dir, "crewhaus.yaml"), "name: demo\ntarget: channel\n");
  writeFileSync(join(dir, "dist", "daemon.ts"), "// bundle\n");
  if (settings !== undefined) {
    writeFileSync(join(dir, ".crewhaus", "settings.json"), JSON.stringify({ manager: settings }));
  }
  return dir;
}

describe("the compile Home runs", () => {
  test("is staged once a build is active, by every door that starts one", () => {
    const dir = harness();
    expect(compileJobArgv(dir)).toEqual(INTO_DIST);
    activateBuildForTest(dir, "dist/daemon.ts");
    expect(compileJobArgv(dir)).toEqual(STAGED);
    expect(advisorJobArgv(dir, "compile")).toEqual(STAGED);
    expect(advisorJobArgv(dir, "doctor")).toEqual(["doctor"]);
    expect(advisorJobArgv(dir, "constructor-of-something")).toBeUndefined();
  });

  test("goes into dist/ for a harness whose hook changes what a compile wrote there", () => {
    const dir = harness({ hooks: { postCompile: "./patch.sh" } });
    activateBuildForTest(dir, "dist/daemon.ts");
    expect(compileJobArgv(dir)).toEqual(INTO_DIST);
  });

  test("goes into dist/ when no bundle is there to leave as it is", () => {
    const dir = harness();
    activateBuildForTest(dir, "dist/daemon.ts");
    rmSync(join(dir, "dist"), { recursive: true });
    expect(compileJobArgv(dir)).toEqual(INTO_DIST);
  });

  test("the Advisor shows the command it runs", () => {
    const dir = harness();
    activateBuildForTest(dir, "dist/daemon.ts");
    const stale = { id: "bundle.stale", area: "bundle", level: "blocking", message: "recompile" };
    const offered = { offered: true, shapeOk: true, note: null, verb: "crewhaus eval" };
    const inputs = {
      preflight: { items: [stale] },
      specIssues: [],
      evalHealth: { state: "healthy", note: "" },
      evalRuns: 1,
      baselinePinned: true,
      offers: { eval: offered, optimize: offered },
      openIncidents: [],
      pendingApprovals: { count: 0, newestId: "", newestAt: "" },
      budget: { declaredUsd: 10, spentUsd: 1 },
      adviceProposals: 0,
      overdueDreams: [],
      routing: null,
      routeStats: { decisions: 0, escalations: 0 },
      roleSpend: { totalUsdMicros: 0, byRole: {} },
      sunsets: [],
      unservedPins: [],
    } as unknown as Parameters<typeof deriveAdvisorItems>[0];
    const twins = (at?: string) =>
      deriveAdvisorItems(inputs, at).flatMap((item) => item.action?.cliTwin ?? []);
    expect(twins(dir)).toEqual([`crewhaus ${STAGED.join(" ")}`]);
    expect(twins()).toEqual([`crewhaus ${INTO_DIST.join(" ")}`]);
  });
});
