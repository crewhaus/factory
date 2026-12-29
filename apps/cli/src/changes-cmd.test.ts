/**
 * `crewhaus changes`, the quality receipts and the CLI's change producers, against a
 * throwaway harness: every writing verb runs under its `quality.changes.*` receipt in
 * the harness's own ledger; a re-anchor's receipt is named by the pin it made; a loop
 * that proposes never writes the spec; a write-back records the change it made.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EXIT_FOR_ERROR, mintId } from "@crewhaus/control-contract";
import {
  type LeaseRecord,
  acquireMutatingLease,
  controlPaths,
  foldStates,
} from "@crewhaus/control-records";
import { commandsLedgerOf, currentLocalIdentity } from "@crewhaus/control-service";
import type { EvalRunSummary } from "@crewhaus/eval-runner";
import { createProcessOps } from "@crewhaus/harness-supervisor";
import {
  HOME_JOB_DECIDER_ENV,
  HOME_JOB_ENV,
  QUALITY_CHANGE_JOB_KIND,
} from "@crewhaus/harness-supervisor/job-kinds";
import { contentRefOf, readChanges } from "@crewhaus/quality-service";
import { PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import { governedHome, linkMember, project, removeGovernedDirs } from "./__test__/governed";
import { runApprovalsCommand } from "./approvals-cmd";
import { producedLines, proposeChange, recordWriteBack } from "./change-producers";
import { runChangesCommand } from "./changes-cmd";
import { directControl, harnessIdOf, liveHarnessDirs } from "./daemon-cmd";
import { runFlywheelLoop } from "./flywheel";
import { _releaseHeldLeasesForTest } from "./mutating-lease";
import { reanchorUnderReceipt } from "./quality-receipts";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  removeGovernedDirs();
});

const SPEC = `name: shop
target: cli
agent:
  model: claude-sonnet-4-5
  instructions: Help the customer.
`;
const PROPOSED = SPEC.replace("Help the customer.", "Help the customer, briefly.");

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

function harness(): { dir: string; env: Record<string, string> } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "changes-cmd-")));
  roots.push(root);
  const dir = join(root, "harness");
  put(dir, "crewhaus.yaml", SPEC);
  put(dir, "eval/graders.yaml", "graders:\n  - name: exact\n    type: exact_match\n");
  put(dir, "proposed.yaml", PROPOSED);
  return {
    dir,
    env: {
      CREWHAUS_REGISTRY_ROOT: join(root, "registry"),
      CREWHAUS_HANGAR_ROOT: join(root, "hangar"),
      CREWHAUS_NO_REGISTRY: "1",
    },
  };
}

function receipts(dir: string): Record<string, unknown>[] {
  const fold = foldStates(commandsLedgerOf(dir));
  return fold.ok ? [...fold.objects.values()].map((o) => o.record as Record<string, unknown>) : [];
}

describe("crewhaus changes", () => {
  test("propose files a change under one receipt and writes nothing to the spec", async () => {
    const { dir, env } = harness();
    const out = await runChangesCommand(["propose", "--from", "proposed.yaml"], { cwd: dir, env });
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toMatch(/^proposed chg_/);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
    const read = readChanges(dir);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.rows).toHaveLength(1);
    const row = read.rows[0];
    expect(row?.state).toBe("proposed");
    const [receipt] = receipts(dir);
    expect(receipt?.["kind"]).toBe("quality.changes.create");
    expect(receipt?.["state"]).toBe("succeeded");
    expect(row?.cmd).toBe(receipt?.["id"] as string);
    expect(String(receipt?.["target"])).toEndWith(`/change/${row?.id}`);
  });

  test("propose --dry-run names the id it would file and writes nothing", async () => {
    const { dir, env } = harness();
    const out = await runChangesCommand(["propose", "--from", "proposed.yaml", "--dry-run"], {
      cwd: dir,
      env,
    });
    expect(out.lines[0]).toMatch(/^would file chg_/);
    expect(readChanges(dir).state).toBe("absent");
    expect(receipts(dir)).toEqual([]);
  });

  test("list and show read; withdraw runs under its receipt", async () => {
    const { dir, env } = harness();
    await runChangesCommand(["propose", "--from", "proposed.yaml"], { cwd: dir, env });
    const read = readChanges(dir);
    if (read.state !== "present") throw new Error(read.state);
    const chg = read.rows[0]?.id as string;
    const listed = await runChangesCommand(["list"], { cwd: dir, env });
    expect(listed.lines.join("\n")).toContain(chg);
    const shown = await runChangesCommand(["show", chg], { cwd: dir, env });
    expect(shown.lines.join("\n")).toContain(`crewhaus changes check ${chg}`);
    expect(receipts(dir)).toHaveLength(1);
    const withdrawn = await runChangesCommand(["withdraw", chg], { cwd: dir, env });
    expect(withdrawn.exitCode).toBe(0);
    const after = readChanges(dir);
    expect(after.state === "present" && after.rows[0]?.state).toBe("withdrawn");
    expect(receipts(dir).map((r) => r["kind"])).toContain("quality.changes.withdraw");
  });

  test("decline needs a reason a person may give", async () => {
    const { dir, env } = harness();
    await expect(
      runChangesCommand(["decline", "chg_01m76e6f05hp514w9j4v3qymka", "--reason", "regressed"], {
        cwd: dir,
        env,
      }),
    ).rejects.toThrow(/--reason is one of/);
  });

  test("adopt of a change with no granted decision is refused under a rejected receipt", async () => {
    const { dir, env } = harness();
    await runChangesCommand(["propose", "--from", "proposed.yaml"], { cwd: dir, env });
    const read = readChanges(dir);
    if (read.state !== "present") throw new Error(read.state);
    const row = read.rows[0];
    const out = await runChangesCommand(
      ["adopt", row?.id as string, "--expect", row?.base.revision as string],
      { cwd: dir, env },
    );
    expect(out.exitCode).not.toBe(0);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
    const adopt = receipts(dir).find((r) => r["kind"] === "quality.changes.adopt");
    expect(adopt?.["state"]).toBe("rejected");
  });
});

describe("a re-anchor's receipt", () => {
  test("is written before the pin, and the pin is handed its id", async () => {
    const { dir, env } = harness();
    let seen: string | undefined;
    const outcome = await reanchorUnderReceipt({
      harnessDir: dir,
      runId: "run_0123456789abcdef",
      reason: "instrument-changed",
      env,
      pin: (receipt) => {
        seen = receipt;
        // The receipt is in the ledger before the pin runs.
        expect(receipts(dir).map((r) => r["id"])).toContain(receipt);
        return { ok: false, refusal: { code: "nothing_measured", reason: "test pin" } };
      },
    });
    expect(seen).toMatch(/^cmd_/);
    expect(outcome.ok).toBe(false);
    const [receipt] = receipts(dir);
    expect(receipt?.["kind"]).toBe("quality.baselines.rebaseline");
    expect(String(receipt?.["target"])).toEndWith("/evalrun/run_0123456789abcdef");
  });

  test("a receipt that cannot be written answers a receipt refusal and never pins", async () => {
    const { dir, env } = harness();
    // A file where the harness's control directory belongs makes the ledger unwritable.
    put(dir, ".crewhaus/run/control", "not a directory");
    let pinned = false;
    const outcome = await reanchorUnderReceipt({
      harnessDir: dir,
      runId: "run_0123456789abcdef",
      env,
      pin: () => {
        pinned = true;
        return { ok: false, refusal: { code: "nothing_measured", reason: "x" } };
      },
    });
    expect(pinned).toBe(false);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.refusal.code).toBe("receipt");
  });
});

describe("the CLI's change producers", () => {
  test("a proposing loop files a proposed change and the spec is byte-identical", async () => {
    const { dir, env } = harness();
    const before = readFileSync(join(dir, "crewhaus.yaml"));
    const filed = await proposeChange({
      specPath: join(dir, "crewhaus.yaml"),
      source: "optimize",
      baseText: SPEC,
      candidateText: PROPOSED,
      dataset: join(dir, "eval/dataset.jsonl"),
      env,
    });
    expect(filed.ok).toBe(true);
    expect(readFileSync(join(dir, "crewhaus.yaml")).equals(before)).toBe(true);
    const read = readChanges(dir);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.rows.map((r) => [r.state, r.source])).toEqual([["proposed", "optimize"]]);
    expect(producedLines("[optimize]", filed)[0]).toContain("the spec was not written");
  });

  test("a write-back records the change it made as adopted", async () => {
    const { dir, env } = harness();
    writeFileSync(join(dir, "crewhaus.yaml"), PROPOSED);
    const recorded = await recordWriteBack({
      specPath: join(dir, "crewhaus.yaml"),
      source: "flywheel",
      baseText: SPEC,
      candidateText: PROPOSED,
      env,
    });
    expect(recorded.ok).toBe(true);
    const read = readChanges(dir);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.rows.map((r) => [r.state, r.source, r.via])).toEqual([
      ["adopted", "flywheel", "cli"],
    ]);
  });
});

describe("flywheel run --propose", () => {
  const summary = (passRate: number, passed: boolean[]): EvalRunSummary =>
    ({
      runId: `run_${passRate}`,
      startedAt: "t",
      endedAt: "t",
      samples: passed.map((p, i) => ({
        sampleId: `s${i}`,
        sessionId: "sess",
        startedAt: "t",
        endedAt: "t",
        latencyMs: 1,
        turns: 1,
        tokens: { input: 0, output: 0 },
        model: "m",
        agentOutput: "x",
        grades: { overall: { passed: p, score: p ? 1 : 0, rationale: "" }, perGrader: [] },
      })),
      aggregates: {
        passRate,
        meanScore: passRate,
        p50Turns: 1,
        p95Turns: 1,
        p50LatencyMs: 1,
        p95LatencyMs: 1,
        totalTokens: { input: 0, output: 0 },
        errorCount: 0,
      },
      config: { specHash: "s", datasetName: "d", graderNames: [], model: "m", concurrency: 1 },
      outDir: "/x",
    }) as unknown as EvalRunSummary;

  test("an accepted candidate is one proposed change, its evidence the gate's, and the spec is untouched", async () => {
    const { dir, env } = harness();
    const before = readFileSync(join(dir, "crewhaus.yaml"));
    const result = await runFlywheelLoop({
      sourceYaml: SPEC,
      dryRun: false,
      hooks: {
        compileCheck: () => undefined,
        evalRun: async (label) =>
          label === "before" ? summary(0.5, [true, false]) : summary(1, [true, true]),
        optimize: async () => ({
          applied: true,
          patchedYaml: PROPOSED,
          runId: "opt_1",
          outDir: "/x",
          scoreBefore: 0.5,
          scoreAfter: 1,
          mutatorName: "rule-based",
          iterations: 1,
          spendUsd: "$0",
        }),
        applyAccepted: async (outcome, measured) => {
          const filed = await proposeChange({
            specPath: join(dir, "crewhaus.yaml"),
            source: "flywheel",
            baseText: SPEC,
            candidateText: outcome.patchedYaml,
            evidence: {
              passRateBefore: measured?.before.aggregates.passRate,
              passRateAfter: measured?.after.aggregates.passRate,
            },
            env,
          });
          if (!filed.ok) throw new Error(filed.reason);
        },
      },
    });
    expect(result.outcome).toBe("accepted");
    expect(readFileSync(join(dir, "crewhaus.yaml")).equals(before)).toBe(true);
    const read = readChanges(dir);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.rows.map((r) => [r.state, r.source])).toEqual([["proposed", "flywheel"]]);
    const evidence = JSON.parse(
      readFileSync(join(dir, read.rows[0]?.contentRef as string, "evidence.json"), "utf8"),
    );
    expect(evidence).toEqual({ passRateBefore: 0.5, passRateAfter: 1 });
  });
});

describe("what a changes writer records on its way past", () => {
  /** A spec change on the lifecycle, moved legally up to `to`. */
  async function changeIn(dir: string, to: "checking" | "monitoring"): Promise<string> {
    const { createChange, moveChange, readChange } = await import("@crewhaus/quality-service");
    const at = Date.now() - 60_000;
    const created = await createChange({
      harnessDir: dir,
      kind: "spec",
      source: "manual",
      spec: "crewhaus.yaml",
      graders: "eval/graders.yaml",
      dataset: "eval/dataset.jsonl",
      baseText: SPEC,
      candidateText: PROPOSED,
      actor: "sys:reconcile",
      now: () => at,
      ...(to === "monitoring" ? { adopted: {} } : {}),
    });
    if (!created.ok) throw new Error(created.reason);
    const id = created.row.id;
    const path =
      to === "checking" ? (["checking"] as const) : (["activated", "monitoring"] as const);
    let from = created.row.state;
    for (const state of path) {
      const row = readChange(dir, id);
      if (row === undefined) throw new Error("no row");
      const moved = await moveChange(dir, from, {
        ...row,
        state,
        at: new Date(at).toISOString(),
        ...(state === "monitoring" ? { until: new Date(at + 3_600_000).toISOString() } : {}),
      });
      if (!moved.ok) throw new Error(moved.reason);
      from = state;
    }
    return id;
  }

  test("an SLO rollback the run path recorded is written as rolled back by sys:slo", async () => {
    const { dir, env } = harness();
    const chg = await changeIn(dir, "monitoring");
    const { openAuditLog } = await import("@crewhaus/audit-log");
    const log = await openAuditLog({ rootDir: join(dir, ".crewhaus", "audit") });
    await log.append({ kind: "slo_mitigation", payload: { rung: "rollback" } });
    const out = await runChangesCommand(["propose", "--from", "proposed.yaml"], { cwd: dir, env });
    expect(out.exitCode).toBe(0);
    const read = readChanges(dir);
    if (read.state !== "present") throw new Error(read.state);
    const row = read.rows.find((r) => r.id === chg);
    expect(row?.state).toBe("rolled-back");
    expect(row?.actor).toBe("sys:slo");
  });

  test("a watched change with no SLO rollback is left watching before its end", async () => {
    const { dir, env } = harness();
    const chg = await changeIn(dir, "monitoring");
    await runChangesCommand(["propose", "--from", "proposed.yaml"], { cwd: dir, env });
    const read = readChanges(dir);
    expect(read.state === "present" && read.rows.find((r) => r.id === chg)?.state).toBe(
      "monitoring",
    );
  });

  test("a check that was interrupted is failed by the next writer, and can be checked again", async () => {
    const { dir, env } = harness();
    const chg = await changeIn(dir, "checking");
    const out = await runChangesCommand(["withdraw", chg], { cwd: dir, env });
    expect(out.exitCode).toBe(0);
    const read = readChanges(dir);
    // failed, then withdrawn by the verb the person asked for.
    expect(read.state === "present" && read.rows.find((r) => r.id === chg)?.state).toBe(
      "withdrawn",
    );
  });
});

