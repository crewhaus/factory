/**
 * The `quality-changes` sweep, one tick through the scheduler host and no writer call:
 * a watch past its end with no regression is recorded kept, one a later run of its
 * lineage found worse than its base run is recorded regressed with that run, a check
 * Home cannot show to be interrupted is left alone, and an agent's recorded baseline
 * move gets its receipt on a harness with no change records.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { withMutatingLease } from "@crewhaus/control-records";
import { appendBaselineMove, appendBaselineMoveOutcome } from "@crewhaus/eval-report";
import { SUPPORT_MANIFEST } from "@crewhaus/ir/support";
import {
  type ChangeRow,
  type CheckRunners,
  checkChange,
  createChange,
  moveChange,
  readChange,
} from "@crewhaus/quality-service";
import {
  NOW,
  SPEC,
  fakeRunners,
  harness,
  removeTempDirs,
  run,
} from "../../../quality-service/src/test-helpers";
import { createSchedulerHost } from "../scheduler-host";
import type { HomePorts } from "../sweeps";
import { readCompiledWith } from "./compiler";
import {
  QUALITY_CHANGES_SWEEP,
  QUALITY_FILES,
  QUALITY_PROJECTION,
  type QualityReader,
  fleetSummaryOf,
  qualityOverviewOf,
} from "./quality";

afterAll(() => removeTempDirs());

const ACTOR = mintId("prn");

/** A checked spec change moved on to monitoring until just after NOW; its base passes 0.9. */
async function watched(dir: string) {
  const created = await createChange({
    harnessDir: dir,
    kind: "spec",
    source: "manual",
    spec: "crewhaus.yaml",
    graders: "eval/graders.yaml",
    dataset: "registry:cases",
    baseText: SPEC,
    candidateText: SPEC.replace("Help the customer.", "Help the customer kindly."),
    actor: ACTOR,
    now: () => NOW,
  });
  if (!created.ok) throw new Error(created.reason);
  const { runners } = fakeRunners((_l, a) => {
    const ids = a.samples.map((s) => s.id);
    return Object.fromEntries(ids.map((id, i) => [id, i === 0 ? "fail" : "pass"]));
  });
  const writing: CheckRunners = {
    ...runners,
    evalSpec: async (args) => {
      const summary = await runners.evalSpec(args);
      mkdirSync(args.outDir, { recursive: true });
      writeFileSync(join(args.outDir, "results.json"), JSON.stringify(summary));
      return summary;
    },
  };
  const checked = await checkChange({
    harnessDir: dir,
    chg: created.row.id,
    runners: writing,
    actor: ACTOR,
    now: () => NOW,
  });
  if (!checked.ok) throw new Error(checked.reason);
  const evidence = JSON.parse(readFileSync(join(dir, checked.evidenceRef), "utf8")) as {
    lineage: { dataset: string };
  };
  let row = readChange(dir, created.row.id) as ChangeRow;
  const adoption = { specHash: `sha256:${"e".repeat(64)}`, revision: `sha256:${"e".repeat(64)}` };
  for (const [from, next] of [
    ["awaiting-decision", { state: "adopted", adoption }],
    ["adopted", { state: "activated", activation: mintId("dep", { now: NOW }) }],
    ["activated", { state: "monitoring", until: new Date(NOW + 1000).toISOString() }],
  ] as const) {
    const moved = await moveChange(dir, from, { ...row, ...next, at: new Date(NOW).toISOString() });
    if (!moved.ok) throw new Error(moved.reason);
    row = moved.row;
  }
  const base = JSON.parse(
    readFileSync(
      join(dir, row.evidenceRef?.replace("evidence.json", "base/results.json") as string),
      "utf8",
    ),
  ) as { samples: Array<{ sampleId: string }> };
  return { row, lineage: evidence.lineage.dataset, ids: base.samples.map((s) => s.sampleId) };
}

