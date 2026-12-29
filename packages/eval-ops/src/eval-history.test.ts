/**
 * Unit tests for the post-eval run-history orchestration (index append,
 * auto-baseline diff, gate exit mapping, promote/no-promote). Fabricated
 * `EvalRunSummary` runs are persisted as `results.json` so `loadRun` works;
 * no LLM/credentials needed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BaselineEntry,
  type RunIndexEntry,
  appendBaselineMove,
  appendBaselineMoveOutcome,
  appendRunIndex,
  clearBaseline,
  getBaseline,
  loadRun,
  pinFromIndexEntry,
  readBaselines,
  readRunIndex,
  resolveBaseline,
  setBaseline,
} from "@crewhaus/eval-report";
import type { EvalRoutingMode, EvalRunSummary, SampleResult } from "@crewhaus/eval-runner";
import {
  type FinishEvalOptions,
  abstainedSampleIds,
  costGateReason,
  datasetFilterMatches,
  finishEvalRun,
  gateRuns,
  routedInstrumentMismatch,
  unionPredecessor,
} from "./eval-history";

const TMP_ROOTS: string[] = [];
function newTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "crewhaus-cli-eval-history-"));
  TMP_ROOTS.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of TMP_ROOTS) rmSync(dir, { recursive: true, force: true });
});

function makeSample(id: string, passed: boolean, score: number): SampleResult {
  return {
    sampleId: id,
    sessionId: `sess_${id.padEnd(16, "0")}`,
    startedAt: "2026-07-01T00:00:00Z",
    endedAt: "2026-07-01T00:00:01Z",
    latencyMs: 100,
    turns: 1,
    tokens: { input: 10, output: 20 },
    model: "claude-opus-4-7",
    agentOutput: passed ? "correct" : "wrong",
    grades: {
      overall: { passed, score, rationale: passed ? "ok" : "wrong answer" },
      perGrader: [{ name: "exact", passed, score, rationale: "" }],
    },
  };
}

function makeSummary(
  runId: string,
  samples: SampleResult[],
  outDir: string,
  p95LatencyMs = 100,
  config: Partial<EvalRunSummary["config"]> = {},
): EvalRunSummary {
  return {
    runId,
    startedAt: "2026-07-01T00:00:00Z",
    endedAt: "2026-07-01T00:00:30Z",
    samples,
    aggregates: {
      passRate: samples.filter((s) => s.grades.overall.passed).length / samples.length,
      meanScore: samples.reduce((sum, s) => sum + s.grades.overall.score, 0) / samples.length,
      p50Turns: 1,
      p95Turns: 1,
      p50LatencyMs: 100,
      p95LatencyMs,
      totalTokens: { input: 10 * samples.length, output: 20 * samples.length },
      errorCount: 0,
    },
    config: {
      specHash: "abc123",
      datasetName: "smoke",
      datasetHash: "d".repeat(64),
      graderNames: ["exact"],
      model: "claude-opus-4-7",
      concurrency: 4,
      ...config,
    },
    outDir,
  };
}

/** Persist a fabricated run so `loadRun(outDir)` succeeds. */
function persistRun(summary: EvalRunSummary): void {
  mkdirSync(summary.outDir, { recursive: true });
  writeFileSync(join(summary.outDir, "results.json"), JSON.stringify(summary, null, 2));
}

type Ctx = {
  root: string;
  evalsDir: string;
  lines: string[];
  write: (line: string) => void;
  warnings: string[];
  warn: (line: string) => void;
};

function newCtx(): Ctx {
  const root = newTempRoot();
  const lines: string[] = [];
  const warnings: string[] = [];
  return {
    root,
    evalsDir: join(root, ".crewhaus", "evals"),
    lines,
    write: (line) => lines.push(line),
    warnings,
    warn: (line) => warnings.push(line),
  };
}

function makeRun(
  ctx: Ctx,
  runId: string,
  samples: SampleResult[],
  config: Partial<EvalRunSummary["config"]> = {},
  p95LatencyMs = 100,
) {
  const summary = makeSummary(runId, samples, join(ctx.root, runId), p95LatencyMs, config);
  persistRun(summary);
  return summary;
}

async function finish(
  ctx: Ctx,
  summary: EvalRunSummary,
  opts: {
    gateRequested?: boolean;
    promote?: boolean;
    datasetHash?: string;
    specSource?: string;
    costUsd?: number;
    agentCostUsd?: number;
    judgeCostUsd?: number;
    maxP95LatencyMs?: number;
    maxCostUsd?: number;
    armId?: string;
    routing?: EvalRoutingMode;
    rebaseline?: boolean;
    ownerCheck?: FinishEvalOptions["ownerCheck"];
    notAPerson?: string;
    regradeBaseline?: FinishEvalOptions["regradeBaseline"];
    onLine?: (line: string) => void;
  } = {},
) {
  return finishEvalRun({
    summary,
    specName: "concierge",
    ...(opts.specSource !== undefined ? { specSource: opts.specSource } : {}),
    datasetHash: opts.datasetHash ?? "d".repeat(64),
    outDir: summary.outDir,
    gateRequested: opts.gateRequested ?? false,
    promote: opts.promote ?? true,
    evalsDir: ctx.evalsDir,
    write: (line) => {
      ctx.write(line);
      opts.onLine?.(line);
    },
    warn: ctx.warn,
    ...(opts.costUsd !== undefined ? { costUsd: opts.costUsd } : {}),
    ...(opts.agentCostUsd !== undefined ? { agentCostUsd: opts.agentCostUsd } : {}),
    ...(opts.judgeCostUsd !== undefined ? { judgeCostUsd: opts.judgeCostUsd } : {}),
    ...(opts.maxP95LatencyMs !== undefined ? { maxP95LatencyMs: opts.maxP95LatencyMs } : {}),
    ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
    ...(opts.armId !== undefined ? { armId: opts.armId } : {}),
    ...(opts.routing !== undefined ? { routing: opts.routing } : {}),
    ...(opts.rebaseline === true
      ? { rebaseline: { reason: "instrument-changed", cmd: "crewhaus eval --rebaseline" } as const }
      : {}),
    ...(opts.ownerCheck !== undefined ? { ownerCheck: opts.ownerCheck } : {}),
    ...(opts.notAPerson !== undefined ? { notAPerson: opts.notAPerson } : {}),
    ...(opts.regradeBaseline !== undefined ? { regradeBaseline: opts.regradeBaseline } : {}),
  });
}

describe("finishEvalRun — index + baseline lifecycle", () => {
  test("first run appends an index entry and pins the baseline", async () => {
    const ctx = newCtx();
    const run = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    const result = await finish(ctx, run);
    expect(result.gateFailed).toBe(false);

    const index = readRunIndex(ctx.evalsDir);
    expect(index).toHaveLength(1);
    expect(index[0]).toMatchObject({
      runId: "run_aaaa1111aaaa1111",
      specName: "concierge",
      specHash: "abc123",
      datasetName: "smoke",
      datasetHash: "d".repeat(64),
      passRate: 1,
      sampleCount: 1,
      ts: "2026-07-01T00:00:30Z",
      outDir: run.outDir,
    });
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
    expect(ctx.lines.join("\n")).toContain("baseline set: run_aaaa1111aaaa1111");
  });

  test("first run with --no-promote records the index but pins nothing", async () => {
    const ctx = newCtx();
    const run = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    const result = await finish(ctx, run, { promote: false });
    expect(result.gateFailed).toBe(false);
    expect(readRunIndex(ctx.evalsDir)).toHaveLength(1);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)).toBeUndefined();
    expect(ctx.lines.join("\n")).toContain("--no-promote");
  });

  test("gate pass auto-promotes the new run to baseline", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [
      makeSample("a", true, 1),
      makeSample("b", false, 0),
    ]);
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [
      makeSample("a", true, 1),
      makeSample("b", true, 1), // recovery
    ]);
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result.gateFailed).toBe(false);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_bbbb2222bbbb2222");
    const out = ctx.lines.join("\n");
    expect(out).toContain("vs baseline run_aaaa1111aaaa1111");
    expect(out).toContain("recoveries=1");
    expect(out).toContain("gate: PASS");
    expect(readRunIndex(ctx.evalsDir)).toHaveLength(2);
  });

  test("gate pass with --no-promote keeps the old pin", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    const result = await finish(ctx, next, { promote: false });
    expect(result.gateFailed).toBe(false);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
    expect(ctx.lines.join("\n")).toContain("baseline kept: run_aaaa1111aaaa1111 (--no-promote)");
  });

  test("regression fails the gate, never promotes, and maps to exit when --gate", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [
      makeSample("a", true, 1),
      makeSample("b", true, 1),
    ]);
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [
      makeSample("a", true, 1),
      makeSample("b", false, 0), // regression
    ]);
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result.gateFailed).toBe(true);
    expect(result.gateReason).toMatch(/pass-rate dropped/);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
    const out = ctx.lines.join("\n");
    expect(out).toContain("gate: FAIL");
    expect(out).toContain("regression: b");
  });

  test("regression without --gate still keeps the baseline but exits clean", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", false, 0)]);
    const result = await finish(ctx, next, { gateRequested: false });
    expect(result.gateFailed).toBe(false);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
    expect(ctx.lines.join("\n")).toContain("gate: FAIL");
  });

  test("a baseline case missing from the run is not comparable: --gate fails, naming it, and the pin is kept", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [
      makeSample("a", true, 1),
      makeSample("b", true, 1),
    ]);
    await finish(ctx, prev);
    // Sample "b" replaced by "c", and it fails.
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [
      makeSample("a", true, 1),
      makeSample("c", false, 0),
    ]);
    const before = readFileSync(join(ctx.evalsDir, "baselines.json"), "utf8");
    const result = await finish(ctx, next, { gateRequested: true, datasetHash: "e".repeat(64) });
    expect(result).toMatchObject({ gateFailed: true, notComparable: "cases_removed" });
    expect(result.gateReason).toContain("not comparable with baseline run_aaaa1111aaaa1111");
    const out = ctx.lines.join("\n");
    expect(out).toContain("[eval]   cases: b");
    expect(out).toContain("--rebaseline --reason cases-changed");
    expect(out).toContain("[eval] baseline kept: run_aaaa1111aaaa1111");
    expect(readFileSync(join(ctx.evalsDir, "baselines.json"), "utf8")).toBe(before);
  });

  test("a baseline case missing from the run pins nothing with --no-promote either", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("z", true, 1)]);
    const result = await finish(ctx, next, { promote: false });
    expect(result).toEqual({ gateFailed: false, notComparable: "cases_removed" });
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("an unreadable baseline run is not comparable: --gate fails and the pin is kept", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, prev);
    rmSync(prev.outDir, { recursive: true, force: true });
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result).toMatchObject({ gateFailed: true, notComparable: "baseline_unreadable" });
    expect(ctx.lines.join("\n")).toContain("--rebaseline --reason baseline-unreadable");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("without --gate the same not-comparable lines print and the run exits clean", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, prev);
    rmSync(prev.outDir, { recursive: true, force: true });
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    const result = await finish(ctx, next, { gateRequested: false });
    expect(result).toEqual({ gateFailed: false, notComparable: "baseline_unreadable" });
    expect(ctx.lines.join("\n")).toContain("not comparable with baseline run_aaaa1111aaaa1111");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });
});

// The ops review: eval-report now refuses a history write through a link,
// and finishEvalRun let that HistoryWriteError escape AFTER the run was paid
// for, even after printing "gate: PASS", so `crewhaus eval --gate` exited
// non-zero on a passing gate. A refusal is a warning with its remedy.
describe("finishEvalRun — a refused history write never loses the verdict", () => {
  test("a linked baselines.json: the gate still passes, and the pin is a warning", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, prev);
    // Pins moved to a tracked file and linked back, inside the project.
    const tracked = join(ctx.root, "baselines.tracked.json");
    renameSync(join(ctx.evalsDir, "baselines.json"), tracked);
    symlinkSync(tracked, join(ctx.evalsDir, "baselines.json"));
    const pinsBefore = readFileSync(tracked, "utf8");
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result.gateFailed).toBe(false);
    expect(ctx.lines.join("\n")).toContain("gate: PASS");
    expect(ctx.warnings.filter((w) => w.includes("baseline not set"))).toHaveLength(1);
    expect(ctx.warnings.join("\n")).toContain("refusing to write baselines.json");
    // Nothing was written through the link.
    expect(readFileSync(tracked, "utf8")).toBe(pinsBefore);
  });

  test("a .crewhaus linked out of the project: the run is not recorded, and still gated", async () => {
    const ctx = newCtx();
    const shared = newTempRoot();
    mkdirSync(join(shared, "evals"), { recursive: true });
    symlinkSync(shared, join(ctx.root, ".crewhaus"));
    const run = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    const result = await finish(ctx, run, { gateRequested: true });
    expect(result.gateFailed).toBe(false);
    expect(ctx.warnings.filter((w) => w.includes("was not recorded"))).toHaveLength(1);
    expect(ctx.warnings.filter((w) => w.includes("baseline not set"))).toHaveLength(1);
    expect(ctx.warnings.join("\n")).toContain("real directories inside the project");
    expect(readdirSync(join(shared, "evals"))).toEqual([]);
  });
});

describe("finishEvalRun — spec-source collision detection", () => {
  test("records specSource on the index entry and baseline pin", async () => {
    const ctx = newCtx();
    const run = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, run, { specSource: "/repo/billing/crewhaus.yaml" });
    expect(readRunIndex(ctx.evalsDir)[0]?.specSource).toBe("/repo/billing/crewhaus.yaml");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.specSource).toBe(
      "/repo/billing/crewhaus.yaml",
    );
  });

  test("a DIFFERENT spec file sharing the name warns but still gates", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, prev, { specSource: "/repo/billing/crewhaus.yaml" });
    // A different spec file, same `name:` (concierge) and dataset (smoke).
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    const result = await finish(ctx, next, {
      gateRequested: true,
      specSource: "/repo/support/crewhaus.yaml",
    });
    expect(result.gateFailed).toBe(false);
    const warned = ctx.warnings.join("\n");
    expect(warned).toContain("pinned by a different spec file");
    expect(warned).toContain("/repo/billing/crewhaus.yaml");
    expect(warned).toContain("/repo/support/crewhaus.yaml");
    // The lineage is NOT re-keyed — the gate still ran against the pin.
    expect(ctx.lines.join("\n")).toContain("vs baseline run_aaaa1111aaaa1111");
  });

  test("the SAME spec file, edited (same path), does NOT warn — that IS the gate", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, prev, { specSource: "/repo/billing/crewhaus.yaml" });
    // Same path (an instruction edit changes specHash, not the source path).
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    await finish(ctx, next, { specSource: "/repo/billing/crewhaus.yaml" });
    expect(ctx.warnings.join("\n")).not.toContain("different spec file");
  });

  test("no warning when the baseline lacks specSource (older CLI pinned it)", async () => {
    const ctx = newCtx();
    // Baseline pinned by an old CLI (no specSource recorded).
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    await finish(ctx, next, { specSource: "/repo/support/crewhaus.yaml" });
    expect(ctx.warnings.join("\n")).not.toContain("different spec file");
  });

  test("no warning when THIS run lacks specSource but the baseline has one", async () => {
    // The symmetric back-compat direction (guard 1): a caller that doesn't
    // pass specSource must never trip the warning, even against a pin that
    // recorded one.
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, prev, { specSource: "/repo/billing/crewhaus.yaml" });
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    await finish(ctx, next); // no specSource
    expect(ctx.warnings.join("\n")).not.toContain("different spec file");
  });
});