describe("a changes writer receipts the baseline moves an agent's tool recorded", () => {
  test("one receipt per move, as sys:runtime, and none on the next pass", async () => {
    const { dir, env } = harness();
    const { appendBaselineMove, appendBaselineMoveOutcome } = await import("@crewhaus/eval-report");
    put(dir, ".crewhaus/evals/baselines.json", "{}");
    const evals = join(dir, ".crewhaus", "evals");
    const ts = new Date().toISOString();
    const move = appendBaselineMove(evals, {
      v: 1,
      ts,
      lineage: "shop::smoke",
      from: "run_00000000000000d1",
      to: null,
      reason: "reset",
      cmd: "EvalBaselinePin",
    });
    if (!move.ok) throw new Error(move.reason);
    appendBaselineMoveOutcome(evals, { move: move.digest, landed: true, ts });
    await runChangesCommand(["propose", "--from", "proposed.yaml"], { cwd: dir, env });
    const pins = () => receipts(dir).filter((r) => r["kind"] === "quality.baselines.pin");
    expect(pins().map((r) => [r["actor"], r["state"], r["via"]])).toEqual([
      ["sys:runtime", "succeeded", "system"],
    ]);
    await runChangesCommand(["propose", "--from", "proposed.yaml"], { cwd: dir, env });
    expect(pins()).toHaveLength(1);
  });

  test("a move with no outcome is decided by the command's own clock", async () => {
    const { dir, env } = harness();
    const { appendBaselineMove, readBaselineMoveReceipts } = await import("@crewhaus/eval-report");
    put(dir, ".crewhaus/evals/baselines.json", "{}");
    const evals = join(dir, ".crewhaus", "evals");
    const at = Date.now();
    const move = appendBaselineMove(evals, {
      v: 1,
      ts: new Date(at).toISOString(),
      lineage: "shop::smoke",
      from: "run_00000000000000d1",
      to: "run_00000000000000d2",
      reason: "manual",
      cmd: "EvalBaselinePin",
    });
    if (!move.ok) throw new Error(move.reason);
    const pass = (now: number) =>
      runChangesCommand(["propose", "--from", "proposed.yaml"], { cwd: dir, env, now: () => now });
    await pass(at);
    expect(readBaselineMoveReceipts(evals).receipts.size).toBe(0);
    await pass(at + 60 * 60_000);
    expect(readBaselineMoveReceipts(evals).receipts.get(move.digest)?.landed).toBe(false);
  });
});

