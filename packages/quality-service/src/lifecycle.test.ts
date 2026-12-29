/**
 * The change lifecycle: every move the `change` machine allows applies, a move it
 * does not is refused and, written raw, folded as an anomaly; the effective state is
 * pure; and the watch after activation is read, then recorded only by a writer.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHANGE_STATES, type ChangeState, MACHINES, mintId } from "@crewhaus/control-contract";
import { type LedgerRecord, append, casAppend, deploymentsLedger } from "@crewhaus/control-records";
import { createChange, observeChanges, rollbackChange } from "./adopt";
import { type CheckRunners, checkChange } from "./check";
import { deploymentViewOf, effectiveChangeState, watchOf } from "./lifecycle";
import { nextCommandsOf, observeInputs, watchSignals } from "./observe";
import {
  type ChangeRow,
  changeRowOf,
  changesLedger,
  moveChange,
  readChange,
  readChanges,
} from "./store";
import { NOW, SPEC, allPass, fakeRunners, harness, removeTempDirs, run } from "./test-helpers";

afterAll(removeTempDirs);

const ACTOR = mintId("prn");

function rowIn(state: ChangeState, id = mintId("chg", { now: NOW })): ChangeRow {
  return {
    v: 1,
    id,
    state,
    at: new Date(NOW).toISOString(),
    kind: "spec",
    source: "manual",
    base: { revision: `sha256:${"a".repeat(64)}` },
    patchDigest: "b".repeat(64),
    contentRef: `.crewhaus/proposals/${id}`,
    touches: { surfaces: ["prompts"], protected: false, intent: false, security: false },
  };
}

/** The shortest legal path from an entry state to `to`. */
function pathTo(to: ChangeState): ChangeState[] {
  const machine = MACHINES.change;
  const queue: ChangeState[][] = (machine.entry as readonly ChangeState[]).map((e) => [e]);
  const seen = new Set<string>(machine.entry);
  while (queue.length > 0) {
    const path = queue.shift() as ChangeState[];
    const last = path[path.length - 1] as ChangeState;
    if (last === to) return path;
    for (const next of machine.transitions[last] as readonly ChangeState[]) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push([...path, next]);
    }
  }
  throw new Error(`no path to ${to}`);
}

/** A change moved, legally, to `state`. */
async function reach(
  dir: string,
  state: ChangeState,
  extra: Partial<ChangeRow> = {},
): Promise<string> {
  const id = mintId("chg", { now: NOW });
  const [entry, ...rest] = pathTo(state);
  await casAppend(changesLedger(dir), id, null, {
    ...rowIn(entry as ChangeState, id),
    ...extra,
  } as unknown as LedgerRecord);
  let from = entry as ChangeState;
  for (const next of rest) {
    const moved = await moveChange(dir, from, { ...rowIn(next, id), ...extra });
    if (!moved.ok) throw new Error(moved.reason);
    from = next;
  }
  return id;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

describe("the change machine", () => {
  const machine = MACHINES.change;

  test("is total over the states, with entry and terminal states as declared", () => {
    expect([...machine.states].sort()).toEqual([...CHANGE_STATES].sort());
    expect([...machine.entry]).toEqual(["proposed", "adopted"]);
    for (const state of machine.terminal) {
      expect(machine.transitions[state as ChangeState]).toEqual([]);
      expect(machine.recoveryOwner[state as ChangeState]).toBe("none");
    }
    expect(machine.recoveryOwner.checking).toBe("operator");
    expect(machine.recoveryOwner.adopted).toBe("operator");
  });

  test("every move the table allows applies through the compare-and-set", async () => {
    const dir = await harness();
    let moves = 0;
    for (const from of machine.states as readonly ChangeState[]) {
      for (const to of machine.transitions[from] as readonly ChangeState[]) {
        const id = await reach(dir, from);
        expect(readChange(dir, id)?.state).toBe(from);
        const moved = await moveChange(dir, from, { ...rowIn(to, id) });
        expect({ from, to, ok: moved.ok }).toEqual({ from, to, ok: true });
        moves++;
      }
    }
    expect(moves).toBe(
      Object.values(machine.transitions).reduce((n, to) => n + (to as readonly string[]).length, 0),
    );
  });

  test("a move the table does not allow is refused, and the change stays where it was", async () => {
    const dir = await harness();
    const refused: Array<[ChangeState, ChangeState]> = [
      ["proposed", "adopted"],
      ["proposed", "checked"],
      ["checking", "awaiting-decision"],
      ["checked", "adopted"],
      ["awaiting-decision", "kept"],
    ];
    for (const [from, to] of refused) {
      const id = await reach(dir, from);
      const moved = await moveChange(dir, from, rowIn(to, id));
      expect(moved.ok).toBe(false);
      if (!moved.ok) expect(moved.code).toBe("illegal");
      expect(readChange(dir, id)?.state).toBe(from);
    }
  });

  test("an illegal row written past the compare-and-set is folded as an anomaly, never dropped", async () => {
    const dir = await harness();
    const id = mintId("chg", { now: NOW });
    await casAppend(changesLedger(dir), id, null, rowIn("proposed", id) as unknown as LedgerRecord);
    append(changesLedger(dir), { ...rowIn("kept", id), gen: 2, claim: `gen/${id}/2` });
    const read = readChanges(dir);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.rows.find((r) => r.id === id)?.state).toBe("proposed");
    expect(read.anomalies.some((a) => a.startsWith(id) && a.includes("proposed to kept"))).toBe(
      true,
    );
  });
});

