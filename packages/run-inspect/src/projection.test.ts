/**
 * The inspector's read model: a pure fold, content free, whose rows `loadRun` reads as it
 * reads the ledger's.
 */
import { describe, expect, test } from "bun:test";
import type { ResumeItem } from "@crewhaus/control-records";
import { IN_PROPORTION, growth } from "../../control-records/src/__test__/work";
import { NOW, SESSION, runId } from "./__fixtures__/build";
import {
  INSPECT_MODEL_MAX,
  childrenFromModel,
  emptyInspectModel,
  foldInspectModel,
  foldSummary,
  loadedRunFromText,
  rowsFromModel,
  runsOfWork,
} from "./index";

const WI = "wi_01jd0000000000000000000000";

function items(rows: ReadonlyArray<Readonly<Record<string, unknown>>>): ResumeItem[] {
  return rows.map((record, i) => ({
    kind: "line",
    source: "runs",
    seg: 1,
    off: i * 100,
    record: { ...record },
    after: { seg: 1, off: (i + 1) * 100, tail: "" },
  })) as unknown as ResumeItem[];
}

const [parent, child, other, later] = [runId(1), runId(2), runId(3), runId(4)];
const ROWS = [
  { id: parent, state: "queued", at: "2026-11-14T11:00:00.000Z", trigger: { kind: "api" } },
  {
    id: parent,
    state: "running",
    at: "2026-11-14T11:00:01.000Z",
    session: SESSION,
    sessionAt: 0,
    execution: "run_00000000000000c1",
    workItem: WI,
  },
  {
    id: child,
    state: "running",
    parent,
    session: SESSION,
    sessionAt: 900,
    trigger: { kind: "cli" },
  },
  {
    id: other,
    state: "queued",
    workItem: WI,
    trigger: { kind: "heartbeat", lane: "hb", synthetic: true },
  },
  { id: parent, state: "failed", at: "2026-11-14T11:00:09.000Z", failureClass: "billing" },
  { id: later, state: "running", continues: parent, input: "never kept", by: "prn_x" },
  { id: "not-a-run", state: "running" },
];

function folded() {
  return items(ROWS).reduce(foldInspectModel, emptyInspectModel());
}

describe("the inspect read model", () => {
  test("folding the same ledger from empty twice gives equal states", () => {
    expect(folded()).toEqual(folded());
    expect(JSON.stringify(folded())).not.toContain("never kept");
    expect(JSON.stringify(folded())).not.toContain("prn_x");
    expect(Object.keys(folded().runs)).toEqual([parent, child, other, later]);
  });

  test("each run's skeleton, its children and its work item's runs match the rows", () => {
    const model = folded();
    expect(model.runs[parent]).toEqual({
      state: "failed",
      startedAt: "2026-11-14T11:00:00.000Z",
      endedAt: "2026-11-14T11:00:09.000Z",
      session: SESSION,
      sessionAt: 0,
      execution: "run_00000000000000c1",
      workItem: WI,
      failureClass: "billing",
      trigger: "api",
    });
    expect(model.runs[other]).toMatchObject({ trigger: "heartbeat", lane: "hb", synthetic: true });
    expect(childrenFromModel(model, parent)).toEqual([child]);
    expect(model.children).toEqual({ [parent]: [child] });
    expect(model.byWork).toEqual({ [WI]: [parent, other] });
    expect(runsOfWork(model, WI, 1)).toEqual([other]);
    expect(model.bySession).toEqual({ [SESSION]: [parent, child] });
  });

  test("its rows read as the ledger's: the run, its session's runs, and the run that continues it", () => {
    const model = folded();
    const rows = rowsFromModel(model, parent);
    expect([...(rows?.keys() ?? [])].sort()).toEqual([parent, child, later].sort());
    expect(rowsFromModel(model, runId(9))).toBeUndefined();
    const loaded = loadedRunFromText("", {
      now: NOW,
      session: SESSION,
      run: parent,
      rows: [...(rows?.values() ?? [])].flat(),
    });
    if (!loaded.ok) throw new Error(loaded.message);
    const summary = foldSummary(loaded);
    expect(summary.status.value).toMatchObject({ state: "failed", failureClass: "billing" });
    expect(summary.execution.value).toEqual({ id: "run_00000000000000c1" });
  });

  test("a summary from the model equals one from the ledger: a records-off channel run that moved executions", () => {
    const run = runId(5);
    const rows = [
      {
        id: run,
        state: "running",
        at: "2026-11-14T11:00:00.000Z",
        session: SESSION,
        sessionAt: 0,
        execution: "run_00000000000000a1",
        trigger: { kind: "channel", via: "gateway", source: { platform: "slack" } },
      },
      { id: run, state: "running", execution: "run_00000000000000b2" },
      { id: run, state: "succeeded", at: "2026-11-14T11:00:05.000Z" },
    ];
    // Run records were off: the session's lines name no run.
    const text = `${JSON.stringify({ ts: 1, kind: "user_message", payload: { content: "hi" } })}\n`;
    const model = items(rows).reduce(foldInspectModel, emptyInspectModel());
    const summaryFrom = (given: ReadonlyArray<Readonly<Record<string, unknown>>>) => {
      const loaded = loadedRunFromText(text, { now: NOW, session: SESSION, run, rows: given });
      if (!loaded.ok) throw new Error(loaded.message);
      return foldSummary(loaded);
    };
    const scanned = summaryFrom(rows);
    const fromModel = summaryFrom([...(rowsFromModel(model, run)?.values() ?? [])].flat());
    expect(scanned.trigger.value).toMatchObject({ platform: "slack", via: "gateway" });
    expect(scanned.execution.value).toEqual({ id: "run_00000000000000a1" });
    expect(fromModel).toEqual(scanned);
  });
});

