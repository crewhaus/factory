/**
 * The supervisor's run rows: a one-shot job's root run is queued before its
 * spawn and handed to the child, and the child's exit closes the root and
 * interrupts the runs it left open. Every row is checked against the control
 * contract's `run` schema, and the ledger's fold shows no anomaly.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CANONICAL_RUN_ID_RE,
  type CursorPosition,
  EXECUTION_RUN_ID_RE,
  mintId,
  mintRunId,
} from "@crewhaus/control-contract";
import { run as runSchema } from "@crewhaus/control-contract/schemas";
import {
  append,
  controlPaths,
  foldStates,
  publishClaim,
  readClaim,
  readPage,
} from "@crewhaus/control-records";
import type { ProcessOps, SpawnRequest } from "./process-ops";
import {
  API_START_NOT_ALLOWED,
  RUN_LEDGER_DIR,
  closeExecution,
  openApiRoot,
  runLedgerFor,
} from "./run-rows";
import { writeRunfile } from "./runfiles";
import { GRAPH_RESUME_CHECKPOINT_ENV, buildSpawnPlan } from "./spawn-contracts";
import {
  type HarnessSupervisor,
  type StartResult,
  type SupervisorOptions,
  createHarnessSupervisor,
} from "./supervisor";
import { type FakeProcessOps, createFakeClock, createFakeProcessOps } from "./testkit";
import { RUNFILE_VERSION } from "./types";

type Row = Record<string, unknown>;

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempHarness(target: string, env = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "chsup-rows-"));
  roots.push(dir);
  writeFileSync(join(dir, "crewhaus.yaml"), `name: demo\ntarget: ${target}\n`);
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", target === "channel" ? "daemon.ts" : "agent.ts"), "// bundle\n");
  if (env !== "") writeFileSync(join(dir, ".env"), env);
  return dir;
}

/** Every row in the harness's run ledger, oldest first, each schema-checked; the fold has no anomaly. */
function rowsAt(dir: string): Row[] {
  const ledger = runLedgerFor(dir);
  const rows: Row[] = [];
  let before: CursorPosition | undefined;
  for (;;) {
    const page = readPage(ledger, { limit: 500, ...(before !== undefined ? { before } : {}) });
    expect(page.gaps).toEqual([]);
    for (const item of page.items) rows.push({ ...item.record });
    if (page.next === undefined) break;
    before = page.next;
  }
  rows.reverse();
  for (const row of rows) {
    const parsed = runSchema.safeParse(row);
    expect(parsed.success ? "valid" : JSON.stringify(parsed.error.issues)).toBe("valid");
  }
  const fold = foldStates(ledger);
  if (!fold.ok) throw new Error(fold.reason);
  expect(fold.anomalies).toEqual([]);
  return rows;
}

const statesOf = (rows: readonly Row[], id: string): unknown[] =>
  rows.filter((r) => r["id"] === id).map((r) => r["state"]);

type Harness = {
  readonly dir: string;
  readonly ops: FakeProcessOps;
  readonly supervisor: HarnessSupervisor;
  readonly spawned: SpawnRequest[];
  readonly warnings: string[];
};

function setup(
  target: string,
  options: {
    readonly env?: string;
    /** Called inside the fake spawn, before the child exists. */
    readonly onSpawn?: (request: SpawnRequest) => void;
    /** A run the control API queued: the plan starts it. */
    readonly apiRun?: { readonly runId: string; readonly stdinFile?: string };
  } = {},
): Harness {
  const dir = tempHarness(target, options.env ?? "");
  const clock = createFakeClock();
  const ops = createFakeProcessOps({ now: clock.now });
  const spawned: SpawnRequest[] = [];
  const wrapped: ProcessOps = {
    ...ops,
    spawn: (request) => {
      spawned.push(request);
      options.onSpawn?.(request);
      return ops.spawn(request);
    },
  };
  let seq = 0;
  const warnings: string[] = [];
  const supervisor = createHarnessSupervisor({
    harnessDir: dir,
    target,
    ops: wrapped,
    clock,
    plan: () =>
      buildSpawnPlan({
        harnessDir: dir,
        target,
        processEnv: {},
        ...(target === "channel" ? { ports: { port: 3000, controlPort: 3001 } } : {}),
        ...(options.apiRun !== undefined ? { apiRun: options.apiRun } : {}),
      }),
    managerVersion: "0.9.0-test",
    newRunId: () => `run_${String(++seq).padStart(16, "0")}`,
    warn: (line) => warnings.push(line),
  });
  return { dir, ops, supervisor, spawned, warnings };
}