describe("finishEvalRun — measurement-instrument guard (NEW-HUNT-1)", () => {
  test("records gradersHash/judgeModel on the index entry and baseline pin", async () => {
    const ctx = newCtx();
    const run = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
      gradersHash: "g-hash-1",
      judgeModel: "judge-model-a",
    });
    await finish(ctx, run);
    expect(readRunIndex(ctx.evalsDir)[0]).toMatchObject({
      gradersHash: "g-hash-1",
      judgeModel: "judge-model-a",
    });
    const pin = getBaseline("concierge", "smoke", ctx.evalsDir);
    expect(pin?.gradersHash).toBe("g-hash-1");
    expect(pin?.judgeModel).toBe("judge-model-a");
  });

  test("a gradersHash change vs the pinned baseline is not comparable: --gate fails and the pin is kept", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
      gradersHash: "g-hash-1",
    });
    await finish(ctx, prev);
    // Same dataset and cases, but the rubric changed and the sample now fails.
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", false, 0)], {
      gradersHash: "g-hash-2",
    });
    const before = readFileSync(join(ctx.evalsDir, "baselines.json"), "utf8");
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result).toMatchObject({ gateFailed: true, notComparable: "instrument" });
    const out = ctx.lines.join("\n");
    expect(out).toContain("not comparable with baseline run_aaaa1111aaaa1111");
    expect(out).toContain("[eval]   gradersHash: g-hash-1 → g-hash-2");
    expect(out).toContain("--rebaseline --reason instrument-changed");
    expect(out).not.toContain("regression: a");
    expect(readFileSync(join(ctx.evalsDir, "baselines.json"), "utf8")).toBe(before);
  });

  test("a judgeModel change vs the pinned baseline is not comparable", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
      gradersHash: "g-hash-1",
      judgeModel: "judge-model-a",
    });
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", false, 0)], {
      gradersHash: "g-hash-1",
      judgeModel: "judge-model-b",
    });
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result).toMatchObject({ gateFailed: true, notComparable: "instrument" });
    expect(ctx.lines.join("\n")).toContain("judgeModel: judge-model-a → judge-model-b");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.judgeModel).toBe("judge-model-a");
  });

  test("a judge pinned on one side only is an instrument change", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
      gradersHash: "g-hash-1",
      judgeModel: "judge-model-a",
    });
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
      gradersHash: "g-hash-1",
    });
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result).toMatchObject({ gateFailed: true, notComparable: "instrument" });
    expect(ctx.lines.join("\n")).toContain("judgeModel: judge-model-a → (none)");
  });

  test("an instrument change with --no-promote prints the same lines and keeps the old pin", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
      gradersHash: "g-hash-1",
    });
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
      gradersHash: "g-hash-2",
    });
    const result = await finish(ctx, next, { promote: false });
    expect(result).toEqual({ gateFailed: false, notComparable: "instrument" });
    expect(ctx.lines.join("\n")).toContain("gradersHash: g-hash-1 → g-hash-2");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("a baseline without a gradersHash gates normally against a run that has one", async () => {
    const ctx = newCtx();
    // A baseline recorded without the graders hash.
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", false, 0)], {
      gradersHash: "g-hash-2",
    });
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result.gateFailed).toBe(true);
    expect(result.notComparable).toBeUndefined();
    expect(ctx.lines.join("\n")).toContain("vs baseline run_aaaa1111aaaa1111");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("a run without a gradersHash gates normally against a pin that has one", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
      gradersHash: "g-hash-1",
    });
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    const result = await finish(ctx, next);
    expect(result.gateFailed).toBe(false);
    expect(ctx.lines.join("\n")).toContain("gate: PASS");
  });

  test("an unchanged instrument gates normally — genuine regressions still fail", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
      gradersHash: "g-hash-1",
      judgeModel: "judge-model-a",
    });
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", false, 0)], {
      gradersHash: "g-hash-1",
      judgeModel: "judge-model-a",
    });
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result.gateFailed).toBe(true);
    expect(ctx.warnings.join("\n")).not.toContain("measurement instrument");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });
});

describe("gateRuns — strict defaults", () => {
  const out = "/unused";

  test("identical or improved runs pass", () => {
    const prev = makeSummary("run_aaaa1111aaaa1111", [makeSample("a", true, 1)], out);
    const next = makeSummary("run_bbbb2222bbbb2222", [makeSample("a", true, 1)], out);
    expect(gateRuns(prev, next).verdict).toBe("pass");
  });

  test("any pass-rate drop fails (threshold 0)", () => {
    const prev = makeSummary(
      "run_aaaa1111aaaa1111",
      Array.from({ length: 20 }, (_, i) => makeSample(`s${i}`, true, 1)),
      out,
    );
    // One flip out of 20 = a 5% drop — inside regression-runner's default
    // 0.05 threshold, but the strict gate must still fail it.
    const next = makeSummary(
      "run_bbbb2222bbbb2222",
      Array.from({ length: 20 }, (_, i) => makeSample(`s${i}`, i !== 0, i === 0 ? 0 : 1)),
      out,
    );
    const verdict = gateRuns(prev, next);
    expect(verdict.verdict).toBe("fail");
    expect(verdict.reason).toMatch(/pass-rate dropped/);
  });

  test("sample regression hidden by a flat pass rate still fails", () => {
    const prev = makeSummary(
      "run_aaaa1111aaaa1111",
      [makeSample("a", true, 1), makeSample("b", false, 0)],
      out,
    );
    const next = makeSummary(
      "run_bbbb2222bbbb2222",
      [makeSample("a", false, 0), makeSample("b", true, 1)],
      out,
    );
    const verdict = gateRuns(prev, next);
    expect(verdict.verdict).toBe("fail");
    expect(verdict.reason).toContain("a");
    expect(verdict.report.regressions).toHaveLength(1);
    expect(verdict.report.recoveries).toHaveLength(1);
  });

  test("F7: latency is NOT gated by default — the gate is pass-rate/flip-only, as documented", () => {
    // Pre-fix this inherited regression-runner's +5000ms p95 default and
    // failed runs the --gate help text said would pass.
    const prev = makeSummary("run_aaaa1111aaaa1111", [makeSample("a", true, 1)], out, 100);
    const next = makeSummary("run_bbbb2222bbbb2222", [makeSample("a", true, 1)], out, 60_000);
    expect(gateRuns(prev, next).verdict).toBe("pass");
  });

  test("caller can still opt INTO latency gating with an explicit threshold", () => {
    const prev = makeSummary("run_aaaa1111aaaa1111", [makeSample("a", true, 1)], out, 100);
    const next = makeSummary("run_bbbb2222bbbb2222", [makeSample("a", true, 1)], out, 6000);
    const verdict = gateRuns(prev, next, { latencyThreshold: 5000 });
    expect(verdict.verdict).toBe("fail");
    expect(verdict.reason).toMatch(/latency/);
    expect(gateRuns(prev, next, { latencyThreshold: 10_000 }).verdict).toBe("pass");
  });
});

/** A3 — an abstained sample result: placeholders + the abstained flag. */
function makeAbstained(id: string): SampleResult {
  const base = makeSample(id, false, 0);
  return {
    ...base,
    grades: {
      overall: { passed: false, score: 0, rationale: "judge abstained", abstained: true },
      perGrader: [
        { name: "quality", passed: false, score: 0, rationale: "abstain", abstained: true },
      ],
    },
  };
}

/** Patch a summary's aggregates the way the runner would for abstention:
 *  abstained samples leave the pass-rate denominator + fill needsHuman. */
function withAbstainAggregates(summary: EvalRunSummary): EvalRunSummary {
  const abstained = summary.samples.filter((s) => s.grades.overall.abstained === true);
  const graded = summary.samples.length - abstained.length;
  const passed = summary.samples.filter((s) => s.grades.overall.passed).length;
  return {
    ...summary,
    aggregates: {
      ...summary.aggregates,
      passRate: graded === 0 ? 0 : passed / graded,
      ...(abstained.length > 0
        ? {
            needsHuman: abstained.length,
            needsHumanSampleIds: abstained.map((s) => s.sampleId),
          }
        : {}),
    },
  };
}

describe("gateRuns — abstained samples leave the flip comparison (A3)", () => {
  const out = "/unused";

  test("abstainedSampleIds unions both runs; old records contribute nothing", () => {
    const prev = makeSummary("run_aaaa1111aaaa1111", [makeSample("a", true, 1)], out);
    const next = makeSummary(
      "run_bbbb2222bbbb2222",
      [makeSample("a", true, 1), makeAbstained("b")],
      out,
    );
    expect([...abstainedSampleIds(prev, next)]).toEqual(["b"]);
    expect(abstainedSampleIds(prev, prev).size).toBe(0);
  });

  test("pass → abstained is NOT a regression: the gate passes", () => {
    const prev = makeSummary(
      "run_aaaa1111aaaa1111",
      [makeSample("a", true, 1), makeSample("b", true, 1)],
      out,
    );
    const next = withAbstainAggregates(
      makeSummary("run_bbbb2222bbbb2222", [makeSample("a", true, 1), makeAbstained("b")], out),
    );
    const verdict = gateRuns(prev, next);
    expect(verdict.verdict).toBe("pass");
    expect(verdict.report.regressions).toHaveLength(0);
  });

  test("abstained in the PREV run is excluded the same way", () => {
    const prev = withAbstainAggregates(
      makeSummary("run_aaaa1111aaaa1111", [makeSample("a", true, 1), makeAbstained("b")], out),
    );
    // b now honestly fails — but its baseline verdict was UNKNOWN, so this
    // is not a flip the gate may count.
    const next = withAbstainAggregates(
      makeSummary(
        "run_bbbb2222bbbb2222",
        [makeSample("a", true, 1), makeSample("b", false, 0)],
        out,
      ),
    );
    // Both sides' recorded pass rates are 1/1 vs 1/2 — the pass-RATE
    // criterion still sees the honest drop and fails; the flip list must
    // still exclude b.
    const verdict = gateRuns(prev, next);
    expect(verdict.report.regressions).toHaveLength(0);
    expect(verdict.verdict).toBe("fail");
    expect(verdict.reason).toMatch(/pass-rate dropped/);
  });

  test("a REAL regression beside an abstained sample still fails on the flip", () => {
    const prev = makeSummary(
      "run_aaaa1111aaaa1111",
      [makeSample("a", true, 1), makeSample("b", true, 1), makeSample("c", false, 0)],
      out,
    );
    const next = withAbstainAggregates(
      makeSummary(
        "run_bbbb2222bbbb2222",
        [makeSample("a", false, 0), makeAbstained("b"), makeSample("c", true, 1)],
        out,
      ),
    );
    const verdict = gateRuns(prev, next);
    expect(verdict.verdict).toBe("fail");
    expect(verdict.report.regressions.map((r) => r.sampleId)).toEqual(["a"]);
  });
});

describe("finishEvalRun — abstained exclusion note (A3)", () => {
  test("says which samples were excluded from the flip comparison, then gates", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [
      makeSample("a", true, 1),
      makeSample("b", true, 1),
    ]);
    await finish(ctx, prev);

    const next = withAbstainAggregates(
      makeSummary(
        "run_bbbb2222bbbb2222",
        [makeSample("a", true, 1), makeAbstained("b")],
        join(ctx.root, "run_bbbb2222bbbb2222"),
      ),
    );
    persistRun(next);
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result.gateFailed).toBe(false);
    const output = ctx.lines.join("\n");
    expect(output).toContain("excluding 1 abstained sample(s) from the flip comparison: [b]");
    expect(output).toContain("[eval] gate: PASS");
  });
});

describe("finishEvalRun — retried count + zero-sample belt (F12 / F6)", () => {
  test("F12: the index entry records how many samples were retried", async () => {
    const ctx = newCtx();
    const samples: SampleResult[] = [
      makeSample("a", true, 1),
      { ...makeSample("b", true, 1), retried: true },
      { ...makeSample("c", false, 0), retried: true },
    ];
    const run = makeRun(ctx, "run_aaaa1111aaaa1111", samples);
    await finish(ctx, run);
    const index = readRunIndex(ctx.evalsDir);
    expect(index).toHaveLength(1);
    expect(index[0]?.retriedCount).toBe(2);
  });

  test("F12: no retries → retriedCount 0", async () => {
    const ctx = newCtx();
    const run = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, run);
    expect(readRunIndex(ctx.evalsDir)[0]?.retriedCount).toBe(0);
  });

  test("F6 belt: a 0-sample run throws loudly and records NOTHING (no index entry, no baseline)", async () => {
    const ctx = newCtx();
    const summary = makeSummary("run_zero000000000000", [], join(ctx.root, "run-zero"));
    persistRun(summary);
    await expect(finish(ctx, summary)).rejects.toThrow(/0-sample/);
    expect(readRunIndex(ctx.evalsDir)).toHaveLength(0);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)).toBeUndefined();
  });
});

