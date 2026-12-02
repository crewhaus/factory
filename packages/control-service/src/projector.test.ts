/**
 * The read models: the operator state a harness is shown in, folds that a pass at a time
 * agree with one fold from the start, a pass that writes only what moved, the fleet's
 * change log, a rebuild once a ledger no longer fits its cursor, and nudges.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import {
  type Heartbeat,
  type OperatorRead,
  _setRollBytesForTest,
  append,
  controlPaths,
  decisionsLedger,
  deploymentsLedger,
  eventIdOf,
  fleetChangesLedger,
  lineDigestOf,
  readFleetState,
  recordRunSensitivity,
  resume,
  runsLedger,
  writeHeartbeat,
} from "@crewhaus/control-records";
import { approvalsLedger } from "@crewhaus/session-store";
import {
  COMMAND_STATE_EVENTS,
  DECISION_STATE_EVENTS,
  DEPLOYMENT_STATE_EVENTS,
  MACHINE_STATE_EVENTS,
  RUN_STATE_EVENTS,
} from "./event-map";
import {
  CORE_PROJECTIONS,
  FLEET_SEGMENTS_KEPT,
  OVERVIEW_PROJECTION,
  type OverviewState,
  RUNS_PROJECTION,
  type RunsState,
  directFold,
  harnessesOfRun,
  nudge,
  nudgeFromReceipt,
  operatorMoveOf,
  operatorStateOf,
  projectOnce,
  readModel,
  readProjection,
  runMarksOf,
  servedOverview,
} from "./projector";
import { IDENTITY, fakeProbe, removeTempDirs, tempDir } from "./test-helpers";
import { wireControl } from "./wire";

afterAll(removeTempDirs);
afterEach(() => _setRollBytesForTest(undefined));

const NOW = Date.parse("2026-11-14T12:00:00.000Z");
const AT = new Date(NOW - 1000).toISOString();

/** The beat in the item-4 example: the daemon could not read its operator record. */
const UNREADABLE_BEAT: Heartbeat = {
  v: 1,
  pid: 4242,
  at: AT,
  operatorRev: null,
  paused: true,
  disabled: false,
  operatorUnreadable: true,
  activeRuns: null,
  runLedger: true,
};

const PRESENT_OPEN: OperatorRead = {
  state: "present",
  record: { v: 1, rev: 1, intake: null, deployment: null, desired: "running" },
};

describe("operatorStateOf", () => {
  test("a beat that could not read its operator record is unreadable, whatever else it says", () => {
    for (const operator of [{ state: "absent" } as const, PRESENT_OPEN, undefined]) {
      expect(operatorStateOf(UNREADABLE_BEAT, operator)).toBe("unreadable");
    }
  });

  test("the same beat with the record read is what it says, not unreadable", () => {
    expect(
      operatorStateOf({ ...UNREADABLE_BEAT, operatorUnreadable: false }, { state: "absent" }),
    ).toBe("paused");
  });

  test("an unreadable beat is never enabled, for any pause, rev or record", () => {
    for (const paused of [true, false]) {
      for (const operatorRev of [null, 1]) {
        for (const operator of [{ state: "absent" } as const, PRESENT_OPEN, undefined]) {
          const beat = { ...UNREADABLE_BEAT, paused, operatorRev, disabled: false };
          expect([paused, operatorRev, operator?.state, operatorStateOf(beat, operator)]).toEqual([
            paused,
            operatorRev,
            operator?.state,
            "unreadable",
          ]);
        }
      }
    }
  });

  test("the record decides when it is there; with none, the beat, else enabled; nothing read is unknown", () => {
    expect(operatorStateOf(undefined, { state: "unreadable", reason: "torn" })).toBe("unreadable");
    const record = (paused: boolean, disabled: boolean): OperatorRead => ({
      state: "present",
      record: {
        v: 1,
        rev: 2,
        intake: { paused },
        deployment: { disabled },
        desired: "running",
      },
    });
    expect(operatorStateOf(undefined, record(true, true))).toBe("disabled");
    expect(operatorStateOf(undefined, record(true, false))).toBe("paused");
    expect(operatorStateOf(undefined, record(false, false))).toBe("enabled");
    const quiet = { ...UNREADABLE_BEAT, operatorUnreadable: false, paused: false };
    expect(operatorStateOf({ ...quiet, disabled: true }, { state: "absent" })).toBe("disabled");
    expect(operatorStateOf(quiet, { state: "absent" })).toBe("enabled");
    expect(operatorStateOf(undefined, { state: "absent" })).toBe("enabled");
    expect(operatorStateOf(undefined, undefined)).toBe("unknown");
  });

  test("only moves among disabled, paused and enabled are harness events", () => {
    expect(operatorMoveOf("enabled", "paused")).toBe("harness.paused");
    expect(operatorMoveOf("paused", "enabled")).toBe("harness.resumed");
    expect(operatorMoveOf("paused", "disabled")).toBe("harness.disabled");
    expect(operatorMoveOf("disabled", "paused")).toBe("harness.enabled");
    expect(operatorMoveOf("enabled", "unreadable")).toBeUndefined();
    expect(operatorMoveOf("unknown", "enabled")).toBeUndefined();
    expect(operatorMoveOf("paused", "paused")).toBeUndefined();
  });
});