/** Resolve on the supervisor's next exit event: by then the close is in flight. */
function nextExit(supervisor: HarnessSupervisor): Promise<void> {
  return new Promise<void>((resolve) => {
    const off = supervisor.subscribe((event) => {
      if (event.type === "exit") {
        off();
        resolve();
      }
    });
  });
}

/** Start a job and answer its root and execution ids. */
async function startJob(h: Harness): Promise<{ root: string; execution: string }> {
  const result: StartResult = await h.supervisor.start();
  if (!result.ok) throw new Error(`start refused: ${result.reason}`);
  if (result.root === undefined) throw new Error("no root run");
  return { root: result.root, execution: result.runId };
}

/** End the current child with `code` and wait until its rows are written. */
async function exitWith(h: Harness, code: number): Promise<void> {
  const exited = nextExit(h.supervisor);
  h.ops.last()?.exit(code);
  await exited;
  await h.supervisor.idle();
}

/** A row a child's runtime would write, planted in the ledger. */
function plant(dir: string, row: Row): void {
  const written = append(runLedgerFor(dir), {
    at: new Date().toISOString(),
    trigger: { kind: "cli" },
    ...row,
  });
  expect(written.ok).toBe(true);
}

describe("a job's root run", () => {
  test("queued and preparing exist before the spawn, and the child is handed both ids", async () => {
    let seenAtSpawn: Row[] = [];
    let dir = "";
    const h = setup("workflow", {
      onSpawn: () => {
        seenAtSpawn = rowsAt(dir);
      },
    });
    dir = h.dir;
    const { root, execution } = await startJob(h);
    expect(root).toMatch(CANONICAL_RUN_ID_RE);
    expect(execution).toMatch(EXECUTION_RUN_ID_RE);
    expect(seenAtSpawn.map((r) => [r["id"], r["state"], r["execution"]])).toEqual([
      [root, "queued", execution],
      [root, "preparing", execution],
    ]);
    expect(seenAtSpawn[0]?.["trigger"]).toEqual({ kind: "cli" });
    const env = h.spawned[0]?.env ?? {};
    expect(env["CREWHAUS_RUN_ID"]).toBe(root);
    expect(env["CREWHAUS_EXECUTION_ID"]).toBe(execution);
  });

  test("a daemon is handed its execution id only, and gets no root", async () => {
    const h = setup("channel");
    const result = await h.supervisor.start();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect("root" in result).toBe(false);
    const env = h.spawned[0]?.env ?? {};
    expect(env["CREWHAUS_EXECUTION_ID"]).toBe(result.runId);
    expect(env["CREWHAUS_RUN_ID"]).toBeUndefined();
    expect(rowsAt(h.dir)).toEqual([]);
  });

  test("an operator's CREWHAUS_RUN_ID is passed through untouched, with no root", async () => {
    const h = setup("workflow", { env: "CREWHAUS_RUN_ID=nightly-backfill\n" });
    const result = await h.supervisor.start();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect("root" in result).toBe(false);
    const env = h.spawned[0]?.env ?? {};
    expect(env["CREWHAUS_RUN_ID"]).toBe("nightly-backfill");
    expect(env["CREWHAUS_EXECUTION_ID"]).toBe(result.runId);
    expect(rowsAt(h.dir)).toEqual([]);
  });

  test("CREWHAUS_RUN_LEDGER=0: no rows and no stamps, before or after the exit", async () => {
    const h = setup("workflow", { env: "CREWHAUS_RUN_LEDGER=0\n" });
    const result = await h.supervisor.start();
    expect(result.ok).toBe(true);
    const env = h.spawned[0]?.env ?? {};
    expect(env["CREWHAUS_RUN_ID"]).toBeUndefined();
    expect(env["CREWHAUS_EXECUTION_ID"]).toBeUndefined();
    await exitWith(h, 0);
    expect(rowsAt(h.dir)).toEqual([]);
  });
});