describe("finishEvalRun — C30 latency/cost gate thresholds + additive ops fields", () => {
  test("index entry + baseline pin record p95LatencyMs and costUsd (additive)", async () => {
    const ctx = newCtx();
    const run = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {}, 350);
    await finish(ctx, run, { costUsd: 1.25 });
    const entry = readRunIndex(ctx.evalsDir)[0];
    expect(entry?.p95LatencyMs).toBe(350);
    expect(entry?.costUsd).toBe(1.25);
    const pin = getBaseline("concierge", "smoke", ctx.evalsDir);
    expect(pin?.p95LatencyMs).toBe(350);
    expect(pin?.costUsd).toBe(1.25);
  });

  test("C35 — the gated cost is the TOTAL, with the halves recorded beside it", async () => {
    // The failure this closes: a judge-heavy run printed `total=$4.10` and
    // still passed `--max-cost-usd 2.00`, because the gate only ever saw the
    // agent half — and history pinned the agent half forever.
    const ctx = newCtx();
    // The cost ceiling is checked on the baseline-comparison path, so pin one.
    const first = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, first);
    const run = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    const gated = await finish(ctx, run, {
      gateRequested: true,
      costUsd: 4.1,
      agentCostUsd: 1.8,
      judgeCostUsd: 2.3,
      maxCostUsd: 2,
    });
    expect(gated.gateFailed).toBe(true);
    expect(gated.gateReason).toMatch(/\$4\.1000 exceeded --max-cost-usd \$2\.0000/);
    const entry = readRunIndex(ctx.evalsDir).find((e) => e.runId === "run_bbbb2222bbbb2222");
    expect(entry?.costUsd).toBe(4.1);
    expect(entry?.agentCostUsd).toBe(1.8);
    expect(entry?.judgeCostUsd).toBe(2.3);
  });

  test("NEW-HUNT-4 — pinning a cassette-REPLAYED run warns at the pin", async () => {
    const ctx = newCtx();
    const run = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
      toolRecording: { mode: "replay", dir: "/abs/cassette", recordingHash: "h".repeat(64) },
    });
    await finish(ctx, run);
    // Still pinnable (a replayed run is a real, reproducible measurement) —
    // but never silently: later LIVE runs would be gated against frozen
    // tool results, and only run.json used to know.
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
    expect(ctx.warnings.join("\n")).toContain("pinning a REPLAYED run");
    expect(ctx.warnings.join("\n")).toContain("/abs/cassette");
    // …and the index entry says so too, so `eval-report history` can mark it.
    expect(readRunIndex(ctx.evalsDir)[0]?.replayed).toBe(true);
  });

  test("a LIVE run neither warns nor gains the replayed marker", async () => {
    const ctx = newCtx();
    const run = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, run);
    expect(ctx.warnings.join("\n")).not.toContain("REPLAYED");
    const entry = readRunIndex(ctx.evalsDir)[0];
    expect(entry !== undefined && "replayed" in entry).toBe(false);
  });

  test("unknown cost records no costUsd field (tolerant of absence)", async () => {
    const ctx = newCtx();
    const run = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, run);
    const entry = readRunIndex(ctx.evalsDir)[0];
    expect(entry !== undefined && "costUsd" in entry).toBe(false);
    const pin = getBaseline("concierge", "smoke", ctx.evalsDir);
    expect(pin !== undefined && "costUsd" in pin).toBe(false);
  });

  test("--max-p95-latency-ms fails the gate when p95 rose past it — and passes inside it", async () => {
    // Fail side of the line: rise of 400ms > threshold 300ms.
    const ctxA = newCtx();
    const prevA = makeRun(ctxA, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {}, 100);
    await finish(ctxA, prevA);
    const nextA = makeRun(ctxA, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {}, 500);
    const failed = await finish(ctxA, nextA, { gateRequested: true, maxP95LatencyMs: 300 });
    expect(failed.gateFailed).toBe(true);
    expect(failed.gateReason).toMatch(/latency/);
    // Fail → never promote.
    expect(getBaseline("concierge", "smoke", ctxA.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");

    // Pass side: the same rise under threshold 600ms.
    const ctxB = newCtx();
    const prevB = makeRun(ctxB, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {}, 100);
    await finish(ctxB, prevB);
    const nextB = makeRun(ctxB, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {}, 500);
    const passed = await finish(ctxB, nextB, { gateRequested: true, maxP95LatencyMs: 600 });
    expect(passed.gateFailed).toBe(false);
    expect(ctxB.lines.join("\n")).toContain("[eval] gate: PASS");
    expect(getBaseline("concierge", "smoke", ctxB.evalsDir)?.runId).toBe("run_bbbb2222bbbb2222");
  });

  test("absent flags keep today's behavior — a huge latency rise still passes", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {}, 100);
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {}, 60_000);
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result.gateFailed).toBe(false);
    expect(ctx.lines.join("\n")).toContain("[eval] gate: PASS");
  });

  test("--max-cost-usd fails the gate when the run cost exceeds it — and passes at the ceiling", async () => {
    const ctxA = newCtx();
    const prevA = makeRun(ctxA, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctxA, prevA);
    const nextA = makeRun(ctxA, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    const failed = await finish(ctxA, nextA, {
      gateRequested: true,
      costUsd: 2.5,
      maxCostUsd: 2,
    });
    expect(failed.gateFailed).toBe(true);
    expect(failed.gateReason).toContain("run cost $2.5000 exceeded --max-cost-usd $2.0000");
    expect(getBaseline("concierge", "smoke", ctxA.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");

    // AT the ceiling is within budget — only exceeding it fails.
    const ctxB = newCtx();
    const prevB = makeRun(ctxB, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctxB, prevB);
    const nextB = makeRun(ctxB, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    const passed = await finish(ctxB, nextB, { gateRequested: true, costUsd: 2, maxCostUsd: 2 });
    expect(passed.gateFailed).toBe(false);
    expect(ctxB.lines.join("\n")).toContain("[eval] gate: PASS");
  });

  test("--max-cost-usd with an unknown run cost warns and does not gate", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    const result = await finish(ctx, next, { gateRequested: true, maxCostUsd: 2 });
    expect(result.gateFailed).toBe(false);
    expect(ctx.warnings.join("\n")).toContain("cost gate not applied");
    expect(ctx.lines.join("\n")).toContain("[eval] gate: PASS");
  });

  test("a regression AND a cost breach compose into one joined FAIL reason", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [
      makeSample("a", true, 1),
      makeSample("b", true, 1),
    ]);
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [
      makeSample("a", true, 1),
      makeSample("b", false, 0),
    ]);
    const result = await finish(ctx, next, {
      gateRequested: true,
      costUsd: 3,
      maxCostUsd: 1,
    });
    expect(result.gateFailed).toBe(true);
    expect(result.gateReason).toMatch(/pass-rate dropped/);
    expect(result.gateReason).toContain("; run cost $3.0000 exceeded --max-cost-usd $1.0000");
  });

  test("costGateReason: undefined off both sides, reason only past the ceiling", () => {
    expect(costGateReason(undefined, undefined)).toBeUndefined();
    expect(costGateReason(5, undefined)).toBeUndefined();
    expect(costGateReason(undefined, 5)).toBeUndefined();
    expect(costGateReason(4.9999, 5)).toBeUndefined();
    expect(costGateReason(5, 5)).toBeUndefined();
    expect(costGateReason(5.0001, 5)).toContain("exceeded --max-cost-usd");
  });
});

describe("finishEvalRun — a run that measured nothing never becomes a baseline", () => {
  const errored = (id: string): SampleResult => ({
    ...makeSample(id, false, 0),
    error: "invoker crashed",
  });

  test("a first run in which every case errored pins nothing, says so, and fails --gate", async () => {
    const ctx = newCtx();
    const summary = makeSummary(
      "run_aaaa1111aaaa1111",
      [errored("a"), errored("b")],
      join(ctx.root, "evals", "run_aaaa1111aaaa1111"),
    );
    persistRun(summary);
    const result = await finish(ctx, summary, { gateRequested: true });
    expect(result).toMatchObject({ gateFailed: true, notComparable: "nothing_measured" });
    expect(result.gateReason).toContain("nothing was measured");
    expect(ctx.lines).toContain(
      "[eval] gate: FAIL — nothing was measured — none of the 2 case(s) produced a verdict about the spec",
    );
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)).toBeUndefined();
    expect(ctx.lines).toContain(
      "[eval] run measured nothing — baseline not pinned (first run for concierge/smoke)",
    );
    expect(readRunIndex(ctx.evalsDir)[0]).toMatchObject({ errorCount: 2, measuredCount: 0 });
  });

  test("--no-promote on such a run reads the same: the refusal comes first", async () => {
    const ctx = newCtx();
    const summary = makeSummary(
      "run_aaaa1111aaaa1111",
      [errored("a")],
      join(ctx.root, "evals", "run_aaaa1111aaaa1111"),
    );
    persistRun(summary);
    await finish(ctx, summary, { promote: false });
    expect(ctx.lines.join("\n")).toContain("run measured nothing — baseline not pinned");
    expect(ctx.lines.join("\n")).not.toContain("--no-promote");
  });

  test("a clean run's pin is byte for byte the shared builder's", async () => {
    const ctx = newCtx();
    const summary = makeSummary(
      "run_aaaa1111aaaa1111",
      [makeSample("a", true, 1)],
      join(ctx.root, "evals", "run_aaaa1111aaaa1111"),
    );
    persistRun(summary);
    await finish(ctx, summary, {});
    const row = readRunIndex(ctx.evalsDir)[0] as RunIndexEntry;
    const expected = pinFromIndexEntry(row, row.ts);
    if (!expected.ok) throw new Error("expected a pin");
    const written = JSON.parse(readFileSync(join(ctx.evalsDir, "baselines.json"), "utf8"));
    expect(JSON.stringify(written["concierge::smoke"])).toBe(JSON.stringify(expected.pin));
  });
});

describe("finishEvalRun — partial (budget-exhausted) runs never become baselines (NEW-HUNT-3)", () => {
  /** A budget-aborted run: `completed` samples ran, the rest were recorded
   *  as synthetic errors by the runner before the summary was built. */
  function makePartialRun(
    ctx: Ctx,
    runId: string,
    samples: SampleResult[],
    completedSamples: number,
    config: Partial<EvalRunSummary["config"]> = {},
  ): EvalRunSummary {
    const base = makeSummary(runId, samples, join(ctx.root, runId), 100, config);
    const summary: EvalRunSummary = {
      ...base,
      partial: {
        reason: "budget_exhausted",
        completedSamples,
        totalSamples: samples.length,
        spentUsd: 1.25,
        budgetUsd: 1,
      },
    };
    persistRun(summary);
    return summary;
  }

  test("a partial FIRST run is indexed (marked partial), pins NO baseline and fails --gate", async () => {
    const ctx = newCtx();
    // Sample "b" never ran — the runner recorded it as an errored fail.
    const run = makePartialRun(
      ctx,
      "run_aaaa1111aaaa1111",
      [makeSample("a", true, 1), makeSample("b", false, 0)],
      1,
    );
    const result = await finish(ctx, run, { gateRequested: true });
    expect(result).toMatchObject({ gateFailed: true, notComparable: "partial" });
    const index = readRunIndex(ctx.evalsDir);
    expect(index).toHaveLength(1);
    expect(index[0]?.partial).toBe(true);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)).toBeUndefined();
    expect(ctx.lines.join("\n")).toContain("partial run (budget exhausted) — baseline not pinned");
  });

  test("a full run's index entry carries NO partial field (additive)", async () => {
    const ctx = newCtx();
    await finish(ctx, makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]));
    expect(readRunIndex(ctx.evalsDir)[0]?.partial).toBeUndefined();
  });

  test("a partial run never PROMOTES — even when its aborted samples were already failing in the baseline", async () => {
    const ctx = newCtx();
    // Baseline: a passes, b fails. The partial run aborts b (also a fail):
    // no flip, flat pass rate — pre-fix this read gate-PASS and promoted.
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [
      makeSample("a", true, 1),
      makeSample("b", false, 0),
    ]);
    await finish(ctx, prev);
    const next = makePartialRun(
      ctx,
      "run_bbbb2222bbbb2222",
      [makeSample("a", true, 1), makeSample("b", false, 0)],
      1,
    );
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result.gateFailed).toBe(true);
    expect(result.gateReason).toMatch(/partial \(budget exhausted after 1\/2 samples\)/);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
    const out = ctx.lines.join("\n");
    expect(out).toContain("gate: FAIL");
    expect(out).toContain("baseline kept: run_aaaa1111aaaa1111");
  });

  test("without --gate a partial run still fails the printed verdict and keeps the baseline", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [
      makeSample("a", true, 1),
      makeSample("b", false, 0),
    ]);
    await finish(ctx, prev);
    const next = makePartialRun(
      ctx,
      "run_bbbb2222bbbb2222",
      [makeSample("a", true, 1), makeSample("b", false, 0)],
      1,
    );
    const result = await finish(ctx, next, { gateRequested: false });
    expect(result.gateFailed).toBe(false); // --gate absent → clean exit, as ever
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
    expect(ctx.lines.join("\n")).toContain("gate: FAIL");
  });

  test("a partial run with a changed instrument is held to the partial rule first, and pins nothing", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
      gradersHash: "g1".repeat(32),
    });
    await finish(ctx, prev);
    const next = makePartialRun(
      ctx,
      "run_bbbb2222bbbb2222",
      [makeSample("a", true, 1), makeSample("b", false, 0)],
      1,
      { gradersHash: "g2".repeat(32) },
    );
    const result = await finish(ctx, next);
    expect(result.gateFailed).toBe(false);
    // Old pin survives untouched; the partial run pinned nothing.
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
    const out = ctx.lines.join("\n");
    expect(out).toContain("gate: FAIL — run is partial (budget exhausted after 1/2 samples)");
    expect(out).toContain("baseline kept: run_aaaa1111aaaa1111");
  });
});

describe("finishEvalRun — a resumed run never gates against ITSELF (NEW-HUNT-6)", () => {
  test("the pinned baseline being this very run refuses the comparison, loudly", async () => {
    const ctx = newCtx();
    // First run for the pair: interrupted after one of two samples, but not
    // budget-partial (SIGINT sets no `partial`), so it pins the baseline.
    const interrupted = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, interrupted);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");

    // Now resume it: same runId, same outDir, results.json rewritten with the
    // union. Both sides of the diff would read THAT file.
    const resumed = makeSummary(
      "run_aaaa1111aaaa1111",
      [makeSample("a", true, 1), makeSample("b", false, 0)],
      interrupted.outDir,
    );
    persistRun(resumed);
    ctx.lines.length = 0;
    ctx.warnings.length = 0;
    const result = await finish(ctx, resumed, { gateRequested: true });

    // No fabricated verdict…
    expect(result.gateFailed).toBe(false);
    const out = ctx.lines.join("\n");
    expect(out).not.toContain("vs baseline");
    expect(out).not.toContain("gate: PASS");
    expect(out).toContain("self-comparison — not gated, not promoted");
    // …and a loud explanation naming the run.
    const warned = ctx.warnings.join("\n");
    expect(warned).toContain("[eval] warning:");
    expect(warned).toContain("IS this run (run_aaaa1111aaaa1111)");
    expect(warned).toContain("start a fresh run");
    // The run is still recorded in history (the superseding entry).
    expect(readRunIndex(ctx.evalsDir)).toHaveLength(2);
  });

  test("a baseline pinned at the SAME directory under another id is caught too", async () => {
    const ctx = newCtx();
    const first = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    await finish(ctx, first);
    // Same outDir, different runId (a hand-edited pin, or a re-run into the
    // same -o): the diff would still read one file against itself.
    const sameDir = makeSummary("run_cccc3333cccc3333", [makeSample("a", true, 1)], first.outDir);
    persistRun(sameDir);
    ctx.lines.length = 0;
    const result = await finish(ctx, sameDir, { gateRequested: true });
    expect(result.gateFailed).toBe(false);
    expect(ctx.lines.join("\n")).toContain("self-comparison");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("an ordinary second run into its OWN directory still gates normally", async () => {
    const ctx = newCtx();
    await finish(ctx, makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]));
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", false, 0)]);
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result.gateFailed).toBe(true);
    expect(ctx.lines.join("\n")).toContain("vs baseline run_aaaa1111aaaa1111");
  });
});