describe("effectiveChangeState", () => {
  test("is pure: the same frozen inputs give the same answer and are not touched", () => {
    const awaiting = { ...rowIn("awaiting-decision"), decision: mintId("dec", { now: NOW }) };
    const adopted = {
      ...rowIn("adopted"),
      adoption: { specHash: `sha256:${"e".repeat(64)}`, revision: `sha256:${"e".repeat(64)}` },
    };
    const monitoring = { ...rowIn("monitoring"), until: new Date(NOW - 1).toISOString() };
    const rows = deepFreeze([awaiting, adopted, monitoring]);
    const deployments = deepFreeze([
      { id: mintId("dep", { now: NOW }), state: "active", specHash: adopted.adoption.specHash },
    ]);
    const decisions = deepFreeze([
      {
        id: awaiting.decision,
        kind: "change-adoption" as const,
        createdAt: new Date(NOW).toISOString(),
        expiresAt: new Date(NOW + 1000).toISOString(),
        requiredClass: "maintainer" as const,
        subject: {
          chg: awaiting.id,
          patchDigest: "p",
          baseRevision: "r",
          evidenceDigest: "e",
        },
        bindingDigest: "b",
        proposedBy: ACTOR,
        state: "pending" as const,
      },
    ]);
    const a = effectiveChangeState(rows, deployments, decisions, NOW);
    const b = effectiveChangeState(rows, deployments, decisions, NOW);
    expect(a).toEqual(b);
    expect(a.map((e) => e.display)).toEqual([
      "ready to decide",
      "active, not yet recorded",
      "watch ended",
    ]);
    expect(a[1]?.activatedBy).toBe(deployments[0]?.id);
    expect(a[2]?.watchEnded).toBe(true);
  });
});