describe("what a person decides is refused under an agent's tool", () => {
  const AGENT = { CREWHAUS_AGENT_TOOL: "Bash" };
  const CHG = "chg_01m76e6f05hp514w9j4v3qymka";
  for (const argv of [
    ["check", CHG, "--live"],
    ["check", CHG, "--live", "--yes"],
    ["adopt", CHG, "--expect", `sha256:${"a".repeat(64)}`],
    ["rollback", CHG, "--expect", `sha256:${"a".repeat(64)}`],
  ]) {
    test(`changes ${argv.join(" ")}`, async () => {
      const { dir, env } = harness();
      const out = await runChangesCommand(argv, { cwd: dir, env: { ...env, ...AGENT } });
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
      expect(out.lines.join("\n")).toContain("started by an agent's tool");
      expect(receipts(dir)).toEqual([]);
    });
  }
});

/**
 * A spec change on a registry dataset with no holdout, checked and granted. Its candidate is
 * `candidate`: a prompt change by default, a maintainer's to adopt.
 */
async function granted(dir: string, candidate: string = PROPOSED): Promise<string> {
  const { chg, decision } = await checkedPassing(dir, candidate);
  const { casAppend, decisionsLedger } = await import("@crewhaus/control-records");
  const { readAdoptionDecision } = await import("@crewhaus/quality-service");
  const row = readAdoptionDecision(dir, decision);
  if (row === undefined) throw new Error("no decision");
  const cas = await casAppend(decisionsLedger(dir), decision, "pending", {
    ...row,
    state: "granted",
    decision: "grant",
    decidedAt: new Date().toISOString(),
  } as never);
  expect(cas.ok).toBe(true);
  return chg;
}