describe("a model past its limit", () => {
  const ids = (n: number, from = 0) => Array.from({ length: n }, (_, i) => runId(from + i));

  test("the oldest run goes, from its lists too, and nothing else does", () => {
    const runs = ids(INSPECT_MODEL_MAX, 10);
    let state = emptyInspectModel();
    const rows = (id: string, i: number) => ({
      id,
      state: "running",
      session: i % 2 === 0 ? SESSION : "sess_00000000000000c9",
      parent: runId(i < 3 ? 1 : 2),
      workItem: WI,
    });
    for (const item of items(runs.map(rows))) state = foldInspectModel(state, item);
    expect(state.truncated).toBeUndefined();
    const before = structuredClone(state);
    const [first, second, third] = runs as [string, string, string];
    for (const item of items([
      // A row of a run that is kept moves nobody.
      { id: second, state: "succeeded" },
      { id: runId(5), state: "queued" },
    ])) {
      state = foldInspectModel(state, item);
    }
    expect(state.truncated).toBe(true);
    expect(Object.keys(state.runs)).toEqual([...runs.slice(1), runId(5)]);
    expect(state.bySession[SESSION]).toEqual((before.bySession[SESSION] ?? []).slice(1));
    expect(state.bySession["sess_00000000000000c9"]).toEqual(
      before.bySession["sess_00000000000000c9"],
    );
    expect(state.byWork[WI]).toEqual(runs.slice(1));
    expect(state.children[runId(1)]).toEqual([second, third]);
    expect(state.children[runId(2)]).toEqual(before.children[runId(2)]);
    expect(first in state.runs).toBe(false);
  });

  test("a run costs the same however many its session has", async () => {
    const fold = (count: number) => {
      const rows = items(ids(count, 10).map((id) => ({ id, state: "running", session: SESSION })));
      return () => {
        let state = emptyInspectModel();
        for (const item of rows) state = foldInspectModel(state, item);
        return state;
      };
    };
    expect(fold(INSPECT_MODEL_MAX + 1_000)().bySession[SESSION]?.length).toBe(INSPECT_MODEL_MAX);
    expect(await growth(fold, 500)).toBeLessThan(IN_PROPORTION);
  }, 20_000);
});
