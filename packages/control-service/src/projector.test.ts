/**
 * The read models: the operator state a harness is shown in, folds that a pass at a time
 * agree with one fold from the start, a pass that writes only what moved, the fleet's
 * change log, a rebuild once a ledger no longer fits its cursor, and nudges.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import {
  CACHE_INDEX_DIR,
  type Heartbeat,
  type OperatorRead,
  _setRollBytesForTest,
  append,
  casAppend,
  controlPaths,
  decisionsLedger,
  deploymentsLedger,
  eventIdOf,
  fleetChangesLedger,
  holdsPeopleRecords,
  lineDigestOf,
  projectionRel,
  readFleetState,
  recordRunSensitivity,
  resume,
  runsLedger,
  segmentRel,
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
  PROJECTION_FILE_V,
  type Projection,
  RUNS_PROJECTION,
  RUN_CLOCK_AHEAD_MS,
  RUN_GAP_SKEW_MS,
  RUN_LINKS_MAX,
  RUN_MODEL_MAX,
  type RunsState,
  directFold,
  executionPeopleOf,
  harnessesOfRun,
  idMap,
  mayMissRunsOf,
  nudge,
  nudgeFromReceipt,
  operatorMoveOf,
  operatorStateOf,
  ownOf,
  projectOnce,
  readModel,
  readProjection,
  runKnownOf,
  runLineageOf,
  runMarksOf,
  servedOverview,
  standingOverview,
  wholeRunsRead,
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

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "the row says which build is active and what is open as the newest moves say, before their lines",
    async () => {
      const root = tempDir();
      const h = harness();
      const builds = deploymentsLedger(h.dir);
      const decisions = decisionsLedger(h.dir);
      const [before, after] = [mintId("dep"), mintId("dep")];
      const [open, decided] = [mintId("dec"), mintId("dec")];
      for (const id of [before, after]) {
        await casAppend(builds, id, null, { state: "prepared", artifact: { specHash: id } });
      }
      await casAppend(builds, before, "prepared", { state: "active", activatedAt: AT });
      for (const id of [open, decided]) await casAppend(decisions, id, null, { state: "pending" });
      const saved = () => directFold(OVERVIEW_PROJECTION, h.dir, NOW).state as OverviewState;
      const row = (state: OverviewState) => {
        const { activeDeployment, deployedSpecHash, openDecisions } = servedOverview(
          standingOverview(state, h.dir),
        );
        return [activeDeployment, deployedSpecHash, openDecisions];
      };
      const first = saved();
      expect(standingOverview(first, h.dir)).toBe(first);
      expect(row(first)).toEqual([before, before, 2]);
      const files = [builds, decisions].map((l) => join(h.dir, segmentRel(l.records, 1)));
      for (const file of files) chmodSync(file, 0o400);
      await casAppend(builds, after, "prepared", { state: "active", activatedAt: AT });
      await casAppend(builds, before, "active", { state: "superseded" });
      await casAppend(decisions, decided, "pending", { state: "denied" });
      for (const file of files) chmodSync(file, 0o600);
      expect(servedOverview(saved())["activeDeployment"]).toBe(before);
      expect(row(saved())).toEqual([after, after, 1]);
      expect(Object.keys(standingOverview(first, h.dir).open)).toEqual([open]);
      expect(Object.keys(first.open)).toHaveLength(2);
    },
  );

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

const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const CAPS = { maxLines: 50_000, maxBytes: 64 * 1024 * 1024 };

/** `count` run ids minted at `now`, each with one row, written straight to the ledger. */
function others(dir: string, count: number, now: number): string[] {
  const ids = Array.from({ length: count }, () => mintRunId({ now }));
  const lines = ids.map((id) => JSON.stringify({ id, state: "succeeded", at: AT }));
  appendFileSync(join(dir, controlPaths(dir).runsDir, "000001.jsonl"), `${lines.join("\n")}\n`);
  return ids;
}

async function marksAfterPass(h: { id: string; dir: string }) {
  const root = tempDir();
  await projectOnce({
    hangarRoot: root,
    harnesses: [h],
    now: NOW,
    projections: [RUNS_PROJECTION],
    caps: CAPS,
  });
  const read = readModel<RunsState>(root, h.id, h.dir, RUNS_PROJECTION, NOW);
  expect(read.stale).toBe(false);
  return { read, marks: runMarksOf(read) };
}

/** A runs fold over records given in order, a line that cannot be read among them, with no ledger. */
function foldRecords(
  records: ReadonlyArray<Record<string, unknown> | "gap">,
  from: RunsState = RUNS_PROJECTION.empty(),
  now?: number,
): RunsState {
  let state = structuredClone(from);
  let off = 0;
  for (const record of records) {
    if (record === "gap") {
      const gap = {
        kind: "gap",
        source: "runs",
        from: { seg: 1, off },
        to: { seg: 1, off: off + 1 },
        reason: "unreadable",
        after: { seg: 1, off: off + 1, tail: "" },
      } as const;
      state = RUNS_PROJECTION.fold(state, gap, undefined, now);
      off += 1;
      continue;
    }
    const line = {
      kind: "line",
      source: "runs",
      seg: 1,
      off,
      record,
      digest: "",
      after: { seg: 1, off: off + 1, tail: "" },
    } as const;
    state = RUNS_PROJECTION.fold(state, line, undefined, now);
    off += 1;
  }
  return state;
}

const readOf = (state: RunsState) => ({ state, freshness: "projection" as const, stale: false });