describe("the exit closes the root", () => {
  test("exit 0 with the root still preparing: running, then succeeded", async () => {
    const h = setup("workflow");
    const { root } = await startJob(h);
    await exitWith(h, 0);
    expect(statesOf(rowsAt(h.dir), root)).toEqual(["queued", "preparing", "running", "succeeded"]);
  });

  test("exit 0 with the root running: succeeded", async () => {
    const h = setup("workflow");
    const { root, execution } = await startJob(h);
    plant(h.dir, { id: root, state: "running", execution });
    await exitWith(h, 0);
    expect(statesOf(rowsAt(h.dir), root)).toEqual(["queued", "preparing", "running", "succeeded"]);
  });

  test("exit 36 parks the root: waiting-for-approval", async () => {
    const h = setup("workflow");
    const { root } = await startJob(h);
    await exitWith(h, 36);
    expect(statesOf(rowsAt(h.dir), root)).toEqual([
      "queued",
      "preparing",
      "running",
      "waiting-for-approval",
    ]);
  });

  test("exit 33 fails the root with the budget class, straight from preparing", async () => {
    const h = setup("workflow");
    const { root } = await startJob(h);
    await exitWith(h, 33);
    const rows = rowsAt(h.dir).filter((r) => r["id"] === root);
    expect(rows.map((r) => r["state"])).toEqual(["queued", "preparing", "failed"]);
    expect(rows[2]?.["failureClass"]).toBe("crewhaus_budget");
  });

  test("exit 41 fails the root with input_blocked, and the job is not restarted", async () => {
    const h = setup("workflow");
    const { root } = await startJob(h);
    await exitWith(h, 41);
    const rows = rowsAt(h.dir).filter((r) => r["id"] === root);
    expect(rows.map((r) => r["state"])).toEqual(["queued", "preparing", "failed"]);
    expect(rows[2]?.["failureClass"]).toBe("input_blocked");
  });

  test("an operator stop cancels the root", async () => {
    const h = setup("workflow");
    const { root } = await startJob(h);
    await h.supervisor.stop();
    await h.supervisor.idle();
    expect(statesOf(rowsAt(h.dir), root)).toEqual(["queued", "preparing", "cancelled"]);
  });

  test("a spawn that throws fails the root with class spawn", async () => {
    const h = setup("workflow", {
      onSpawn: () => {
        throw new Error("EMFILE: too many open files");
      },
    });
    const result = await h.supervisor.start();
    expect(result.ok).toBe(false);
    await h.supervisor.idle();
    const rows = rowsAt(h.dir);
    const root = rows[0]?.["id"] as string;
    expect(root).toMatch(CANONICAL_RUN_ID_RE);
    const ended = rows.filter((r) => r["id"] === root);
    expect(ended.map((r) => r["state"])).toEqual(["queued", "preparing", "failed"]);
    expect(ended[2]?.["failureClass"]).toBe("spawn");
  });

  test("a root already ended is left alone", async () => {
    const h = setup("workflow");
    const { root, execution } = await startJob(h);
    plant(h.dir, { id: root, state: "cancelled", execution });
    await exitWith(h, 0);
    expect(statesOf(rowsAt(h.dir), root)).toEqual(["queued", "preparing", "cancelled"]);
    expect(h.warnings).toEqual([]);
  });
});