describe("datasetFilterMatches (F10 — `eval-report history --dataset`)", () => {
  test("matches exact names and `+` union-suffixed names, not mere prefixes", () => {
    expect(datasetFilterMatches("smoke", "smoke")).toBe(true);
    expect(datasetFilterMatches("smoke", "smoke+regressions@v1")).toBe(true);
    expect(datasetFilterMatches("smoke", "smoke2")).toBe(false);
    expect(datasetFilterMatches("smoke", "smoke2+regressions@v1")).toBe(false);
    expect(datasetFilterMatches("smoke+regressions@v1", "smoke+regressions@v1")).toBe(true);
    expect(datasetFilterMatches("smoke+regressions@v1", "smoke")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 0.6.0 §6.1 — routed lineages, the arm-snapshot instrument guard, and the
// promise that a cheap candidate can never pin over the primary's baseline.
// ---------------------------------------------------------------------------

const routedConfig = (
  mode: EvalRoutingMode,
  extra: { armId?: string; armsDigest?: string; policyVersion?: string } = {},
): Partial<EvalRunSummary["config"]> => ({
  routing: { mode, ...extra },
});

describe("finishEvalRun — per-arm lineages (§6.1)", () => {
  test("acceptance: pool cells index lineages spec::dataset::fast and ::strong", async () => {
    const ctx = newCtx();
    // What `eval --models pool --record` does: one cell per roster arm, each
    // recorded under its OWN lineage.
    const fast = makeRun(ctx, "run_fast1111fast1111", [makeSample("a", false, 0)]);
    await finish(ctx, fast, { armId: "fast", routing: "candidate:$fast" });
    const strong = makeRun(ctx, "run_strg2222strg2222", [makeSample("a", true, 1)]);
    await finish(ctx, strong, { armId: "strong", routing: "candidate:$strong" });

    expect(Object.keys(readBaselines(ctx.evalsDir)).sort()).toEqual([
      "arm|concierge::smoke::fast",
      "arm|concierge::smoke::strong",
    ]);
    const rows = readRunIndex(ctx.evalsDir);
    expect(rows.map((r) => r.armId)).toEqual(["fast", "strong"]);
    expect(rows.map((r) => r.routing)).toEqual(["candidate:$fast", "candidate:$strong"]);
    // The legacy key is untouched: nothing pinned over the primary.
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)).toBeUndefined();
  });

  test("a cheap candidate can never pin over the PRIMARY's existing baseline", async () => {
    const ctx = newCtx();
    // The primary's unrouted lineage, pinned first.
    const primary = makeRun(ctx, "run_prim1111prim1111", [makeSample("a", true, 1)]);
    await finish(ctx, primary);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_prim1111prim1111");

    // A cheap arm scoring WORSE. It neither gates against the primary's
    // baseline nor replaces it — and it is not promotable on its first run.
    const cheap = makeRun(ctx, "run_chp22222chp22222", [makeSample("a", false, 0)]);
    const result = await finish(ctx, cheap, { armId: "fast", routing: "candidate:$fast" });
    expect(result.gateFailed).toBe(false);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_prim1111prim1111");
    expect(
      resolveBaseline(
        { specName: "concierge", datasetName: "smoke", armId: "fast", routing: "candidate:$fast" },
        ctx.evalsDir,
      ).entry,
    ).toBeUndefined();
    expect(ctx.lines.join("\n")).toContain("new per-arm lineage concierge/smoke#fast");
    expect(ctx.lines.join("\n")).toContain("not gated and not promotable");
  });

  test("the lineage's SECOND run establishes it, still ungated, legacy pin untouched", async () => {
    const ctx = newCtx();
    const primary = makeRun(ctx, "run_prim1111prim1111", [makeSample("a", true, 1)]);
    await finish(ctx, primary);

    const arm = { armId: "fast", routing: "candidate:$fast" as EvalRoutingMode };
    // Run 1 of the lineage: recorded, nothing pinned (it must not certify
    // itself), and the guidance says to re-run.
    const first = makeRun(ctx, "run_fst11111fst11111", [makeSample("a", false, 0)]);
    await finish(ctx, first, arm);
    const key = { specName: "concierge", datasetName: "smoke", ...arm };
    expect(resolveBaseline(key, ctx.evalsDir).entry).toBeUndefined();

    // Run 2: the guidance was true — the lineage now exists, keyed on the arm,
    // and still nothing was gated.
    ctx.lines.length = 0;
    const second = makeRun(ctx, "run_fst22222fst22222", [makeSample("a", false, 0)]);
    const seeded = await finish(ctx, second, { ...arm, gateRequested: true });
    expect(seeded.gateFailed).toBe(false);
    expect(seeded.lineageSeeded).toBe(true);
    expect(resolveBaseline(key, ctx.evalsDir).entry?.runId).toBe("run_fst22222fst22222");
    expect(resolveBaseline(key, ctx.evalsDir).entry?.armId).toBe("fast");
    expect(ctx.lines.join("\n")).toContain("establishing concierge/smoke#fast");
    // The primary's unrouted pin never moved.
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_prim1111prim1111");

    // Run 3 gates against the arm's OWN baseline, not the primary's.
    const third = makeRun(ctx, "run_fst33333fst33333", [makeSample("a", true, 1)]);
    const gated = await finish(ctx, third, { ...arm, gateRequested: true });
    expect(gated.gateFailed).toBe(false);
    expect(gated.lineageSeeded).toBeUndefined();
    expect(ctx.lines.join("\n")).toContain("vs baseline run_fst22222fst22222");
  });

  test("with no legacy pin at all a routed first run pins normally", async () => {
    const ctx = newCtx();
    const run = makeRun(
      ctx,
      "run_asdc1111asdc1111",
      [makeSample("a", true, 1)],
      routedConfig("as-declared", { armsDigest: "aaaa" }),
    );
    await finish(ctx, run);
    expect(ctx.lines.join("\n")).toContain("first run for concierge/smoke#routed");
    const pin = resolveBaseline(
      { specName: "concierge", datasetName: "smoke", routing: "as-declared" },
      ctx.evalsDir,
    ).entry;
    expect(pin?.runId).toBe("run_asdc1111asdc1111");
    expect(pin?.armsDigest).toBe("aaaa");
  });

  test("a CHANGED arm snapshot is not comparable: nothing is gated across it and nothing re-pins", async () => {
    const ctx = newCtx();
    const first = makeRun(
      ctx,
      "run_arm11111arm11111",
      [makeSample("a", true, 1)],
      routedConfig("as-declared", { armsDigest: "aaaa" }),
    );
    await finish(ctx, first);
    const second = makeRun(
      ctx,
      "run_arm22222arm22222",
      [makeSample("a", false, 0)],
      routedConfig("as-declared", { armsDigest: "bbbb" }),
    );
    const result = await finish(ctx, second, { gateRequested: true });
    // The two runs measured with different instruments: the verdict is "not
    // comparable", never a regression.
    expect(result).toMatchObject({ gateFailed: true, notComparable: "instrument" });
    const out = ctx.lines.join("\n");
    expect(out).toContain("armsDigest: aaaa → bbbb");
    expect(out).not.toContain("regression: a");
    expect(
      resolveBaseline(
        { specName: "concierge", datasetName: "smoke", routing: "as-declared" },
        ctx.evalsDir,
      ).entry?.runId,
    ).toBe("run_arm11111arm11111");
  });

  test("an unchanged snapshot still gates the routed lineage normally", async () => {
    const ctx = newCtx();
    const first = makeRun(
      ctx,
      "run_same1111same1111",
      [makeSample("a", true, 1)],
      routedConfig("as-declared", { armsDigest: "aaaa" }),
    );
    await finish(ctx, first);
    const second = makeRun(
      ctx,
      "run_same2222same2222",
      [makeSample("a", false, 0)],
      routedConfig("as-declared", { armsDigest: "aaaa" }),
    );
    const result = await finish(ctx, second, { gateRequested: true });
    expect(result.gateFailed).toBe(true);
  });
});

describe("routedInstrumentMismatch / gateRuns digest guard", () => {
  const summaryWith = (
    runId: string,
    routing?: EvalRunSummary["config"]["routing"],
  ): EvalRunSummary =>
    makeSummary(runId, [makeSample("a", true, 1)], "/tmp/x", 100, routing ? { routing } : {});

  test("an unrouted side never trips the guard", () => {
    expect(routedInstrumentMismatch(summaryWith("a"), summaryWith("b"))).toBeUndefined();
    expect(
      routedInstrumentMismatch(
        summaryWith("a"),
        summaryWith("b", { mode: "as-declared", armsDigest: "z" }),
      ),
    ).toBeUndefined();
  });

  test("different digests (or policies) refuse the comparison outright", () => {
    const reason = routedInstrumentMismatch(
      summaryWith("a", { mode: "as-declared", armsDigest: "aaaa" }),
      summaryWith("b", { mode: "as-declared", armsDigest: "bbbb" }),
    );
    expect(reason).toContain("different arm snapshots");
    expect(
      routedInstrumentMismatch(
        summaryWith("a", { mode: "as-declared", armsDigest: "x", policyVersion: "p1" }),
        summaryWith("b", { mode: "as-declared", armsDigest: "x", policyVersion: "p2" }),
      ),
    ).toContain("different routing policies");
    // And gateRuns refuses rather than reporting a verdict nobody can act on.
    const verdict = gateRuns(
      summaryWith("a", { mode: "as-declared", armsDigest: "aaaa" }),
      summaryWith("b", { mode: "as-declared", armsDigest: "bbbb" }),
    );
    expect(verdict.verdict).toBe("fail");
    expect(verdict.reason).toContain("not comparable");
  });
});

describe("gateRuns — a sample without a verdict", () => {
  const out = "/unused";
  /** A not-measured sample whose placeholder verdict is `passed`. */
  const placeholder = (id: string, passed: boolean): SampleResult => {
    const s = notMeasuredSample(id);
    return {
      ...s,
      grades: {
        overall: { ...s.grades.overall, passed },
        perGrader: s.grades.perGrader.map((g) => ({ ...g, passed })),
      },
    };
  };
  /** The runner's pass rate: over the samples with a verdict only. */
  const measuredRate = (summary: EvalRunSummary): EvalRunSummary => {
    const measured = summary.samples.filter((x) => x.grades.overall.status === undefined);
    const passed = measured.filter((x) => x.grades.overall.passed).length;
    return {
      ...summary,
      aggregates: {
        ...summary.aggregates,
        passRate: measured.length === 0 ? 0 : passed / measured.length,
      },
    };
  };

  test("one not measured in both runs is left out of the flip comparison", () => {
    const prev = measuredRate(
      makeSummary("run_aaaa1111aaaa1111", [makeSample("a", true, 1), placeholder("b", true)], out),
    );
    const next = measuredRate(
      makeSummary("run_bbbb2222bbbb2222", [makeSample("a", true, 1), placeholder("b", false)], out),
    );
    const verdict = gateRuns(prev, next);
    expect(verdict.report.regressions).toEqual([]);
    expect(verdict).toMatchObject({ verdict: "pass" });
  });

  test("one the baseline measured and this run did not fails the gate, naming each case", () => {
    const prev = measuredRate(
      makeSummary(
        "run_aaaa1111aaaa1111",
        [makeSample("a", true, 1), makeSample("b", true, 1), makeSample("c", true, 1)],
        out,
      ),
    );
    const next = measuredRate(
      makeSummary(
        "run_bbbb2222bbbb2222",
        [makeSample("a", true, 1), notMeasuredSample("b"), notMeasuredSample("c")],
        out,
      ),
    );
    expect(next.aggregates.passRate).toBe(1);
    const verdict = gateRuns(prev, next);
    expect(verdict.verdict).toBe("fail");
    expect(verdict.reason).toBe("cases the baseline measured were not measured: b, c");
    // Not counted as flips: the reason names them once.
    expect(verdict.report.regressions).toEqual([]);
  });

  test("a failing gate and a lost measurement are both named", () => {
    const prev = measuredRate(
      makeSummary(
        "run_aaaa1111aaaa1111",
        [makeSample("a", true, 1), makeSample("b", true, 1), makeSample("c", false, 0)],
        out,
      ),
    );
    const next = measuredRate(
      makeSummary(
        "run_bbbb2222bbbb2222",
        [makeSample("a", false, 0), notMeasuredSample("b"), makeSample("c", true, 1)],
        out,
      ),
    );
    const verdict = gateRuns(prev, next);
    expect(verdict.verdict).toBe("fail");
    expect(verdict.reason).toMatch(
      /^pass-rate dropped from 0\.67 to 0\.50 .*; cases the baseline measured were not measured: b$/,
    );
    expect(verdict.report.regressions.map((r) => r.sampleId)).toEqual(["a"]);
  });
});

// ---------------------------------------------------------------------------
// Comparability, growth, lost measurement and re-anchoring
// ---------------------------------------------------------------------------

/** A sample whose enforced grader could not measure it. */
function notMeasuredSample(id: string): SampleResult {
  const rationale = "no proof bundle (is provability: declared?) — nothing was graded";
  return {
    ...makeSample(id, false, 0),
    grades: {
      overall: {
        passed: false,
        score: 0,
        rationale,
        status: "not_measured",
        statusReason: "no_proof_bundle",
      },
      perGrader: [
        {
          name: "provability.claimCoverage",
          passed: false,
          score: 0,
          rationale,
          status: "not_measured",
          statusReason: "no_proof_bundle",
        },
      ],
    },
  };
}

/** Write `cases.json` into a run's directory: each id's digest. */
function writeCases(run: EvalRunSummary, digests: Record<string, string>): void {
  writeFileSync(join(run.outDir, "cases.json"), JSON.stringify({ version: 1, digests }));
}

describe("finishEvalRun — comparability against the pinned baseline", () => {
  test("with the same dataset and cases the gate runs as it always did, and the pin is the shared builder's", async () => {
    const ctx = newCtx();
    await finish(ctx, makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]));
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result).toEqual({ gateFailed: false });
    expect(ctx.lines.join("\n")).not.toContain("new cases");
    const row = readRunIndex(ctx.evalsDir).at(-1) as RunIndexEntry;
    const expected = pinFromIndexEntry(row, row.ts);
    if (!expected.ok) throw new Error("expected a pin");
    const written = JSON.parse(readFileSync(join(ctx.evalsDir, "baselines.json"), "utf8"));
    expect(JSON.stringify(written["concierge::smoke"])).toBe(JSON.stringify(expected.pin));
  });

  test("a changed dataset whose run recorded no cases.json is not comparable", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    writeCases(prev, { a: "d1" });
    await finish(ctx, prev);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    const result = await finish(ctx, next, { gateRequested: true, datasetHash: "e".repeat(64) });
    expect(result).toMatchObject({ gateFailed: true, notComparable: "cases_changed" });
    expect(ctx.lines.join("\n")).toContain("this run recorded no cases.json");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("a changed dataset whose shared case changed is not comparable, naming the case", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [
      makeSample("a", true, 1),
      makeSample("b", true, 1),
    ]);
    writeCases(prev, { a: "d1", b: "d2" });
    await finish(ctx, prev);
    const third = makeRun(ctx, "run_cccc3333cccc3333", [
      makeSample("a", true, 1),
      makeSample("b", true, 1),
    ]);
    // The run's digests, passed in as its run directory would carry them.
    const changed = await finishEvalRun({
      summary: third,
      specName: "concierge",
      datasetHash: "e".repeat(64),
      outDir: third.outDir,
      gateRequested: true,
      promote: true,
      evalsDir: ctx.evalsDir,
      write: ctx.write,
      warn: ctx.warn,
      cases: { version: 1, digests: { a: "d1", b: "d2-edited" } },
    });
    expect(changed).toMatchObject({ gateFailed: true, notComparable: "cases_changed" });
    expect(ctx.lines).toContain("[eval]   cases: b");
  });

  test("cases added since the baseline are listed, and the gate compares the shared ones", async () => {
    const ctx = newCtx();
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    writeCases(prev, { a: "d1" });
    await finish(ctx, prev);
    // A new case that fails does not fail the gate: it has no baseline yet.
    const grown = makeRun(ctx, "run_bbbb2222bbbb2222", [
      makeSample("a", true, 1),
      makeSample("new", false, 0),
    ]);
    writeCases(grown, { a: "d1", new: "d9" });
    const passed = await finish(ctx, grown, { gateRequested: true, datasetHash: "e".repeat(64) });
    expect(passed).toEqual({ gateFailed: false });
    const out = ctx.lines.join("\n");
    expect(out).toContain("[eval] new cases, no baseline yet: new");
    expect(out).toContain("gate: PASS");
    // The full run is what promotes.
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_bbbb2222bbbb2222");

    // A shared case that regresses still fails.
    const ctx2 = newCtx();
    const base2 = makeRun(ctx2, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    writeCases(base2, { a: "d1" });
    await finish(ctx2, base2);
    const regressed = makeRun(ctx2, "run_bbbb2222bbbb2222", [
      makeSample("a", false, 0),
      makeSample("new", true, 1),
    ]);
    writeCases(regressed, { a: "d1", new: "d9" });
    const failed = await finish(ctx2, regressed, {
      gateRequested: true,
      datasetHash: "e".repeat(64),
    });
    expect(failed.gateFailed).toBe(true);
    expect(ctx2.lines.join("\n")).toContain("regression: a");
    expect(getBaseline("concierge", "smoke", ctx2.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("a case the baseline measured and this run did not measure fails the gate, naming it", async () => {
    const ctx = newCtx();
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1), makeSample("b", true, 1)]),
    );
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [
      makeSample("a", true, 1),
      notMeasuredSample("b"),
    ]);
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result.gateFailed).toBe(true);
    expect(result.gateReason).toContain("cases the baseline measured were not measured: b");
    expect(ctx.lines.join("\n")).toContain("without a verdict");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("a baseline whose provability grade only carried the not-measured prefix lost nothing", async () => {
    const ctx = newCtx();
    // A record written before `status` existed: the rationale prefix alone.
    const legacy = (id: string): SampleResult => {
      const rationale = "no proof bundle (is provability: declared?) — nothing was graded";
      return {
        ...makeSample(id, false, 0),
        grades: {
          overall: {
            passed: false,
            score: 0,
            rationale: `[provability.claimCoverage: ✗] ${rationale}`,
          },
          perGrader: [{ name: "provability.claimCoverage", passed: false, score: 0, rationale }],
        },
      };
    };
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1), legacy("b")]),
    );
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [
      makeSample("a", true, 1),
      notMeasuredSample("b"),
    ]);
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result).toEqual({ gateFailed: false });
    expect(ctx.lines.join("\n")).not.toContain("were not measured");
  });

  test("a calibration change between the two runs is not comparable", async () => {
    const ctx = newCtx();
    const applied = (minScore: number) => ({
      judgeCalibration: {
        path: ".crewhaus/judge-calibration.json",
        applied: [
          { grader: "judge", specKey: "concierge", minScore, passingScore: 1 + minScore * 4 },
        ],
      },
    });
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], applied(0.5)),
    );
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], applied(0.75));
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result).toMatchObject({ gateFailed: true, notComparable: "instrument" });
    expect(ctx.lines.join("\n")).toContain("calibrationDigest:");
  });

  test("an old baseline that applied a calibration, with the same calibration now, is comparable", async () => {
    const ctx = newCtx();
    const calibration = {
      judgeCalibration: {
        path: ".crewhaus/judge-calibration.json",
        applied: [{ grader: "judge", specKey: "concierge", minScore: 0.5, passingScore: 3 }],
      },
    };
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], calibration);
    await finish(ctx, prev);
    // The pin as an earlier version wrote it: no calibrationDigest column.
    const pins = readBaselines(ctx.evalsDir);
    const { calibrationDigest: _dropped, ...oldPin } = pins["concierge::smoke"] as RunIndexEntry;
    writeFileSync(
      join(ctx.evalsDir, "baselines.json"),
      `${JSON.stringify({ "concierge::smoke": oldPin }, null, 2)}\n`,
    );
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], calibration);
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result).toEqual({ gateFailed: false });
    expect(ctx.lines.join("\n")).toContain("gate: PASS");
  });

  test("a plugin grader's changed code is not comparable", async () => {
    const ctx = newCtx();
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], { pluginsDigest: "p1" }),
    );
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
      pluginsDigest: "p2",
    });
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result).toMatchObject({ gateFailed: true, notComparable: "instrument" });
    expect(ctx.lines.join("\n")).toContain("pluginsDigest: p1 → p2");
  });

  test("a run that measured nothing fails --gate against a baseline and keeps it", async () => {
    const ctx = newCtx();
    await finish(ctx, makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]));
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [notMeasuredSample("a")]);
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result).toMatchObject({ gateFailed: true, notComparable: "nothing_measured" });
    expect(ctx.lines).toContain("[eval] baseline kept: run_aaaa1111aaaa1111");
  });
});