// Each of these reads and writes a harness's ledgers, most of them thousands of rows:
// the limit is only a guard against a hang.
describe("a runs read model vouches for each run it has held from its first row", () => {
  const people = () => [`home/person/${mintId("psn")}`];
  test("past its cap, every run keeps its mark, and a run pushed out unmarked stays vouched for", async () => {
    const h = harness();
    const marked = mintRunId({ now: T0 });
    const plain = mintRunId({ now: T0 });
    run(h.dir, marked, "running");
    expect(await recordRunSensitivity(h.dir, marked, { peopleProjection: people() })).toEqual({
      ok: true,
    });
    run(h.dir, plain, "running");
    const pushed = others(h.dir, RUN_MODEL_MAX + 1, T0 + 1000);
    // The mark row lands while the run is pushed out of the model.
    expect(await recordRunSensitivity(h.dir, plain, { peopleProjection: people() })).toEqual({
      ok: true,
    });
    const { read: outRead, marks: out } = await marksAfterPass(h);
    expect([out(marked), out(plain)]).toEqual(["people", "people"]);
    expect(ownOf(outRead.state.runs, marked)).toBeUndefined();
    run(h.dir, marked, "succeeded");
    run(h.dir, plain, "succeeded");
    const fresh = mintRunId({ now: T0 + 2000 });
    run(h.dir, fresh, "running");
    const { read, marks } = await marksAfterPass(h);
    expect(Object.keys(read.state.runs)).toHaveLength(RUN_MODEL_MAX);
    // A run seen again keeps the mark it had, or was given while it was out.
    expect([marks(fresh), marks(marked), marks(plain)]).toEqual(["internal", "people", "people"]);
    expect(marks(pushed.at(-1) as string)).toBe("internal");
    expect(marks(mintRunId({ now: T0 + 3000 }))).toBe("internal");
    // A run pushed out with no mark has none to lose: it still reads as its rows mark it.
    const gone = pushed.filter((id) => ownOf(read.state.runs, id) === undefined);
    expect(gone.length).toBeGreaterThan(0);
    for (const id of gone) expect(marks(id)).toBe("internal");
    expect(read.state.goneMarksMax).toBeUndefined();
  }, 90_000); // twenty thousand ledger lines folded

  test("an execution carries the most sensitive mark of every run naming it, in either order", () => {
    for (const order of ["marked-first", "marked-last"] as const) {
      const h = harness();
      const execution = order === "marked-first" ? "run_00000000000000e1" : "run_00000000000000e2";
      const [marked, plain] = [mintRunId(), mintRunId()];
      const rows: Array<[string, Record<string, unknown>]> = [
        [marked, { execution, peopleProjection: people() }],
        [plain, { execution }],
      ];
      for (const [id, more] of order === "marked-first" ? rows : rows.reverse()) {
        run(h.dir, id, "running", more);
      }
      const read = directFold(RUNS_PROJECTION, h.dir, NOW, CAPS);
      const marks = runMarksOf(read);
      expect([order, marks(execution), marks(marked), marks(plain)]).toEqual([
        order,
        "people",
        "people",
        "internal",
      ]);
      expect(executionPeopleOf(read)(execution)).toEqual([marked]);
    }
  }, 90_000);

  test("a mark row written later raises every execution its run named", async () => {
    const h = harness();
    const run1 = mintRunId();
    const [e1, e2] = ["run_00000000000000f1", "run_00000000000000f2"];
    run(h.dir, run1, "running", { execution: e1 });
    run(h.dir, run1, "running", { execution: e2 });
    const unmarked = runMarksOf(directFold(RUNS_PROJECTION, h.dir, NOW, CAPS));
    expect([unmarked(e1), unmarked(e2)]).toEqual(["internal", "internal"]);
    expect(await recordRunSensitivity(h.dir, run1, { peopleProjection: people() })).toEqual({
      ok: true,
    });
    const read = directFold(RUNS_PROJECTION, h.dir, NOW, CAPS);
    const raisedMarks = runMarksOf(read);
    expect([raisedMarks(e1), raisedMarks(e2)]).toEqual(["people", "people"]);
    expect(executionPeopleOf(read)(e1)).toEqual([run1]);
    // An unmarked execution lists no one; an unvouched one cannot list.
    expect(executionPeopleOf(read)("run_00000000000000f3")).toEqual([]);
    expect(executionPeopleOf(undefined)(e1)).toBeUndefined();
  }, 90_000);

  test("a run or execution whose mark the model let go of is not vouched for", () => {
    const [kept, partial, lostMark] = [
      mintRunId({ now: T0 + 5000 }),
      mintRunId({ now: T0 }),
      mintRunId({ now: T0 + 500 }),
    ];
    const [goneMarked, goneLost] = [mintRunId({ now: T0 + 6000 }), mintRunId({ now: T0 + 7000 })];
    const state: RunsState = {
      runs: {
        [kept]: { row: { id: kept } },
        [partial]: { row: { id: partial }, partial: true },
      },
      executions: {
        run_00000000000000a1: {},
        run_00000000000000a2: { partial: true },
        run_00000000000000a3: { marked: "people", people: [kept], partial: true },
      },
      goneMarks: {
        [goneMarked]: { marked: "restricted" },
        [goneLost]: { lost: true },
      },
      goneMarksMax: mintRunId({ now: T0 + 1000 }),
      executionsGone: { run_00000000000000a4: { marked: "people", people: [kept] } },
    };
    const read = { state, freshness: "projection" as const, stale: false };
    const marks = runMarksOf(read);
    expect([
      marks(kept),
      marks(partial),
      marks(lostMark),
      marks(goneMarked),
      marks(goneLost),
      marks(mintRunId({ now: T0 + 9000 })),
      marks("run_00000000000000a1"),
      marks("run_00000000000000a2"),
      marks("run_00000000000000a3"),
      marks("run_00000000000000a4"),
      marks("run_00000000000000a5"),
    ]).toEqual([
      "internal",
      undefined,
      undefined,
      "restricted",
      undefined,
      "internal",
      "internal",
      undefined,
      "people",
      "people",
      "internal",
    ]);
    // The people listed for a partial execution are not all of them.
    expect(executionPeopleOf(read)("run_00000000000000a3")).toBeUndefined();
    expect(executionPeopleOf(read)("run_00000000000000a4")).toEqual([kept]);
    // A mark rose where the model no longer knew every execution: none is vouched for.
    const lost = runMarksOf({ ...read, state: { ...state, executionMarksLost: true } });
    expect([lost("run_00000000000000a1"), lost("run_00000000000000a5")]).toEqual([
      undefined,
      undefined,
    ]);
    // An execution memory that let one go cannot vouch for one it does not hold.
    const over = runMarksOf({ ...read, state: { ...state, executionsGoneOver: true } });
    expect([over("run_00000000000000a1"), over("run_00000000000000a5")]).toEqual([
      "internal",
      undefined,
    ]);
  }, 90_000);

  test("a long-lived execution named by more runs than the model holds stays vouched for", () => {
    const execution = "run_00000000000000d1";
    const ids = Array.from({ length: RUN_MODEL_MAX + 2 }, (_, i) =>
      mintRunId({ now: T0 + i * 10 }),
    );
    const state = foldRecords(ids.map((id) => ({ id, state: "succeeded", at: AT, execution })));
    expect(ownOf(state.runs, ids[0] as string)).toBeUndefined();
    const marks = runMarksOf(readOf(state));
    expect([marks(execution), marks(ids[0] as string), marks(ids.at(-1) as string)]).toEqual([
      "internal",
      "internal",
      "internal",
    ]);
    expect(executionPeopleOf(readOf(state))(execution)).toEqual([]);
  }, 90_000); // twenty thousand runs folded

  test("a run past the limit lists none of the runs that are kept", () => {
    // Each run with a mark and an execution of its own.
    const person = people();
    const rows = Array.from({ length: RUN_MODEL_MAX + 3_000 }, (_, i) => ({
      id: mintRunId({ now: T0 + i * 10 }),
      state: "succeeded",
      at: AT,
      execution: `run_${i.toString(16).padStart(16, "0")}`,
      peopleProjection: person,
    }));
    const list = Object.keys;
    let listed = 0;
    Object.keys = (of: object) => {
      const ids = list(of);
      // The model's own maps, not a row's fields.
      if (ids.length > 1_000) listed += ids.length;
      return ids;
    };
    let state: ReturnType<typeof foldRecords>;
    try {
      state = foldRecords(rows);
    } finally {
      Object.keys = list;
    }
    expect(Object.keys(state.runs)).toEqual(rows.slice(-RUN_MODEL_MAX).map(({ id }) => id));
    // Each of its few maps is listed once or twice for all of them.
    expect(listed).toBeLessThan(10 * RUN_MODEL_MAX);
  }, 60_000);

  test("a mark row for a run pushed out raises every execution it named", () => {
    const [named, other] = ["run_00000000000000d2", "run_00000000000000d3"];
    const first = mintRunId({ now: T0 });
    const rest = Array.from({ length: RUN_MODEL_MAX }, (_, i) =>
      mintRunId({ now: T0 + 1000 + i * 10 }),
    );
    const person = people();
    const state = foldRecords([
      { id: first, state: "succeeded", at: AT, execution: named },
      ...rest.map((id) => ({ id, state: "succeeded", at: AT, execution: other })),
      { id: first, mark: "sensitivity", peopleProjection: person },
    ]);
    expect(ownOf(state.runs, first)).toBeUndefined();
    const marks = runMarksOf(readOf(state));
    expect([marks(first), marks(named), marks(other)]).toEqual(["people", "people", "internal"]);
    expect(executionPeopleOf(readOf(state))(named)).toEqual([first]);
    expect(state.executionMarksLost).toBeUndefined();
  }, 90_000); // twenty thousand runs folded

  test("an execution the model let go of with its mark keeps it when it is named again", () => {
    const marked = "run_00000000000000d4";
    const owner = mintRunId({ now: T0 });
    const executions = Array.from(
      { length: RUN_MODEL_MAX },
      (_, i) => `run_${(0xe0000000 + i).toString(16).padStart(16, "0")}`,
    );
    const filler = mintRunId({ now: T0 + 1000 });
    const later = mintRunId({ now: T0 + 2000 });
    const state = foldRecords([
      { id: owner, state: "running", at: AT, execution: marked, peopleProjection: people() },
      // One run naming twenty thousand other executions pushes the marked one out.
      ...executions.map((execution) => ({ id: filler, state: "running", at: AT, execution })),
      { id: later, state: "running", at: AT, execution: marked },
    ]);
    const marks = runMarksOf(readOf(state));
    expect(marks(marked)).toBe("people");
    expect(executionPeopleOf(readOf(state))(marked)).toEqual([owner]);
  }, 90_000); // twenty thousand executions folded

  test("saved models of an earlier shape keep their stricter rule", () => {
    const [marked, plain] = [mintRunId(), mintRunId()];
    const runs = {
      [marked]: { row: { id: marked }, marked: "people" as const },
      [plain]: { row: { id: plain } },
    };
    // One that pushed runs out vouches only for a people mark it holds.
    const truncated = runMarksOf({
      state: { runs, executions: {}, truncated: true },
      freshness: "projection",
      stale: false,
    });
    expect([truncated(marked), truncated(plain), truncated(mintRunId())]).toEqual([
      "people",
      undefined,
      undefined,
    ]);
    // An execution saved in the earlier shape (a bare run id) says nothing of its marks.
    const old = runMarksOf({
      state: { runs, executions: { run_00000000000000b1: plain } },
      freshness: "projection",
      stale: false,
    });
    expect(old("run_00000000000000b1")).toBeUndefined();
    // Folding on from such a model turns that execution into one it does not vouch for.
    const next = RUNS_PROJECTION.fold(
      { runs: { ...runs }, executions: { run_00000000000000b1: plain } },
      {
        kind: "line",
        source: "runs",
        seg: 1,
        off: 0,
        record: { id: plain, state: "running", at: AT, execution: "run_00000000000000b1" },
        digest: "",
        after: { seg: 1, off: 1, tail: "" },
      },
    );
    expect(next.executions?.["run_00000000000000b1"]).toEqual({ partial: true });
  }, 90_000);
});