describe("the sweep", () => {
  test("runs of the execution left preparing or running are interrupted; a parked run and another execution's are not", async () => {
    const h = setup("workflow");
    const { root, execution } = await startJob(h);
    const other = "run_ffffffffffffffff";
    const [running, preparing, parked, elsewhere] = [
      mintRunId(),
      mintRunId(),
      mintRunId(),
      mintRunId(),
    ];
    plant(h.dir, { id: running, state: "running", execution, parent: root });
    plant(h.dir, { id: preparing, state: "queued", execution });
    plant(h.dir, { id: preparing, state: "preparing", execution });
    plant(h.dir, { id: parked, state: "running", execution });
    plant(h.dir, {
      id: parked,
      state: "waiting-for-approval",
      execution,
      decision: "appr_0123456789abcdef",
    });
    plant(h.dir, { id: elsewhere, state: "running", execution: other });
    await exitWith(h, 0);
    const rows = rowsAt(h.dir);
    for (const id of [running, preparing]) {
      const last = rows.filter((r) => r["id"] === id).at(-1);
      expect(last).toMatchObject({ state: "interrupted", by: "sys:reconcile", execution });
    }
    expect(statesOf(rows, parked)).toEqual(["running", "waiting-for-approval"]);
    expect(statesOf(rows, elsewhere)).toEqual(["running"]);
    expect(statesOf(rows, root).at(-1)).toBe("succeeded");
  });

  test("exit 36 after a park inside a sub-agent: the loop's run stays parked and the root waits", async () => {
    const h = setup("workflow");
    const { root, execution } = await startJob(h);
    const loopRun = mintRunId();
    // The rows a top-level loop writes when a sub-agent beneath it parks: its
    // park row names no execution, and may name no decision.
    plant(h.dir, { id: loopRun, state: "running", execution, parent: root });
    plant(h.dir, { id: loopRun, state: "waiting-for-approval" });
    await exitWith(h, 36);
    const rows = rowsAt(h.dir);
    expect(statesOf(rows, loopRun)).toEqual(["running", "waiting-for-approval"]);
    expect(statesOf(rows, root).at(-1)).toBe("waiting-for-approval");
  });

  test("a daemon the last manager left, found dead at adoption, has its open runs interrupted", async () => {
    const h = setup("channel");
    const execution = "run_00000000000000aa";
    writeRunfile(h.dir, {
      v: RUNFILE_VERSION,
      pid: 9_999,
      pidStartTimeMs: 1,
      argvFingerprint: "gone",
      entry: "daemon.ts",
      bundleDir: join(h.dir, "dist"),
      runId: execution,
      startedAt: new Date(0).toISOString(),
      managerVersion: "0.8.0",
    });
    const open = mintRunId();
    const parked = mintRunId();
    plant(h.dir, { id: open, state: "running", execution, trigger: { kind: "channel" } });
    plant(h.dir, { id: parked, state: "running", execution });
    plant(h.dir, {
      id: parked,
      state: "waiting-for-approval",
      execution,
      decision: "appr_0123456789abcdef",
    });
    expect(await h.supervisor.adopt()).toBe("lost");
    await h.supervisor.idle();
    const rows = rowsAt(h.dir);
    expect(rows.filter((r) => r["id"] === open).at(-1)).toMatchObject({
      state: "interrupted",
      by: "sys:reconcile",
      trigger: { kind: "channel" },
    });
    expect(statesOf(rows, parked)).toEqual(["running", "waiting-for-approval"]);
  });

  test("an exit with no run ledger creates none", async () => {
    const h = setup("channel");
    await h.supervisor.start();
    // A terminal exit: no restart is scheduled, so the supervisor goes idle.
    await exitWith(h, 20);
    expect(rowsAt(h.dir)).toEqual([]);
    expect(existsSync(join(h.dir, RUN_LEDGER_DIR))).toBe(false);
    expect(existsSync(join(h.dir, ".crewhaus", "run", "control"))).toBe(false);
  });
});