describe("finishEvalRun — --rebaseline re-anchors the lineage", () => {
  test("pins the run with the mark, naming the run it replaced and what changed", async () => {
    const ctx = newCtx();
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], { gradersHash: "g1" }),
    );
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", false, 0)], {
      gradersHash: "g2",
    });
    const result = await finishEvalRun({
      summary: next,
      specName: "concierge",
      datasetHash: "d".repeat(64),
      outDir: next.outDir,
      gateRequested: true,
      promote: true,
      evalsDir: ctx.evalsDir,
      write: ctx.write,
      warn: ctx.warn,
      rebaseline: { reason: "instrument-changed", cmd: "crewhaus eval --rebaseline" },
    });
    expect(result).toEqual({ gateFailed: false, rebaselined: true });
    const pin = getBaseline("concierge", "smoke", ctx.evalsDir);
    expect(pin?.runId).toBe("run_bbbb2222bbbb2222");
    expect(pin?.rebaselined).toEqual({
      from: "run_aaaa1111aaaa1111",
      reason: "instrument-changed",
      cmd: "crewhaus eval --rebaseline",
    });
    const out = ctx.lines.join("\n");
    expect(out).toContain("[eval]   gradersHash: g1 → g2");
    expect(out).toContain("[eval] baseline re-anchored: run_bbbb2222bbbb2222 (instrument-changed)");
  });

  test("refuses a run that cannot be pinned, and fails --gate", async () => {
    const ctx = newCtx();
    await finish(ctx, makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]));
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [notMeasuredSample("a")]);
    const result = await finishEvalRun({
      summary: next,
      specName: "concierge",
      datasetHash: "d".repeat(64),
      outDir: next.outDir,
      gateRequested: true,
      promote: true,
      evalsDir: ctx.evalsDir,
      write: ctx.write,
      warn: ctx.warn,
      rebaseline: { reason: "reset", cmd: "crewhaus eval --rebaseline" },
    });
    expect(result.gateFailed).toBe(true);
    expect(result.rebaselined).toBeUndefined();
    expect(ctx.lines.join("\n")).toContain(
      "[eval] --rebaseline: run run_bbbb2222bbbb2222 measured nothing",
    );
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });
});

describe("finishEvalRun — a re-anchor runs under its command receipt", () => {
  async function anchored(ctx: ReturnType<typeof newCtx>) {
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], { gradersHash: "g1" }),
    );
    return makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", false, 0)], {
      gradersHash: "g2",
    });
  }

  test("the pin's mark names the receipt the hook wrote it under, and the hook ran once", async () => {
    const ctx = newCtx();
    const next = await anchored(ctx);
    const receipts: string[] = [];
    const result = await finishEvalRun({
      summary: next,
      specName: "concierge",
      datasetHash: "d".repeat(64),
      outDir: next.outDir,
      gateRequested: true,
      promote: true,
      evalsDir: ctx.evalsDir,
      write: ctx.write,
      warn: ctx.warn,
      rebaseline: { reason: "instrument-changed", cmd: "crewhaus eval --rebaseline" },
      reanchorCommand: async (pin) => {
        const id = "cmd_01m76e6f05hp514w9j4v3qymka";
        receipts.push(id);
        return pin(id);
      },
    });
    expect(result).toEqual({ gateFailed: false, rebaselined: true });
    expect(receipts).toEqual(["cmd_01m76e6f05hp514w9j4v3qymka"]);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.rebaselined).toEqual({
      from: "run_aaaa1111aaaa1111",
      reason: "instrument-changed",
      cmd: "crewhaus eval --rebaseline",
      receipt: "cmd_01m76e6f05hp514w9j4v3qymka",
    });
  });

  test("a receipt that cannot be written keeps the baseline, and says so", async () => {
    const ctx = newCtx();
    const next = await anchored(ctx);
    const result = await finishEvalRun({
      summary: next,
      specName: "concierge",
      datasetHash: "d".repeat(64),
      outDir: next.outDir,
      gateRequested: false,
      promote: true,
      evalsDir: ctx.evalsDir,
      write: ctx.write,
      warn: ctx.warn,
      rebaseline: { reason: "instrument-changed", cmd: "crewhaus eval --rebaseline" },
      reanchorCommand: async () => ({
        ok: false,
        refusal: { code: "receipt", reason: "the re-anchor's receipt could not be written" },
      }),
    });
    expect(result.gateFailed).toBe(true);
    expect(result.refused).toContain("receipt could not be written");
    expect(ctx.lines).toContain("[eval] baseline kept: run_aaaa1111aaaa1111");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("without a hook, the mark has no receipt and every existing pin keeps its bytes", async () => {
    const ctx = newCtx();
    const next = await anchored(ctx);
    await finishEvalRun({
      summary: next,
      specName: "concierge",
      datasetHash: "d".repeat(64),
      outDir: next.outDir,
      gateRequested: true,
      promote: true,
      evalsDir: ctx.evalsDir,
      write: ctx.write,
      warn: ctx.warn,
      rebaseline: { reason: "instrument-changed", cmd: "crewhaus eval --rebaseline" },
    });
    expect("receipt" in (getBaseline("concierge", "smoke", ctx.evalsDir)?.rebaselined ?? {})).toBe(
      false,
    );
  });
});

describe("finishEvalRun — a regression-union run gates against its primary's baseline", () => {
  test("gates on the shared cases, names the predecessor, and pins its own lineage on a pass", async () => {
    const ctx = newCtx();
    const primary = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    writeCases(primary, { a: "d1" });
    await finish(ctx, primary);
    const union = makeRun(
      ctx,
      "run_bbbb2222bbbb2222",
      [makeSample("a", true, 1), makeSample("r1", false, 0)],
      { datasetName: "smoke+regressions@v1" },
    );
    writeCases(union, { a: "d1", r1: "d7" });
    const result = await finish(ctx, union, { gateRequested: true, datasetHash: "u".repeat(64) });
    expect(result).toEqual({ gateFailed: false });
    const out = ctx.lines.join("\n");
    expect(out).toContain("gating against run_aaaa1111aaaa1111, pinned for concierge/smoke");
    expect(out).toContain(
      "baseline set: run_bbbb2222bbbb2222 (first run for concierge/smoke+regressions@v1, gated against run_aaaa1111aaaa1111 (concierge/smoke))",
    );
    expect(getBaseline("concierge", "smoke+regressions@v1", ctx.evalsDir)?.runId).toBe(
      "run_bbbb2222bbbb2222",
    );
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("a shared regression against the primary fails the union run's gate and pins nothing", async () => {
    const ctx = newCtx();
    const primary = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]);
    writeCases(primary, { a: "d1" });
    await finish(ctx, primary);
    const union = makeRun(
      ctx,
      "run_bbbb2222bbbb2222",
      [makeSample("a", false, 0), makeSample("r1", true, 1)],
      { datasetName: "smoke+regressions@v1" },
    );
    writeCases(union, { a: "d1", r1: "d7" });
    const result = await finish(ctx, union, { gateRequested: true, datasetHash: "u".repeat(64) });
    expect(result.gateFailed).toBe(true);
    expect(getBaseline("concierge", "smoke+regressions@v1", ctx.evalsDir)).toBeUndefined();
  });

  test("with no predecessor pinned a union run is a first run", async () => {
    const ctx = newCtx();
    const union = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
      datasetName: "smoke+regressions@v2",
    });
    await finish(ctx, union, { gateRequested: true });
    expect(ctx.lines.join("\n")).toContain(
      "baseline set: run_bbbb2222bbbb2222 (first run for concierge/smoke+regressions@v2)",
    );
  });
});

describe("finishEvalRun — --rebaseline when the pin cannot be written", () => {
  const linkPins = (ctx: Ctx): { tracked: string; before: string } => {
    const tracked = join(ctx.root, "baselines.tracked.json");
    renameSync(join(ctx.evalsDir, "baselines.json"), tracked);
    symlinkSync(tracked, join(ctx.evalsDir, "baselines.json"));
    return { tracked, before: readFileSync(tracked, "utf8") };
  };
  const rebaseline = (ctx: Ctx, next: EvalRunSummary, gateRequested: boolean) =>
    finishEvalRun({
      summary: next,
      specName: "concierge",
      datasetHash: "d".repeat(64),
      outDir: next.outDir,
      gateRequested,
      promote: true,
      evalsDir: ctx.evalsDir,
      write: ctx.write,
      warn: ctx.warn,
      rebaseline: { reason: "instrument-changed", cmd: "crewhaus eval --rebaseline" },
    });

  test("under --gate a linked baselines.json fails the gate, warns, and leaves the target as it was", async () => {
    const ctx = newCtx();
    await finish(ctx, makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]));
    const { tracked, before } = linkPins(ctx);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
      gradersHash: "g2",
    });
    const result = await rebaseline(ctx, next, true);
    expect(result.gateFailed).toBe(true);
    expect(result.rebaselined).toBeUndefined();
    expect(result.gateReason?.startsWith("--rebaseline: baseline not re-anchored (")).toBe(true);
    expect(ctx.warnings.filter((w) => w.includes("baseline not re-anchored"))).toHaveLength(1);
    expect(readFileSync(tracked, "utf8")).toBe(before);
  });

  test("without --gate the same refusal is a warning and the gate does not fail", async () => {
    const ctx = newCtx();
    await finish(ctx, makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)]));
    const { tracked, before } = linkPins(ctx);
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)]);
    const result = await rebaseline(ctx, next, false);
    expect(result).toEqual({ gateFailed: false });
    expect(ctx.warnings.filter((w) => w.includes("baseline not re-anchored"))).toHaveLength(1);
    expect(readFileSync(tracked, "utf8")).toBe(before);
  });
});

describe("gateRuns — which baseline cases count as measured", () => {
  const judgeSample = (id: string, rationale: string): SampleResult => ({
    ...makeSample(id, false, 0),
    grades: {
      overall: { passed: false, score: 0, rationale },
      perGrader: [{ name: "quality_judge", passed: false, score: 0, rationale }],
    },
  });

  test("a baseline judge whose rationale starts with a proof prefix measured its case", () => {
    const ctx = newCtx();
    const prev = makeSummary(
      "run_aaaa1111aaaa1111",
      [makeSample("a", true, 1), judgeSample("b", "no proof bundle — the judge wrote this")],
      join(ctx.root, "p"),
    );
    const next = makeSummary(
      "run_bbbb2222bbbb2222",
      [makeSample("a", true, 1), notMeasuredSample("b")],
      join(ctx.root, "n"),
    );
    const verdict = gateRuns(prev, next);
    expect(verdict.verdict).toBe("fail");
    expect(verdict.reason).toContain("cases the baseline measured were not measured: b");
  });

  test("a graders file's own name for a provability grader is read by its prefix when named", () => {
    const ctx = newCtx();
    const rationale = "no proof bundle (is provability: declared?) — nothing was graded";
    const legacy: SampleResult = {
      ...makeSample("b", false, 0),
      grades: {
        overall: { passed: false, score: 0, rationale: "[cov: ✗]" },
        perGrader: [{ name: "cov", passed: false, score: 0, rationale }],
      },
    };
    const prev = makeSummary(
      "run_aaaa1111aaaa1111",
      [makeSample("a", true, 1), legacy],
      join(ctx.root, "p"),
    );
    const next = makeSummary(
      "run_bbbb2222bbbb2222",
      [makeSample("a", true, 1), notMeasuredSample("b")],
      join(ctx.root, "n"),
    );
    expect(gateRuns(prev, next, {}, { provabilityGraderNames: new Set(["cov"]) }).verdict).toBe(
      "pass",
    );
    expect(gateRuns(prev, next).reason).toContain(
      "cases the baseline measured were not measured: b",
    );
  });
});