describe("a run's class is its lineage's", () => {
  const person = `home/person/${mintId("psn")}`;
  const mark = (id: string) => ({ id, at: AT, mark: "sensitivity", peopleProjection: [person] });
  const row = (id: string, more: Record<string, unknown> = {}) => ({
    id,
    state: "succeeded",
    at: AT,
    ...more,
  });
  /** A marked run nothing else names: a harness with it follows every link. */
  const unrelated = mintRunId({ now: T0 - 1000 });
  const beside = [row(unrelated), mark(unrelated)];
  let minted = 0;
  const id = () => {
    minted += 1;
    return mintRunId({ now: T0 + minted });
  };
  const lineageOver = (records: ReadonlyArray<Record<string, unknown>>) =>
    runLineageOf(readOf(foldRecords([...beside, ...records])));

  test("a mark written on a run after it was started again reaches the attempt and the attempt's loop", () => {
    const [a, b, c] = [id(), id(), id()];
    const lineage = lineageOver([
      row(a),
      row(b, { state: "queued", attemptOf: a }),
      row(b),
      row(c, { parent: b }),
      mark(a),
    ]);
    expect([a, b, c].map((run) => lineage.classOf(run))).toEqual(["people", "people", "people"]);
    expect(lineage.peopleOf(c)).toEqual([a]);
    // Released for the attempt alone is not released.
    expect(lineage.releasedTo((run) => run === b || run === c)(c)).toBe(false);
    expect(lineage.releasedTo((run) => run === a)(c)).toBe(true);
  });

  test("attempts of unmarked runs read internal, over a chain of any length", () => {
    const chain = Array.from({ length: 40 }, id);
    const rows = chain.map((run, i) => row(run, i > 0 ? { attemptOf: chain[i - 1] } : {}));
    const last = chain.at(-1) as string;
    const plain = lineageOver(rows);
    expect(chain.map((run) => plain.classOf(run))).toEqual(chain.map(() => "internal"));
    expect(plain.peopleOf(last)).toEqual([]);
    expect(plain.releasedTo(() => true)(last)).toBe(false);
    const marked = lineageOver([...rows, mark(chain[0] as string)]);
    expect(marked.classOf(last)).toBe("people");
    expect(marked.peopleOf(last)).toEqual([chain[0] as string]);
  });

  test("a mark on a loop raises the root its rows name, and the root's other loops", () => {
    const [root, loop, sibling] = [id(), id(), id()];
    const lineage = lineageOver([
      row(root),
      row(loop, { parent: root }),
      row(sibling, { parent: root }),
      mark(loop),
    ]);
    for (const run of [root, loop, sibling]) {
      expect([lineage.classOf(run), lineage.peopleOf(run)]).toEqual(["people", [loop]]);
    }
  });

  test("a run started again, or continued, gives nothing back to the run before it", () => {
    const [source, attempt, parked, next] = [id(), id(), id(), id()];
    const lineage = lineageOver([
      row(source),
      row(attempt, { attemptOf: source }),
      mark(attempt),
      row(parked),
      mark(parked),
      row(next, { continues: parked }),
    ]);
    expect([source, attempt, parked, next].map((run) => lineage.classOf(run))).toEqual([
      "internal",
      "people",
      "people",
      "people",
    ]);
    const [before, marked] = [id(), id()];
    const back = lineageOver([row(before), row(marked, { continues: before }), mark(marked)]);
    expect([back.classOf(before), back.classOf(marked)]).toEqual(["internal", "people"]);
  });

  test("a cycle and a run that names itself end, marked and unmarked", () => {
    for (const marked of [false, true]) {
      const [a, b, self] = [id(), id(), id()];
      const lineage = lineageOver([
        row(a, { attemptOf: b }),
        row(b, { attemptOf: a }),
        row(self, { parent: self, continues: self }),
        ...(marked ? [mark(b)] : []),
      ]);
      const want = marked ? "people" : "internal";
      expect([a, b, self].map((run) => lineage.classOf(run))).toEqual([want, want, "internal"]);
      expect(lineage.peopleOf(a)).toEqual(marked ? [b] : []);
    }
  });

  test("a lineage with a run that is not vouched for is people only when a mark was found, and lists no one", () => {
    const [lost, next, marked, both] = [id(), id(), id(), id()];
    const state: RunsState = {
      marksSeen: true,
      executions: {},
      runs: {
        [lost]: { row: {}, partial: true },
        [next]: { row: {}, links: { after: [lost] } },
        [marked]: { row: {}, marked: "people" },
        [both]: { row: {}, links: { after: [lost, marked] } },
      },
    };
    const lineage = runLineageOf(readOf(state));
    expect([lineage.classOf(next), lineage.peopleOf(next)]).toEqual([undefined, undefined]);
    expect([lineage.classOf(both), lineage.peopleOf(both)]).toEqual(["people", undefined]);
    expect(lineage.releasedTo(() => true)(both)).toBe(false);
  });

  test("a restricted run gives its class to the runs that came from it", () => {
    const [source, attempt] = [id(), id()];
    const lineage = lineageOver([
      row(source, { restrictedEvidence: ["home/person/x"] }),
      row(attempt, { attemptOf: source }),
    ]);
    expect([lineage.classOf(attempt), lineage.peopleOf(attempt)]).toEqual(["restricted", []]);
  });

  test("an execution reads as the runs naming it do, their lineage followed", () => {
    const [r2, t2, plain] = [id(), id(), id()];
    const [execution, other] = ["run_0000000000000aa1", "run_0000000000000aa2"];
    const lineage = lineageOver([
      row(r2),
      mark(r2),
      row(t2, { parent: r2, execution }),
      row(plain, { execution: other }),
    ]);
    expect([lineage.classOf(execution), lineage.peopleOf(execution)]).toEqual(["people", [r2]]);
    expect([lineage.classOf(other), lineage.peopleOf(other)]).toEqual(["internal", []]);
    expect(lineage.classOf("run_0000000000000aa3")).toBe("internal");
  });

  test("every run a row named stays a link, and a run that names too many is not vouched for", () => {
    const [marked, second, child] = [id(), id(), id()];
    const lineage = lineageOver([
      row(marked),
      mark(marked),
      row(child, { state: "running", parent: marked }),
      row(child, { parent: second }),
    ]);
    expect([lineage.classOf(child), lineage.peopleOf(child)]).toEqual(["people", [marked]]);
    const many = id();
    const named = Array.from({ length: RUN_LINKS_MAX + 1 }, id);
    const rows = named.map((parent) => row(many, { parent }));
    const full = foldRecords([...beside, ...rows.slice(0, RUN_LINKS_MAX)]);
    expect(runLineageOf(readOf(full)).classOf(many)).toBe("internal");
    const over = foldRecords([...beside, ...rows]);
    expect(ownOf(over.runs, many)?.links).toEqual({
      parents: named.slice(0, RUN_LINKS_MAX),
      over: true,
    });
    expect(runLineageOf(readOf(over)).classOf(many)).toBeUndefined();
    // Nor is the parent it names past the most kept, whichever of the two is read first, or
    // whether that parent has a row at all; the ones before it are, by its own class.
    const unkept = named.at(-1) as string;
    for (const records of [
      [...rows, mark(many)],
      [row(unkept), ...rows, mark(many)],
      [...rows, row(unkept), mark(many)],
    ]) {
      const read = runLineageOf(readOf(foldRecords([...beside, ...records])));
      expect([read.classOf(unkept), read.peopleOf(unkept)]).toEqual([undefined, undefined]);
      expect(read.classOf(named[0] as string)).toBe("people");
    }
    // With no marked run and no unread line there is nothing a link could carry.
    expect(runLineageOf(readOf(foldRecords(rows))).classOf(many)).toBe("internal");
    // A value that names no run is no link.
    const none = foldRecords([row(many, { parent: "x", attemptOf: 7, continues: many })]);
    expect(ownOf(none.runs, many)?.links).toBeUndefined();
  });

  test("a run keeps its lineage's class once it is pushed out, and when it is seen again", () => {
    const session = "sess_00000000000000e1";
    const [marked, loop, plainRoot, plainLoop, lateSource, lateNext] = [
      id(),
      id(),
      id(),
      id(),
      id(),
      id(),
    ];
    const held = foldRecords([
      ...beside,
      row(marked),
      mark(marked),
      row(loop, { parent: marked, session }),
      row(plainRoot),
      row(plainLoop, { parent: plainRoot }),
      row(lateSource),
      row(lateNext, { attemptOf: lateSource }),
    ]);
    const count = Object.keys(held.runs).length;
    // A full model whose oldest runs are these, then as many new ones.
    const others = Array.from({ length: RUN_MODEL_MAX - count }, () => [id(), { row: {} }]);
    held.runs = idMap({ ...held.runs, ...Object.fromEntries(others) });
    const pushed = foldRecords(
      [
        ...Array.from({ length: count }, () => row(id())),
        // Lands while both runs are out of the model.
        mark(lateSource),
      ],
      held,
    );
    for (const run of [marked, loop, plainLoop, lateNext]) {
      expect(ownOf(pushed.runs, run)).toBeUndefined();
    }
    expect(ownOf(pushed.goneLinks ?? {}, loop)).toEqual({ parents: [marked], session });
    expect(runKnownOf(readOf(pushed))(loop)).toBe(true);
    const out = runLineageOf(readOf(pushed));
    const runs = [loop, plainLoop, plainRoot, lateNext];
    expect(runs.map((run) => out.classOf(run))).toEqual([
      "people",
      "internal",
      "internal",
      "people",
    ]);
    expect([out.peopleOf(loop), out.peopleOf(lateNext)]).toEqual([[marked], [lateSource]]);
    // Seen again, by a row that names neither its parent nor its session.
    const back = foldRecords([row(loop)], pushed);
    expect(ownOf(back.runs, loop)?.links).toEqual({ parents: [marked] });
    expect(ownOf(back.runs, loop)?.start?.["session"]).toBe(session);
    expect(ownOf(back.goneLinks ?? {}, loop)).toBeUndefined();
    expect(runLineageOf(readOf(back)).classOf(loop)).toBe("people");
  }, 20_000); // a model of twenty thousand runs built

  test("a run whose links the model may have let go of is not vouched for, on a harness with a mark", () => {
    const [older, max, newer] = [id(), id(), id()];
    const state: RunsState = {
      runs: { [older]: { row: {} }, [newer]: { row: {} } },
      executions: {},
      goneLinksMax: max,
    };
    const plain = runLineageOf(readOf(state));
    expect([plain.classOf(older), plain.classOf(max), plain.classOf(newer)]).toEqual([
      "internal",
      "internal",
      "internal",
    ]);
    expect(mayMissRunsOf(readOf(state))).toBe(false);
    const marked: RunsState = { ...state, marksSeen: true };
    const lineage = runLineageOf(readOf(marked));
    expect([lineage.classOf(older), lineage.classOf(max), lineage.classOf(newer)]).toEqual([
      undefined,
      undefined,
      "internal",
    ]);
    expect(mayMissRunsOf(readOf(marked))).toBe(true);
  });

  test("letting go of a run's links counts for the run it names as parent too, whatever their ids", () => {
    const [loop, pushed, root] = [id(), id(), id()];
    const state = foldRecords([...beside, row(root)]);
    const filler = Array.from({ length: RUN_MODEL_MAX - 1 }, () => [id(), { after: [root] }]);
    state.goneLinks = idMap({ [loop]: { parents: [root] }, ...Object.fromEntries(filler) });
    const full = Array.from({ length: RUN_MODEL_MAX - 1 }, () => [id(), { row: {} }]);
    state.runs = idMap({
      [pushed]: { row: {}, links: { after: [unrelated] } },
      ...Object.fromEntries(full),
    });
    const next = foldRecords([row(id())], state);
    expect(ownOf(next.goneLinks ?? {}, loop)).toBeUndefined();
    expect(next.goneLinksMax).toBe(root);
    expect(runLineageOf(readOf(next)).classOf(root)).toBeUndefined();
  }, 20_000); // two maps of twenty thousand runs built

  test("an execution whose runs are not all known is not vouched for, on a harness with a mark", () => {
    const known = id();
    const [flagged, whole, unheld] = [
      "run_0000000000000ab1",
      "run_0000000000000ab2",
      "run_0000000000000ab3",
    ];
    const state: RunsState = {
      runs: { [known]: { row: {}, executions: [flagged, whole] } },
      executions: { [flagged]: { unlisted: true }, [whole]: {} },
      executionsUnlisted: true,
    };
    const plain = runMarksOf(readOf(state));
    expect([flagged, whole, unheld].map(plain)).toEqual(["internal", "internal", "internal"]);
    const lineage = runLineageOf(readOf({ ...state, marksSeen: true }));
    expect([flagged, whole, unheld].map(lineage.classOf)).toEqual([
      undefined,
      "internal",
      undefined,
    ]);
    expect(lineage.peopleOf(flagged)).toBeUndefined();
  });

  test("an execution a run named past the most kept, or a run let go of named, says so", () => {
    const [long, late] = [id(), id()];
    const names = Array.from(
      { length: 17 },
      (_, i) => `run_${(0xac00 + i).toString(16).padStart(16, "0")}`,
    );
    const last = names.at(-1) as string;
    const state = foldRecords([
      ...beside,
      ...names.map((execution) => row(long, { execution })),
      row(late, { execution: last }),
    ]);
    expect(state.executions?.[last]).toEqual({ unlisted: true });
    expect(runMarksOf(readOf(state))(last)).toBeUndefined();
    expect(runMarksOf(readOf(state))(names[0] as string)).toBe("internal");

    // The memory of what a pushed-out run named is full: its oldest run is let go of.
    const [linked, plain] = [id(), id()];
    const [one, two] = ["run_0000000000000ad1", "run_0000000000000ad2"];
    const full = foldRecords([
      ...beside,
      row(linked, { parent: id(), execution: one }),
      row(plain, { execution: two }),
    ]);
    const filler = "run_0000000000000ad3";
    full.goneExecutions = idMap(
      Object.fromEntries(
        Array.from({ length: RUN_MODEL_MAX - 1 }, () => [id(), { executions: [filler] }]),
      ),
    );
    // The two runs are the oldest of a full model and a full memory.
    full.goneExecutions = idMap({
      [linked]: { executions: [one] },
      [plain]: { executions: [two] },
      ...full.goneExecutions,
    });
    Reflect.deleteProperty(full.goneExecutions, Object.keys(full.goneExecutions).at(-1) as string);
    full.goneLinks = idMap({ [linked]: { parents: [unrelated] } });
    full.runs = idMap({
      ...Object.fromEntries(
        Array.from({ length: RUN_MODEL_MAX }, () => [id(), { row: {}, executions: [filler] }]),
      ),
    });
    const next = foldRecords([row(id()), row(id())], full);
    expect(next.executions?.[one]).toEqual({ unlisted: true, letGoFrom: linked });
    expect(next.executions?.[two]).toEqual({ letGoFrom: plain });
    const lineage = runLineageOf(readOf(next));
    expect([lineage.classOf(one), lineage.classOf(two)]).toEqual([undefined, "internal"]);
    // A run one of those started is marked: what it read is the execution's too, though
    // nothing says any more which execution that was.
    const loop = id();
    const started = foldRecords([row(loop, { parent: plain })], next);
    expect(runLineageOf(readOf(started)).classOf(two)).toBe("internal");
    const later = runLineageOf(readOf(foldRecords([mark(loop)], started)));
    expect([later.classOf(plain), later.classOf(two)]).toEqual(["people", undefined]);
    expect(later.releasedTo(() => true)(two)).toBe(false);
  }, 20_000); // two memories of twenty thousand runs built

  test("an execution's class, and a caller's release for every run, are worked out once per read", () => {
    const execution = "run_0000000000000ae1";
    const length = 2_000;
    let visits = 0;
    const chain = Array.from({ length }, id);
    const runs = Object.fromEntries(
      chain.map((run, i) => {
        const entry = { row: {}, marked: "people" as const, executions: [execution] };
        const links = i > 0 ? { after: [chain[i - 1] as string] } : undefined;
        Object.defineProperty(entry, "links", {
          enumerable: true,
          get: () => {
            visits += 1;
            return links;
          },
        });
        return [run, entry];
      }),
    );
    const state: RunsState = {
      marksSeen: true,
      runs: idMap(runs),
      executions: { [execution]: { marked: "people", people: chain.slice(0, 64) } },
    };
    const lineage = runLineageOf(readOf(state));
    expect(lineage.classOf(execution)).toBe("people");
    const once = visits;
    for (let line = 0; line < 200; line += 1) expect(lineage.classOf(execution)).toBe("people");
    expect(visits).toBe(once);
    // Whoever is asked about, and in whatever order, every run is asked for once.
    for (const [refused, order] of [
      [undefined, chain],
      [chain[length / 2], [...chain].reverse()],
    ] as const) {
      const asked: string[] = [];
      const may = lineage.releasedTo((run) => {
        asked.push(run);
        return run !== refused;
      });
      visits = 0;
      const until = refused === undefined ? length : length / 2;
      for (const run of order) expect(may(run)).toBe(chain.indexOf(run) < until);
      for (let i = 0; i < 100; i += 1) expect(may(execution)).toBe(refused === undefined);
      expect([asked.length, new Set(asked).size]).toEqual([length, length]);
      expect(visits).toBeLessThanOrEqual(length * 10);
    }
  }, 20_000); // two thousand runs asked about four times

  test("a release is one for every run listed, over any shape of links", () => {
    const seed = 20_261_225;
    let at = seed;
    const pick = (below: number): number => {
      at = (Math.imul(at, 1_103_515_245) + 12_345) & 0x7fffffff;
      return (at >>> 8) % below;
    };
    let shown = 0;
    let partly = 0;
    for (let round = 0; round < 300; round += 1) {
      const runs = Array.from({ length: 8 }, id);
      const executions = ["run_0000000000000af1", "run_0000000000000af2"];
      const records = Array.from({ length: 14 }, () => {
        const run = runs[pick(8)] as string;
        if (pick(4) === 0) return mark(run);
        const link = ["parent", "attemptOf", "continues"][pick(3)] as string;
        return row(run, {
          [link]: runs[pick(8)],
          ...(pick(2) === 0 ? { execution: executions[pick(2)] } : {}),
        });
      });
      const lineage = lineageOver(records);
      const released = new Set(runs.filter(() => pick(3) > 0));
      const may = lineage.releasedTo((run) => released.has(run));
      for (const asked of [...runs, ...executions]) {
        const people = lineage.peopleOf(asked);
        const want = people !== undefined && people.length > 0;
        expect([seed, round, asked, may(asked)]).toEqual([
          seed,
          round,
          asked,
          want && people.every((run) => released.has(run)),
        ]);
        if (want) {
          if (people.every((run) => released.has(run))) shown += 1;
          else if (people.some((run) => released.has(run))) partly += 1;
        }
      }
    }
    expect(shown).toBeGreaterThan(100);
    expect(partly).toBeGreaterThan(100);
  }, 20_000); // three hundred small ledgers folded
});

