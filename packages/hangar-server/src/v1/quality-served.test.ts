/**
 * What the Quality views read is what Home serves: each answer here is built by the real
 * writers (a change checked by quality-service's own check, a run index eval-report's
 * trends cut, a baseline move the tool's writer records) and read through the exact
 * models the browser loads. A field renamed on either side fails here.
 *
 * Also: a watched change a later run found worse than its base reads "regressed (run
 * <id>)" in the change read and the Quality header both before the sweep records it and
 * after, and it is never recorded kept.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { QUALITY_HOLDOUT_VERDICTS, mintId } from "@crewhaus/control-contract";
import {
  appendBaselineMove,
  appendBaselineMoveOutcome,
  appendBaselineMoveReceipt,
} from "@crewhaus/eval-report";
import {
  type ChangeRow,
  type CheckRunners,
  checkChange,
  createChange,
  moveChange,
  readChange,
} from "@crewhaus/quality-service";
import {
  changeRowModel,
  holdoutWords,
  moveWords,
  trendRows,
  // @ts-expect-error — hand-written browser JS: the exact file the browser loads
} from "../../../hangar-ui/assets/js/views/quality-models.js";
import {
  NOW,
  SPEC,
  fakeRunners,
  harness,
  removeTempDirs,
  run,
} from "../../../quality-service/src/test-helpers";
import { trendSeries } from "../evals-ops";
import { createSchedulerHost } from "../scheduler-host";
import type { HomePorts } from "../sweeps";
import { QUALITY_CHANGES_SWEEP, baselineMovesOf, changesView, qualityOverviewOf } from "./quality";

afterAll(() => removeTempDirs());

const ACTOR = mintId("prn");

/** A spec change checked by quality-service's own check, its runs priced as given. */
async function checked(
  dir: string,
  prices: Partial<Pick<CheckRunners, "agentCostUsd" | "judgeCostUsd">> = {},
) {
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
  }, prices);
  const writing: CheckRunners = {
    ...runners,
    evalSpec: async (args) => {
      const summary = await runners.evalSpec(args);
      mkdirSync(args.outDir, { recursive: true });
      writeFileSync(join(args.outDir, "results.json"), JSON.stringify(summary));
      return summary;
    },
  };
  const done = await checkChange({
    harnessDir: dir,
    chg: created.row.id,
    runners: writing,
    actor: ACTOR,
    now: () => NOW,
  });
  if (!done.ok) throw new Error(done.reason);
  const evidence = JSON.parse(readFileSync(join(dir, done.evidenceRef), "utf8")) as {
    lineage: { dataset: string };
  };
  return { row: readChange(dir, created.row.id) as ChangeRow, lineage: evidence.lineage.dataset };
}