/** The same change with its check passed, its decision still open. */
async function checkedPassing(
  dir: string,
  candidate: string,
): Promise<{ readonly chg: string; readonly decision: string }> {
  const { createFileBackedRegistry } = await import("@crewhaus/dataset-registry");
  const { gradersConfigHash, parseGradersConfig } = await import("@crewhaus/eval-grader");
  const { checkChange, createChange } = await import("@crewhaus/quality-service");
  const registry = createFileBackedRegistry({ rootDir: join(dir, ".crewhaus", "datasets") });
  await registry.put({
    name: "cases",
    version: "v1",
    splits: { train: [{ id: "c0", input: "q", expected_output: "ok" }], dev: [] },
  });
  const now = () => Date.now();
  const created = await createChange({
    harnessDir: dir,
    kind: "spec",
    source: "manual",
    spec: "crewhaus.yaml",
    graders: "eval/graders.yaml",
    dataset: "registry:cases",
    baseText: SPEC,
    candidateText: candidate,
    actor: "sys:reconcile",
    now,
  });
  if (!created.ok) throw new Error(created.reason);
  let seq = 0;
  const evalSpec = async (args: {
    readonly samples: ReadonlyArray<{ readonly id: string }>;
    readonly gradersYaml: string;
  }) => {
    seq += 1;
    return {
      runId: `run_${String(seq).padStart(16, "0")}`,
      startedAt: "t",
      endedAt: "t",
      samples: args.samples.map((s) => ({
        sampleId: s.id,
        sessionId: "sess_0000000000000000",
        startedAt: "t",
        endedAt: "t",
        latencyMs: 1,
        turns: 1,
        tokens: { input: 0, output: 0 },
        model: "m",
        agentOutput: "ok",
        grades: {
          overall: { passed: true, score: 1, rationale: "" },
          perGrader: [{ name: "exact", passed: true, score: 1, rationale: "" }],
        },
      })),
      aggregates: { passRate: 1, meanScore: 1, measured: args.samples.length },
      config: {
        specHash: "s",
        datasetName: "cases",
        graderNames: ["exact"],
        model: "m",
        concurrency: 1,
        gradersHash: gradersConfigHash(parseGradersConfig(args.gradersYaml).config),
      },
      outDir: "/x",
    } as unknown as EvalRunSummary;
  };
  const checked = await checkChange({
    harnessDir: dir,
    chg: created.row.id,
    runners: {
      evalSpec,
      regrade: evalSpec,
      loadFileDataset: async () => {
        throw new Error("no file datasets");
      },
      addedToolSurface: () => [],
    },
    actor: "sys:reconcile",
    now,
  });
  if (!checked.ok) throw new Error(checked.reason);
  expect(checked.verdict.holdout).toBe("absent");
  return { chg: created.row.id, decision: checked.decision as string };
}

describe("what changes show prints runs as printed", () => {
  test("the adopt line of a change with no held-out check is not refused for it", async () => {
    const { dir, env } = harness();
    const chg = await granted(dir);
    const shown = await runChangesCommand(["show", chg], { cwd: dir, env });
    const line = shown.lines
      .map((l) => l.trim())
      .find((l) => l.startsWith("crewhaus changes adopt"));
    expect(line).toBeDefined();
    expect(line).toContain("--without-holdout");
    const argv = (line as string).split(" ").slice(2);
    const adopted = await runChangesCommand(argv, { cwd: dir, env });
    expect(adopted.lines.join("\n")).not.toContain("held-out");
    expect(adopted.exitCode).toBe(0);
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(PROPOSED);
  }, 20_000); // compiles the spec to compute the instrument now

  test("a regressed change shows regressed with the run, and its rollback", async () => {
    const { dir, env } = harness();
    const { createChange, moveChange } = await import("@crewhaus/quality-service");
    const created = await createChange({
      harnessDir: dir,
      kind: "spec",
      source: "manual",
      spec: "crewhaus.yaml",
      graders: "eval/graders.yaml",
      dataset: "eval/dataset.jsonl",
      baseText: SPEC,
      candidateText: PROPOSED,
      actor: "sys:reconcile",
      now: () => Date.now(),
      adopted: {},
    });
    if (!created.ok) throw new Error(created.reason);
    let row = created.row;
    for (const [from, next] of [
      ["adopted", { state: "activated" }],
      ["activated", { state: "monitoring", until: new Date().toISOString() }],
      [
        "monitoring",
        { state: "regressed", reason: "regressed", regressedRun: "run_00000000000000f8" },
      ],
    ] as const) {
      const moved = await moveChange(dir, from, { ...row, ...next });
      if (!moved.ok) throw new Error(moved.reason);
      row = moved.row;
    }
    const shown = await runChangesCommand(["show", row.id], { cwd: dir, env });
    const text = shown.lines.join("\n");
    expect(text).toContain("regressed (run run_00000000000000f8)");
    expect(text).toContain(
      `crewhaus changes rollback ${row.id} --expect ${row.adoption?.revision}`,
    );
    const listed = await runChangesCommand(["list"], { cwd: dir, env });
    expect(listed.lines.join("\n")).toContain("regressed (run run_00000000000000f8)");
  });

  test("a watched change a later run found worse reads regressed before any writer, and a writer records it so, never kept", async () => {
    const helpers = await import("../../../packages/quality-service/src/test-helpers");
    const { checkChange, createChange, moveChange, readChange } = await import(
      "@crewhaus/quality-service"
    );
    const { NOW, fakeRunners, run } = helpers;
    const dir = await helpers.harness({ cases: 9 });
    const env = harness().env;
    try {
      // A spec change checked against the base, its base passing 8 of 9.
      const created = await createChange({
        harnessDir: dir,
        kind: "spec",
        source: "manual",
        spec: "crewhaus.yaml",
        graders: "eval/graders.yaml",
        dataset: "registry:cases",
        baseText: helpers.SPEC,
        candidateText: helpers.SPEC.replace("Help the customer.", "Help the customer kindly."),
        actor: "sys:reconcile",
        now: () => NOW,
      });
      if (!created.ok) throw new Error(created.reason);
      const { runners } = fakeRunners((_l, a) =>
        Object.fromEntries(a.samples.map((s, i) => [s.id, i === 0 ? "fail" : "pass"])),
      );
      const checked = await checkChange({
        harnessDir: dir,
        chg: created.row.id,
        runners: {
          ...runners,
          evalSpec: async (args) => {
            const summary = await runners.evalSpec(args);
            mkdirSync(args.outDir, { recursive: true });
            writeFileSync(join(args.outDir, "results.json"), JSON.stringify(summary));
            return summary;
          },
        },
        actor: "sys:reconcile",
        now: () => NOW,
      });
      if (!checked.ok) throw new Error(checked.reason);
      const lineage = (
        JSON.parse(readFileSync(join(dir, checked.evidenceRef), "utf8")) as {
          lineage: { dataset: string };
        }
      ).lineage.dataset;
      let row = readChange(dir, created.row.id);
      if (row === undefined) throw new Error("no row");
      const revision = `sha256:${"e".repeat(64)}`;
      for (const [from, next] of [
        ["awaiting-decision", { state: "adopted", adoption: { specHash: revision, revision } }],
        ["adopted", { state: "activated" }],
        // The watch already ended.
        ["activated", { state: "monitoring", until: new Date(NOW + 1000).toISOString() }],
      ] as const) {
        const moved = await moveChange(dir, from, {
          ...row,
          ...next,
          at: new Date(NOW).toISOString(),
        });
        if (!moved.ok) throw new Error(moved.reason);
        row = moved.row;
      }
      // A later run of the same lineage passes 4 of 9.
      const base = JSON.parse(
        readFileSync(
          join(dir, (row.evidenceRef as string).replace("evidence.json", "base/results.json")),
          "utf8",
        ),
      ) as { samples: Array<{ sampleId: string }> };
      const ids = base.samples.map((x) => x.sampleId);
      const runId = "run_00000000000000f9";
      const evals = join(dir, ".crewhaus", "evals");
      mkdirSync(join(evals, runId), { recursive: true });
      writeFileSync(
        join(evals, runId, "results.json"),
        JSON.stringify(
          run(runId, Object.fromEntries(ids.map((id, i) => [id, i < 4 ? "pass" : "fail"])), {
            datasetName: lineage,
          }),
        ),
      );
      writeFileSync(
        join(evals, "index.jsonl"),
        `${JSON.stringify({
          runId,
          specName: "shop",
          specHash: "s",
          datasetName: lineage,
          datasetHash: "d",
          gradersHash: "graders-1",
          passRate: 4 / ids.length,
          meanScore: 4 / ids.length,
          sampleCount: ids.length,
          ts: new Date(NOW + 500).toISOString(),
          outDir: join(evals, runId),
        })}\n`,
      );
      // A read: still recorded monitoring, shown regressed with its run.
      const shown = await runChangesCommand(["show", row.id], { cwd: dir, env });
      expect(shown.lines.join("\n")).toContain(`regressed (run ${runId})`);
      expect(readChange(dir, row.id)?.state).toBe("monitoring");
      // A writer verb (withdrawing another change) records it regressed, never kept.
      const other = await createChange({
        harnessDir: dir,
        kind: "spec",
        source: "manual",
        spec: "crewhaus.yaml",
        graders: "eval/graders.yaml",
        dataset: "registry:cases",
        baseText: helpers.SPEC,
        candidateText: helpers.SPEC.replace("Help the customer.", "Help the customer fast."),
        actor: "sys:reconcile",
        now: () => NOW,
      });
      if (!other.ok) throw new Error(other.reason);
      const withdrawn = await runChangesCommand(["withdraw", other.row.id], { cwd: dir, env });
      expect(withdrawn.exitCode).toBe(0);
      const recorded = readChange(dir, row.id);
      expect(recorded?.state).toBe("regressed");
      expect(recorded?.regressedRun).toBe(runId);
    } finally {
      helpers.removeTempDirs();
    }
  }, 20_000); // checks a change and runs two verbs end to end
});