describe("a run the control API queued", () => {
  const QUEUED = { kind: "api" } as const;
  /** A queued API run and its input file, as the control service leaves them. */
  function queueApiRun(dir: string, state = "queued"): { runId: string; stdinFile: string } {
    const runId = mintRunId();
    const inputs = join(dir, controlPaths(dir).inputsDir);
    mkdirSync(inputs, { recursive: true });
    const stdinFile = join(inputs, `${runId}.txt`);
    writeFileSync(stdinFile, "Summarise the report.", { mode: 0o600 });
    plant(dir, {
      id: runId,
      state: "queued",
      trigger: QUEUED,
      by: "sys:reconcile",
      cmd: mintId("cmd"),
    });
    if (state === "waiting-for-approval") {
      plant(dir, { id: runId, state: "preparing", trigger: QUEUED });
      plant(dir, { id: runId, state: "running", trigger: QUEUED });
      plant(dir, { id: runId, state: "waiting-for-approval", trigger: QUEUED });
    } else if (state !== "queued") {
      plant(dir, { id: runId, state: "running", trigger: QUEUED });
    }
    return { runId, stdinFile };
  }
  const inputsOf = (dir: string): string[] => {
    const at = join(dir, controlPaths(dir).inputsDir);
    return existsSync(at) ? readdirSync(at) : [];
  };
  async function startOn(
    state: string,
    prepare?: (dir: string, runId: string) => void,
    onSpawn?: (dir: string) => void,
    more: Partial<SupervisorOptions> = {},
  ) {
    const dir = tempHarness("workflow");
    const queued = queueApiRun(dir, state);
    prepare?.(dir, queued.runId);
    const clock = createFakeClock();
    const ops = createFakeProcessOps({ now: clock.now });
    const spawned: SpawnRequest[] = [];
    const sup = createHarnessSupervisor({
      harnessDir: dir,
      target: "workflow",
      ops: {
        ...ops,
        spawn: (request) => {
          spawned.push(request);
          onSpawn?.(dir);
          return ops.spawn(request);
        },
      },
      clock,
      plan: () =>
        buildSpawnPlan({ harnessDir: dir, target: "workflow", processEnv: {}, apiRun: queued }),
      managerVersion: "0.9.0-test",
      warn: () => undefined,
      ...more,
    });
    const result = await sup.start();
    return { dir, ...queued, ops, sup, spawned, result };
  }

  test("preparing copies the queued trigger, names the execution and mints nothing; the child gets the run's id and origin", async () => {
    let seenAtSpawn: Row[] = [];
    const r = await startOn("queued", undefined, (dir) => {
      seenAtSpawn = rowsAt(dir);
    });
    const { result, runId, stdinFile, dir } = r;
    if (!result.ok)
      throw new Error(
        `start refused: ${result.reason} ${"error" in result ? result.error.message : ""}`,
      );
    expect(result.root).toBe(runId);
    const ids = new Set(seenAtSpawn.map((row) => row["id"]));
    expect([...ids]).toEqual([runId]);
    expect(seenAtSpawn.map((row) => row["state"])).toEqual(["queued", "preparing"]);
    const preparing = seenAtSpawn[1] as Row;
    // What runtime-core's root check reads: the newest row is preparing and names this execution.
    expect(preparing["execution"]).toBe(result.runId);
    expect(preparing["trigger"]).toEqual(QUEUED);
    const env = r.spawned[0]?.env ?? {};
    expect(env["CREWHAUS_RUN_ID"]).toBe(runId);
    expect(env["CREWHAUS_INPUT_ORIGIN"]).toBe("api");
    expect(env["CREWHAUS_EXECUTION_ID"]).toBe(result.runId);
    expect(r.spawned[0]?.stdinFile).toBe(stdinFile);
    expect(readClaim(runLedgerFor(dir), `run/${runId}`).ok).toBe(true);
    // The exit closes the API root, not a minted one; a terminal close removes the input.
    const exited = nextExit(r.sup);
    r.ops.last()?.exit(0);
    await exited;
    await r.sup.idle();
    expect(statesOf(rowsAt(dir), runId)).toEqual(["queued", "preparing", "running", "succeeded"]);
    expect(new Set(rowsAt(dir).map((row) => row["id"]))).toEqual(new Set([runId]));
    expect(inputsOf(dir)).toEqual([]);
    r.sup.close();
  });

  test("whoever asked for it is asked about after the last hook, before anything is activated, and again right before the spawn", async () => {
    for (const [answers, admitted] of [
      [[false], 0],
      [[true, false], 1],
    ] as const) {
      const left = [...answers];
      const order: string[] = [];
      const step = (name: string) => async () => {
        order.push(name);
        return { ok: true as const, replan: false, notes: [] };
      };
      const r = await startOn("queued", undefined, undefined, {
        prepare: () => ({
          configured: { compile: false, compileMode: false, hooks: ["preSpawn"] },
          prepare: step("prepare"),
          preSpawn: step("preSpawn"),
        }),
        admit: async () => {
          order.push("admit");
          return { ok: true };
        },
        mayStart: () => {
          order.push("ask");
          return left.shift() ?? false;
        },
      });
      expect(order).toEqual([
        "prepare",
        "preSpawn",
        "ask",
        ...(admitted === 1 ? ["admit", "ask"] : []),
      ]);
      expect(r.result).toMatchObject({ ok: false, reason: "plan-failed" });
      expect(r.spawned).toHaveLength(0);
      expect(statesOf(rowsAt(r.dir), r.runId)).toEqual(["queued"]);
      expect(r.sup.snapshot().state).toBe("stopped");
      r.sup.close();
    }
  });

  test("a run whose newest row is running is refused before the spawn", async () => {
    const r = await startOn("running");
    expect(r.result.ok).toBe(false);
    expect(r.result.ok ? "" : r.result.reason).toBe("plan-failed");
    expect(r.spawned).toHaveLength(0);
    expect(statesOf(rowsAt(r.dir), r.runId)).toEqual(["queued", "running"]);
    r.sup.close();
  });

  test("a queued run whose claim a cancel already holds is refused before the spawn", async () => {
    const r = await startOn("queued", (dir, runId) => {
      expect(publishClaim(runLedgerFor(dir), `run/${runId}`, { pid: 1, host: "h" }).ok).toBe(true);
    });
    expect(r.result.ok).toBe(false);
    expect(r.spawned).toHaveLength(0);
    expect(statesOf(rowsAt(r.dir), r.runId)).toEqual(["queued"]);
    r.sup.close();
  });

  test("a resume of a parked run moves it to preparing; a park keeps the input, a terminal close removes it", async () => {
    const r = await startOn("waiting-for-approval");
    if (!r.result.ok) throw new Error(`start refused: ${r.result.reason}`);
    expect(r.result.root).toBe(r.runId);
    expect(r.spawned).toHaveLength(1);
    const rows = rowsAt(r.dir).filter((row) => row["id"] === r.runId);
    expect(rows.at(-1)?.["state"]).toBe("preparing");
    expect(rows.at(-1)?.["execution"]).toBe(r.result.runId);
    let exited = nextExit(r.sup);
    r.ops.last()?.exit(36);
    await exited;
    await r.sup.idle();
    expect(statesOf(rowsAt(r.dir), r.runId).at(-1)).toBe("waiting-for-approval");
    expect(inputsOf(r.dir)).toEqual([`${r.runId}.txt`]);
    // Resumed again and ended: the input goes.
    const again = await r.sup.start();
    expect(again.ok).toBe(true);
    exited = nextExit(r.sup);
    r.ops.last()?.exit(0);
    await exited;
    await r.sup.idle();
    expect(statesOf(rowsAt(r.dir), r.runId).at(-1)).toBe("succeeded");
    expect(inputsOf(r.dir)).toEqual([]);
    r.sup.close();
  });

  test("the plan: argv is the closed vocabulary and the input text appears in neither argv nor env", () => {
    const dir = tempHarness("cli");
    const runId = mintRunId();
    const inputFile = join(dir, controlPaths(dir).inputsDir, `${runId}.json`);
    const plan = buildSpawnPlan({
      harnessDir: dir,
      target: "cli",
      processEnv: {},
      crewhausBin: "/bin/crewhaus",
      apiRun: { runId, inputFile },
    });
    expect(plan.argv).toEqual([
      "/bin/crewhaus",
      "run",
      join(dir, "crewhaus.yaml"),
      "--input-file",
      inputFile,
    ]);
    expect(plan.kind).toBe("job");
    expect(plan.detached).toBe(true);
    expect(plan.apiRun).toEqual({ runId });
    expect(plan.env["CREWHAUS_INPUT_ORIGIN"]).toBe("api");
    expect(() =>
      buildSpawnPlan({
        harnessDir: dir,
        target: "cli",
        processEnv: {},
        apiRun: { runId, inputFile },
      }),
    ).toThrow("crewhaus");
    expect(() =>
      buildSpawnPlan({
        harnessDir: dir,
        target: "channel",
        processEnv: {},
        apiRun: { runId, inputFile },
      }),
    ).toThrow("starts no run");
    const crew = tempHarness("crew");
    writeFileSync(join(crew, "dist", "daemon.ts"), "// bundle\n");
    const stdinFile = join(crew, "input.txt");
    const crewPlan = buildSpawnPlan({
      harnessDir: crew,
      target: "crew",
      processEnv: {},
      apiRun: { runId, stdinFile },
    });
    expect(crewPlan.stdinFile).toBe(stdinFile);
  });

  test("a graph resume: the bundle's own `--resume`, the run and the decision as arguments, no input", () => {
    const dir = tempHarness("graph");
    const runId = mintRunId();
    const grun = "grun_0123456789abcdef";
    const bundle = {
      bundleDir: join(dir, "dist"),
      entry: "agent.ts",
      entryPath: join(dir, "x.ts"),
    };
    const ckpt = "ckpt_0123456789abcdef";
    const planned = (
      graphResume: { grun: string; ckpt: string; decision: string },
      target = "graph",
    ) =>
      buildSpawnPlan({
        harnessDir: dir,
        target,
        processEnv: {},
        bundle: bundle as never,
        apiRun: { runId, graphResume },
      });
    const decision = "approve; $(id) `whoami`";
    const plan = planned({ grun, ckpt, decision });
    expect(plan.argv).toEqual([
      "bun",
      "--no-env-file",
      bundle.entryPath,
      "--resume",
      grun,
      decision,
    ]);
    expect(plan.stdinFile).toBeUndefined();
    expect(plan.env["CREWHAUS_RUN_ID"]).toBe(runId);
    // It carries no input of its own, so none is declared.
    expect(plan.env["CREWHAUS_INPUT_ORIGIN"]).toBeUndefined();
    // The build's engine is told the pause the person decided, and resumes there or nowhere.
    expect(plan.env[GRAPH_RESUME_CHECKPOINT_ENV]).toBe(ckpt);
    expect(GRAPH_RESUME_CHECKPOINT_ENV).toBe("CREWHAUS_GRAPH_RESUME_CHECKPOINT");
    expect(plan.apiRun).toEqual({ runId });
    expect(() => planned({ grun: "run_x", ckpt, decision: "approve" })).toThrow("graph run id");
    for (const bad of ["", "ckpt_x", "--decision", grun]) {
      expect(() => planned({ grun, ckpt: bad, decision: "approve" })).toThrow(
        "the pause it settles",
      );
    }
    expect(() => planned({ grun, ckpt, decision: "" })).toThrow("needs a decision");
    expect(() => planned({ grun, ckpt, decision: "--branch-from" })).toThrow("needs a decision");
    expect(() => planned({ grun, ckpt, decision: "approve" }, "workflow")).toThrow(
      "no graph pause",
    );
  });
});