describe("a run ledger line that could not be read", () => {
  const person = `home/person/${mintId("psn")}`;
  const at = (ms: number) => new Date(ms).toISOString();
  const row = (id: string, ms: number, more: Record<string, unknown> = {}) => ({
    id,
    state: "succeeded",
    at: at(ms),
    ...more,
  });
  const GAP = "gap" as const;
  const [EARLY, NAMED, LATER, UNKNOWN] = [
    "run_0000000000000ba1",
    "run_0000000000000ba2",
    "run_0000000000000ba3",
    "run_0000000000000ba4",
  ] as const;

  test("withholds every run it may have been about, on a harness that holds people records or a mark", () => {
    const after = T0 + 20 + RUN_GAP_SKEW_MS;
    const [covered, closing, later, next] = [
      mintRunId({ now: T0 }),
      mintRunId({ now: T0 + 10 }),
      mintRunId({ now: after + 1 }),
      mintRunId({ now: after + 2 }),
    ];
    const plain = [
      row(covered, T0, { execution: EARLY }),
      GAP,
      row(closing, T0 + 20, { execution: NAMED }),
      row(later, after + 3, { state: "queued", execution: LATER }),
      row(next, after + 3, { state: "queued", attemptOf: covered }),
    ];
    const marked = mintRunId({ now: after + 40 });
    const withMark = [...plain, row(marked, after + 40, { peopleProjection: [person] })];
    const asked = [covered, closing, later, next, EARLY, NAMED, LATER, UNKNOWN];
    const withheld = [
      undefined,
      undefined,
      "internal",
      // Started again from a run the line may have been about.
      undefined,
      undefined,
      undefined,
      "internal",
      undefined,
    ];
    const open = asked.map(() => "internal");
    for (const [records, peopleHeld, want] of [
      [plain, true, withheld],
      [plain, undefined, withheld],
      [plain, false, open],
      [withMark, false, withheld],
      [withMark, true, withheld],
    ] as const) {
      const read = readOf(foldRecords(records));
      const options = peopleHeld === undefined ? {} : { peopleHeld };
      const lineage = runLineageOf(read, options);
      expect(asked.map(lineage.classOf)).toEqual([...want] as never);
      expect(lineage.peopleOf(covered)).toEqual(want === open ? [] : undefined);
      expect(mayMissRunsOf(read, options)).toBe(want !== open);
    }
    // An undamaged ledger withholds nothing.
    const whole = runMarksOf(readOf(foldRecords(plain.filter((each) => each !== GAP))), {
      peopleHeld: true,
    });
    expect(asked.map(whole)).toEqual(open as never);
  });

  test("covers every run until a readable row with a time comes after it", () => {
    const [before, untimed] = [mintRunId({ now: T0 }), mintRunId({ now: T0 + 5 })];
    const future = mintRunId({ now: T0 + 1_000_000 });
    const open = foldRecords([row(before, T0), GAP]);
    expect(open.gapOpen).toBe(true);
    const still = foldRecords([{ id: untimed, state: "running", at: "no time" }], open);
    expect(still.gapOpen).toBe(true);
    for (const state of [open, still]) {
      expect(runMarksOf(readOf(state))(future)).toBeUndefined();
      expect(runMarksOf(readOf(state), { peopleHeld: false })(future)).toBe("internal");
    }
    const closed = foldRecords([row(untimed, T0 + 50)], still);
    expect(closed.gapOpen).toBeUndefined();
    const through = T0 + 50 + RUN_GAP_SKEW_MS;
    expect(runMarksOf(readOf(closed))(mintRunId({ now: through }))).toBeUndefined();
    expect(runMarksOf(readOf(closed))(mintRunId({ now: through + 1 }))).toBe("internal");
  });

  test("covers runs up to the closing row's time, whichever run that row is of, and up to every id before it", () => {
    const old = mintRunId({ now: T0 });
    const between = mintRunId({ now: T0 + 30 });
    const marks = runMarksOf(readOf(foldRecords([row(old, T0), GAP, row(old, T0 + 50)])));
    const later = mintRunId({ now: T0 + 51 + RUN_GAP_SKEW_MS });
    expect([marks(between), marks(later)]).toEqual([undefined, "internal"]);
    // A mark row closes it too, for a run the model holds or not.
    const byMark = foldRecords([
      GAP,
      { id: old, at: at(T0 + 50), mark: "sensitivity", peopleProjection: [person] },
    ]);
    expect(byMark.gapOpen).toBeUndefined();
    expect(runMarksOf(readOf(byMark))(between)).toBeUndefined();
    // An id minted by a clock ahead of the row's own.
    const ahead = mintRunId({ now: T0 + 90_000 });
    const by = runMarksOf(readOf(foldRecords([row(ahead, T0), GAP, row(old, T0 + 50)])));
    expect([by(ahead), by(mintRunId({ now: T0 + 90_001 }))]).toEqual([undefined, "internal"]);
  });

  test("covers the run whose own first row it was, whatever the time of the row after it", () => {
    const old = mintRunId({ now: T0 });
    const source = mintRunId({ now: T0 + 1 });
    const own = { peopleProjection: [person] };
    const enters = { state: "running", session: "sess_00000000000000e2" };
    // The row after the line was stamped a moment before the run the line was about was
    // minted: its writer waited for the ledger's lock meanwhile.
    const soon = mintRunId({ now: T0 + 10 });
    const waited = foldRecords([
      row(old, T0),
      row(source, T0 + 1, own),
      GAP,
      row(old, T0 + 9),
      row(soon, T0 + 20, enters),
    ]);
    expect(runMarksOf(readOf(waited))(soon)).toBeUndefined();
    expect(runMarksOf(readOf(waited))(source)).toBe("people");
    // Long before: a clock was set back between the two rows. The run is known by its first
    // readable row, which is none a run enters with.
    const [far, loop] = [mintRunId({ now: T0 + 900_000 }), mintRunId({ now: T0 + 900_001 })];
    for (const first of [{ state: "preparing" }, { state: "running" }, { state: "failed" }]) {
      const state = foldRecords([
        row(old, T0),
        GAP,
        row(old, T0 + 9),
        row(far, T0 + 900_010, first),
        row(loop, T0 + 900_010, { ...enters, parent: far }),
      ]);
      const held = runLineageOf(readOf(state), { peopleHeld: true });
      expect([far, loop].map(held.classOf)).toEqual([undefined, undefined]);
      expect(held.releasedTo(() => true)(far)).toBe(false);
      const none = runLineageOf(readOf(state), { peopleHeld: false });
      expect([far, loop].map(none.classOf)).toEqual(["internal", "internal"]);
    }
    // A later run whose first row is read is not one of them, nor is any on a whole ledger.
    for (const first of [{ state: "queued" }, enters]) {
      const read = readOf(
        foldRecords([row(old, T0), GAP, row(old, T0 + 9), row(far, T0 + 900_010, first)]),
      );
      expect(runMarksOf(read)(far)).toBe("internal");
    }
    expect(foldRecords([row(old, T0), row(far, T0 + 10)]).runs[far]?.unplaced).toBeUndefined();
    // Known first by a mark row, and then by the rest of its rows.
    const byMark = foldRecords([
      GAP,
      row(old, T0),
      { id: far, at: at(T0 + 900_010), mark: "sensitivity", peopleProjection: [person] },
      row(far, T0 + 900_020),
    ]);
    expect(byMark.runs[far]?.unplaced).toBe(true);
    expect(runLineageOf(readOf(byMark)).peopleOf(far)).toBeUndefined();
  });

  test("a run it may have been about stays so once it is pushed out", () => {
    const far = mintRunId({ now: T0 + 900_000 });
    const held = foldRecords([GAP, row(mintRunId({ now: T0 }), T0), row(far, T0 + 900_010)]);
    const count = Object.keys(held.runs).length;
    const filler = Array.from({ length: RUN_MODEL_MAX - count }, (_, i) => [
      mintRunId({ now: T0 + 900_100 + i }),
      { row: {} },
    ]);
    held.runs = idMap({ ...held.runs, ...Object.fromEntries(filler) });
    const newer = Array.from({ length: count }, (_, i) =>
      row(mintRunId({ now: T0 + 990_000 + i }), T0 + 990_000, { state: "queued" }),
    );
    const pushed = foldRecords(newer, held);
    expect(ownOf(pushed.runs, far)).toBeUndefined();
    expect(runMarksOf(readOf(pushed))(far)).toBeUndefined();
    const back = foldRecords([row(far, T0 + 990_010, { state: "queued" })], pushed);
    expect(runMarksOf(readOf(back))(far)).toBeUndefined();
  }, 20_000); // a model of twenty thousand runs built

  test("a time or an id no clock has reached yet covers no later run", () => {
    const now = T0 + 1_000;
    const [a, soon] = [mintRunId({ now: T0 }), mintRunId({ now: T0 + 500 })];
    const next = mintRunId({ now: now + RUN_GAP_SKEW_MS + 1 });
    const late = mintRunId({ now: now + RUN_CLOCK_AHEAD_MS + 1_000 });
    const planted = `run_7${"z".repeat(25)}`;
    const fold = (records: Parameters<typeof foldRecords>[0]) =>
      foldRecords(records, undefined, now);
    // The row dated far ahead closes nothing; the ordinary one after it does.
    const dated = fold([row(a, T0), GAP, { ...row(a, T0), at: "9999-12-31T00:00:00.000Z" }]);
    expect(dated.gapOpen).toBe(true);
    const closed = foldRecords([row(a, now)], dated, now);
    const marks = runMarksOf(readOf(closed));
    expect([a, soon, next].map(marks)).toEqual([undefined, undefined, "internal"]);
    // An id dated far ahead is one the line may have been about, and says nothing of others.
    for (const id of [planted, late]) {
      const state = fold([row(id, T0, { state: "queued" }), GAP, row(a, now)]);
      const read = runMarksOf(readOf(state));
      expect([id, a, next].map(read)).toEqual([undefined, undefined, "internal"]);
      const whole = fold([row(id, T0, { state: "queued" }), row(a, now)]);
      expect(runMarksOf(readOf(whole))(id)).toBe("internal");
    }
    // With clocks that differ a little, a row's own time counts.
    const near = fold([GAP, row(a, now + RUN_CLOCK_AHEAD_MS)]);
    expect(near.gapOpen).toBeUndefined();
  });

  test("a line that reads, and says something of a run's class but not which run's, is one", () => {
    const a = mintRunId({ now: T0 });
    const marked = { mark: "sensitivity", at: at(T0 + 1), peopleProjection: [person] };
    for (const line of [
      marked,
      { ...marked, id: a.toUpperCase() },
      { id: 7, restrictedEvidence: [] },
      { state: "queued", attemptOf: a },
      { id: "run_", state: "running", parent: a },
    ]) {
      const open = foldRecords([row(a, T0, { state: "running" }), line]);
      expect([line, open.gapOpen]).toEqual([line, true]);
      const closed = foldRecords([row(a, T0 + 2)], open);
      expect([line, runMarksOf(readOf(closed))(a)]).toEqual([line, undefined]);
      expect(runMarksOf(readOf(closed), { peopleHeld: false })(a)).toBe("internal");
    }
    for (const line of [{ note: "x" }, { id: "wi_1", state: "open" }]) {
      expect(foldRecords([line]).gapOpen).toBeUndefined();
    }
  });

  test("a ledger that ends in a line with no newline covers every run until it is closed", async () => {
    const h = harness();
    const root = tempDir();
    const [a, next] = [mintRunId({ now: T0 }), mintRunId({ now: T0 + 900_000 })];
    const file = join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    const line = (record: unknown) => `${JSON.stringify(record)}\n`;
    const torn = line({ id: a, at: at(T0 + 1), mark: "sensitivity", peopleProjection: [person] });
    writeFileSync(file, `${line(row(a, T0, { state: "queued" }))}${torn.slice(0, -3)}`);
    const pass = () =>
      projectOnce({ hangarRoot: root, harnesses: [h], now: NOW, projections: [RUNS_PROJECTION] });
    const reads = () => [
      directFold(RUNS_PROJECTION, h.dir, NOW),
      readModel<RunsState>(root, h.id, h.dir, RUNS_PROJECTION, NOW),
      wholeRunsRead(h.dir, NOW),
    ];
    const classes = (run: string, peopleHeld: boolean) =>
      reads().map((read) => runMarksOf(read, { peopleHeld })(run) ?? "unvouched");
    await pass();
    expect(reads().map((read) => [read.stale, read.torn, read.state.gapOpen])).toEqual([
      [false, true, undefined],
      [false, true, undefined],
      [false, true, undefined],
    ]);
    expect(classes(a, true)).toEqual(["unvouched", "unvouched", "unvouched"]);
    expect(classes(a, false)).toEqual(["internal", "internal", "internal"]);
    expect(reads().map((read) => mayMissRunsOf(read, { peopleHeld: true }))).toEqual([
      true,
      true,
      true,
    ]);
    // A lock holder's append closes it: from then on it is a line that cannot be read.
    appendFileSync(
      file,
      `\n${line(row(a, T0 + 2))}${line(row(next, T0 + 900_000, { state: "queued" }))}`,
    );
    expect(reads().map((read) => read.torn)).toEqual([undefined, undefined, undefined]);
    expect(classes(a, true)).toEqual(["unvouched", "unvouched", "unvouched"]);
    expect(classes(next, true)).toEqual(["internal", "internal", "internal"]);
    // One still landing is whole at the next read, and an absent ledger ends in no line.
    const other = harness();
    expect(directFold(RUNS_PROJECTION, other.dir, NOW).torn).toBeUndefined();
  });

  test("a segment that ends in a line with no newline, with a newer one after it, is read as a line that cannot be read, once", async () => {
    const h = harness();
    const runsDir = join(h.dir, controlPaths(h.dir).runsDir);
    mkdirSync(runsDir, { recursive: true });
    const [a, b, later] = [
      mintRunId({ now: T0 }),
      mintRunId({ now: T0 + 10 }),
      mintRunId({ now: T0 + 900_000 }),
    ];
    const line = (record: unknown) => `${JSON.stringify(record)}\n`;
    const root = tempDir();
    const pass = () =>
      projectOnce({
        hangarRoot: root,
        harnesses: [h],
        now: NOW,
        projections: [RUNS_PROJECTION],
        caps: { maxLines: 1, maxBytes: 1 << 20 },
      });
    writeFileSync(join(runsDir, "000001.jsonl"), `${line(row(a, T0))}{"id":"${a}","mark`);
    await pass();
    writeFileSync(
      join(runsDir, "000002.jsonl"),
      `${line(row(b, T0 + 10, { state: "queued" }))}${line(row(later, T0 + 900_000, { state: "queued" }))}`,
    );
    for (let i = 0; i < 4; i += 1) await pass();
    const saved = readProjection<RunsState>(root, h.id, "runs");
    if (saved.state !== "present") throw new Error(saved.state);
    const whole = directFold(RUNS_PROJECTION, h.dir, NOW);
    expect(saved.file.state).toEqual(JSON.parse(JSON.stringify(whole.state)));
    for (const read of [
      readModel<RunsState>(root, h.id, h.dir, RUNS_PROJECTION, NOW),
      whole,
      wholeRunsRead(h.dir, NOW),
    ]) {
      expect([read.stale, read.torn, read.state.gapOpen]).toEqual([false, undefined, undefined]);
      expect([a, b, later].map(runMarksOf(read))).toEqual([undefined, undefined, "internal"]);
    }
  });

  test("a row that lands while the ledger is read leaves the read whole", async () => {
    const h = harness();
    const root = tempDir();
    const [a, b] = [mintRunId({ now: T0 }), mintRunId({ now: T0 + 1 })];
    run(h.dir, a, "running");
    await projectOnce({
      hangarRoot: root,
      harnesses: [h],
      now: NOW,
      projections: [RUNS_PROJECTION],
    });
    run(h.dir, a, "waiting-for-approval");
    const landing = (): typeof RUNS_PROJECTION => {
      let landed = false;
      return {
        ...RUNS_PROJECTION,
        fold(...args) {
          if (!landed) run(h.dir, b, "running");
          landed = true;
          return RUNS_PROJECTION.fold(...args);
        },
      };
    };
    for (const read of [
      readModel(root, h.id, h.dir, landing(), NOW),
      directFold(landing(), h.dir, NOW),
    ]) {
      expect([read.stale, runMarksOf(read)(a)]).toEqual([false, "internal"]);
    }
  });

  test("a file that cannot be opened is no such line", () => {
    const edge = { seg: 1, off: 7 };
    const state = RUNS_PROJECTION.fold(RUNS_PROJECTION.empty(), {
      kind: "gap",
      source: "runs",
      from: edge,
      to: edge,
      reason: "unreadable",
      after: { ...edge, tail: "" },
    });
    expect(state.gapOpen).toBeUndefined();
  });

  test("an execution goes by the runs let go of that named it: one from before the line, not one after", () => {
    const [first, second, known] = [
      mintRunId({ now: T0 }),
      mintRunId({ now: T0 + 60 }),
      mintRunId({ now: T0 + 70 }),
    ];
    const state: RunsState = {
      runs: { [known]: { row: {}, executions: [EARLY, LATER] } },
      executions: { [EARLY]: { letGoFrom: first }, [LATER]: { letGoFrom: second } },
      gapThrough: mintRunId({ now: T0 + 50 }).slice(0, 14),
    };
    const held = runMarksOf(readOf(state), { peopleHeld: true });
    expect([held(EARLY), held(LATER)]).toEqual([undefined, "internal"]);
    const none = runMarksOf(readOf(state), { peopleHeld: false });
    expect([none(EARLY), none(LATER)]).toEqual(["internal", "internal"]);
  });

  /** A ledger with links, marks and a damaged line, on disk. */
  function plantedLedger() {
    const h = harness();
    const [root, loop, attempt, last] = [
      mintRunId({ now: T0 }),
      mintRunId({ now: T0 + 1 }),
      mintRunId({ now: T0 + 2 }),
      mintRunId({ now: T0 + 60 }),
    ];
    const lines = [
      JSON.stringify(row(root, T0, { execution: EARLY })),
      JSON.stringify(row(loop, T0 + 1, { parent: root, execution: EARLY })),
      '{"id":"run_',
      JSON.stringify(row(attempt, T0 + 50, { attemptOf: root })),
      JSON.stringify({
        id: loop,
        at: at(T0 + 51),
        mark: "sensitivity",
        peopleProjection: [person],
      }),
      JSON.stringify(row(last, T0 + 60, { continues: attempt, execution: LATER })),
    ];
    mkdirSync(join(h.dir, controlPaths(h.dir).runsDir), { recursive: true });
    writeFileSync(
      join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl"),
      `${lines.join("\n")}\n`,
    );
    return { h, root, loop, attempt, last };
  }

  test("a pass at a time saves what one fold from the start gives, with the line and the row after it in different passes", async () => {
    const { h, last } = plantedLedger();
    const root = tempDir();
    const whole = directFold(RUNS_PROJECTION, h.dir, NOW);
    expect(whole.state.gapThrough).toBeDefined();
    let opened = 0;
    for (let pass = 0; pass < 8; pass += 1) {
      await projectOnce({
        hangarRoot: root,
        harnesses: [h],
        now: NOW,
        projections: [RUNS_PROJECTION],
        caps: { maxLines: 1, maxBytes: 1 << 20 },
      });
      const saved = readProjection<RunsState>(root, h.id, "runs");
      if (saved.state === "present" && saved.file.state.gapOpen === true) opened += 1;
    }
    expect(opened).toBe(1);
    const saved = readProjection<RunsState>(root, h.id, "runs");
    if (saved.state !== "present") throw new Error(saved.state);
    expect(saved.file.state).toEqual(JSON.parse(JSON.stringify(whole.state)));
    expect(runMarksOf(readOf(saved.file.state))(last)).toBe("people");
  });

  test("is recorded whether or not people records are held, and is judged when the marks are read", async () => {
    const h = harness();
    const root = tempDir();
    const [covered, closing] = [mintRunId({ now: T0 }), mintRunId({ now: T0 + 1 })];
    mkdirSync(join(h.dir, controlPaths(h.dir).runsDir), { recursive: true });
    writeFileSync(
      join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl"),
      `${JSON.stringify(row(covered, T0))}\n{"torn\n${JSON.stringify(row(closing, T0 + 5))}\n`,
    );
    const pass = () =>
      projectOnce({ hangarRoot: root, harnesses: [h], now: NOW, projections: [RUNS_PROJECTION] });
    await pass();
    const bytes = readFileSync(join(root, CACHE_INDEX_DIR, projectionRel(h.id, "runs")), "utf8");
    const markNow = () => {
      const read = readModel<RunsState>(root, h.id, h.dir, RUNS_PROJECTION, NOW);
      expect([read.freshness, read.stale]).toEqual(["projection", false]);
      return runMarksOf(read, { peopleHeld: holdsPeopleRecords(h.dir) })(covered);
    };
    expect(markNow()).toBe("internal");
    mkdirSync(dirname(join(h.dir, controlPaths(h.dir).peopleTouchedFile)), { recursive: true });
    expect(markNow()).toBeUndefined();
    expect((await pass()).written).toEqual([]);
    expect(readFileSync(join(root, CACHE_INDEX_DIR, projectionRel(h.id, "runs")), "utf8")).toBe(
      bytes,
    );
  });

  test("a saved model of the shape before is built again from the ledger", async () => {
    const { h, last } = plantedLedger();
    const root = tempDir();
    const pass = () =>
      projectOnce({ hangarRoot: root, harnesses: [h], now: NOW, projections: [RUNS_PROJECTION] });
    await pass();
    const file = join(root, CACHE_INDEX_DIR, projectionRel(h.id, "runs"));
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(saved["v"]).toBe(PROJECTION_FILE_V);
    writeFileSync(file, JSON.stringify({ ...saved, v: 2, state: { runs: {}, executions: {} } }));
    expect((await pass()).rebuilt).toEqual([`${h.id}/runs`]);
    const again = readProjection<RunsState>(root, h.id, "runs");
    if (again.state !== "present") throw new Error(again.state);
    expect(again.file.state.gapThrough).toBeDefined();
    expect(runMarksOf(readOf(again.file.state))(last)).toBe("people");
  });

  test("a read model says which of its sources it is behind, saved or folded on the spot", async () => {
    const { h } = plantedLedger();
    const both: Projection<{ lines: number }> = {
      name: "both",
      empty: () => ({ lines: 0 }),
      fold: (state) => ({ lines: state.lines + 1 }),
      sources: (dir) => ({ runs: runsLedger(dir), decisions: decisionsLedger(dir) }),
    };
    const root = tempDir();
    const read = (caps?: typeof CAPS) => {
      const { freshness, stale, behind } = readModel(root, h.id, h.dir, both, NOW, caps);
      return [freshness, stale, behind];
    };
    const decisions = join(h.dir, controlPaths(h.dir).decisionsDir);
    for (const freshness of ["direct-fold", "projection"]) {
      expect(read()).toEqual([freshness, false, undefined]);
      writeFileSync(decisions, "");
      expect(read()).toEqual([freshness, true, ["decisions"]]);
      rmSync(decisions);
      await projectOnce({ hangarRoot: root, harnesses: [h], now: NOW, projections: [both] });
    }
    rmSync(join(root, CACHE_INDEX_DIR), { recursive: true });
    expect(read({ ...CAPS, maxLines: 1 })).toEqual(["direct-fold", true, ["runs"]]);
  });

  test("a whole read folds every segment, ends at a torn last line, and says when it could not", () => {
    const { h, loop, last } = plantedLedger();
    const runsDir = join(h.dir, controlPaths(h.dir).runsDir);
    const more = mintRunId({ now: T0 + 70 });
    writeFileSync(
      join(runsDir, "000002.jsonl"),
      `${JSON.stringify(row(more, T0 + 70, { parent: loop }))}\n{"id":"run_`,
    );
    const read = wholeRunsRead(h.dir);
    expect(read.stale).toBe(false);
    expect(runLineageOf(read).peopleOf(more)).toBeUndefined();
    expect(Object.keys(read.state.runs)).toHaveLength(5);
    expect(runLineageOf(read).classOf(last)).toBe("people");
    // A harness with no run ledger has read all there is.
    expect(wholeRunsRead(tempDir()).stale).toBe(false);
    // A segment that is no regular file is not read past.
    mkdirSync(join(runsDir, "000003.jsonl"));
    expect(wholeRunsRead(h.dir).stale).toBe(true);
  });
});