/** A later live run of the lineage, as `crewhaus eval` records it. */
function laterRun(dir: string, lineage: string, ids: readonly string[], passing: number): string {
  const runId = "run_00000000000000f5";
  const verdicts = Object.fromEntries(ids.map((id, i) => [id, i < passing ? "pass" : "fail"]));
  const summary = run(runId, verdicts as Record<string, "pass" | "fail">, { datasetName: lineage });
  const evals = join(dir, ".crewhaus", "evals");
  mkdirSync(join(evals, runId), { recursive: true });
  writeFileSync(join(evals, runId, "results.json"), JSON.stringify(summary));
  appendFileSync(
    join(evals, "index.jsonl"),
    `${JSON.stringify({
      runId,
      specName: "shop",
      specHash: "s",
      datasetName: lineage,
      datasetHash: "d",
      gradersHash: "graders-1",
      passRate: passing / ids.length,
      meanScore: passing / ids.length,
      sampleCount: ids.length,
      ts: new Date(NOW + 500).toISOString(),
      outDir: join(evals, runId),
    })}\n`,
  );
  return runId;
}

/** One tick of a host that runs only the quality sweep over these harnesses. */
async function tick(dirs: readonly string[], submitted: unknown[] = []) {
  const home = {
    liveHarnesses: () => dirs.map((dir, i) => ({ id: `hrn_${String(i).padStart(16, "0")}`, dir })),
    control: {
      submit: async (request: unknown, effect: (r: { id: string }) => Promise<unknown>) => {
        submitted.push(request);
        const id = mintId("cmd");
        await effect({ id });
        return { ok: true, receipt: { id } };
      },
    },
  } as unknown as HomePorts;
  const warnings: string[] = [];
  const host = createSchedulerHost<HomePorts>({
    now: () => NOW + 10_000,
    home,
    jobs: {} as never,
    onWarn: (message) => warnings.push(message),
  });
  host.register(QUALITY_CHANGES_SWEEP);
  const report = await host.tick();
  return { report, warnings };
}

describe("the quality-changes sweep", () => {
  test("a watch past its end with no regression is recorded kept by the reconciler", async () => {
    const dir = await harness({ cases: 9 });
    const { row } = await watched(dir);
    const { report, warnings } = await tick([dir]);
    expect(report.ran).toContain("quality-changes");
    expect(warnings).toEqual([]);
    const recorded = readChange(dir, row.id);
    expect(recorded?.state).toBe("kept");
    expect(recorded?.actor).toBe("sys:reconcile");
  });

  test("a later run worse than the base is recorded regressed with its run, never kept", async () => {
    const dir = await harness({ cases: 9 });
    const { row, lineage, ids } = await watched(dir);
    const runId = laterRun(dir, lineage, ids, Math.round(ids.length / 2));
    await tick([dir]);
    const recorded = readChange(dir, row.id);
    expect(recorded?.state).toBe("regressed");
    expect(recorded?.regressedRun).toBe(runId);
    expect(recorded?.reason).toBe("regressed");
  });

  test("a check is left alone while another holds the lease, and failed once Home holds it", async () => {
    const dir = await harness();
    const created = await createChange({
      harnessDir: dir,
      kind: "spec",
      source: "manual",
      spec: "crewhaus.yaml",
      graders: "eval/graders.yaml",
      dataset: "registry:cases",
      baseText: SPEC,
      candidateText: SPEC.replace("Help the customer.", "Help the customer fast."),
      actor: ACTOR,
      now: () => NOW,
    });
    if (!created.ok) throw new Error(created.reason);
    const moved = await moveChange(dir, "proposed", {
      ...created.row,
      state: "checking",
      at: new Date(NOW).toISOString(),
    });
    if (!moved.ok) throw new Error(moved.reason);
    const held = await withMutatingLease(dir, { head: "cli", kind: "changes check" }, () =>
      tick([dir]),
    );
    expect(held.ok).toBe(true);
    expect(readChange(dir, created.row.id)?.state).toBe("checking");
    await tick([dir]);
    expect(readChange(dir, created.row.id)?.state).toBe("failed");
  });

  test("a harness with no change records still gets a receipt for an agent's baseline move", async () => {
    const dir = await harness();
    const evals = join(dir, ".crewhaus", "evals");
    mkdirSync(evals, { recursive: true });
    writeFileSync(join(evals, "baselines.json"), JSON.stringify({}));
    const appended = appendBaselineMove(evals, {
      v: 1,
      ts: new Date(NOW).toISOString(),
      lineage: "shop::smoke",
      from: "run_00000000000000a1",
      to: null,
      reason: "reset",
      cmd: "EvalBaselinePin",
      run: "run_00000000000000c1",
      session: "sess_00000000000000c1",
    });
    if (!appended.ok) throw new Error(appended.reason);
    appendBaselineMoveOutcome(evals, {
      move: appended.digest,
      landed: true,
      ts: new Date(NOW).toISOString(),
    });
    const submitted: unknown[] = [];
    await tick([dir], submitted);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({ kind: "quality.baselines.pin", actor: "sys:runtime" });
    // The line is receipted once: a second tick submits nothing.
    await tick([dir], submitted);
    expect(submitted).toHaveLength(1);
  });
});