describe("an API root whose asker is asked about again", () => {
  const AT = "2026-11-18T00:00:00.000Z";
  const root = (runId: string, mayStart: () => boolean) => ({
    id: runId,
    execution: `run_${"a".repeat(16)}`,
    at: AT,
    holder: { pid: process.pid, host: "test-host" },
    mayStart,
  });

  for (const [state, before] of [
    ["queued", ["queued"]],
    ["waiting-for-approval", ["queued", "running", "waiting-for-approval"]],
  ] as const) {
    test(`from ${state}: refused, the run stays as it is; allowed, it is held`, async () => {
      const dir = tempHarness("workflow");
      const runId = mintRunId();
      for (const each of before) plant(dir, { id: runId, state: each, trigger: { kind: "api" } });
      const rows = rowsAt(dir).length;
      expect(
        await openApiRoot(
          dir,
          root(runId, () => false),
        ),
      ).toEqual({
        ok: false,
        reason: API_START_NOT_ALLOWED,
      });
      expect(rowsAt(dir)).toHaveLength(rows);
      // No claim was taken either: the same start, once allowed, holds it.
      expect(
        await openApiRoot(
          dir,
          root(runId, () => true),
        ),
      ).toEqual({ ok: true });
      expect(rowsAt(dir).at(-1)?.["state"]).toBe("preparing");
    });
  }
});