describe("the state-to-event tables", () => {
  test("every state of every machine names an event of the taxonomy", async () => {
    const { MACHINES, isEventType } = await import("@crewhaus/control-contract");
    for (const [machine, table] of Object.entries(MACHINE_STATE_EVENTS)) {
      const states = MACHINES[machine as keyof typeof MACHINES].states as readonly string[];
      expect([machine, Object.keys(table).sort()]).toEqual([machine, [...states].sort()]);
      for (const type of Object.values(table)) expect(isEventType(type)).toBe(true);
    }
    expect(RUN_STATE_EVENTS.running).toBe("run.started");
    expect(COMMAND_STATE_EVENTS.running).toBe("command.started");
    expect(DECISION_STATE_EVENTS.denied).toBe("decision.decided");
    expect(DEPLOYMENT_STATE_EVENTS.active).toBe("deployment.activated");
  });
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let n = 0;
function harness(): { id: string; dir: string } {
  n += 1;
  const dir = tempDir("projector-harness-");
  mkdirSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
  mkdirSync(join(dir, controlPaths(dir).controlDir), { recursive: true });
  return { id: `hrn_${String(n).padStart(16, "0")}`, dir };
}

function run(dir: string, id: string, state: string, more: Record<string, unknown> = {}): void {
  const written = append(runsLedger(dir), { id, state, at: AT, trigger: { kind: "api" }, ...more });
  if (!written.ok) throw new Error(written.reason);
}

function park(dir: string, decision: string, event = "park"): void {
  const ledger = approvalsLedger(join(dir, ".crewhaus", "sessions"));
  const written = append(ledger, { v: 1, at: AT, event, decision, sessionId: "sess_1" });
  if (!written.ok) throw new Error(written.reason);
}

function deploy(dir: string, id: string, state: string, more: Record<string, unknown> = {}): void {
  const written = append(deploymentsLedger(dir), { id, state, at: AT, ...more });
  if (!written.ok) throw new Error(written.reason);
}

function pause(dir: string, paused: boolean): void {
  writeFileSync(
    join(dir, controlPaths(dir).operatorFile),
    JSON.stringify({ v: 1, rev: 1, intake: { paused }, deployment: null, desired: "running" }),
  );
}

function fleetLines(root: string): Record<string, unknown>[] {
  return resume({ runs: fleetChangesLedger(root) }, undefined, {
    maxLines: 10_000,
    maxBytes: 1 << 24,
  }).items.flatMap((item) => (item.kind === "line" ? [item.record] : []));
}

/** A state with every `eid` left out, as JSON. */
function withoutEids(state: unknown): unknown {
  return JSON.parse(JSON.stringify(state, (key, value) => (key === "eid" ? undefined : value)));
}

/** Every file under a directory, with its bytes. */
function treeBytes(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (at: string): void => {
    if (!existsSync(at)) return;
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else out.set(path, readFileSync(path, "latin1"));
    }
  };
  walk(dir);
  return out;
}

// ---------------------------------------------------------------------------

describe("the core folds", () => {
  test("a pass at a time agrees with one fold from the start, for every core projection", async () => {
    const root = tempDir();
    const h = harness();
    const a = mintRunId();
    const b = mintRunId();
    run(h.dir, a, "queued");
    park(h.dir, "appr_0000000000000001");
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    run(h.dir, a, "running", { execution: "run_00000000000000aa" });
    run(h.dir, b, "running");
    deploy(h.dir, "dep_00000000000000000000000001", "prepared", { artifact: { specHash: "s1" } });
    deploy(h.dir, "dep_00000000000000000000000001", "active", { activatedAt: AT });
    append(decisionsLedger(h.dir), { id: "dec_00000000000000000000000001", state: "pending" });
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    run(h.dir, a, "succeeded");
    park(h.dir, "appr_0000000000000001", "decide");
    park(h.dir, "appr_0000000000000002");
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    for (const projection of CORE_PROJECTIONS) {
      const saved = readProjection(root, h.id, projection.name);
      if (saved.state !== "present") throw new Error(`${projection.name}: ${saved.state}`);
      // A read folds without event ids; the pass keeps each line's.
      expect([projection.name, withoutEids(saved.file.state)]).toEqual([
        projection.name,
        withoutEids(directFold(projection, h.dir, NOW).state),
      ]);
    }
    const overview = readProjection<OverviewState>(root, h.id, "overview");
    if (overview.state !== "present") throw new Error("no overview");
    expect(servedOverview(overview.file.state)).toEqual({
      activeDeployment: "dep_00000000000000000000000001",
      deployedSpecHash: "s1",
      runCounts: { succeeded: 1, running: 1 },
      lastRun: { id: a, state: "succeeded", at: AT },
      openDecisions: 2,
      operatorState: "enabled",
    });
    const runs = readProjection<RunsState>(root, h.id, "runs");
    if (runs.state !== "present") throw new Error("no runs");
    expect(runs.file.state.runs[a]?.row).toMatchObject({ id: a, state: "succeeded" });
    expect("gen" in (runs.file.state.runs[a]?.row ?? {})).toBe(false);
    expect(harnessesOfRun(root, a)).toEqual([h.id]);
  });

  test("a retry's attemptOf stays on its run's row after the run moves on", () => {
    const root = tempDir();
    const h = harness();
    const original = mintRunId();
    const attempt = mintRunId();
    run(h.dir, original, "interrupted");
    run(h.dir, attempt, "queued", { attemptOf: original });
    run(h.dir, attempt, "running");
    run(h.dir, attempt, "succeeded");
    const model = readModel(root, h.id, h.dir, RUNS_PROJECTION, NOW);
    expect(model.state.runs[attempt]?.row).toMatchObject({
      state: "succeeded",
      attemptOf: original,
    });
    expect(model.state.runs[original]?.row["attemptOf"]).toBeUndefined();
  });

  test("a read folds what lies past the saved cursor, in memory, and writes nothing", async () => {
    const root = tempDir();
    const h = harness();
    const id = mintRunId();
    run(h.dir, id, "running");
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    run(h.dir, id, "cancelled");
    const before = treeBytes(root);
    const model = readModel(root, h.id, h.dir, RUNS_PROJECTION, NOW);
    expect(model).toMatchObject({ freshness: "projection", stale: false });
    expect(model.state.runs[id]?.row["state"]).toBe("cancelled");
    expect(treeBytes(root)).toEqual(before);
    rmSync(join(root, "cache"), { recursive: true });
    const direct = readModel(root, h.id, h.dir, RUNS_PROJECTION, NOW);
    expect(direct.freshness).toBe("direct-fold");
    expect(direct.state).toEqual(model.state);
    expect(existsSync(join(root, "cache"))).toBe(false);
  });
});

describe("a pass", () => {
  test("an unchanged second pass writes no projection and appends no fleet line", async () => {
    const root = tempDir();
    const h = harness();
    run(h.dir, mintRunId(), "running");
    const first = await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    expect(first.written.sort()).toEqual([`${h.id}/overview`, `${h.id}/runs`]);
    expect(first.appended).toBe(0);
    const before = treeBytes(join(root, "cache"));
    const second = await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW + 1000 });
    expect(second).toMatchObject({ written: [], appended: 0, failed: [] });
    expect(treeBytes(join(root, "cache"))).toEqual(before);
  });

  test("each change a pass observes is one fleet line, with a dense seq", async () => {
    const root = tempDir();
    const h = harness();
    const id = mintRunId();
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    expect(fleetLines(root)).toEqual([]);
    run(h.dir, id, "running");
    pause(h.dir, true);
    park(h.dir, "appr_0000000000000009");
    deploy(h.dir, "dep_00000000000000000000000002", "prepared");
    deploy(h.dir, "dep_00000000000000000000000002", "active", { activatedAt: AT });
    writeHeartbeat(h.dir, { ...UNREADABLE_BEAT, operatorUnreadable: false, at: AT });
    const report = await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    const lines = fleetLines(root);
    expect(report.appended).toBe(lines.length);
    expect(lines.map((line) => line["type"]).sort()).toEqual(
      [
        "decision.opened",
        "deployment.activated",
        "harness.heartbeat",
        "harness.paused",
        "run.started",
      ].sort(),
    );
    expect(lines.map((line) => line["seq"])).toEqual(lines.map((_, i) => i + 1));
    expect(lines.find((line) => line["type"] === "run.started")).toMatchObject({
      harness: h.id,
      run: id,
      payload: { state: "running" },
      sensitivity: "internal",
    });
    expect(lines.find((line) => line["type"] === "harness.paused")?.["payload"]).toEqual({
      operatorState: "paused",
    });
    // Contact turns stale with time alone: one line, and only once.
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW + 60_000 });
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW + 70_000 });
    expect(fleetLines(root).filter((l) => l["type"] === "harness.heartbeat")).toHaveLength(2);
    pause(h.dir, false);
    park(h.dir, "appr_0000000000000009", "decide");
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW + 70_000 });
    expect(
      fleetLines(root)
        .slice(-2)
        .map((l) => l["type"])
        .sort(),
    ).toEqual(["decision.decided", "harness.resumed"]);
  });

  test("an operator record that cannot be read is shown as unreadable, and logs no harness move", async () => {
    const root = tempDir();
    const h = harness();
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    writeFileSync(join(h.dir, controlPaths(h.dir).operatorFile), "torn");
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    const overview = readProjection<OverviewState>(root, h.id, "overview");
    expect(overview.state === "present" && overview.file.state.operatorState).toBe("unreadable");
    expect(fleetLines(root)).toEqual([]);
  });

  test("a ledger that no longer fits its cursor rebuilds its projections from the start", async () => {
    const root = tempDir();
    const h = harness();
    const id = mintRunId();
    run(h.dir, id, "running");
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    // The run ledger is replaced under the saved cursor.
    const seg = join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl");
    const other = mintRunId();
    writeFileSync(seg, `${JSON.stringify({ id: other, state: "queued", at: AT })}\n`);
    const report = await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    expect(report.rebuilt.sort()).toEqual([`${h.id}/overview`, `${h.id}/runs`]);
    const runs = readProjection<RunsState>(root, h.id, "runs");
    expect(runs.state === "present" && Object.keys(runs.file.state.runs)).toEqual([other]);
  });

  test("nudged harnesses go first, in this process and from a marker, each taken once", async () => {
    const root = tempDir();
    const [a, b, c] = [harness(), harness(), harness()];
    const all = [a, b, c] as const;
    nudge("overview", c.id);
    nudgeFromReceipt(root, `${b.id}/run/${mintRunId()}`, () => undefined);
    const first = await projectOnce({ hangarRoot: root, harnesses: all, now: NOW });
    expect(first.order.slice(0, 2).sort()).toEqual([b.id, c.id].sort());
    expect(first.order[2]).toBe(a.id);
    const second = await projectOnce({ hangarRoot: root, harnesses: all, now: NOW });
    expect(second.order).toEqual([a.id, b.id, c.id]);
  });

  test("the fleet log keeps its newest segments", async () => {
    _setRollBytesForTest(1);
    const root = tempDir();
    const h = harness();
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    for (let i = 0; i < FLEET_SEGMENTS_KEPT + 3; i++) {
      run(h.dir, mintRunId(), "running");
      await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    }
    const dir = join(root, "cache", "index", "fleet-changes");
    const segs = readdirSync(dir).filter((name) => /^\d{6}\.jsonl$/.test(name));
    expect(segs).toHaveLength(FLEET_SEGMENTS_KEPT);
    expect(readFleetState(root)).toMatchObject({
      state: "present",
      fleet: { seq: FLEET_SEGMENTS_KEPT + 3 },
    });
  });

  test("projection files are 0600 and a GET-like read creates none", async () => {
    const root = tempDir();
    const h = harness();
    directFold(OVERVIEW_PROJECTION, h.dir, NOW);
    readModel(root, h.id, h.dir, OVERVIEW_PROJECTION, NOW);
    expect(existsSync(join(root, "cache"))).toBe(false);
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    const file = join(root, "cache", "index", h.id, "overview.json");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("the CLI's command path tells Home", () => {
  test("a receipt written to a harness's ledger in direct mode leaves a nudge for it", async () => {
    const root = tempDir();
    const h = harness();
    const control = wireControl(
      {
        hangarRoot: root,
        supervisorFor: () => undefined,
        drainRequest: () => async () => undefined,
        identity: IDENTITY,
        probe: fakeProbe(),
      },
      { mode: "direct" },
    );
    const answer = await control.commands.submit(
      {
        kind: "controls.pause",
        target: `home/harness/${h.id}`,
        ledger: { harness: h.dir },
        via: "cli",
      },
      async () => ({ settle: { state: "succeeded" }, value: undefined }),
    );
    expect(answer.ok).toBe(true);
    expect(existsSync(join(root, "cache", "index", "overview", `nudge-${h.id}`))).toBe(true);
    const order = await projectOnce({
      hangarRoot: root,
      harnesses: [harness(), h],
      now: NOW,
    });
    expect(order.order[0]).toBe(h.id);
  });

  test("with no Home on the machine there is no one to tell: nothing is written or said", () => {
    const root = join(tempDir(), "no-home-here");
    const warned: string[] = [];
    nudgeFromReceipt(root, "home/harness/hrn_0123456789abcdef", (m) => warned.push(m));
    expect(warned).toEqual([]);
    expect(existsSync(root)).toBe(false);
  });

  test("a marker that cannot be written is warned about, and nothing throws", () => {
    const root = tempDir();
    writeFileSync(join(root, "cache"), "not a directory");
    const warned: string[] = [];
    nudgeFromReceipt(root, "home/harness/hrn_0123456789abcdef", (m) => warned.push(m));
    expect(warned).toHaveLength(1);
    nudgeFromReceipt(root, "home/cmd/cmd_x", (m) => warned.push(m));
    expect(warned).toHaveLength(1);
  });
});

describe("ids a pass keeps", () => {
  test("ledger rows with ids constructor and __proto__ are skipped, and both projections are written", async () => {
    const root = tempDir();
    const h = harness();
    const id = mintRunId();
    run(h.dir, id, "running");
    for (const bad of ["constructor", "__proto__", "toString"]) {
      run(h.dir, bad, "running");
      deploy(h.dir, bad, "prepared");
      append(decisionsLedger(h.dir), { id: bad, state: "pending" });
      park(h.dir, bad);
    }
    const report = await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    expect(report.failed).toEqual([]);
    expect(report.written.sort()).toEqual([`${h.id}/overview`, `${h.id}/runs`]);
    const runs = readProjection<RunsState>(root, h.id, "runs");
    const overview = readProjection<OverviewState>(root, h.id, "overview");
    if (runs.state !== "present" || overview.state !== "present") throw new Error("not written");
    expect(Object.keys(runs.file.state.runs)).toEqual([id]);
    expect(Object.keys(overview.file.state.runStates)).toEqual([id]);
    expect(Object.keys(overview.file.state.deployments)).toEqual([]);
    expect(Object.keys(overview.file.state.open)).toEqual([]);
    expect(servedOverview(overview.file.state)).toMatchObject({
      runCounts: { running: 1 },
      openDecisions: 0,
    });
    expect(harnessesOfRun(root, "constructor")).toBeUndefined();
    // A second pass over the saved files reads them the same way.
    const again = await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    expect(again.failed).toEqual([]);
  });

  test("a run row rewritten in place at the same length rebuilds the runs projection, holding the new id", async () => {
    const root = tempDir();
    const h = harness();
    const a = mintRunId();
    const b = mintRunId();
    // The id is the row's last key, so it lies inside the 64 bytes a saved tail covers.
    const line = (id: string) => `${JSON.stringify({ state: "running", at: AT, id })}\n`;
    mkdirSync(join(h.dir, controlPaths(h.dir).runsDir), { recursive: true });
    const seg = join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl");
    writeFileSync(seg, line(a));
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    writeFileSync(seg, line(b));
    expect(line(b).length).toBe(line(a).length);
    const report = await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    expect(report.rebuilt).toContain(`${h.id}/runs`);
    const runs = readProjection<RunsState>(root, h.id, "runs");
    expect(runs.state === "present" && Object.keys(runs.file.state.runs)).toEqual([b]);
  });

  test("a saved projection of the older shape is rebuilt, not read as this one", async () => {
    const root = tempDir();
    const h = harness();
    const id = mintRunId();
    run(h.dir, id, "running");
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    const file = join(root, "cache", "index", h.id, "overview.json");
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(
      file,
      JSON.stringify({
        ...saved,
        v: 1,
        state: { ...(saved["state"] as object), runStates: { [id]: "running" } },
      }),
    );
    expect(readProjection(root, h.id, "overview").state).toBe("unreadable");
    const report = await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    expect(report.rebuilt).toEqual([`${h.id}/overview`]);
    const overview = readProjection<OverviewState>(root, h.id, "overview");
    if (overview.state !== "present") throw new Error("not rebuilt");
    expect(overview.file.state.runStates[id]).toMatchObject({ state: "running" });
    expect(typeof overview.file.state.runStates[id]?.eid).toBe("string");
  });
});

describe("the beat and the people mark", () => {
  test("a link at the beat plus a paused operator record folds to unreadable, contact stale", async () => {
    const root = tempDir();
    const h = harness();
    pause(h.dir, true);
    const outside = tempDir();
    writeFileSync(
      join(outside, "beat.json"),
      JSON.stringify({ ...UNREADABLE_BEAT, operatorUnreadable: false, at: AT }),
    );
    const { symlinkSync } = await import("node:fs");
    symlinkSync(join(outside, "beat.json"), join(h.dir, controlPaths(h.dir).heartbeatFile));
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    const overview = readProjection<OverviewState>(root, h.id, "overview");
    if (overview.state !== "present") throw new Error("no overview");
    expect(overview.file.state.operatorState).toBe("unreadable");
    expect(overview.file.state.contact).toBe("stale");
  });

  test("a people-marked run's state change is a people fleet line with its row's event id", async () => {
    const root = tempDir();
    const h = harness();
    const id = mintRunId();
    run(h.dir, id, "running");
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    const marked = await recordRunSensitivity(h.dir, id, {
      peopleProjection: [`home/person/${mintId("psn")}`],
    });
    expect(marked).toEqual({ ok: true });
    run(h.dir, id, "succeeded");
    await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
    const lines = fleetLines(root).filter((l) => l["run"] === id);
    expect(lines.map((l) => [l["type"], l["sensitivity"]])).toEqual([["run.succeeded", "people"]]);
    // The id of the ledger line the change stands for, made the way every stream makes it.
    const items = resume({ runs: runsLedger(h.dir) }, undefined, {
      maxLines: 100,
      maxBytes: 1 << 20,
    }).items.flatMap((item) => (item.kind === "line" ? [item] : []));
    const last = items.at(-1);
    if (last === undefined) throw new Error("no rows");
    expect(last.digest).toBe(
      lineDigestOf(
        Buffer.from(
          readFileSync(join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl"), "utf8")
            .trimEnd()
            .split("\n")
            .at(-1) as string,
        ),
      ),
    );
    expect(lines[0]?.["eid"]).toBe(
      eventIdOf({
        scope: h.id,
        source: ".crewhaus/run/control/runs",
        seg: last.seg,
        off: last.off,
        digest: last.digest,
      }),
    );
  });
});

describe("what a runs read model vouches for", () => {
  const people = () => [`home/person/${mintId("psn")}`];

  test("a caught-up model says each run's sticky mark, an execution's run's, and none for a run it has not seen", async () => {
    const root = tempDir();
    const h = harness();
    const [marked, plain] = [mintRunId(), mintRunId()];
    const execution = "run_00000000000000c4";
    run(h.dir, marked, "running", { execution });
    expect(await recordRunSensitivity(h.dir, marked, { peopleProjection: people() })).toEqual({
      ok: true,
    });
    run(h.dir, marked, "succeeded");
    run(h.dir, plain, "running");
    for (const pass of [false, true]) {
      if (pass) await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW });
      const marks = runMarksOf(readModel<RunsState>(root, h.id, h.dir, RUNS_PROJECTION, NOW));
      expect([pass, marks(marked), marks(execution), marks(plain), marks(mintRunId())]).toEqual([
        pass,
        "people",
        "people",
        "internal",
        "internal",
      ]);
      expect(marks("run_00000000000000c5")).toBe("internal");
    }
  });

  test("a model behind its records, or past its cap, vouches only for a people mark it holds", () => {
    const [marked, plain] = [mintRunId(), mintRunId()];
    const state: RunsState = {
      runs: {
        [marked]: { row: { id: marked }, marked: "people" },
        [plain]: { row: { id: plain } },
      },
      executions: {},
    };
    for (const read of [
      { state, freshness: "direct-fold" as const, stale: true },
      {
        state: { ...state, truncated: true as const },
        freshness: "projection" as const,
        stale: false,
      },
    ]) {
      const marks = runMarksOf(read);
      expect([marks(marked), marks(plain), marks(mintRunId())]).toEqual([
        "people",
        undefined,
        undefined,
      ]);
    }
    // A model with no execution index cannot say whose an execution is.
    const old = runMarksOf({ state: { runs: {} }, freshness: "projection", stale: false });
    expect(old("run_00000000000000c6")).toBeUndefined();
    expect(runMarksOf(undefined)(plain)).toBeUndefined();
  });

  test("a read that stops at its byte cap is behind its records", () => {
    const h = harness();
    for (let i = 0; i < 8; i += 1) run(h.dir, mintRunId(), "running", { pad: "x".repeat(2048) });
    const capped = directFold(RUNS_PROJECTION, h.dir, NOW, { maxLines: 1000, maxBytes: 8192 });
    expect(capped.stale).toBe(true);
    const whole = directFold(RUNS_PROJECTION, h.dir, NOW, { maxLines: 1000, maxBytes: 1 << 20 });
    expect(whole.stale).toBe(false);
  });
});