describe("the work a quality read does", () => {
  test("the fleet card's projection reads nothing when no file moved, and rebuilds the same", async () => {
    const dir = await harness({ cases: 9 });
    const { lineage, ids } = await watched(dir);
    laterRun(dir, lineage, ids, 8);
    const first = QUALITY_PROJECTION.refresh?.(QUALITY_PROJECTION.empty(), dir, NOW);
    if (first === undefined) throw new Error("no refresh");
    expect(first.summary).not.toBeNull();
    // Nothing moved: the same state object, so no summary was rebuilt.
    expect(QUALITY_PROJECTION.refresh?.(first, dir, NOW)).toBe(first);
    // Its file deleted, the projection rebuilds the same answer.
    const again = QUALITY_PROJECTION.refresh?.(QUALITY_PROJECTION.empty(), dir, NOW);
    expect(again?.summary).toEqual(first.summary);
    expect(QUALITY_PROJECTION.served?.(first, dir, NOW)).toEqual(first.summary);
  });

  test.each(["dist", "build", "."])(
    "a build in %s is the one thing that moved, and the fleet card's proof state follows it",
    async (at) => {
      const dir = await harness();
      const spec = `${SPEC.replace("target: cli", "target: crew")}provability:\n  level: cited\n`;
      writeFileSync(join(dir, "crewhaus.yaml"), spec);
      const refresh = (state: Parameters<NonNullable<typeof QUALITY_PROJECTION.refresh>>[0]) => {
        const next = QUALITY_PROJECTION.refresh?.(state, dir, NOW);
        if (next === undefined) throw new Error("no refresh");
        return next;
      };
      const unbuilt = refresh(QUALITY_PROJECTION.empty());
      expect([unbuilt.shape, unbuilt.summary?.proof]).toEqual(["crew", "unknown"]);
      expect(refresh(unbuilt)).toBe(unbuilt);
      const manifest = join(dir, at, "package.json");
      const stamp = (compiledWith: string, saved: number) => {
        mkdirSync(join(dir, at), { recursive: true });
        writeFileSync(join(dir, at, "daemon.ts"), "// stand-in\n");
        writeFileSync(
          manifest,
          JSON.stringify({
            name: "crewhaus-compiled-bundle",
            crewhaus: { specHash: "h", compiledWith },
          }),
        );
        // Dated by hand: the two stamps below have one length, and may share a clock tick.
        utimesSync(manifest, new Date(saved), new Date(saved));
      };
      stamp("0.8.3", NOW);
      const older = refresh(unbuilt);
      expect(older.summary?.proof).toBe("unknown");
      expect(refresh(older)).toBe(older);
      stamp("0.9.0", NOW + 5_000);
      const built = refresh(older);
      expect(built.summary?.proof).toBe("unwired");
      expect(refresh(built)).toBe(built);
      // Its entry file alone gone, there is no build again.
      rmSync(join(dir, at, "daemon.ts"));
      const gone = refresh(built);
      expect(gone.summary?.proof).toBe("unknown");
      expect(refresh(gone)).toBe(gone);
    },
  );

  test("a file saved while a summary is being read counts as moved the next time", async () => {
    const dir = await harness({ cases: 9 });
    const { lineage, ids } = await watched(dir);
    laterRun(dir, lineage, ids, 8);
    const index = join(dir, ".crewhaus", "evals", "index.jsonl");
    const read = QUALITY_FILES.tail;
    const tail = spyOn(QUALITY_FILES, "tail").mockImplementation((path, max) => {
      const answer = read(path, max);
      if (path === index) appendFileSync(index, "\n");
      return answer;
    });
    let first: ReturnType<NonNullable<typeof QUALITY_PROJECTION.refresh>>;
    try {
      first = QUALITY_PROJECTION.refresh?.(QUALITY_PROJECTION.empty(), dir, NOW) as typeof first;
      expect(tail).toHaveBeenCalledTimes(1);
    } finally {
      tail.mockRestore();
    }
    const next = QUALITY_PROJECTION.refresh?.(first, dir, NOW);
    expect(next).not.toBe(first);
    expect(QUALITY_PROJECTION.refresh?.(next as typeof first, dir, NOW)).toBe(next as typeof first);
  });

  test("a build that a link leads out of the harness to is none, in the row and the header alike", async () => {
    const outside = join(await harness(), "elsewhere");
    mkdirSync(outside);
    const manifest = join(outside, "package.json");
    const built = JSON.stringify({
      name: "crewhaus-compiled-bundle",
      crewhaus: { specHash: "h", compiledWith: "0.9.0" },
    });
    writeFileSync(manifest, built);
    writeFileSync(join(outside, "agent.ts"), "// stand-in\n");
    const proofs = async (link: (dist: string) => void) => {
      const dir = await harness();
      writeFileSync(join(dir, "crewhaus.yaml"), `${SPEC}provability:\n  level: cited\n`);
      link(join(dir, "dist"));
      const entry = { id: "h", dir, target: "cli", specName: "shop", missingSince: null } as never;
      return {
        dir,
        said: [
          fleetSummaryOf(dir, NOW).proof,
          (await qualityOverviewOf(entry, dir, NOW)).proof.state,
          readCompiledWith(entry),
        ],
      };
    };
    const own = (dist: string, names: readonly string[]) => {
      mkdirSync(dist);
      for (const name of names) {
        writeFileSync(join(dist, name), name === "package.json" ? built : "// stand-in\n");
      }
    };
    expect((await proofs((dist) => own(dist, ["package.json", "agent.ts"]))).said).toEqual([
      "measured",
      "measured",
      "0.9.0",
    ]);
    const none = ["unknown", "unknown", undefined];
    const linked = await proofs((dist) => symlinkSync(outside, dist, "junction"));
    expect(linked.said).toEqual(none);
    // Nor does the card's stamp follow what is out there.
    const first = QUALITY_PROJECTION.refresh?.(QUALITY_PROJECTION.empty(), linked.dir, NOW);
    if (first === undefined) throw new Error("no refresh");
    writeFileSync(manifest, `${built}\n`);
    expect(QUALITY_PROJECTION.refresh?.(first, linked.dir, NOW)).toBe(first);
    if (process.platform !== "win32") {
      // One file of the build a link out, whichever it is.
      for (const [kept, away] of [
        ["agent.ts", "package.json"],
        ["package.json", "agent.ts"],
      ] as const) {
        const { said } = await proofs((dist) => {
          own(dist, [kept]);
          symlinkSync(join(outside, away), join(dist, away));
        });
        expect(said).toEqual(none);
      }
    }
  });

  test("a kept state with no shape, or one another release of Home built, is rebuilt", async () => {
    const dir = await harness();
    const first = QUALITY_PROJECTION.refresh?.(QUALITY_PROJECTION.empty(), dir, NOW);
    if (first === undefined) throw new Error("no refresh");
    const { shape: _, ...shapeless } = first;
    for (const kept of [
      shapeless as typeof first,
      { ...first, stamp: first.stamp.replace(SUPPORT_MANIFEST.generatedBy, "0.0.1") },
    ]) {
      const rebuilt = QUALITY_PROJECTION.refresh?.(kept, dir, NOW);
      expect(rebuilt).not.toBe(kept);
      expect(rebuilt).toEqual(first);
    }
  });

  test("the overview opens the index tail and the checks file once each, and nothing else through its reader", async () => {
    const dir = await harness({ cases: 9 });
    const { lineage, ids } = await watched(dir);
    laterRun(dir, lineage, ids, 8);
    const opened: string[] = [];
    const counting: QualityReader = {
      text: (path, max) => {
        opened.push(`text ${path.slice(dir.length)}`);
        return QUALITY_FILES.text(path, max);
      },
      tail: (path, max) => {
        opened.push(`tail ${path.slice(dir.length)}`);
        return QUALITY_FILES.tail(path, max);
      },
    };
    const entry = { id: "hrn_0000000000000001", dir, target: "cli", specName: "shop" } as never;
    const body = await qualityOverviewOf(entry, dir, NOW + 10_000, counting);
    expect(opened.sort()).toEqual([
      `tail ${join("/", ".crewhaus", "evals", "index.jsonl")}`,
      `text ${join("/", "eval", "graders.yaml")}`,
    ]);
    expect(body.latest.map((r) => r.runId)).toContain("run_00000000000000f5");
  });
});