describe("finishEvalRun — --regrade-baseline", () => {
  /** A regrade of `base` with this run's instrument: same answers, new gradersHash. */
  const regraderFor =
    (ctx: Ctx, samples: (base: EvalRunSummary) => SampleResult[], calls: string[]) =>
    async (pin: { readonly runId: string; readonly outDir: string }) => {
      calls.push(pin.runId);
      const base = JSON.parse(
        readFileSync(join(pin.outDir, "results.json"), "utf8"),
      ) as EvalRunSummary;
      const regraded = makeRun(ctx, "run_rrrr3333rrrr3333", samples(base), {
        gradersHash: "g2",
        purpose: "regrade",
        regradeOf: pin.runId,
      });
      return { summary: regraded, outDir: regraded.outDir } as never;
    };
  const run = (
    ctx: Ctx,
    next: EvalRunSummary,
    regradeBaseline: (pin: BaselineEntry) => Promise<never>,
    extra: Partial<Parameters<typeof finishEvalRun>[0]> = {},
  ) =>
    finishEvalRun({
      summary: next,
      specName: "concierge",
      datasetHash: "d".repeat(64),
      outDir: next.outDir,
      gateRequested: true,
      promote: true,
      evalsDir: ctx.evalsDir,
      write: ctx.write,
      warn: ctx.warn,
      regradeBaseline,
      ...extra,
    });

  test("gates against the regraded baseline and pins this run with the re-anchor mark", async () => {
    const ctx = newCtx();
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1), makeSample("b", true, 1)], {
        gradersHash: "g1",
      }),
    );
    const next = makeRun(
      ctx,
      "run_bbbb2222bbbb2222",
      [makeSample("a", true, 1), makeSample("b", true, 1)],
      { gradersHash: "g2" },
    );
    const calls: string[] = [];
    const result = await run(
      ctx,
      next,
      regraderFor(ctx, (b) => [...b.samples], calls),
    );
    expect(calls).toEqual(["run_aaaa1111aaaa1111"]);
    expect(result).toEqual({
      gateFailed: false,
      rebaselined: true,
      regradedBaseline: "run_rrrr3333rrrr3333",
    });
    const pin = getBaseline("concierge", "smoke", ctx.evalsDir);
    expect(pin?.runId).toBe("run_bbbb2222bbbb2222");
    expect(pin?.rebaselined).toEqual({
      from: "run_aaaa1111aaaa1111",
      reason: "instrument-changed",
      cmd: "crewhaus eval --regrade-baseline",
    });
    expect(ctx.lines.join("\n")).toContain(
      "gate: PASS (against the regraded baseline run_rrrr3333rrrr3333)",
    );
  });

  test("a regression on the same answers fails it, and nothing is pinned", async () => {
    const ctx = newCtx();
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], { gradersHash: "g1" }),
    );
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", false, 0)], {
      gradersHash: "g2",
    });
    const result = await run(
      ctx,
      next,
      regraderFor(ctx, (b) => [...b.samples], []),
    );
    expect(result.gateFailed).toBe(true);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("cases removed since the baseline still make it not comparable", async () => {
    const ctx = newCtx();
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1), makeSample("b", true, 1)], {
        gradersHash: "g1",
      }),
    );
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
      gradersHash: "g2",
    });
    // The regrade runs over the current dataset: case b is not in it.
    const calls: string[] = [];
    const result = await run(
      ctx,
      next,
      regraderFor(ctx, (b) => b.samples.filter((s) => s.sampleId === "a"), calls),
    );
    expect(result.gateFailed).toBe(true);
    expect(result.notComparable).toBe("cases_removed");
    expect(calls).toEqual([]);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  const protectedCriteria = (digest: string) => [
    { id: "dates", digest, mode: "enforce" as const, protected: true as const, graders: [] },
  ];

  test("a protected criterion changed without the owner is refused, regrades nothing and pins nothing", async () => {
    const ctx = newCtx();
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
        gradersHash: "g1",
        criteria: protectedCriteria("c1"),
      }),
    );
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
      gradersHash: "g2",
      criteria: protectedCriteria("c2"),
    });
    const calls: string[] = [];
    const result = await run(
      ctx,
      next,
      regraderFor(ctx, (b) => [...b.samples], calls),
      {
        ownerCheck: () => ({ ok: false, reason: "the list of who may approve cannot be read" }),
      },
    );
    expect(result.gateFailed).toBe(true);
    expect(result.refused).toContain("protected criterion dates changed");
    expect(result.refused).toContain("needs this harness's owner");
    expect(calls).toEqual([]);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("with the owner, the pin records the protected change", async () => {
    const ctx = newCtx();
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
        gradersHash: "g1",
        criteria: protectedCriteria("c1"),
      }),
    );
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
      gradersHash: "g2",
      criteria: protectedCriteria("c2"),
    });
    const result = await run(
      ctx,
      next,
      regraderFor(ctx, (b) => [...b.samples], []),
      {
        ownerCheck: () => ({ ok: true }),
      },
    );
    expect(result.rebaselined).toBe(true);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.rebaselined?.protectedChange).toBe(
      true,
    );
  });

  test("--rebaseline over a protected change needs the owner too", async () => {
    const ctx = newCtx();
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
        criteria: protectedCriteria("c1"),
      }),
    );
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
      criteria: protectedCriteria("c2"),
    });
    const result = await finishEvalRun({
      summary: next,
      specName: "concierge",
      datasetHash: "d".repeat(64),
      outDir: next.outDir,
      gateRequested: false,
      promote: true,
      evalsDir: ctx.evalsDir,
      write: ctx.write,
      warn: ctx.warn,
      rebaseline: { reason: "reset", cmd: "crewhaus eval --rebaseline" },
    });
    expect(result.refused).toContain("--rebaseline: protected criterion dates changed");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });
});

describe("finishEvalRun — a regraded baseline stands in only where it measured", () => {
  const notRegradable = (s: SampleResult): SampleResult => ({
    ...s,
    grades: {
      overall: {
        passed: false,
        score: 0,
        rationale: "",
        status: "not_measured",
        statusReason: "not_regradable",
      },
      perGrader: [
        {
          name: "mine",
          passed: false,
          score: 0,
          rationale: 'grader "mine" reads more than a recorded run keeps',
          status: "not_measured",
          statusReason: "not_regradable",
        },
      ],
    },
  });
  const regradeAs =
    (ctx: Ctx, map: (s: SampleResult) => SampleResult) =>
    async (pin: { readonly runId: string; readonly outDir: string }) => {
      const base = JSON.parse(
        readFileSync(join(pin.outDir, "results.json"), "utf8"),
      ) as EvalRunSummary;
      const regraded = makeRun(ctx, "run_rrrr3333rrrr3333", base.samples.map(map), {
        gradersHash: "g2",
        purpose: "regrade",
        regradeOf: pin.runId,
      });
      return { summary: regraded, outDir: regraded.outDir } as never;
    };
  const gate = (
    ctx: Ctx,
    next: EvalRunSummary,
    regradeBaseline: (pin: BaselineEntry) => Promise<never>,
  ) =>
    finishEvalRun({
      summary: next,
      specName: "concierge",
      datasetHash: "d".repeat(64),
      outDir: next.outDir,
      gateRequested: true,
      promote: true,
      evalsDir: ctx.evalsDir,
      write: ctx.write,
      warn: ctx.warn,
      regradeBaseline,
    });

  test("a plugin grader that regrades nothing: the gate fails and the old pin stays", async () => {
    const ctx = newCtx();
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1), makeSample("b", true, 1)], {
        gradersHash: "g1",
      }),
    );
    const next = makeRun(
      ctx,
      "run_bbbb2222bbbb2222",
      [makeSample("a", false, 0), makeSample("b", false, 0)],
      { gradersHash: "g2" },
    );
    const result = await gate(ctx, next, regradeAs(ctx, notRegradable));
    expect(result).toMatchObject({ gateFailed: true, notComparable: "instrument" });
    expect(result.rebaselined).toBeUndefined();
    expect(result.gateReason).toContain("2 case(s) of the baseline could not be regraded: a, b");
    expect(ctx.lines.join("\n")).not.toContain("gate: PASS");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("one case it could not regrade hides no regression: the gate fails and the old pin stays", async () => {
    const ctx = newCtx();
    await finish(
      ctx,
      makeRun(
        ctx,
        "run_aaaa1111aaaa1111",
        [makeSample("a", false, 0), makeSample("b", true, 1), makeSample("c", true, 1)],
        { gradersHash: "g1" },
      ),
    );
    const next = makeRun(
      ctx,
      "run_bbbb2222bbbb2222",
      [makeSample("a", true, 1), makeSample("b", false, 0), makeSample("c", true, 1)],
      { gradersHash: "g2" },
    );
    const result = await gate(
      ctx,
      next,
      regradeAs(ctx, (s) => (s.sampleId === "b" ? notRegradable(s) : s)),
    );
    expect(result.gateFailed).toBe(true);
    expect(result.gateReason).toContain("1 case(s) of the baseline could not be regraded: b");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("a routing change is not regraded: it stays not comparable and nothing is pinned", async () => {
    const ctx = newCtx();
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
        gradersHash: "g1",
        ...routedConfig("as-declared", { armsDigest: "aaaa" }),
      }),
    );
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
      gradersHash: "g1",
      ...routedConfig("as-declared", { armsDigest: "bbbb" }),
    });
    const calls: string[] = [];
    const result = await gate(ctx, next, async (pin) => {
      calls.push(pin.runId);
      return regradeAs(ctx, (s) => s)(pin);
    });
    expect(calls).toEqual([]);
    expect(result).toMatchObject({ gateFailed: true, notComparable: "instrument" });
    expect(result.rebaselined).toBeUndefined();
    const out = ctx.lines.join("\n");
    expect(out).toContain("a regrade cannot measure again what changed (armsDigest: routing)");
    expect(out).not.toContain("gate: PASS");
    expect(
      resolveBaseline(
        { specName: "concierge", datasetName: "smoke", routing: "as-declared" },
        ctx.evalsDir,
      ).entry?.runId,
    ).toBe("run_aaaa1111aaaa1111");
  });
});

describe("finishEvalRun — a baseline case decided beside a skipped and an observing grader", () => {
  test("left not measured by the next run, it is lost measurement and fails the gate", async () => {
    const ctx = newCtx();
    const decided: SampleResult = {
      ...makeSample("b", true, 1),
      grades: {
        overall: { passed: true, score: 1, rationale: "ok" },
        perGrader: [
          { name: "has", passed: true, score: 1, rationale: "" },
          {
            name: "exact",
            passed: false,
            score: 0,
            rationale: "outside criterion json-only's cases",
            status: "skipped",
            statusReason: "out_of_scope",
          },
          { name: "watch", passed: true, score: 1, rationale: "", status: "observing" },
        ],
      },
    };
    const prev = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1), decided]);
    const lost: SampleResult = {
      ...makeSample("b", false, 0),
      grades: {
        overall: {
          passed: false,
          score: 0,
          rationale: "",
          status: "not_measured",
          statusReason: "no_judge_credentials",
        },
        perGrader: [
          {
            name: "has",
            passed: false,
            score: 0,
            rationale: "no judge credentials: none",
            status: "not_measured",
            statusReason: "no_judge_credentials",
          },
        ],
      },
    };
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1), lost]);
    expect(gateRuns(prev, next).reason).toContain(
      "cases the baseline measured were not measured: b",
    );
    await finish(ctx, prev);
    const result = await finish(ctx, next, { gateRequested: true });
    expect(result.gateFailed).toBe(true);
    expect(result.gateReason).toContain("cases the baseline measured were not measured: b");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });
});

describe("finishEvalRun — re-anchoring over a protected criterion", () => {
  const protectedRecord = (digest: string, measuring = "m1") => [
    {
      id: "dates",
      digest,
      measuring,
      mode: "enforce" as const,
      protected: true as const,
      graders: [{ name: "exact", digest: "x" }],
    },
  ];
  const rebaseline = (
    ctx: Ctx,
    next: EvalRunSummary,
    extra: Partial<Parameters<typeof finishEvalRun>[0]> = {},
  ) =>
    finishEvalRun({
      summary: next,
      specName: "concierge",
      datasetHash: "d".repeat(64),
      outDir: next.outDir,
      gateRequested: false,
      promote: true,
      evalsDir: ctx.evalsDir,
      write: ctx.write,
      warn: ctx.warn,
      rebaseline: { reason: "instrument-changed", cmd: "crewhaus eval --rebaseline" },
      ...extra,
    });

  test("a baseline that cannot be read is refused without the owner, and pinned with the mark with them", async () => {
    for (const owner of [false, true]) {
      const ctx = newCtx();
      const base = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
        criteria: protectedRecord("c1"),
      });
      await finish(ctx, base);
      rmSync(join(base.outDir, "results.json"));
      const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
        criteria: protectedRecord("c2"),
      });
      const result = await rebaseline(ctx, next, {
        ownerCheck: () => (owner ? { ok: true } : { ok: false, reason: "not the owner" }),
      });
      const pin = getBaseline("concierge", "smoke", ctx.evalsDir);
      if (owner) {
        expect(result).toEqual({ gateFailed: false, rebaselined: true });
        expect(pin?.runId).toBe("run_bbbb2222bbbb2222");
        expect(pin?.rebaselined?.protectedChange).toBe(true);
      } else {
        expect(result.refused).toContain(
          "the baseline run run_aaaa1111aaaa1111 could not be read to check its protected criteria",
        );
        expect(result.refused).toContain("not the owner");
        expect(pin?.runId).toBe("run_aaaa1111aaaa1111");
      }
    }
  });

  test("a re-anchor whose protected criterion's cases are gone names who allowed it", async () => {
    for (const principal of ["prn_x", undefined]) {
      const ctx = newCtx();
      await finish(
        ctx,
        makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1), makeSample("b", true, 1)], {
          criteria: protectedRecord("c1"),
        }),
      );
      // This run holds case a only, under the same criterion digest.
      const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
        criteria: protectedRecord("c1"),
      });
      const result = await rebaseline(ctx, next, {
        ownerCheck: () => (principal !== undefined ? { ok: true, principal } : { ok: true }),
      });
      expect(result).toEqual({ gateFailed: false, rebaselined: true });
      const pin = getBaseline("concierge", "smoke", ctx.evalsDir);
      expect(pin?.runId).toBe("run_bbbb2222bbbb2222");
      expect(pin?.rebaselined).toEqual({
        from: "run_aaaa1111aaaa1111",
        reason: "instrument-changed",
        cmd: "crewhaus eval --rebaseline",
        protectedChange: true,
        ...(principal !== undefined ? { by: principal } : {}),
      });
    }
  });

  test("a re-anchor over a baseline that cannot be read names who allowed it", async () => {
    const ctx = newCtx();
    const base = makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
      criteria: protectedRecord("c1"),
    });
    await finish(ctx, base);
    rmSync(join(base.outDir, "results.json"));
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
      criteria: protectedRecord("c1"),
    });
    const result = await rebaseline(ctx, next, {
      ownerCheck: () => ({ ok: true, principal: "prn_x" }),
    });
    expect(result).toEqual({ gateFailed: false, rebaselined: true });
    const pin = getBaseline("concierge", "smoke", ctx.evalsDir);
    expect(pin?.rebaselined?.protectedChange).toBe(true);
    expect(pin?.rebaselined?.by).toBe("prn_x");
  });

  test("a file-level change that decides a protected criterion needs the owner, though its own digest stays", async () => {
    const ctx = newCtx();
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
        gradersHash: "g1",
        criteria: protectedRecord("c1", "m-all"),
      }),
    );
    // `combine: any`: the same criterion digest, a moved `measuring` digest.
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
      gradersHash: "g2",
      criteria: protectedRecord("c1", "m-any"),
    });
    const result = await rebaseline(ctx, next);
    expect(result.refused).toContain("protected criterion dates is measured differently");
    expect(result.refused).toContain("no owner check was supplied");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("a calibration that changes a protected judge's cut needs the owner", async () => {
    const ctx = newCtx();
    const calibrated = (minScore: number) => ({
      path: "/x/judge-calibration.json",
      applied: [{ grader: "exact", specKey: "default", minScore, passingScore: 1 + minScore * 4 }],
    });
    await finish(
      ctx,
      makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
        criteria: protectedRecord("c1"),
        judgeCalibration: calibrated(0.8),
      }),
    );
    const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
      criteria: protectedRecord("c1"),
      judgeCalibration: calibrated(0.1),
    });
    const result = await rebaseline(ctx, next);
    expect(result.refused).toContain("protected criterion dates is measured differently");
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_aaaa1111aaaa1111");
  });

  test("an ungated run that unprotects a criterion is promoted only with the owner", async () => {
    for (const owner of [false, true]) {
      const ctx = newCtx();
      await finish(
        ctx,
        makeRun(ctx, "run_aaaa1111aaaa1111", [makeSample("a", true, 1)], {
          criteria: protectedRecord("c1"),
        }),
      );
      const unprotected = [{ ...protectedRecord("c2")[0], protected: undefined }];
      const next = makeRun(ctx, "run_bbbb2222bbbb2222", [makeSample("a", true, 1)], {
        criteria: unprotected as never,
      });
      await finishEvalRun({
        summary: next,
        specName: "concierge",
        datasetHash: "d".repeat(64),
        outDir: next.outDir,
        gateRequested: false,
        promote: true,
        evalsDir: ctx.evalsDir,
        write: ctx.write,
        warn: ctx.warn,
        ...(owner ? { ownerCheck: () => ({ ok: true as const }) } : {}),
      });
      const pin = getBaseline("concierge", "smoke", ctx.evalsDir);
      if (owner) {
        expect(pin?.runId).toBe("run_bbbb2222bbbb2222");
        expect(pin?.rebaselined).toMatchObject({ reason: "manual", protectedChange: true });
      } else {
        expect(pin?.runId).toBe("run_aaaa1111aaaa1111");
        expect(ctx.lines.join("\n")).toContain("protected criterion dates is gone or unprotected");
      }
    }
  });
});