/** The checked change moved on to monitoring until just after NOW. */
async function watched(dir: string) {
  const { row: first, lineage } = await checked(dir);
  let row = first;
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
  return { row, lineage, ids: base.samples.map((s) => s.sampleId) };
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

/** One tick of a host that runs only the quality sweep over this harness. */
async function tick(dir: string) {
  const home = {
    liveHarnesses: () => [{ id: "hrn_0000000000000000", dir }],
    control: {
      submit: async (_request: unknown, effect: (r: { id: string }) => Promise<unknown>) => {
        const id = mintId("cmd");
        await effect({ id });
        return { ok: true, receipt: { id } };
      },
    },
  } as unknown as HomePorts;
  const host = createSchedulerHost<HomePorts>({
    now: () => NOW + 10_000,
    home,
    jobs: {} as never,
    onWarn: () => undefined,
  });
  host.register(QUALITY_CHANGES_SWEEP);
  await host.tick();
}

describe("a change's line, as the Changes list reads it", () => {
  test("the held-out verdict and the check's cost come from the check's own records", async () => {
    const dir = await harness({ cases: 9 });
    const { row } = await checked(dir, { agentCostUsd: () => 0.05, judgeCostUsd: () => undefined });
    const view = await changesView(dir, NOW + 1);
    const line = view.lines.find((l) => l.id === row.id);
    expect(line?.holdout).toBe(row.verdict?.holdout);
    // Two runs priced at $0.05 each; the judge unpriced: unknown, never $0.
    expect(line?.cost).toEqual({ agentUsd: 0.1, judgeUsd: "cost unknown" });
    const m = changeRowModel(line);
    expect(m.cost).toBe("Cost of checking: answers $0.10, grading unknown");
    expect(m.holdout).toEqual(holdoutWords(row.verdict?.holdout, "spec"));
    expect(m.holdout).not.toBeNull();
  });

  test("every held-out verdict the contract names reads as a chip with a word", () => {
    for (const verdict of QUALITY_HOLDOUT_VERDICTS) {
      const words = holdoutWords(verdict, "spec") as { tone: string; word: string } | null;
      expect(`${verdict}: ${words !== null && words.word.trim() !== ""}`).toBe(`${verdict}: true`);
    }
    expect((holdoutWords("fail", "spec") as { tone: string }).tone).toBe("bad");
  });
});

describe("a regressed change reads regressed, before the sweep records it and after", () => {
  test("the change read and the Quality header name its run, and it is never recorded kept", async () => {
    const dir = await harness({ cases: 9 });
    const { row, lineage, ids } = await watched(dir);
    const runId = laterRun(dir, lineage, ids, Math.round(ids.length / 2));
    const entry = { id: "hrn_0000000000000000", dir, target: "cli", specName: "shop" } as never;
    const read = async () => {
      const line = (await changesView(dir, NOW + 10_000)).lines.find((l) => l.id === row.id);
      const overview = await qualityOverviewOf(entry, dir, NOW + 10_000);
      return { line, header: overview.changes.find((l) => l.id === row.id), overview };
    };
    // Before any writer: still recorded monitoring, read as regressed.
    const before = await read();
    expect(readChange(dir, row.id)?.state).toBe("monitoring");
    expect(before.line?.effective).toBe(`regressed (run ${runId})`);
    expect(before.line?.regressedRun).toBe(runId);
    expect(before.header?.regressedRun).toBe(runId);
    expect(before.overview.health).toBe("regressed");
    expect(changeRowModel(before.line).regressed).toBe(`Regressed: run ${runId}`);
    // The sweep records it regressed, and the reads say the same.
    await tick(dir);
    const recorded = readChange(dir, row.id);
    expect(recorded?.state).toBe("regressed");
    expect(recorded?.regressedRun).toBe(runId);
    const after = await read();
    expect(after.line?.effective).toBe(`regressed (run ${runId})`);
    expect(after.header?.regressedRun).toBe(runId);
    expect(changeRowModel(after.line).word).toBe("Regressed");
  });
});

describe("a trend, as the Results table reads it", () => {
  test("the runs of an index are read once for all its series", () => {
    // An index with a series of its own for each run.
    const reads = (runs: number): number => {
      let count = 0;
      const entries = Array.from({ length: runs }, (_, i) => ({
        get runId() {
          count += 1;
          return `run_${i}`;
        },
        specName: `s${i}`,
        datasetName: `d${i}`,
        ts: "2026-01-01T00:00:00Z",
        passRate: 1,
        meanScore: 1,
        sampleCount: 1,
      }));
      expect(trendSeries(entries as never, new Set())).toHaveLength(runs);
      return count;
    };
    expect(reads(200)).toBe(10 * reads(20));
  });

  test("a run measured with other checks starts a labelled break; one that measured nothing is hollow", () => {
    const row = (runId: string, ts: string, extra: Record<string, unknown> = {}) => ({
      runId,
      specName: "shop",
      specHash: "s",
      datasetName: "cases",
      datasetHash: "d",
      gradersHash: "graders-1",
      passRate: 0.8,
      meanScore: 0.8,
      sampleCount: 5,
      measuredCount: 5,
      ts,
      outDir: `.crewhaus/evals/${runId}`,
      ...extra,
    });
    const entries = [
      row("run_000000000000000a", "2026-11-01T00:00:00Z"),
      row("run_000000000000000b", "2026-11-02T00:00:00Z", { measuredCount: 0, passRate: 0 }),
      row("run_000000000000000c", "2026-11-03T00:00:00Z", { gradersHash: "graders-2" }),
    ];
    const [series] = trendSeries(entries as never, new Set());
    if (series === undefined) throw new Error("no series");
    // The served break names where it starts, eval-report's own shape.
    expect(series.boundaries.map((b) => [b.toRunId, b.changed.map((c) => c.field)])).toEqual([
      ["run_000000000000000c", ["gradersHash"]],
    ]);
    const rows = trendRows(series) as Array<{
      runId: string;
      passRate: string;
      hollow: boolean;
      words: string;
      breakBefore: string | null;
    }>;
    expect(rows.map((r) => [r.runId, r.words, r.hollow, r.breakBefore])).toEqual([
      ["run_000000000000000a", "Measured", false, null],
      ["run_000000000000000b", "Measured nothing: not counted", true, null],
      [
        "run_000000000000000c",
        "Measured",
        false,
        "Measured differently from here on: the checks changed",
      ],
    ]);
    expect(rows[1]?.passRate).toBe("not measured");
  });
});

describe("an agent's baseline moves, as the Quality index lists them", () => {
  test("a move the tool recorded is served and read with its run and its receipt state", async () => {
    const dir = await harness();
    const evals = join(dir, ".crewhaus", "evals");
    mkdirSync(evals, { recursive: true });
    // A clear the tool made: the lineage is no longer pinned.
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
    const [move] = baselineMovesOf(evals);
    expect(move).toMatchObject({ to: null, receipt: null, toolCall: null });
    const words = moveWords(move) as { words: string; chip: string };
    expect(words.words).toBe(
      "Baseline cleared by an agent's tool: shop::smoke (was run run_00000000000000a1); reason reset, agent run run_00000000000000c1",
    );
    expect(words.chip).toBe("Not recorded yet");
    // The sweep writes its receipt; the list then names it.
    await tick(dir);
    const [receipted] = baselineMovesOf(evals);
    expect(receipted?.receipt).toMatch(/^cmd_/);
    expect((moveWords(receipted) as { chip: string }).chip).toBe("Recorded");
  });

  /** One move on `shop::smoke`, recorded now; its digest. */
  function record(evals: string, to: string | null): string {
    const appended = appendBaselineMove(evals, {
      v: 1,
      ts: new Date(NOW).toISOString(),
      lineage: "shop::smoke",
      from: "run_00000000000000a1",
      to,
      reason: "reset",
      cmd: "EvalBaselinePin",
    });
    if (!appended.ok) throw new Error(appended.reason);
    return appended.digest;
  }

  test("the newest move of a record past the read limit is listed first", async () => {
    const evals = join(await harness(), ".crewhaus", "evals");
    const path = join(evals, "baseline-moves.jsonl");
    mkdirSync(evals, { recursive: true });
    writeFileSync(path, "");
    truncateSync(path, 9 * 1024 * 1024);
    appendFileSync(path, "\n");
    record(evals, "run_00000000000000a2");
    record(evals, null);
    expect(baselineMovesOf(evals).map((m) => m.to)).toEqual([null, "run_00000000000000a2"]);
  });

  test("a move known not to have landed is not listed, and one not decided yet is", async () => {
    const evals = join(await harness(), ".crewhaus", "evals");
    mkdirSync(evals, { recursive: true });
    const ts = new Date(NOW).toISOString();
    appendBaselineMoveOutcome(evals, {
      move: record(evals, "run_00000000000000a2"),
      landed: false,
      ts,
    });
    appendBaselineMoveReceipt(evals, {
      v: 1,
      move: record(evals, "run_00000000000000a3"),
      toolCall: "not recorded",
      landed: false,
      ts,
    });
    record(evals, "run_00000000000000a4");
    expect(baselineMovesOf(evals).map((m) => m.to)).toEqual(["run_00000000000000a4"]);
  });
});