describe("what a change's files hold prints with its controls escaped", () => {
  test("changes show, as text and as --json", async () => {
    const { dir, env } = harness();
    await runChangesCommand(["propose", "--from", "proposed.yaml"], { cwd: dir, env });
    const read = readChanges(dir);
    if (read.state !== "present") throw new Error(read.state);
    const chg = read.rows[0]?.id as string;
    // The change's patch file rewritten to hold controls in a path show prints.
    put(
      dir,
      join(contentRefOf(chg), "patch.json"),
      JSON.stringify({ diff: [{ kind: "set", path: `agent.${PLANTED_TEXT}` }] }),
    );
    const text = (await runChangesCommand(["show", chg], { cwd: dir, env })).lines.join("\n");
    expect(text).toContain("set agent.start\\u001b]52;c;Y2xpcA==\\u0007mid");
    expect(rawMarks(text)).toEqual([...noneRaw]);
    const json = (await runChangesCommand(["show", chg, "--json"], { cwd: dir, env })).lines.join(
      "\n",
    );
    expect(json).toContain("agent.start");
    expect(rawMarks(json)).toEqual([...noneRaw]);
    expect(JSON.parse(json).patch.diff[0].path).toBe(`agent.${PLANTED_TEXT}`);
  });
});

describe("inside a command Home runs as a job, a change is acted on only at the class Home decided", () => {
  const CMD = mintId("cmd");
  const homeJob = (decider: string, leaseRef: string) => ({
    CREWHAUS_HOME_JOB: "1",
    CREWHAUS_HOME_JOB_DECIDER: decider,
    CREWHAUS_HOME_JOB_COMMAND: CMD,
    CREWHAUS_LEASE_REF: leaseRef,
  });

  /**
   * Run `fn` while Home's server holds the harness's mutating lease for a job on a change that
   * it decided at `decider`, given the lease's ref and its release.
   */
  async function underHomeLease(
    dir: string,
    decider: "maintainer" | "owner" | undefined,
    fn: (ref: string, release: () => boolean) => Promise<void>,
  ): Promise<void> {
    const held = await acquireMutatingLease(
      dir,
      {
        head: "server",
        kind: QUALITY_CHANGE_JOB_KIND,
        cmd: CMD,
        ...(decider !== undefined ? { decider } : {}),
      },
      { probe: createProcessOps() },
    );
    if (!held.ok) throw new Error("the lease is held");
    try {
      await fn(held.lease.leaseRef, () => held.release());
    } finally {
      held.release();
    }
  }

  /** A list on which the local user decides nothing. */
  const listNobody = (dir: string): void =>
    put(
      dir,
      ".crewhaus/run/control/approvers.json",
      `${JSON.stringify({
        v: 1,
        epoch: 1,
        generatedAt: new Date().toISOString(),
        harness: "hrn_00000000000000c1",
        owner: "prn_0000000000000000000000000z",
        governedSince: new Date(Date.now() - 86_400_000).toISOString(),
        members: [],
        links: [],
      })}\n`,
    );

  /** The revision a change was proposed on. */
  function baseRevision(dir: string, chg: string): string {
    const read = readChanges(dir);
    if (read.state !== "present") throw new Error(read.state);
    return read.rows.find((row) => row.id === chg)?.base.revision as string;
  }
  const INTENT = `${PROPOSED}intent:\n  purpose: Help the customer.\n`;
  const REV = `sha256:${"a".repeat(64)}`;

  /** Every file under the harness, path by path, with its bytes. */
  function tree(dir: string, rel = ""): Map<string, string> {
    const out = new Map<string, string>();
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const path = join(rel, entry.name);
      if (entry.isDirectory()) for (const [k, v] of tree(dir, path)) out.set(k, v);
      else if (entry.isFile()) out.set(path, readFileSync(join(dir, path), "base64"));
    }
    return out;
  }

  /** A change filed straight into the records, unchecked. */
  async function filed(dir: string, candidate: string): Promise<string> {
    const { createChange } = await import("@crewhaus/quality-service");
    const created = await createChange({
      harnessDir: dir,
      kind: "spec",
      source: "manual",
      spec: "crewhaus.yaml",
      graders: "eval/graders.yaml",
      dataset: "eval/dataset.jsonl",
      baseText: SPEC,
      candidateText: candidate,
      actor: "sys:reconcile",
      now: () => Date.now(),
    });
    if (!created.ok) throw new Error(created.reason);
    return created.row.id;
  }

  /** Each verb exits forbidden, naming Home, and the harness is byte-identical. */
  async function refusedAll(
    dir: string,
    env: Record<string, string>,
    argvs: ReadonlyArray<readonly string[]>,
  ): Promise<void> {
    const before = tree(dir);
    const ledger = receipts(dir).length;
    for (const argv of argvs) {
      const out = await runChangesCommand(argv, { cwd: dir, env });
      expect(`${argv.join(" ")}: ${out.exitCode}`).toBe(
        `${argv.join(" ")}: ${EXIT_FOR_ERROR.forbidden}`,
      );
      expect(out.lines.join("\n")).toContain("run by Home for someone it did not decide");
    }
    expect(receipts(dir)).toHaveLength(ledger);
    expect(tree(dir)).toEqual(before);
  }

  test("with no class, adopt, rollback and a live check are refused, and nothing is written", async () => {
    const { dir, env } = harness();
    const chg = await filed(dir, PROPOSED);
    await underHomeLease(dir, undefined, async (ref) => {
      await refusedAll(dir, { ...env, ...homeJob("", ref) }, [
        ["adopt", chg, "--expect", REV],
        ["rollback", chg, "--expect", REV],
        ["check", chg, "--live", "--yes"],
      ]);
      // Any value but a class is no class.
      await refusedAll(dir, { ...env, ...homeJob("operator", ref) }, [
        ["adopt", chg, "--expect", REV],
      ]);
    });
  });

  test("with a maintainer's class, a change only the owner adopts or rolls back is refused, and nothing is written", async () => {
    const { dir, env } = harness();
    const chg = await filed(dir, INTENT);
    await underHomeLease(dir, "maintainer", (ref) =>
      refusedAll(dir, { ...env, ...homeJob("maintainer", ref) }, [
        ["adopt", chg, "--expect", REV],
        ["rollback", chg, "--expect", REV],
      ]),
    );
  });

  test("the owner's class counts only under a lease Home holds for the job now", async () => {
    const { dir, env } = harness();
    const chg = await filed(dir, INTENT);
    const argvs = [
      ["adopt", chg, "--expect", REV],
      ["rollback", chg, "--expect", REV],
      ["check", chg, "--live", "--yes"],
    ];
    const file = controlPaths(dir).mutatingLeaseFile;
    const REF = "the-lease";
    const lease = (over: Partial<LeaseRecord>): string =>
      `${JSON.stringify({
        v: 1,
        pid: process.pid,
        host: hostname(),
        head: "server",
        kind: QUALITY_CHANGE_JOB_KIND,
        acquiredAt: new Date().toISOString(),
        leaseRef: REF,
        cmd: CMD,
        decider: "owner",
        ...over,
      })}\n`;
    // No lease at all, whatever ref the command names.
    for (const ref of ["", REF]) {
      await refusedAll(dir, { ...env, ...homeJob("owner", ref) }, argvs);
    }
    // Home's lease for another job, or none named.
    put(dir, file, lease({}));
    for (const ref of ["", "another-lease"]) {
      await refusedAll(dir, { ...env, ...homeJob("owner", ref) }, argvs);
    }
    // A process that has ended.
    const gone = Bun.spawn([process.execPath, "--version"], { stdout: "ignore", stderr: "ignore" });
    await gone.exited;
    const started = createProcessOps().startTimeMs(process.pid);
    const records = [
      lease({ head: "cli" }),
      lease({ head: "resident" }),
      lease({ pid: gone.pid }),
      "not a lease\n",
      // Taken for a job of another kind, for another receipt or none, or at another class or none.
      lease({ kind: "quality-eval" }),
      lease({ kind: "compile" }),
      lease({ cmd: mintId("cmd") }),
      lease({ cmd: undefined }),
      lease({ decider: "maintainer" }),
      lease({ decider: undefined }),
      // This process's number, held by one that started an hour before it: a reused number.
      ...(started !== undefined ? [lease({ startedAt: started - 3_600_000 })] : []),
    ];
    for (const record of records) {
      put(dir, file, record);
      await refusedAll(dir, { ...env, ...homeJob("owner", REF) }, argvs);
    }
    // The positive control: the same record, held by this process, and the class counts.
    put(dir, file, lease({}));
    const counted = await runChangesCommand(["adopt", chg, "--expect", REV], {
      cwd: dir,
      env: { ...env, ...homeJob("owner", REF) },
    });
    expect(counted.exitCode).not.toBe(0);
    expect(counted.lines.join("\n")).not.toContain("did not decide");
  }, 20_000); // starts a process, and each verb reads the lease holder's start time

  test("on the real command line, a class with no lease of Home's adopts, rolls back and checks live nothing", async () => {
    const { dir, env } = harness();
    const chg = await granted(dir, INTENT);
    listNobody(dir);
    put(dir, ".env", `${HOME_JOB_ENV}=1\n${HOME_JOB_DECIDER_ENV}=owner\n`);
    const before = tree(dir);
    for (const argv of [
      ["adopt", chg, "--expect", baseRevision(dir, chg), "--without-holdout"],
      ["rollback", chg, "--expect", baseRevision(dir, chg)],
      ["check", chg, "--live", "--yes"],
    ]) {
      const proc = Bun.spawn(
        [process.execPath, join(import.meta.dir, "index.ts"), "changes", ...argv],
        {
          cwd: dir,
          env: { PATH: process.env["PATH"] ?? "", HOME: dirname(dir), ...env },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [out, err, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(`${argv[0]}: ${out}${err}`).toContain("run by Home for someone it did not decide");
      expect(`${argv[0]}: ${exitCode}`).toBe(`${argv[0]}: ${EXIT_FOR_ERROR.forbidden}`);
      expect(tree(dir)).toEqual(before);
    }
  }, 90_000); // starts the command line three times

  test("with the owner's class, an owner's change adopts, whatever the local user's place on the list", async () => {
    const { dir, env } = harness();
    const chg = await granted(dir, INTENT);
    listNobody(dir);
    const argv = ["adopt", chg, "--expect", baseRevision(dir, chg), "--without-holdout"];
    // The positive control: outside a Home job, the list decides, and it refuses.
    const outside = await runChangesCommand(argv, { cwd: dir, env });
    expect(outside.exitCode).not.toBe(0);
    expect(outside.lines.join("\n")).toContain("needs the harness's owner");
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
    // The command holds the lease for the rest of its process, which is this one.
    _releaseHeldLeasesForTest();
    await underHomeLease(dir, "owner", async (ref) => {
      const adopted = await runChangesCommand(argv, {
        cwd: dir,
        env: { ...env, ...homeJob("owner", ref) },
      });
      expect(adopted.lines.join("\n")).not.toContain("did not decide");
      expect(adopted.exitCode).toBe(0);
    });
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(INTENT);
  }, 20_000); // compiles the spec to compute the instrument now

  test("with a maintainer's class, a maintainer's change adopts", async () => {
    const { dir, env } = harness();
    const chg = await granted(dir);
    const argv = ["adopt", chg, "--expect", baseRevision(dir, chg), "--without-holdout"];
    await underHomeLease(dir, "maintainer", async (ref) => {
      const adopted = await runChangesCommand(argv, {
        cwd: dir,
        env: { ...env, ...homeJob("maintainer", ref) },
      });
      expect(adopted.exitCode).toBe(0);
    });
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(PROPOSED);
  }, 20_000); // compiles the spec to compute the instrument now

  test("a command that names no receipt holds no class", async () => {
    const { dir, env } = harness();
    const chg = await filed(dir, PROPOSED);
    await underHomeLease(dir, "maintainer", (ref) =>
      refusedAll(dir, { ...env, ...homeJob("maintainer", ref), CREWHAUS_HOME_JOB_COMMAND: "" }, [
        ["adopt", chg, "--expect", REV],
        ["check", chg, "--live", "--yes"],
      ]),
    );
  });

  test("a rollback asks again right before it writes: Home's lease has to stand until then", async () => {
    const { dir, env } = harness();
    const chg = await granted(dir);
    const adopt = ["adopt", chg, "--expect", baseRevision(dir, chg), "--without-holdout"];
    expect((await runChangesCommand(adopt, { cwd: dir, env })).exitCode).toBe(0);
    _releaseHeldLeasesForTest();
    const adopted = readFileSync(join(dir, "crewhaus.yaml"), "utf8");
    const { readChange } = await import("@crewhaus/quality-service");
    const revision = readChange(dir, chg)?.adoption?.revision as string;
    const argv = ["rollback", chg, "--expect", revision];
    await underHomeLease(dir, "maintainer", async (ref, release) => {
      let ended = false;
      const out = await runChangesCommand(argv, {
        cwd: dir,
        env: { ...env, ...homeJob("maintainer", ref) },
        // The clock is first read after the command's own check: the lease ends there.
        now: () => {
          ended = release() || ended;
          return Date.now();
        },
      });
      expect(ended).toBe(true);
      expect(out.lines.join("\n")).toContain("needs a maintainer or the owner");
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    });
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(adopted);
    expect(readChange(dir, chg)?.state).toBe("adopted");
    // The positive control: under a lease that stands, the same rollback is made.
    _releaseHeldLeasesForTest();
    await underHomeLease(dir, "maintainer", async (ref) => {
      const out = await runChangesCommand(argv, {
        cwd: dir,
        env: { ...env, ...homeJob("maintainer", ref) },
      });
      expect(out.exitCode).toBe(0);
    });
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
  }, 20_000); // adopts, which compiles the spec, and rolls back twice

  test("a live check asks again right before it starts: Home's lease has to stand until then", async () => {
    const { dir, env } = harness();
    put(dir, "eval/dataset.jsonl", `${JSON.stringify({ id: "c0", input: "q" })}\n`);
    const chg = await filed(dir, PROPOSED);
    await underHomeLease(dir, "maintainer", async (ref, release) => {
      let ended = false;
      const out = await runChangesCommand(["check", chg, "--live", "--yes"], {
        cwd: dir,
        env: { ...env, ...homeJob("maintainer", ref) },
        now: () => {
          ended = release() || ended;
          return Date.now();
        },
      });
      expect(ended).toBe(true);
      expect(out.lines.join("\n")).toContain("a live check needs a maintainer or the owner");
      expect(out.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    });
    const read = readChanges(dir);
    expect(read.state === "present" && read.rows.find((r) => r.id === chg)?.state).toBe("proposed");
  }, 20_000); // reads the lease holder's start time from the system
});

/** An adopted change from `base` to `candidate`, its candidate in place in `rel`. */
async function adoptedInPlace(
  dir: string,
  kind: "spec" | "graders",
  base: string,
  candidate: string,
): Promise<{ readonly chg: string; readonly revision: string }> {
  const { createChange } = await import("@crewhaus/quality-service");
  const rel = kind === "spec" ? "crewhaus.yaml" : "eval/graders.yaml";
  put(dir, rel, base);
  const created = await createChange({
    harnessDir: dir,
    kind,
    source: "manual",
    spec: "crewhaus.yaml",
    graders: "eval/graders.yaml",
    dataset: "eval/dataset.jsonl",
    baseText: base,
    candidateText: candidate,
    actor: "sys:reconcile",
    now: () => Date.now(),
    adopted: {},
  });
  if (!created.ok) throw new Error(created.reason);
  put(dir, rel, candidate);
  return { chg: created.row.id, revision: created.row.adoption?.revision as string };
}

const ANA = { username: "ana", hostname: "laptop" };

describe("a rollback is for whoever may make the change it writes", () => {
  const BAR = `${SPEC}evaluation:
  protected: true
  threshold: 0.8
  grader: { type: llm_judge, criteria: kind }
`;
  const CRITERIA = `graders:
  - name: exact
    type: exact_match
criteria:
  - id: tone
    title: Kind
    measured_by: [exact]
    protected: true
    mode: observe
`;
  /** Each change's kind, base and proposed text; undoing the first two needs the owner. */
  const OWNERS = [
    ["spec", BAR, BAR.replace("0.8", "0.9")],
    ["graders", CRITERIA, CRITERIA.replace("    mode: observe\n", "")],
  ] as const;
  const PROMPT = ["spec", BAR, BAR.replace("Help", "Kindly help")] as const;
  const fileOf = (dir: string, kind: "spec" | "graders") =>
    readFileSync(join(dir, kind === "spec" ? "crewhaus.yaml" : "eval/graders.yaml"), "utf8");

  /** A harness whose list names the local user, at `decide` or as its owner. */
  async function listed(decide: "maintainer" | "owner") {
    const { dir, env } = harness();
    const home = await governedHome(decide === "owner" ? currentLocalIdentity() : ANA);
    const members =
      decide === "owner"
        ? []
        : [
            {
              principal: linkMember(home.hangarRoot, currentLocalIdentity(), home.owner),
              decide,
            },
          ];
    project(dir, home.owner, members, home.hangarRoot);
    return { dir, env: { ...env, CREWHAUS_HANGAR_ROOT: home.hangarRoot } };
  }

  test("a maintainer on the harness's list undoes a prompt change, and not one whose undoing loosens a protected bar", async () => {
    for (const [kind, base, candidate] of OWNERS) {
      const { dir, env } = await listed("maintainer");
      const { chg, revision } = await adoptedInPlace(dir, kind, base, candidate);
      const out = await runChangesCommand(["rollback", chg, "--expect", revision], {
        cwd: dir,
        env,
      });
      expect([kind, out.exitCode]).toEqual([kind, EXIT_FOR_ERROR.forbidden]);
      expect(out.lines.join("\n")).toBe("rolling this change back needs the harness's owner");
      expect(fileOf(dir, kind)).toBe(candidate);
      expect(receipts(dir)).toEqual([]);
    }
    const { dir, env } = await listed("maintainer");
    const { chg, revision } = await adoptedInPlace(dir, ...PROMPT);
    const out = await runChangesCommand(["rollback", chg, "--expect", revision], { cwd: dir, env });
    expect(out.exitCode).toBe(0);
    expect(fileOf(dir, "spec")).toBe(PROMPT[1]);
    _releaseHeldLeasesForTest();
  }, 20_000); // several commands, each with a receipt and a lease

  test("the owner on the harness's list undoes every one of them", async () => {
    for (const [kind, base, candidate] of [...OWNERS, PROMPT]) {
      const { dir, env } = await listed("owner");
      const { chg, revision } = await adoptedInPlace(dir, kind, base, candidate);
      const out = await runChangesCommand(["rollback", chg, "--expect", revision], {
        cwd: dir,
        env,
      });
      expect([kind, out.exitCode]).toEqual([kind, 0]);
      expect(fileOf(dir, kind)).toBe(base);
      _releaseHeldLeasesForTest();
    }
  }, 20_000); // several commands, each with a receipt and a lease

  test("in a job of Home's, the class Home decided counts for what the rollback writes, under its live lease", async () => {
    const { dir, env } = harness();
    const [kind, base, candidate] = OWNERS[0];
    const { chg, revision } = await adoptedInPlace(dir, kind, base, candidate);
    const cmd = mintId("cmd");
    const undo = (decider: string, ref: string) =>
      runChangesCommand(["rollback", chg, "--expect", revision], {
        cwd: dir,
        env: {
          ...env,
          CREWHAUS_HOME_JOB: "1",
          CREWHAUS_HOME_JOB_DECIDER: decider,
          CREWHAUS_HOME_JOB_COMMAND: cmd,
          CREWHAUS_LEASE_REF: ref,
        },
      });
    const under = async (decider: "maintainer" | "owner") => {
      const held = await acquireMutatingLease(
        dir,
        { head: "server", kind: QUALITY_CHANGE_JOB_KIND, cmd, decider },
        { probe: createProcessOps() },
      );
      if (!held.ok) throw new Error("the lease is held");
      return await undo(decider, held.lease.leaseRef).finally(() => held.release());
    };
    for (const refused of [await under("maintainer"), await undo("owner", "no-such-lease")]) {
      expect(refused.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
      expect(refused.lines.join("\n")).toContain("did not decide is the owner");
    }
    expect(fileOf(dir, kind)).toBe(candidate);
    expect((await under("owner")).exitCode).toBe(0);
    expect(fileOf(dir, kind)).toBe(base);
  }, 20_000); // four commands, each asking who holds the lease
});

describe("with no list of who may approve, a change only the owner decides is Home's owner's", () => {
  const OPERATE = `${SPEC}permissions:\n  authority:\n    preset: operate\n`;

  /** `crewhaus approvals grant <dec_>` as the real local user, with the lines it says. */
  async function grantHere(dir: string, env: Record<string, string>, decision: string) {
    let said = "";
    const take = (text: string) => {
      said += text;
    };
    const identity = currentLocalIdentity();
    const code = await runApprovalsCommand({ positional: [decision], flags: {} }, "grant", {
      env,
      cwd: dir,
      identity,
      stdout: take,
      stderr: take,
      scopedSessionRoot: () => undefined,
      isTTY: () => false,
      ask: async () => "",
      control: directControl({ env, identity }),
      registryDirs: () => liveHarnessDirs({ env }),
      harnessIdOf: (at) => harnessIdOf(at, { env }),
    });
    return { code, said };
  }
  const decisions = async (dir: string): Promise<string> => {
    const { decisionsLedger, segmentRel } = await import("@crewhaus/control-records");
    return readFileSync(join(dir, segmentRel(decisionsLedger(dir).records, 1)), "utf8");
  };

  test("a linked member's grant and adoption are refused; the owner's go through", async () => {
    const { adoptChange, readAdoptionDecision } = await import("@crewhaus/quality-service");
    const local = currentLocalIdentity();
    const { dir, env: base } = harness();
    const { chg, decision } = await checkedPassing(dir, OPERATE);
    expect(readAdoptionDecision(dir, decision)?.requiredClass).toBe("owner");
    // One Home where the local user is a member, one where they are the owner.
    const others = await governedHome(ANA);
    linkMember(others.hangarRoot, local, others.owner);
    const member = { ...base, CREWHAUS_HANGAR_ROOT: others.hangarRoot };
    const mine = await governedHome(local);
    const owner = { ...base, CREWHAUS_HANGAR_ROOT: mine.hangarRoot };
    const spec = () => readFileSync(join(dir, "crewhaus.yaml"), "utf8");

    const pending = await decisions(dir);
    const refused = await grantHere(dir, member, decision);
    expect(refused.code).toBe(EXIT_FOR_ERROR.forbidden);
    expect(await decisions(dir)).toBe(pending);
    expect(spec()).toBe(SPEC);
    expect(receipts(dir).map((r) => [r["kind"], r["state"]])).toEqual([
      ["decisions.resolve", "rejected"],
    ]);

    expect((await grantHere(dir, owner, decision)).code).toBe(0);
    const open = await decisions(dir);
    const count = receipts(dir).length;
    const { readChange } = await import("@crewhaus/quality-service");
    const expect_ = readChange(dir, chg)?.base.revision as string;
    const argv = ["adopt", chg, "--expect", expect_, "--without-holdout"];
    const adopt = await runChangesCommand(argv, { cwd: dir, env: member });
    expect(adopt.exitCode).toBe(EXIT_FOR_ERROR.forbidden);
    expect(adopt.lines).toEqual(["adopting this change needs the harness's owner"]);
    expect([spec(), await decisions(dir), receipts(dir).length]).toEqual([SPEC, open, count]);
    // The adoption itself asks the same question again, and is answered the same way.
    expect(
      await adoptChange({
        harnessDir: dir,
        chg,
        expect: expect_,
        withoutHoldout: true,
        actor: "sys:reconcile",
        mayDecide: (needed) => needed !== "owner",
        instrumentNow: (inputs) =>
          import("./quality-runners").then((q) => q.currentCheckInstrument(dir, inputs)),
        now: () => Date.now(),
      }),
    ).toMatchObject({ ok: false, code: "not-authorized" });
    expect([spec(), await decisions(dir)]).toEqual([SPEC, open]);

    const adopted = await runChangesCommand(argv, { cwd: dir, env: owner });
    expect(adopted.exitCode).toBe(0);
    expect(spec()).toBe(OPERATE);
    _releaseHeldLeasesForTest();
  }, 30_000); // checks a change, and compiles the spec twice to compute the instrument now
});