describe("finishEvalRun — a lineage whose pin an agent's tool cleared", () => {
  const A = "run_aaaa1111aaaa1111";
  const B = "run_bbbb2222bbbb2222";
  const samples = [makeSample("a", true, 1)];

  const C = "run_cccc3333cccc3333";
  const heldTo = (runId: string, because = "cleared by the tool") =>
    `[eval] the baseline ${runId} is not pinned (${because}); this run is still held to it`;
  const HELD = heldTo(A);
  const LOST = "its pin is gone from baselines.json";
  const pinsOf = (ctx: Ctx) => readFileSync(join(ctx.evalsDir, "baselines.json"), "utf8");
  const tear = (ctx: Ctx) =>
    appendFileSync(join(ctx.evalsDir, "baseline-moves.jsonl"), "{ not json\n");
  const ARM = { armId: "fast", routing: "candidate:$fast" as EvalRoutingMode };

  /** A legacy pin, and beside it the per-arm lineage {@link ARM} pinned to run A; its key. */
  async function legacyThenArm(ctx: Ctx, rows: SampleResult[]): Promise<string> {
    const config = { gradersHash: "g1" };
    await finish(ctx, makeRun(ctx, "run_prim1111prim1111", rows, config));
    await finish(ctx, makeRun(ctx, "run_seed1111seed1111", rows, config), ARM);
    await finish(ctx, makeRun(ctx, A, rows, config), ARM);
    const at = resolveBaseline(
      { specName: "concierge", datasetName: "smoke", ...ARM },
      ctx.evalsDir,
    );
    expect(at.entry?.runId).toBe(A);
    return at.key;
  }

  /** What the tool records and does for a clear of `from` on `lineage`. */
  function toolClear(
    ctx: Ctx,
    lineage: string,
    from: string | null,
    ts = "2026-07-02T00:00:00.000Z",
  ): void {
    const move = appendBaselineMove(ctx.evalsDir, {
      v: 1,
      ts,
      lineage,
      from,
      to: null,
      reason: "reset",
      cmd: "EvalBaselinePin",
    });
    if (!move.ok) throw new Error(move.reason);
    clearBaseline(lineage, ctx.evalsDir);
    appendBaselineMoveOutcome(ctx.evalsDir, { move: move.digest, landed: true, ts });
  }

  /** A lineage pinned to run A (graders `g1`), then cleared by the tool. */
  async function cleared(): Promise<{ ctx: Ctx; pins: () => string }> {
    const ctx = newCtx();
    await finish(ctx, makeRun(ctx, A, samples, { gradersHash: "g1" }));
    toolClear(ctx, "concierge::smoke", A);
    ctx.lines.length = 0;
    return { ctx, pins: () => readFileSync(join(ctx.evalsDir, "baselines.json"), "utf8") };
  }

  test("a run measured differently sets no baseline and says why, and --rebaseline pins it", async () => {
    const { ctx, pins } = await cleared();
    const before = pins();
    const run = makeRun(ctx, B, samples, { gradersHash: "g2" });
    expect(await finish(ctx, run)).toEqual({ gateFailed: false, notComparable: "instrument" });
    expect(await finish(ctx, run, { gateRequested: true })).toMatchObject({
      gateFailed: true,
      notComparable: "instrument",
    });
    expect(pins()).toBe(before);
    expect(ctx.lines).toContain(HELD);
    expect(ctx.lines.join("\n")).toContain(`not comparable with baseline ${A}`);
    expect(ctx.lines.join("\n")).not.toContain("baseline set");
    expect(await finish(ctx, run, { rebaseline: true })).toMatchObject({ rebaselined: true });
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)).toMatchObject({
      runId: B,
      rebaselined: { from: A, reason: "instrument-changed" },
    });
  });

  test("a run at least as good as the cleared one passes against it, and is pinned with no mark", async () => {
    const { ctx } = await cleared();
    const run = makeRun(ctx, B, samples, { gradersHash: "g1" });
    expect(await finish(ctx, run, { gateRequested: true })).toEqual({ gateFailed: false });
    const pin = getBaseline("concierge", "smoke", ctx.evalsDir);
    expect(pin?.runId).toBe(B);
    expect(pin?.rebaselined).toBeUndefined();
    expect(ctx.lines.filter((line) => line === HELD)).toHaveLength(1);
    expect(ctx.lines).toContain("[eval] gate: PASS");
    // It passed, so it is what the lineage is held to when its pin goes with another
    // writer's change of the file.
    clearBaseline("concierge::smoke", ctx.evalsDir);
    ctx.lines.length = 0;
    const before = pinsOf(ctx);
    const worse = makeRun(ctx, C, [makeSample("a", false, 0)], { gradersHash: "g1" });
    expect(await finish(ctx, worse, { gateRequested: true })).toMatchObject({
      gateFailed: true,
      gateReason: expect.stringContaining("pass-rate"),
    });
    const other = makeRun(ctx, C, samples, { gradersHash: "g3" });
    expect(await finish(ctx, other)).toMatchObject({ notComparable: "instrument" });
    expect(ctx.lines).toContain(heldTo(B, LOST));
    expect(pinsOf(ctx)).toBe(before);
  });

  test("clear, a set alike, then its pin goes with another writer's change: a worse run fails the gate", async () => {
    const good = [makeSample("a", true, 1), makeSample("b", true, 1)];
    const bad = [makeSample("a", false, 0), makeSample("b", false, 0)];
    for (const arm of [undefined, ARM]) {
      const ctx = newCtx();
      const key = arm === undefined ? "concierge::smoke" : await legacyThenArm(ctx, good);
      if (arm === undefined) await finish(ctx, makeRun(ctx, A, good, { gradersHash: "g1" }));
      await finish(ctx, makeRun(ctx, B, good, { gradersHash: "g1" }), { ...arm, promote: false });
      toolClear(ctx, key, A);
      const ts = "2026-07-03T00:00:00.000Z";
      const set = appendBaselineMove(ctx.evalsDir, {
        v: 1,
        ts,
        lineage: key,
        from: null,
        to: B,
        reason: "manual",
        cmd: "EvalBaselinePin",
      });
      if (!set.ok) throw new Error(set.reason);
      appendBaselineMoveOutcome(ctx.evalsDir, { move: set.digest, landed: true, ts });
      // The set's pin is not in the file: a write for another lineage took it along.
      const before = pinsOf(ctx);
      ctx.lines.length = 0;
      const failed = await finish(ctx, makeRun(ctx, C, bad, { gradersHash: "g1" }), {
        ...arm,
        gateRequested: true,
      });
      expect([arm?.armId, failed.gateFailed]).toEqual([arm?.armId, true]);
      expect(ctx.lines).toContain(heldTo(B, LOST));
      expect(pinsOf(ctx)).toBe(before);
    }
  });

  test("a run that passes with an instrument field recorded on one side only is pinned, as over a live pin", async () => {
    const { ctx } = await cleared();
    const run = makeRun(ctx, B, samples, { gradersHash: "g1", pluginsDigest: "p1" });
    expect(await finish(ctx, run, { gateRequested: true })).toEqual({ gateFailed: false });
    expect(ctx.lines).toContain(`[eval] baseline set: ${B} (promoted)`);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe(B);
  });

  test("a pin a person makes while a run is judged stays, whatever this run would do", async () => {
    const person = "run_eeee5555eeee5555";
    /** Run A's answers, graded again as run B's graders do. */
    const regradeBaseline = async (pinned: BaselineEntry) => {
      const outDir = `${pinned.outDir}-again`;
      persistRun(makeSummary("run_again", samples, outDir, 100, { gradersHash: "g2" }));
      return loadRun(outDir);
    };
    for (const [at, gradersHash, opts] of [
      ["[eval] gate: PASS", "g1", {}],
      ["[eval] --rebaseline: re-anchoring", "g1", { rebaseline: true }],
      ["[eval] gate: PASS (against the regraded", "g2", { regradeBaseline }],
    ] as const) {
      for (const live of [true, false]) {
        const ctx = newCtx();
        await finish(ctx, makeRun(ctx, A, samples, { gradersHash: "g1" }));
        const seen = getBaseline("concierge", "smoke", ctx.evalsDir) as BaselineEntry;
        if (!live) toolClear(ctx, "concierge::smoke", A);
        await finish(ctx, makeRun(ctx, B, samples, { gradersHash }), {
          ...opts,
          onLine: (line) => {
            if (line.startsWith(at)) setBaseline({ ...seen, runId: person }, ctx.evalsDir);
          },
        });
        expect([at, live, getBaseline("concierge", "smoke", ctx.evalsDir)?.runId]).toEqual([
          at,
          live,
          person,
        ]);
        expect(ctx.lines.join("\n")).toContain("another pin is there now, or none");
      }
    }
  });

  test("a first run is held to what the tool cleared by the time it is pinned", async () => {
    const ctx = newCtx();
    const replayed = { toolRecording: { mode: "replay", dir: "cassettes" } } as Partial<
      EvalRunSummary["config"]
    >;
    const run = makeRun(ctx, B, samples, { gradersHash: "g2", ...replayed });
    // The warning about a replayed run is the last thing said before its pin is written.
    const warn = (line: string) => {
      ctx.warn(line);
      const row = JSON.parse(readFileSync(join(ctx.evalsDir, "index.jsonl"), "utf8"));
      appendRunIndex({ ...row, runId: A, gradersHash: "g1" }, ctx.evalsDir);
      toolClear(ctx, "concierge::smoke", A);
    };
    await finish({ ...ctx, warn }, run);
    expect(ctx.warnings).toHaveLength(1);
    expect(ctx.lines.join("\n")).toContain(
      "baseline not set (first run for concierge/smoke): cleared",
    );
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)).toBeUndefined();
  });

  test("a line that cannot be read holds back no lineage that never had a run before", async () => {
    const { ctx } = await cleared();
    await finish(ctx, makeRun(ctx, B, samples, { gradersHash: "g1" }));
    tear(ctx);
    for (const datasetName of ["other", "smoke+regressions@v1", "smoke+regressions@v2"]) {
      const run = makeRun(ctx, `run_${datasetName.replace(/\W/g, "_")}`, samples, {
        gradersHash: "g1",
        datasetName,
      });
      const result = await finish(ctx, run, { gateRequested: true });
      expect([datasetName, result]).toEqual([datasetName, { gateFailed: false }]);
      expect(getBaseline("concierge", datasetName, ctx.evalsDir)?.runId).toBe(run.runId);
    }
  });

  test("a run that does worse than the cleared one, or lost a case, is not pinned, and fails a requested gate", async () => {
    const both = [makeSample("a", true, 1), makeSample("b", true, 1)];
    for (const [name, rows, datasetHash, answer, reason] of [
      ["worse", [makeSample("a", true, 1), makeSample("b", false, 0)], undefined, {}, "pass-rate"],
      [
        "a case gone",
        [makeSample("a", true, 1)],
        "e".repeat(64),
        { notComparable: "cases_removed" },
        "not comparable",
      ],
    ] as const) {
      for (const arm of [undefined, ARM]) {
        const ctx = newCtx();
        const key = arm === undefined ? "concierge::smoke" : await legacyThenArm(ctx, both);
        if (arm === undefined) await finish(ctx, makeRun(ctx, A, both, { gradersHash: "g1" }));
        toolClear(ctx, key, A);
        const before = readFileSync(join(ctx.evalsDir, "baselines.json"), "utf8");
        const run = makeRun(ctx, B, [...rows], { gradersHash: "g1" });
        const hash = datasetHash !== undefined ? { datasetHash } : {};
        const at = [name, arm?.armId];
        expect([at, await finish(ctx, run, { ...arm, ...hash })]).toEqual([
          at,
          { gateFailed: false, ...answer },
        ]);
        const gated = await finish(ctx, run, { ...arm, ...hash, gateRequested: true });
        expect([at, gated]).toEqual([
          at,
          { gateFailed: true, gateReason: expect.stringContaining(reason), ...answer },
        ]);
        expect(readFileSync(join(ctx.evalsDir, "baselines.json"), "utf8")).toBe(before);
      }
    }
  });

  test("when the cleared run's results are gone, the run is not comparable with it", async () => {
    const { ctx, pins } = await cleared();
    const before = pins();
    rmSync(join(ctx.root, A), { recursive: true, force: true });
    const run = makeRun(ctx, B, samples, { gradersHash: "g1" });
    expect(await finish(ctx, run, { gateRequested: true })).toMatchObject({
      gateFailed: true,
      notComparable: "baseline_unreadable",
    });
    expect(pins()).toBe(before);
  });

  test("a partial run is held to the cleared baseline as to a live one", async () => {
    const { ctx, pins } = await cleared();
    const before = pins();
    const run = { ...makeRun(ctx, B, samples, { gradersHash: "g1" }), partial: true };
    persistRun(run as EvalRunSummary);
    const result = await finish(ctx, run as EvalRunSummary, { gateRequested: true });
    expect(result.gateFailed).toBe(true);
    expect(ctx.lines).toContain(`[eval] baseline kept: ${A}`);
    expect(pins()).toBe(before);
  });

  test("a union run is held to its primary's cleared baseline, as to a live one", async () => {
    const union = { datasetName: "smoke+regressions@v1", gradersHash: "g1" };
    const worse = [makeSample("a", false, 0), makeSample("r1", true, 1)];
    const good = [makeSample("a", true, 1), makeSample("r1", true, 1)];
    const hash = { datasetHash: "u".repeat(64), gateRequested: true };
    const digests = (outDir: string, ids: string[]) =>
      writeFileSync(
        join(outDir, "cases.json"),
        JSON.stringify({ version: 1, digests: Object.fromEntries(ids.map((id) => [id, id])) }),
      );
    const { ctx, pins } = await cleared();
    digests(join(ctx.root, A), ["a"]);
    const before = pins();
    const failing = makeRun(ctx, B, worse, union);
    digests(failing.outDir, ["a", "r1"]);
    const failed = await finish(ctx, failing, hash);
    expect(failed.gateFailed).toBe(true);
    expect(failed.gateReason).toContain("pass-rate dropped");
    expect(ctx.lines.join("\n")).toContain(
      `gating against ${A}, which the tool cleared for concierge/smoke`,
    );
    expect(pins()).toBe(before);
    const passing = makeRun(ctx, "run_cccc3333cccc3333", good, union);
    digests(passing.outDir, ["a", "r1"]);
    expect(await finish(ctx, passing, hash)).toEqual({ gateFailed: false });
    expect(getBaseline("concierge", union.datasetName, ctx.evalsDir)?.runId).toBe(passing.runId);
    // The tool clears a lower union, and the next union follows that one.
    toolClear(ctx, `concierge::${union.datasetName}`, passing.runId, "2026-07-03T00:00:00.000Z");
    const next = makeRun(ctx, "run_dddd4444dddd4444", worse, {
      ...union,
      datasetName: "smoke+regressions@v2",
    });
    digests(next.outDir, ["a", "r1"]);
    const after = pins();
    expect((await finish(ctx, next, hash)).gateFailed).toBe(true);
    expect(ctx.lines.join("\n")).toContain(
      `gating against ${passing.runId}, which the tool cleared`,
    );
    expect(pins()).toBe(after);
  });

  test("a union run whose primary's cleared run cannot be told pins nothing, and fails a requested gate", async () => {
    const { ctx, pins } = await cleared();
    writeFileSync(join(ctx.evalsDir, "index.jsonl"), "");
    const before = pins();
    const union = { datasetName: "smoke+regressions@v1", gradersHash: "g1" };
    const run = makeRun(ctx, B, samples, union);
    expect(await finish(ctx, run)).toEqual({ gateFailed: false });
    expect(await finish(ctx, run, { gateRequested: true })).toMatchObject({
      gateFailed: true,
      notComparable: "instrument",
    });
    expect(pins()).toBe(before);
    expect((await finish(ctx, run, { rebaseline: true })).rebaselined).toBe(true);
    expect(getBaseline("concierge", union.datasetName, ctx.evalsDir)?.rebaselined?.from).toBe(A);
  });

  test("a union lineage cleared beside its pinned primary is re-anchored from its own cleared run", async () => {
    const ctx = newCtx();
    const union = { datasetName: "smoke+regressions@v1", gradersHash: "g1" };
    await finish(ctx, makeRun(ctx, "run_prim1111prim1111", samples, { gradersHash: "g1" }));
    await finish(ctx, makeRun(ctx, A, samples, union));
    expect(getBaseline("concierge", union.datasetName, ctx.evalsDir)?.runId).toBe(A);
    toolClear(ctx, `concierge::${union.datasetName}`, A);
    const run = makeRun(ctx, B, samples, { ...union, gradersHash: "g2" });
    expect((await finish(ctx, run, { rebaseline: true })).rebaselined).toBe(true);
    expect(getBaseline("concierge", union.datasetName, ctx.evalsDir)).toMatchObject({
      runId: B,
      rebaselined: { from: A },
    });
  });

  test("--rebaseline over a cleared run that cannot be read asks the owner when this run has a protected criterion", async () => {
    const criteria = [{ id: "dates", digest: "c1", protected: true, graders: [] }];
    const no = () => ({ ok: false, reason: "not the owner" }) as const;
    // The run's directory is gone; its row is gone too; the record itself cannot say.
    for (const [name, breakIt] of [
      ["results", () => {}],
      ["row", (ctx: Ctx) => writeFileSync(join(ctx.evalsDir, "index.jsonl"), "")],
      [
        "record",
        (ctx: Ctx) => appendFileSync(join(ctx.evalsDir, "baseline-moves.jsonl"), "{ not json\n"),
      ],
    ] as const) {
      const { ctx, pins } = await cleared();
      rmSync(join(ctx.root, A), { recursive: true, force: true });
      breakIt(ctx);
      const before = pins();
      const config = { gradersHash: "g2", criteria } as Partial<EvalRunSummary["config"]>;
      const run = makeRun(ctx, B, samples, config);
      const refused = await finish(ctx, run, { rebaseline: true, ownerCheck: no });
      expect([name, refused.gateFailed, refused.refused]).toEqual([
        name,
        true,
        expect.stringContaining("needs this harness's owner (not the owner)"),
      ]);
      expect(pins()).toBe(before);
      const allowed = await finish(ctx, run, {
        rebaseline: true,
        ownerCheck: () => ({ ok: true, principal: "prn_o" }),
      });
      expect([name, allowed.rebaselined]).toEqual([name, true]);
      expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.rebaselined).toMatchObject({
        protectedChange: true,
        by: "prn_o",
        ...(name === "record" ? {} : { from: A }),
      });
    }
  });

  test("--regrade-baseline pins nothing over a cleared run that cannot be told, whoever runs it", async () => {
    const { ctx, pins } = await cleared();
    rmSync(join(ctx.root, A), { recursive: true, force: true });
    writeFileSync(join(ctx.evalsDir, "index.jsonl"), "");
    const before = pins();
    const run = makeRun(ctx, B, samples, { gradersHash: "g2" });
    const regradeBaseline = async () => {
      throw new Error("not reached");
    };
    const out = await finish(ctx, run, {
      regradeBaseline,
      ownerCheck: () => ({ ok: true, principal: "prn_o" }),
    });
    expect(out.rebaselined).toBeUndefined();
    expect(ctx.lines.join("\n")).toContain("baseline not set");
    expect(pins()).toBe(before);
  });

  test("a command no person started re-anchors no union whose primary was cleared, known or not", async () => {
    for (const known of [true, false]) {
      const { ctx } = await cleared();
      if (!known) writeFileSync(join(ctx.evalsDir, "index.jsonl"), "");
      const before = pinsOf(ctx);
      const union = { datasetName: "smoke+regressions@v1", gradersHash: "g2" };
      const refused = await finish(ctx, makeRun(ctx, B, samples, union), {
        rebaseline: true,
        notAPerson: "an agent's tool started it",
      });
      expect([known, refused.gateFailed, refused.refused]).toEqual([
        known,
        true,
        expect.stringContaining("only a person re-anchors it"),
      ]);
      expect(pinsOf(ctx)).toBe(before);
    }
  });

  test("a union follows a newer pinned union over an older one that cannot be told, and never the reverse", async () => {
    const ctx = newCtx();
    const run = (n: number, passed = true) =>
      makeRun(ctx, `run_v${n}`, [makeSample("a", passed, passed ? 1 : 0)], {
        gradersHash: "g1",
        datasetName: `smoke+regressions@v${n}`,
      });
    const lineage = (n: number) => ({
      specName: "concierge",
      datasetName: `smoke+regressions@v${n}`,
    });
    for (const n of [1, 3]) await finish(ctx, run(n));
    const index = join(ctx.evalsDir, "index.jsonl");
    const rows = readFileSync(index, "utf8").trim().split("\n");
    const without = (runId: string) =>
      writeFileSync(index, `${rows.filter((r) => !r.includes(`"${runId}"`)).join("\n")}\n`);
    toolClear(ctx, "concierge::smoke+regressions@v1", "run_v1");
    without("run_v1");
    expect(unionPredecessor(lineage(4), ctx.evalsDir)).toMatchObject({ pin: { runId: "run_v3" } });
    // v2 follows only v1.
    expect(unionPredecessor(lineage(2), ctx.evalsDir)).toMatchObject({ state: "unknown" });
    const failed = await finish(ctx, run(4, false), { gateRequested: true });
    expect([failed.gateFailed, failed.gateReason]).toEqual([
      true,
      expect.stringContaining("pass-rate"),
    ]);
    // The newest one cannot be told, and an older one is known.
    toolClear(ctx, "concierge::smoke+regressions@v3", "run_v3");
    without("run_v3");
    expect(unionPredecessor(lineage(4), ctx.evalsDir)).toMatchObject({
      state: "unknown",
      run: "run_v3",
    });
  });

  test("--rebaseline names the cleared run and what changed since", async () => {
    const { ctx } = await cleared();
    const run = makeRun(ctx, B, [makeSample("z", true, 1)], { gradersHash: "g2" });
    await finish(ctx, run, { rebaseline: true });
    const out = ctx.lines.join("\n");
    expect(out).toContain(`re-anchoring concierge/smoke (was ${A})`);
    expect(out).toContain("cases removed: a");
    expect(out).toContain("cases added: z");
  });

  test("a command no person started re-anchors nothing the tool cleared, and still re-anchors a live pin", async () => {
    const { ctx, pins } = await cleared();
    const before = pins();
    const run = makeRun(ctx, B, samples, { gradersHash: "g2" });
    const agent = { notAPerson: "an agent's tool started it" };
    let regraded = 0;
    const regradeBaseline = async () => {
      regraded += 1;
      throw new Error("not reached");
    };
    for (const flag of [{ rebaseline: true }, { regradeBaseline }]) {
      const refused = await finish(ctx, run, { ...agent, ...flag });
      expect(refused.gateFailed).toBe(true);
      expect(refused.refused).toContain("only a person re-anchors it");
      expect(pins()).toBe(before);
    }
    expect(regraded).toBe(0);
    await finish(ctx, run, { rebaseline: true });
    const next = makeRun(ctx, "run_cccc3333cccc3333", samples, { gradersHash: "g3" });
    expect((await finish(ctx, next, { ...agent, rebaseline: true })).rebaselined).toBe(true);
  });

  test("when the record was not read whole every run is held, and the owner's --rebaseline pins", async () => {
    const { ctx, pins } = await cleared();
    const moves = join(ctx.evalsDir, "baseline-moves.jsonl");
    truncateSync(moves, 9 * 1024 * 1024);
    appendFileSync(moves, "\n");
    toolClear(ctx, "concierge::other", null);
    const before = pins();
    for (const gradersHash of ["g1", "g2"]) {
      ctx.lines.length = 0;
      const run = makeRun(ctx, B, samples, { gradersHash });
      expect(await finish(ctx, run)).toEqual({ gateFailed: false });
      expect(ctx.lines).toEqual([
        expect.stringContaining(
          "[eval] baseline not set (first run for concierge/smoke): baseline-moves.jsonl could not",
        ),
      ]);
      expect(await finish(ctx, run, { gateRequested: true })).toEqual({
        gateFailed: true,
        gateReason: expect.stringContaining("could not be read whole"),
        notComparable: "instrument",
      });
      expect(pins()).toBe(before);
      const out = ctx.lines.join("\n");
      expect(out).toContain("`crewhaus eval --rebaseline --reason <code>`");
      expect(out).toContain("could not be read whole");
    }
    const run = makeRun(ctx, B, samples, { gradersHash: "g2" });
    const asked = await finish(ctx, run, {
      rebaseline: true,
      ownerCheck: () => ({ ok: false, reason: "not the owner" }),
    });
    expect([asked.gateFailed, asked.refused]).toEqual([
      true,
      expect.stringContaining("needs this harness's owner (not the owner)"),
    ]);
    expect(pins()).toBe(before);
    const owner = await finish(ctx, run, {
      rebaseline: true,
      ownerCheck: () => ({ ok: true, principal: "prn_o" }),
    });
    expect(owner.rebaselined).toBe(true);
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.rebaselined).toMatchObject({
      reason: "instrument-changed",
      protectedChange: true,
      by: "prn_o",
    });
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe(B);
  });

  test("--rebaseline over a cleared run that lists a protected criterion compares the two runs' cases", async () => {
    const criteria = [{ id: "dates", digest: "c1", protected: true, graders: [] }];
    const ctx = newCtx();
    const both = [makeSample("a", true, 1), makeSample("b", true, 1)];
    const config = { gradersHash: "g1", criteria } as Partial<EvalRunSummary["config"]>;
    const inEvals = (runId: string, rows: SampleResult[]) => {
      const summary = makeSummary(runId, rows, join(ctx.evalsDir, runId), 100, config);
      persistRun(summary);
      return summary;
    };
    await finish(ctx, inEvals(A, both));
    toolClear(ctx, "concierge::smoke", A);
    const before = readFileSync(join(ctx.evalsDir, "baselines.json"), "utf8");
    const result = await finish(ctx, inEvals(B, samples), {
      rebaseline: true,
      gateRequested: true,
    });
    expect(result.gateFailed).toBe(true);
    expect(ctx.lines.join("\n")).toContain("scope are gone: b");
    expect(readFileSync(join(ctx.evalsDir, "baselines.json"), "utf8")).toBe(before);
  });

  test("a per-arm lineage beside a legacy pin is re-anchored once cleared, and follows its own rule otherwise", async () => {
    const ctx = newCtx();
    const arm = { armId: "fast", routing: "candidate:$fast" as EvalRoutingMode };
    const key = { specName: "concierge", datasetName: "smoke", ...arm };
    const ownPin = () => resolveBaseline(key, ctx.evalsDir).entry;
    await finish(ctx, makeRun(ctx, "run_prim1111prim1111", samples, { gradersHash: "g1" }));
    // Never cleared: there is nothing to re-anchor, and the per-arm rule applies.
    ctx.lines.length = 0;
    await finish(ctx, makeRun(ctx, A, samples, { gradersHash: "g1" }), {
      ...arm,
      rebaseline: true,
    });
    expect(ownPin()).toBeUndefined();
    expect(ctx.lines).toEqual([
      "[eval] --rebaseline: concierge/smoke#fast has no baseline of its own yet, so there is nothing to re-anchor — this run follows the per-arm lineage rule below.",
      "[eval] new per-arm lineage concierge/smoke#fast — recorded, not gated and not promotable (the legacy concierge/smoke baseline measures a different instrument). Re-run to establish this arm's own baseline.",
    ]);
    // Established by its second run, then cleared by the tool.
    await finish(ctx, makeRun(ctx, B, samples, { gradersHash: "g1" }), arm);
    expect(ownPin()?.runId).toBe(B);
    toolClear(ctx, resolveBaseline(key, ctx.evalsDir).key, B);
    const next = makeRun(ctx, "run_cccc3333cccc3333", samples, { gradersHash: "g2" });
    expect((await finish(ctx, next, { ...arm, gateRequested: true })).gateFailed).toBe(true);
    expect(ownPin()).toBeUndefined();
    await finish(ctx, next, { ...arm, rebaseline: true });
    expect(ownPin()).toMatchObject({ runId: "run_cccc3333cccc3333", rebaselined: { from: B } });
    expect(getBaseline("concierge", "smoke", ctx.evalsDir)?.runId).toBe("run_prim1111prim1111");
  });

  test("a per-arm lineage follows the per-arm rule beside a legacy pin the tool cleared", async () => {
    const { ctx } = await cleared();
    const run = makeRun(ctx, B, samples, { gradersHash: "g1" });
    expect(await finish(ctx, run, ARM)).toEqual({ gateFailed: false });
    expect(ctx.lines.join("\n")).toContain("new per-arm lineage concierge/smoke#fast");
  });

  test("the union follows the pin that was newest when it was cleared", async () => {
    const ctx = newCtx();
    const config = { gradersHash: "g1" };
    const union = { ...config, datasetName: "smoke+regressions@v1" };
    const primary = makeRun(ctx, A, samples, config);
    await finish(ctx, primary);
    await finish(ctx, makeRun(ctx, B, samples, union));
    // A person pinned the primary's run after the union's; then the tool cleared it.
    const key = "concierge::smoke";
    const pinnedAt = "2026-08-01T00:00:00.000Z";
    const move = appendBaselineMove(ctx.evalsDir, {
      v: 1,
      ts: "2026-08-02T00:00:00.000Z",
      lineage: key,
      from: A,
      to: null,
      pinnedAt,
      reason: "reset",
      cmd: "EvalBaselinePin",
    });
    if (!move.ok) throw new Error(move.reason);
    clearBaseline(key, ctx.evalsDir);
    const lineage = { specName: "concierge", datasetName: "smoke+regressions@v2" };
    expect(unionPredecessor(lineage, ctx.evalsDir)).toMatchObject({
      state: "pinned",
      cleared: true,
      pin: { runId: A, ts: pinnedAt },
    });
  });
});