describe("the watch after activation", () => {
  test("a comparable run after activation that is worse than the base reads regressed", () => {
    const row = { ...rowIn("monitoring"), until: new Date(NOW + 3_600_000).toISOString() };
    const base = run("run_base", { a: "pass", b: "pass" });
    const worse = run("run_worse", { a: "pass", b: "fail" });
    const signal = watchOf(row, {
      base,
      runs: [
        { ts: new Date(NOW - 10).toISOString(), summary: base },
        { ts: new Date(NOW + 10).toISOString(), summary: worse },
      ],
      audit: [],
      activatedAt: new Date(NOW).toISOString(),
      now: NOW + 20,
    });
    expect(signal.signal).toBe("regressed");
    // A run from before activation does not count.
    expect(
      watchOf(row, {
        base,
        runs: [{ ts: new Date(NOW - 10).toISOString(), summary: worse }],
        audit: [],
        activatedAt: new Date(NOW).toISOString(),
        now: NOW + 20,
      }).signal,
    ).toBe("none");
  });

  test("an SLO rollback rung after activation is recorded as rolled back by sys:slo, by a writer", async () => {
    const dir = await harness();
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
      adopted: {},
    });
    if (!created.ok) throw new Error(created.reason);
    const specHash = created.row.adoption?.specHash as string;
    const dep = mintId("dep", { now: NOW });
    await casAppend(deploymentsLedger(dir), dep, null, {
      state: "prepared",
      artifact: { specHash },
    });
    await casAppend(deploymentsLedger(dir), dep, "prepared", {
      state: "active",
      artifact: { specHash },
      activatedAt: new Date(NOW).toISOString(),
    });
    const first = await observeChanges({ harnessDir: dir, now: () => NOW });
    expect(first.activated).toEqual([created.row.id]);
    expect(readChange(dir, created.row.id)?.state).toBe("monitoring");
    const second = await observeChanges({
      harnessDir: dir,
      now: () => NOW + 60_000,
      audit: [{ kind: "slo_mitigation", ts: NOW + 30_000, payload: { rung: "rollback" } }],
    });
    expect(second.rolledBack).toEqual([created.row.id]);
    const row = readChange(dir, created.row.id);
    expect(row?.state).toBe("rolled-back");
    expect(row?.actor).toBe("sys:slo");
    expect(row?.reason).toBe("slo-rollback");
  });

  test("a read past the watch's end says it ended and writes nothing; a writer records kept", async () => {
    const dir = await harness();
    const id = await reach(dir, "monitoring", { until: new Date(NOW).toISOString() });
    const file = join(dir, ".crewhaus", "run", "control", "changes.jsonl");
    const before = readFileSync(file);
    const read = readChanges(dir);
    if (read.state !== "present") throw new Error(read.state);
    const [e] = effectiveChangeState(read.rows, [], [], NOW + 1);
    expect(e?.display).toBe("watch ended");
    expect(readFileSync(file).equals(before)).toBe(true);
    const observed = await observeChanges({ harnessDir: dir, now: () => NOW + 1 });
    expect(observed.kept).toEqual([id]);
    expect(readChange(dir, id)?.state).toBe("kept");
  });
});

describe("deploymentViewOf", () => {
  test("reads the artifact's spec hash and ignores a record with no id", () => {
    expect(deploymentViewOf({ id: "dep_x", state: "active", artifact: { specHash: "h" } })).toEqual(
      {
        id: "dep_x",
        state: "active",
        specHash: "h",
      },
    );
    expect(deploymentViewOf({ state: "active" })).toBeUndefined();
  });
});

describe("a check that did not finish", () => {
  test("a writer that holds the lease moves an interrupted check to failed; without that, it stays", async () => {
    const dir = await harness();
    const id = await reach(dir, "checking");
    const left = await observeChanges({ harnessDir: dir, now: () => NOW });
    expect(left.failed).toEqual([]);
    expect(readChange(dir, id)?.state).toBe("checking");
    const moved = await observeChanges({
      harnessDir: dir,
      now: () => NOW,
      interruptedCheck: () => true,
    });
    expect(moved.failed).toEqual([id]);
    const row = readChange(dir, id);
    expect(row?.state).toBe("failed");
    expect(row?.actor).toBe("sys:reconcile");
  });

  test("a check this process is running is never taken for interrupted", async () => {
    const dir = await harness();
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
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { runners } = fakeRunners((_l, a) => allPass(a));
    const slow: CheckRunners = {
      ...runners,
      evalSpec: async (args) => {
        started();
        await gate;
        return runners.evalSpec(args);
      },
    };
    const check = checkChange({
      harnessDir: dir,
      chg: created.row.id,
      runners: slow,
      actor: ACTOR,
      now: () => NOW,
    });
    await running;
    expect(readChange(dir, created.row.id)?.state).toBe("checking");
    const observed = await observeChanges({
      harnessDir: dir,
      now: () => NOW,
      interruptedCheck: () => true,
    });
    expect(observed.failed).toEqual([]);
    release();
    const done = await check;
    expect(done.ok).toBe(true);
  });

  test("an audit that cannot be read decides no watch", async () => {
    const dir = await harness();
    const id = await reach(dir, "monitoring", { until: new Date(NOW).toISOString() });
    const observed = await observeChanges({
      harnessDir: dir,
      now: () => NOW + 1,
      audit: "unreadable",
    });
    expect(observed.kept).toEqual([]);
    expect(readChange(dir, id)?.state).toBe("monitoring");
  });
});