describe("an API root for a work item", () => {
  const HOLDER = { pid: process.pid, host: "test-host" };
  const AT = "2026-11-18T00:00:00.000Z";

  test("the preparing row carries the queued row's work item, from queued and on resume", async () => {
    const dir = tempHarness("workflow");
    const workItem = mintId("wi");
    const runId = mintRunId();
    plant(dir, { id: runId, state: "queued", trigger: { kind: "api", workItem }, workItem });
    const execution = `run_${"a".repeat(16)}`;
    expect(await openApiRoot(dir, { id: runId, execution, at: AT, holder: HOLDER })).toEqual({
      ok: true,
    });
    const preparing = rowsAt(dir)
      .filter((row) => row["id"] === runId)
      .at(-1);
    expect(preparing).toEqual({
      id: runId,
      state: "preparing",
      at: AT,
      trigger: { kind: "api", workItem },
      execution,
      workItem,
    });
    // Parked, then resumed, through the rows the real writers produce: the runtime's root
    // `running` row (trigger and execution only), then the supervisor's park through
    // closeExecution. Neither carries a top-level workItem; the resume's preparing row
    // still names the item.
    plant(dir, { id: runId, state: "running", trigger: { kind: "api", workItem }, execution });
    expect(
      await closeExecution(dir, {
        execution,
        root: { id: runId, ending: { state: "waiting-for-approval" } },
        now: () => Date.parse(AT),
      }),
    ).toEqual({ ok: true });
    const parked = rowsAt(dir)
      .filter((row) => row["id"] === runId)
      .at(-1);
    expect(parked?.["state"]).toBe("waiting-for-approval");
    expect(parked && "workItem" in parked).toBe(false);
    const again = `run_${"b".repeat(16)}`;
    expect(await openApiRoot(dir, { id: runId, execution: again, at: AT, holder: HOLDER })).toEqual(
      { ok: true },
    );
    expect(
      rowsAt(dir)
        .filter((row) => row["id"] === runId)
        .at(-1),
    ).toMatchObject({
      state: "preparing",
      execution: again,
      workItem,
    });
  });

  test("a run for no item writes the same row as before: no key at all", async () => {
    const dir = tempHarness("workflow");
    const runId = mintRunId();
    plant(dir, { id: runId, state: "queued", trigger: { kind: "api" } });
    const execution = `run_${"c".repeat(16)}`;
    expect(await openApiRoot(dir, { id: runId, execution, at: AT, holder: HOLDER })).toEqual({
      ok: true,
    });
    const preparing = rowsAt(dir)
      .filter((row) => row["id"] === runId)
      .at(-1);
    expect(JSON.stringify(preparing)).toBe(
      JSON.stringify({
        id: runId,
        state: "preparing",
        at: AT,
        trigger: { kind: "api" },
        execution,
      }),
    );
  });
});