describe("the watch sees a regression", () => {
  /** A checked spec change moved on to monitoring, its watch already past `until`. */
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
      // Nine of ten pass on both sides: the base passes 0.9.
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
      base: { runId: string };
    };
    let row = readChange(dir, created.row.id) as ChangeRow;
    const adoption = { specHash: `sha256:${"e".repeat(64)}`, revision: `sha256:${"e".repeat(64)}` };
    for (const [from, next] of [
      ["awaiting-decision", { state: "adopted", adoption }],
      ["adopted", { state: "activated", activation: mintId("dep", { now: NOW }) }],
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
    return { row, evidence };
  }

  /** A later live run of the lineage, as `crewhaus eval` records it. */
  function laterRun(dir: string, lineage: string, ids: readonly string[], passing: number) {
    const runId = "run_00000000000000f5";
    const verdicts = Object.fromEntries(ids.map((id, i) => [id, i < passing ? "pass" : "fail"]));
    const summary = run(runId, verdicts as Record<string, "pass" | "fail">, {
      datasetName: lineage,
    });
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

  test("a run worse than the base is recorded regressed with its run, never kept, past until", async () => {
    const dir = await harness({ cases: 9 });
    const { row, evidence } = await watched(dir);
    const base = JSON.parse(
      readFileSync(
        join(dir, row.evidenceRef?.replace("evidence.json", "base/results.json") as string),
        "utf8",
      ),
    ) as { samples: Array<{ sampleId: string }>; aggregates: { passRate: number } };
    expect(base.aggregates.passRate).toBeCloseTo(0.9, 6);
    const ids = base.samples.map((s) => s.sampleId);
    const runId = laterRun(dir, evidence.lineage.dataset, ids, Math.round(ids.length / 2));
    const inputs = await observeInputs(dir);
    expect(inputs.baseOf(row)?.runId).toBe(evidence.base.runId);
    expect(inputs.runsOf(row).map((r) => r.summary.runId)).toEqual([runId]);
    // A read shows it before any writer records it, and writes nothing.
    const read = readChanges(dir);
    if (read.state !== "present") throw new Error(read.state);
    const [before] = effectiveChangeState(
      read.rows,
      [],
      [],
      NOW + 2000,
      watchSignals(read.rows, inputs, NOW + 2000),
    );
    expect(before?.display).toBe(`regressed (run ${runId})`);
    expect(before?.regressedRun).toBe(runId);
    const observed = await observeChanges({
      harnessDir: dir,
      now: () => NOW + 2000,
      baseOf: inputs.baseOf,
      runsOf: inputs.runsOf,
      audit: inputs.audit,
    });
    expect(observed.kept).toEqual([]);
    expect(observed.regressed).toEqual([row.id]);
    const recorded = readChange(dir, row.id);
    expect(recorded?.state).toBe("regressed");
    expect(recorded?.regressedRun).toBe(runId);
    expect(recorded?.reason).toBe("regressed");
    expect(recorded?.actor).toBe("sys:reconcile");
    const after = readChanges(dir);
    if (after.state !== "present") throw new Error(after.state);
    expect(effectiveChangeState(after.rows, [], [], NOW + 3000)[0]?.display).toBe(
      `regressed (run ${runId})`,
    );
    // A later pass leaves it for a person.
    const again = await observeChanges({ harnessDir: dir, now: () => NOW + 4000 });
    expect(again.kept).toEqual([]);
    expect(readChange(dir, row.id)?.state).toBe("regressed");
    expect(nextCommandsOf(recorded as ChangeRow, undefined)).toEqual([
      `crewhaus changes rollback ${row.id} --expect ${recorded?.adoption?.revision}`,
    ]);
  });

  test("a run as good as the base is no signal: past until it is recorded kept", async () => {
    const dir = await harness({ cases: 9 });
    const { row, evidence } = await watched(dir);
    const base = JSON.parse(
      readFileSync(
        join(dir, row.evidenceRef?.replace("evidence.json", "base/results.json") as string),
        "utf8",
      ),
    ) as { samples: Array<{ sampleId: string }> };
    const ids = base.samples.map((s) => s.sampleId);
    laterRun(dir, evidence.lineage.dataset, ids, ids.length);
    const inputs = await observeInputs(dir);
    const observed = await observeChanges({
      harnessDir: dir,
      now: () => NOW + 2000,
      baseOf: inputs.baseOf,
      runsOf: inputs.runsOf,
      audit: inputs.audit,
    });
    expect(observed.kept).toEqual([row.id]);
  });

  /** The base run's case ids of a watched change. */
  function baseIds(dir: string, row: ChangeRow): string[] {
    const base = JSON.parse(
      readFileSync(
        join(dir, row.evidenceRef?.replace("evidence.json", "base/results.json") as string),
        "utf8",
      ),
    ) as { samples: Array<{ sampleId: string }> };
    return base.samples.map((s) => s.sampleId);
  }

  async function observeAll(dir: string, at: number) {
    const inputs = await observeInputs(dir);
    return observeChanges({
      harnessDir: dir,
      now: () => at,
      baseOf: inputs.baseOf,
      runsOf: inputs.runsOf,
      undecided: inputs.undecided,
      audit: inputs.audit,
    });
  }

  test("a later run whose results cannot be read decides nothing: past until it stays watched", async () => {
    const dir = await harness({ cases: 9 });
    const { row, evidence } = await watched(dir);
    const ids = baseIds(dir, row);
    const runId = laterRun(dir, evidence.lineage.dataset, ids, Math.round(ids.length / 2));
    rmSync(join(dir, ".crewhaus", "evals", runId, "results.json"));
    const inputs = await observeInputs(dir);
    expect(inputs.undecided(row)).toBe(`run ${runId}'s results cannot be read`);
    const observed = await observeAll(dir, NOW + 2000);
    expect(observed.kept).toEqual([]);
    expect(readChange(dir, row.id)?.state).toBe("monitoring");
    // The positive control: the same change with nothing unreadable is recorded kept.
    laterRun(dir, evidence.lineage.dataset, ids, ids.length);
    expect((await observeAll(dir, NOW + 3000)).kept).toEqual([row.id]);
  });

  test("a base run that cannot be read decides nothing: past until it stays watched", async () => {
    const dir = await harness({ cases: 9 });
    const { row } = await watched(dir);
    rmSync(join(dir, row.evidenceRef?.replace("evidence.json", "base/results.json") as string));
    const inputs = await observeInputs(dir);
    expect(inputs.undecided(row)).toBe("its base run cannot be read");
    expect((await observeAll(dir, NOW + 2000)).kept).toEqual([]);
    expect(readChange(dir, row.id)?.state).toBe("monitoring");
  });

  test("an eval history that cannot be read decides nothing: past until it stays watched", async () => {
    const dir = await harness({ cases: 9 });
    const { row, evidence } = await watched(dir);
    const ids = baseIds(dir, row);
    laterRun(dir, evidence.lineage.dataset, ids, ids.length);
    const index = join(dir, ".crewhaus", "evals", "index.jsonl");
    const text = readFileSync(index, "utf8");
    rmSync(index);
    mkdirSync(index);
    expect((await observeInputs(dir)).undecided(row)).toBe("the eval history cannot be read");
    expect((await observeAll(dir, NOW + 2000)).kept).toEqual([]);
    rmSync(index, { recursive: true });
    writeFileSync(index, text);
    expect((await observeAll(dir, NOW + 2000)).kept).toEqual([row.id]);
  });

  test("a results file that names another run is no signal, and the change stays readable", async () => {
    const dir = await harness({ cases: 9 });
    const { row, evidence } = await watched(dir);
    const ids = baseIds(dir, row);
    const runId = laterRun(dir, evidence.lineage.dataset, ids, Math.round(ids.length / 2));
    const path = join(dir, ".crewhaus", "evals", runId, "results.json");
    const summary = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...summary, runId: "not a run id" }));
    const observed = await observeAll(dir, NOW + 2000);
    expect(observed.regressed).toEqual([]);
    expect(observed.kept).toEqual([]);
    expect(readChange(dir, row.id)?.state).toBe("monitoring");
    const all = readChanges(dir);
    if (all.state !== "present") throw new Error(all.state);
    expect(all.anomalies).toEqual([]);
  });

  test("a row the reader would not take for a change is never written", async () => {
    const dir = await harness({ cases: 9 });
    const { row } = await watched(dir);
    const moved = await moveChange(dir, "monitoring", {
      ...row,
      state: "regressed",
      at: new Date(NOW + 2000).toISOString(),
      regressedRun: "not a run id",
    });
    expect(moved.ok).toBe(false);
    if (moved.ok) return;
    expect(moved.code).toBe("illegal");
    expect(moved.reason).toBe(`${row.id}: the row is not a change`);
    expect(readChange(dir, row.id)?.state).toBe("monitoring");
  });

  test("a regressed change is rolled back", async () => {
    const dir = await harness();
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
      adopted: {},
    });
    if (!created.ok) throw new Error(created.reason);
    // A command-line write-back wrote the candidate itself.
    writeFileSync(
      join(dir, "crewhaus.yaml"),
      SPEC.replace("Help the customer.", "Help the customer kindly."),
    );
    let row = created.row;
    for (const [from, next] of [
      ["adopted", { state: "activated", activation: mintId("dep", { now: NOW }) }],
      ["activated", { state: "monitoring", until: new Date(NOW + 1000).toISOString() }],
      [
        "monitoring",
        { state: "regressed", reason: "regressed", regressedRun: "run_00000000000000f6" },
      ],
    ] as const) {
      const moved = await moveChange(dir, from, { ...row, ...next });
      if (!moved.ok) throw new Error(moved.reason);
      row = moved.row;
    }
    const rolled = await rollbackChange({
      harnessDir: dir,
      chg: row.id,
      expect: row.adoption?.revision as string,
      actor: ACTOR,
      mayDecide: () => true,
      now: () => NOW,
    });
    if (!rolled.ok) throw new Error(rolled.reason);
    expect(readChange(dir, row.id)?.state).toBe("rolled-back");
    expect(readFileSync(join(dir, "crewhaus.yaml"), "utf8")).toBe(SPEC);
  });

  test("a regressed row carries an eval run id, or it is not a change row", () => {
    const row = { ...rowIn("regressed"), regressedRun: "run_00000000000000f7" };
    expect(changeRowOf(row as unknown as LedgerRecord)?.regressedRun).toBe("run_00000000000000f7");
    expect(
      changeRowOf({ ...row, regressedRun: "../x" } as unknown as LedgerRecord),
    ).toBeUndefined();
  });
});

describe("next commands run as printed", () => {
  test("an adopt line for a change with no held-out check carries --without-holdout", () => {
    const decision = mintId("dec", { now: NOW });
    const awaiting = { ...rowIn("awaiting-decision"), decision };
    const verdict = { comparison: "pass" as const, regressions: 0, recoveries: 0 };
    const absent = { ...awaiting, verdict: { ...verdict, holdout: "absent" as const } };
    expect(nextCommandsOf(absent, "granted")).toEqual([
      `crewhaus changes adopt ${absent.id} --expect ${absent.base.revision} --without-holdout`,
    ]);
    for (const holdout of ["pass", "not-applicable"] as const) {
      const row = { ...awaiting, verdict: { ...verdict, holdout } };
      expect(nextCommandsOf(row, "granted")).toEqual([
        `crewhaus changes adopt ${row.id} --expect ${row.base.revision}`,
      ]);
    }
    expect(nextCommandsOf(absent, "pending")).toEqual([
      `crewhaus approvals grant ${decision}`,
      `crewhaus approvals deny ${decision}`,
    ]);
  });
});
