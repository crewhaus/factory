/**
 * Runs through the control service: the adapter table, a run started on each kind of
 * shape, a cancel by the run's folded state (a parked job run that nothing holds is
 * cancelled with no daemon, and what it waited on is withdrawn), a queued cancel racing
 * the run's start, a resume, and the reconcilers. Every command goes through
 * `commands.submit` with the plan's effect, as the heads do. Nothing is spawned: the
 * job starter is a stub that records what it was asked to start.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type CapabilityDescriptor,
  type CommandReceipt,
  RUN_CONTROL_SHAPES,
  RUN_SENSITIVITY_FIELDS,
  SHAPE_RUN_CONTROLS,
  mintId,
  mintRunId,
} from "@crewhaus/control-contract";
import {
  RUN_MARK_REFS_MAX,
  append,
  controlPaths,
  foldStates,
  publishClaim,
  readClaim,
  runsLedger,
  segmentRel,
} from "@crewhaus/control-records";
import type { ControlClient } from "@crewhaus/gateway-protocol/control-client";
import type { ApiRunInput, StartResult } from "@crewhaus/harness-supervisor";
import {
  type PendingApproval,
  createPendingApprovalStore,
  foldReadOnly,
} from "@crewhaus/session-store";
import { expireQueuedRuns } from "./recovery";
import { inheritedMarksOf, planRerun } from "./rerun";
import { type RetryRequest, planRetry } from "./retry";
import {
  HOME_RUN_TENANT,
  RUN_ADAPTER_SHAPES,
  type RunHome,
  type RunPlan,
  reconcileRunCancel,
  reconcileRunCreate,
  runAdapterFor,
  runRefOf,
  versionAtLeast,
} from "./runs";
import {
  type AccessHome,
  HOST,
  NOW,
  type Rig,
  accessHome,
  addMember,
  fakeProbe,
  park,
  removeMember,
  removeTempDirs,
  rig,
  rowsOf,
  signIn,
  tempDir,
  treeBytes,
} from "./test-helpers";

afterEach(() => removeTempDirs());

const HRN = "hrn_0123456789abcdef";
const API = { kind: "api" } as const;

/** A job starter that records each start and answers `answer`. */
function starter(answer: StartResult = { ok: true, runId: "run_0000000000000001", pid: 77 }): {
  readonly home: RunHome;
  readonly starts: ApiRunInput[];
} {
  const starts: ApiRunInput[] = [];
  return {
    starts,
    home: {
      startRunJob: async (_dir, apiRun) => {
        starts.push(apiRun);
        return answer;
      },
      now: () => NOW,
    },
  };
}

/** Submit a planned run command as a head does: refused before acceptance, or its receipt. */
async function submit<T>(
  r: Rig,
  kind: "runs.create" | "runs.cancel" | "runs.resume" | "runs.retry",
  runId: string,
  plan: RunPlan<T>,
  who: {
    readonly actor?: string;
    readonly credentialRef?: string;
    readonly sessionRef?: string;
  } = {},
): Promise<{ receipt?: CommandReceipt; value?: T; refusal?: string }> {
  if (!plan.ok) return { refusal: `${plan.refusal.code} ${plan.refusal.reason}` };
  const answer = await r.service.commands.submit<T>(
    {
      kind,
      target: runRefOf(HRN, runId),
      ledger: { harness: r.harness },
      via: "cli",
      ...(who.actor !== undefined ? { actor: who.actor } : {}),
      ...(who.credentialRef !== undefined ? { credentialRef: who.credentialRef } : {}),
      ...(who.sessionRef !== undefined ? { sessionRef: who.sessionRef } : {}),
    },
    plan.effect,
  );
  if (!answer.ok) throw new Error(answer.refusal.message);
  return answer.replayed
    ? { receipt: answer.receipt }
    : { receipt: answer.receipt, ...(answer.value !== undefined ? { value: answer.value } : {}) };
}

const runRows = (harness: string, id: string) =>
  rowsOf(runsLedger(harness)).filter((row) => row["id"] === id);
const statesOf = (harness: string, id: string) => runRows(harness, id).map((row) => row["state"]);
const receiptsOf = (harness: string) =>
  rowsOf({ ...runsLedger(harness), records: { dir: ".crewhaus/run/control/commands" } } as never);

function plant(harness: string, row: Record<string, unknown>): void {
  const written = append(runsLedger(harness), {
    at: new Date(NOW).toISOString(),
    trigger: API,
    ...row,
  });
  if (!written.ok) throw new Error(written.reason);
}

function inputsOf(harness: string): string[] {
  const dir = join(harness, controlPaths(harness).inputsDir);
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** A compiled build in the harness, stamped by `compiledWith`. */
function stamp(harness: string, compiledWith: string, entry = "agent.ts"): void {
  mkdirSync(join(harness, "dist"), { recursive: true });
  writeFileSync(join(harness, "dist", entry), "// bundle\n");
  writeFileSync(
    join(harness, "dist", "package.json"),
    JSON.stringify({
      name: "crewhaus-compiled-bundle",
      crewhaus: { specHash: "x", compiledWith },
    }),
  );
}

const PARKED_SESSION = "sess_00000000000000aa";

/**
 * A job run the API started, parked on a decision as the runtime leaves one: the root's
 * rows, its top-level loop's own run (`parent` the root, `childOver` on its running row)
 * that parked, the root closed parked (`over` on that row), its input file, and the
 * pending request bound to the loop run.
 */
async function parkedRun(
  r: Rig,
  over: Record<string, unknown> = {},
  childOver: Record<string, unknown> = {},
) {
  const runId = mintRunId();
  const child = mintRunId();
  const execution = "run_00000000000000aa";
  plant(r.harness, { id: runId, state: "queued", by: "sys:reconcile", cmd: mintId("cmd") });
  plant(r.harness, { id: runId, state: "preparing", execution });
  plant(r.harness, { id: runId, state: "running", execution });
  plant(r.harness, {
    id: child,
    state: "running",
    parent: runId,
    session: PARKED_SESSION,
    resumeScope: `run:${runId}`,
    execution,
    ...childOver,
  });
  plant(r.harness, { id: child, state: "waiting-for-approval" });
  plant(r.harness, { id: runId, state: "waiting-for-approval", ...over });
  const dir = join(r.harness, controlPaths(r.harness).inputsDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${runId}.txt`), "Summarise the report.", { mode: 0o600 });
  // Parked on the real clock: a cancel and a resume read the store's 30-day window with it.
  const approval = await park(r.harness, "Bash", { command: "ls" }, {
    createdAt: new Date().toISOString(),
    runId: child,
    sessionId: PARKED_SESSION,
    binding: { runId: child, resumeScope: `run:${runId}` },
  } as Partial<PendingApproval>);
  return { runId, child, approval };
}

const sessionRoot = (r: Rig) => join(r.harness, ".crewhaus", "sessions");

/**
 * Move the rig harness's sessions folder into another harness and link it back, so the
 * folder lies outside the rig harness; the moved folder, or `undefined` where links
 * cannot be made.
 */
function linkSessionsOut(r: Rig): string | undefined {
  const other = tempDir("control-service-harness-b-");
  mkdirSync(join(other, ".crewhaus"), { recursive: true });
  const moved = join(other, ".crewhaus", "sessions");
  renameSync(sessionRoot(r), moved);
  try {
    symlinkSync(moved, sessionRoot(r), "dir");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") return undefined;
    throw err;
  }
  return moved;
}
const approvalOf = (r: Rig, id: string) =>
  foldReadOnly(sessionRoot(r)).records.find((record) => record.id === id);

describe("the adapter table", () => {
  test("cli, crew, workflow and graph are jobs, managed is managed, every other shape names its own intake", () => {
    expect(RUN_ADAPTER_SHAPES).toEqual({
      cli: "job",
      workflow: "job",
      channel: "daemon",
      graph: "job",
      managed: "managed",
      pipeline: "daemon",
      crew: "job",
      research: "daemon",
      batch: "daemon",
      voice: "daemon",
      browser: "daemon",
    });
    for (const shape of RUN_CONTROL_SHAPES)
      expect(runAdapterFor(shape).shape).toBe(RUN_ADAPTER_SHAPES[shape]);
    expect(runAdapterFor("eval").shape).toBe("daemon");
  });

  test("each shape that starts a run reads its input: the table, the run-control cell and the compiled entry agree", () => {
    const fixtures = join(import.meta.dir, "..", "..", "compiler", "src", "__fixtures__");
    /** The compiled entry each compiled job shape runs, and the stdin-less builds. */
    const ENTRY: Readonly<Record<string, string>> = {
      workflow: "pre-continuity/workflow.agent.ts.txt",
      graph: "model-wiring/graph-nodes.agent.ts.txt",
      crew: "pre-continuity/crew.daemon.ts.txt",
      pipeline: "model-wiring/pipeline-pool.agent.ts.txt",
      research: "pre-continuity/research.agent.ts.txt",
    };
    /** Whether the entry reads stdin and hands it on as the run's input. */
    const readsStdinIntoSeed = (text: string): boolean =>
      /for await \(const chunk of process\.stdin\)/.test(text) &&
      (/seedMessages: \[\{ role: "user", content: stdinInput/.test(text) ||
        /__graph\.run\(\{ input: stdin \}/.test(text) ||
        /no input on stdin/.test(text));
    let trueCells = 0;
    let stdinLess = 0;
    for (const shape of RUN_CONTROL_SHAPES) {
      const cell = (SHAPE_RUN_CONTROLS[shape] as Record<string, CapabilityDescriptor>)[
        "runs.create"
      ];
      const adapter = RUN_ADAPTER_SHAPES[shape];
      const entry = ENTRY[shape];
      const reads =
        entry === undefined
          ? undefined
          : readsStdinIntoSeed(readFileSync(join(fixtures, entry), "utf8"));
      if (cell?.supported === true) {
        trueCells += 1;
        expect(`${shape} ${adapter}`).not.toBe(`${shape} daemon`);
        if (shape !== "cli" && shape !== "managed")
          expect(`${shape} ${reads}`).toBe(`${shape} true`);
      } else {
        expect(`${shape} ${adapter}`).toBe(`${shape} daemon`);
      }
      if (reads === false) {
        stdinLess += 1;
        expect(`${shape} ${cell?.supported}`).toBe(`${shape} false`);
      }
    }
    expect(trueCells).toBe(5);
    expect(stdinLess).toBe(2);
  });
});

describe("starting a run", () => {
  test("a cli run: a 0600 record with the subject, a queued row naming who and the receipt, and one job start", async () => {
    const r = rig();
    const s = starter();
    const runId = mintRunId();
    const plan = await runAdapterFor("cli").createRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "cli",
      runId,
      input: "Summarise the report.",
      subject: "app:home:ada",
      admission: "reject",
      home: s.home,
    });
    const done = await submit(r, "runs.create", runId, plan);
    expect(done.receipt?.state).toBe("succeeded");
    expect(done.receipt?.effects).toEqual([
      { kind: "run", ref: `${HRN}/run/${runId}`, status: "done" },
    ]);
    const file = join(r.harness, controlPaths(r.harness).inputsDir, `${runId}.json`);
    // Windows reports 0666 for any writable file, so 0600 is a POSIX claim; owner
    // read+write is what remains assertable there.
    if (process.platform === "win32") expect(statSync(file).mode & 0o600).toBe(0o600);
    else expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      v: 1,
      run: runId,
      input: "Summarise the report.",
      subject: "app:home:ada",
    });
    const [queued] = runRows(r.harness, runId);
    expect(queued).toMatchObject({ state: "queued", trigger: API, cmd: done.receipt?.id });
    expect(queued?.["by"]).toBe(done.receipt?.actor);
    // The name as a word of its own, alone or inside the subject: the digits of the digest in
    // `by` can hold its letters, but never apart.
    expect("app:home:ada").toMatch(/\bada\b/);
    expect(JSON.stringify(runRows(r.harness, runId))).not.toMatch(/\bada\b/);
    expect(s.starts).toEqual([{ runId, inputFile: file }]);
    expect(
      reconcileRunCreate(done.receipt as CommandReceipt, {
        harnessDir: r.harness,
        probe: fakeProbe(),
        now: () => NOW,
      }),
    ).toBe("done");
  });

  test("a workflow run reads a text file on stdin; a subject is refused, as is a build older than 0.9.0", async () => {
    const r = rig();
    const s = starter();
    const make = (over: Record<string, unknown> = {}) =>
      runAdapterFor("workflow").createRun({
        harnessDir: r.harness,
        harness: HRN,
        target: "workflow",
        runId: mintRunId(),
        input: "Begin.",
        admission: "reject",
        home: s.home,
        ...over,
      });
    stamp(r.harness, "0.8.2");
    const old = await make();
    expect(old.ok ? "" : `${old.refusal.reason} ${old.refusal.verb}`).toBe(
      "bundle_too_old crewhaus compile",
    );
    stamp(r.harness, "0.9.0");
    const subject = await make({ subject: "app:home:ada" });
    expect(subject.ok ? "" : subject.refusal.reason).toBe("subject_unsupported_by_shape");
    const runId = mintRunId();
    const done = await submit(r, "runs.create", runId, await make({ runId }));
    expect(done.receipt?.state).toBe("succeeded");
    const file = join(r.harness, controlPaths(r.harness).inputsDir, `${runId}.txt`);
    expect(readFileSync(file, "utf8")).toBe("Begin.");
    expect(s.starts).toEqual([{ runId, stdinFile: file }]);
    expect(receiptsOf(r.harness)).toHaveLength(2);
  });

  test("a start the supervisor refuses withdraws the queued run and its input", async () => {
    const r = rig();
    const s = starter({
      ok: false,
      reason: "plan-failed",
      stage: "plan",
      error: new Error("no crewhaus"),
    });
    const runId = mintRunId();
    const plan = await runAdapterFor("cli").createRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "cli",
      runId,
      input: "x",
      admission: "reject",
      home: s.home,
    });
    const done = await submit(r, "runs.create", runId, plan);
    expect(done.receipt?.state).toBe("failed");
    expect(statesOf(r.harness, runId)).toEqual(["queued", "cancelled"]);
    expect(inputsOf(r.harness)).toEqual([]);
  });

  test("the operator record: disabled and paused refuse before acceptance; on a job shape queue acts as reject", async () => {
    const r = rig();
    const s = starter();
    const dir = join(r.harness, ".crewhaus", "run", "control");
    mkdirSync(dir, { recursive: true });
    const write = (body: Record<string, unknown>) =>
      writeFileSync(
        join(dir, "operator.json"),
        `${JSON.stringify({ v: 1, rev: 1, desired: "running", ...body })}\n`,
      );
    const refreshing = await import("@crewhaus/control-records");
    const ask = async (admission: "reject" | "queue") => {
      refreshing.refreshOperatorRecord(r.harness);
      const plan = await runAdapterFor("cli").createRun({
        harnessDir: r.harness,
        harness: HRN,
        target: "cli",
        runId: mintRunId(),
        input: "x",
        admission,
        home: s.home,
      });
      return plan.ok ? "accepted" : `${plan.refusal.code}: ${plan.refusal.message}`;
    };
    write({ deployment: { disabled: true } });
    expect(await ask("reject")).toStartWith("disabled");
    write({ intake: { paused: true } });
    expect(await ask("reject")).toStartWith("paused");
    expect(await ask("queue")).toContain("keeps no queue for one-shot jobs");
    expect(s.starts).toEqual([]);
    expect(receiptsOf(r.harness)).toEqual([]);
  });

  test("a used-up budget period refuses with budget_exceeded and its own words, never the pause's", async () => {
    const r = rig();
    const s = starter();
    const dir = join(r.harness, ".crewhaus", "run", "control");
    mkdirSync(dir, { recursive: true });
    const renewsAt = new Date(Date.now() + 3_600_000).toISOString();
    writeFileSync(
      join(dir, "budget-state.json"),
      `${JSON.stringify({ v: 1, periodId: "month-2026-11-01", exhaustedAt: new Date().toISOString(), renewsAt })}\n`,
    );
    const plan = await runAdapterFor("cli").createRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "cli",
      runId: mintRunId(),
      input: "x",
      admission: "reject",
      home: s.home,
    });
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.refusal.code).toBe("budget_exceeded");
    expect(plan.refusal.message).toContain("used its budget for this period");
    expect(plan.refusal.message).not.toContain("paused");
    expect(plan.refusal.verb).toBe("crewhaus budget extend");
    expect(plan.refusal.retryAfterMs).toBeGreaterThan(0);
    expect(s.starts).toEqual([]);
  });

  test("a managed run with no daemon: reject is unavailable and writes nothing; queue records it under the tenant home with the receipt", async () => {
    const r = rig();
    const offline = {
      status: async () => ({
        ok: false,
        code: "unreachable",
        status: 0,
        reason: "down",
        retryable: false,
        expected: false,
      }),
    } as unknown as ControlClient;
    const home: RunHome = {
      controlClient: offline,
      controlTarget: (harnessDir) => ({ harnessDir }),
      now: () => NOW,
    };
    stamp(r.harness, "0.9.0", "daemon.ts");
    const ask = (admission: "reject" | "queue", runId = mintRunId()) =>
      runAdapterFor("managed").createRun({
        harnessDir: r.harness,
        harness: HRN,
        target: "managed",
        runId,
        input: "Summarise.",
        admission,
        home,
      });
    const rejected = await ask("reject");
    expect(rejected.ok ? "" : `${rejected.refusal.code} ${rejected.refusal.reason}`).toBe(
      "unavailable executor_offline",
    );
    expect(inputsOf(r.harness)).toEqual([]);
    const runId = mintRunId();
    const done = await submit(r, "runs.create", runId, await ask("queue", runId));
    expect(done.receipt?.state).toBe("succeeded");
    expect(runRows(r.harness, runId)).toEqual([
      expect.objectContaining({ state: "queued", tenant: HOME_RUN_TENANT, cmd: done.receipt?.id }),
    ]);
    // A receipt that names no credential and no session queues a row that names none.
    expect("byCredential" in (runRows(r.harness, runId)[0] ?? {})).toBe(false);
    expect("bySession" in (runRows(r.harness, runId)[0] ?? {})).toBe(false);
    expect(inputsOf(r.harness)).toEqual([`${runId}.json`]);
    expect(
      reconcileRunCreate(done.receipt as CommandReceipt, {
        harnessDir: r.harness,
        probe: fakeProbe(),
        now: () => NOW,
      }),
    ).toBe("done");
  });

  test("a run queued with a credential, from a sign-in session, names both on its queued row, managed and job alike", async () => {
    const r = rig({ authorizeActor: () => true });
    const actor = mintId("prn");
    const credentialRef = mintId("crd");
    const sessionRef = mintId("crd");
    const offline = {
      status: async () => ({ ok: false, code: "unreachable", status: 0, reason: "down" }),
    } as unknown as ControlClient;
    stamp(r.harness, "0.9.0", "daemon.ts");
    const managedId = mintRunId();
    const managed = await runAdapterFor("managed").createRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "managed",
      runId: managedId,
      input: "Summarise.",
      admission: "queue",
      home: { controlClient: offline, controlTarget: (harnessDir) => ({ harnessDir }) },
    });
    const who = { actor, credentialRef, sessionRef };
    const queued = await submit(r, "runs.create", managedId, managed, who);
    expect(queued.receipt?.state).toBe("succeeded");
    expect(runRows(r.harness, managedId)).toEqual([
      expect.objectContaining({
        state: "queued",
        by: actor,
        byCredential: credentialRef,
        bySession: sessionRef,
      }),
    ]);
    const s = starter();
    const jobId = mintRunId();
    const job = await runAdapterFor("cli").createRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "cli",
      runId: jobId,
      input: "Summarise.",
      admission: "reject",
      home: s.home,
    });
    const started = await submit(r, "runs.create", jobId, job, who);
    expect(started.receipt?.state).toBe("succeeded");
    expect(runRows(r.harness, jobId)[0]).toMatchObject({
      state: "queued",
      by: actor,
      byCredential: credentialRef,
      bySession: sessionRef,
    });
  });

  describe("starting a recorded run again", () => {
    const offline = {
      status: async () => ({ ok: false, code: "unreachable", status: 0, reason: "down" }),
    } as unknown as ControlClient;
    const home: RunHome = {
      controlClient: offline,
      controlTarget: (harnessDir) => ({ harnessDir }),
      now: () => NOW,
    };
    /** A managed run that ended `state`, with its request kept or not. */
    function endedRun(r: Rig, state: string, kept = true): string {
      const id = mintRunId();
      plant(r.harness, { id, state: "queued", tenant: HOME_RUN_TENANT, by: "sys:test" });
      plant(r.harness, { id, state: "running", tenant: HOME_RUN_TENANT });
      plant(r.harness, { id, state, tenant: HOME_RUN_TENANT });
      if (kept) {
        const dir = join(r.harness, controlPaths(r.harness).inputsDir);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, `${id}.json`),
          `${JSON.stringify({ v: 1, run: id, input: "Summarise." })}\n`,
        );
      }
      return id;
    }
    const retryOf = (r: Rig, runId: string, more: Partial<RetryRequest> = {}) =>
      planRetry({
        harnessDir: r.harness,
        harness: HRN,
        target: "managed",
        runId,
        newRunId: mintRunId(),
        envVars: {},
        now: NOW,
        home,
        ...more,
      });

    test("runs.create with from queues the new run through queueManagedRun with attemptOf, and so does runs.retry", async () => {
      const r = rig();
      stamp(r.harness, "0.9.0", "daemon.ts");
      const old = endedRun(r, "interrupted");
      const again = mintRunId();
      const rerun = planRerun(r.harness, old, {
        mode: "create-from",
        harness: HRN,
        envVars: {},
        now: NOW,
      });
      expect(rerun.ok).toBe(true);
      const created = await submit(
        r,
        "runs.create",
        again,
        await runAdapterFor("managed").createRun({
          harnessDir: r.harness,
          harness: HRN,
          target: "managed",
          runId: again,
          input: rerun.ok ? rerun.input : "",
          admission: "queue",
          attemptOf: old,
          home,
        }),
      );
      expect(created.receipt?.state).toBe("succeeded");
      expect(runRows(r.harness, again)).toEqual([
        expect.objectContaining({
          state: "queued",
          attemptOf: old,
          trigger: { kind: "api", via: "cli" },
        }),
      ]);
      // A retry: one new queued row carrying attemptOf, its input copied, a receipt of its own.
      const second = endedRun(r, "failed");
      const plan = await retryOf(r, second);
      const retried = await submit(r, "runs.retry", second, plan);
      expect(retried.receipt?.state).toBe("succeeded");
      expect(retried.receipt?.kind).toBe("runs.retry");
      const newRun = (retried.value as { run?: { id?: string } } | undefined)?.run?.id as string;
      expect(runRows(r.harness, newRun)).toEqual([
        expect.objectContaining({ state: "queued", attemptOf: second }),
      ]);
      expect(inputsOf(r.harness)).toContain(`${newRun}.json`);
    });

    /** The marks on the queued row of the run each verb starts from `source`. */
    async function carriedBy(r: Rig, source: string, verb: "create-from" | "retry") {
      const runId = mintRunId();
      let plan: RunPlan<unknown>;
      if (verb === "retry") plan = await retryOf(r, source, { newRunId: runId });
      else {
        const rerun = planRerun(r.harness, source, {
          mode: "create-from",
          harness: HRN,
          envVars: {},
          now: NOW,
        });
        if (!rerun.ok) throw new Error(rerun.refusal.message);
        plan = await runAdapterFor("managed").createRun({
          harnessDir: r.harness,
          harness: HRN,
          target: "managed",
          runId,
          input: rerun.input,
          admission: "queue",
          attemptOf: source,
          ...(rerun.marks !== undefined ? { marks: rerun.marks } : {}),
          home,
        });
      }
      const kind = verb === "retry" ? "runs.retry" : "runs.create";
      const done = await submit(r, kind, verb === "retry" ? source : runId, plan);
      const [queued] = runRows(r.harness, runId);
      const marks = Object.fromEntries(
        Object.keys(RUN_SENSITIVITY_FIELDS)
          .filter((field) => queued?.[field] !== undefined)
          .map((field) => [field, queued?.[field]]),
      );
      return { done: done.refusal ?? done.receipt?.state, marks };
    }

    test("by either verb, the new run's queued row carries the source's refs, and the source's own for what they do not say", async () => {
      const person = `home/person/${mintId("psn")}`;
      const evidence = `${HRN}/run/${mintRunId()}`;
      for (const verb of ["create-from", "retry"] as const) {
        for (const [row, want] of [
          [{ peopleProjection: [person] }, () => ({ peopleProjection: [person] })],
          [{ peopleProjection: [person, "not a ref", 7] }, () => ({ peopleProjection: [person] })],
          [{ peopleProjection: [] }, (own: string) => ({ peopleProjection: [own] })],
          [{ peopleProjection: "x" }, (own: string) => ({ peopleProjection: [own] })],
          [{ peopleProjection: ["not a ref"] }, (own: string) => ({ peopleProjection: [own] })],
          [{ restrictedEvidence: [evidence] }, () => ({ restrictedEvidence: [evidence] })],
          [{ restrictedEvidence: [] }, (own: string) => ({ restrictedEvidence: [own] })],
          [
            { peopleProjection: [person], restrictedEvidence: "x" },
            (own: string) => ({ peopleProjection: [person], restrictedEvidence: [own] }),
          ],
          [{}, () => ({})],
        ] as const) {
          const r = rig();
          stamp(r.harness, "0.9.0", "daemon.ts");
          const source = endedRun(r, "interrupted");
          if (Object.keys(row).length > 0) {
            plant(r.harness, { id: source, mark: "sensitivity", ...row });
          }
          // Another run's mark makes every link count.
          const other = endedRun(r, "failed");
          plant(r.harness, { id: other, mark: "sensitivity", peopleProjection: [person] });
          const { done, marks } = await carriedBy(r, source, verb);
          expect([verb, row, done, marks]).toEqual([
            verb,
            row,
            "succeeded",
            want(runRefOf(HRN, source)),
          ]);
        }
      }
    }, 20_000); // eighteen starts, each under its own ledger lock

    test("a source that takes its class from another run is carried by its own ref", async () => {
      const person = `home/person/${mintId("psn")}`;
      for (const verb of ["create-from", "retry"] as const) {
        const r = rig();
        stamp(r.harness, "0.9.0", "daemon.ts");
        const root = endedRun(r, "failed");
        const loop = mintRunId();
        plant(r.harness, { id: loop, state: "failed", parent: root });
        plant(r.harness, { id: loop, mark: "sensitivity", peopleProjection: [person] });
        const { marks } = await carriedBy(r, root, verb);
        expect([verb, marks]).toEqual([verb, { peopleProjection: [runRefOf(HRN, root)] }]);
      }
    });

    test("a marked source is carried by its own ref too when a line among those its rows are read from is unreadable", () => {
      const r = rig();
      const person = `home/person/${mintId("psn")}`;
      plant(r.harness, { id: mintRunId({ now: NOW - 5000 }), state: "failed" });
      const ledger = join(r.harness, controlPaths(r.harness).runsDir, "000001.jsonl");
      writeFileSync(ledger, `${readFileSync(ledger, "utf8")}{"id":"run_\n`);
      plant(r.harness, { id: mintRunId({ now: NOW - 5000 }), state: "failed" });
      // Minted after the row that follows the line: it is vouched for.
      const source = mintRunId({ now: NOW + 1 });
      plant(r.harness, { id: source, state: "failed", peopleProjection: [person] });
      const inputs = join(r.harness, controlPaths(r.harness).inputsDir);
      mkdirSync(inputs, { recursive: true });
      writeFileSync(join(inputs, `${source}.txt`), "Summarise.");
      const plan = planRerun(r.harness, source, {
        mode: "create-from",
        harness: HRN,
        envVars: {},
        now: NOW,
      });
      if (!plan.ok) throw new Error(plan.refusal.message);
      expect(plan.whole).toBe(false);
      expect(plan.marks).toEqual({ peopleProjection: [person, runRefOf(HRN, source)].sort() });
    });

    test("a row holds at most its limit of refs: the source's own stands for the rest", () => {
      const source = mintRunId();
      const refs = Array.from(
        { length: RUN_MARK_REFS_MAX + 5 },
        () => `home/person/${mintId("psn")}`,
      );
      const rows = [
        { id: source, peopleProjection: refs.slice(0, RUN_MARK_REFS_MAX) },
        { id: source, peopleProjection: refs.slice(RUN_MARK_REFS_MAX) },
      ];
      const marked = { classOf: () => "people" as const, peopleOf: () => [source] };
      const carried = inheritedMarksOf({ harness: HRN, runId: source, rows, whole: true }, marked);
      expect(carried?.peopleProjection).toHaveLength(RUN_MARK_REFS_MAX);
      expect(carried?.peopleProjection).toContain(runRefOf(HRN, source));
      // A source no model vouches for is carried as a person's, by its own ref.
      const unread = { classOf: () => undefined, peopleOf: () => undefined };
      expect(
        inheritedMarksOf(
          { harness: HRN, runId: source, rows: [{ id: source, state: "failed" }], whole: true },
          unread,
        ),
      ).toEqual({ peopleProjection: [runRefOf(HRN, source)] });
    });

    test("each shape that starts a run retries one through its adapter", async () => {
      let retried = 0;
      for (const shape of RUN_CONTROL_SHAPES) {
        const cell = (SHAPE_RUN_CONTROLS[shape] as Record<string, CapabilityDescriptor>)[
          "runs.retry"
        ];
        if (cell?.supported !== true) continue;
        const r = rig();
        const s = starter();
        stamp(
          r.harness,
          "0.9.0",
          shape === "managed" || shape === "crew" ? "daemon.ts" : "agent.ts",
        );
        const old = endedRun(r, "interrupted");
        const plan = await planRetry({
          harnessDir: r.harness,
          harness: HRN,
          target: shape,
          runId: old,
          newRunId: mintRunId(),
          envVars: {},
          now: NOW,
          home: shape === "managed" ? home : { ...s.home, now: () => NOW },
        });
        const done = await submit(r, "runs.retry", old, plan);
        expect([shape, done.refusal ?? done.receipt?.state]).toEqual([shape, "succeeded"]);
        const attempts = rowsOf(runsLedger(r.harness)).filter((row) => row["attemptOf"] === old);
        expect([shape, attempts.length]).toEqual([shape, 1]);
        retried += 1;
      }
      expect(retried).toBe(5);
    });

    test("a retry Home starts on its own is triggered as a retry, and carries no onInterrupt", async () => {
      const r = rig();
      stamp(r.harness, "0.9.0", "daemon.ts");
      const old = endedRun(r, "interrupted");
      const retried = await submit(
        r,
        "runs.retry",
        old,
        await retryOf(r, old, { automatic: true }),
      );
      const newRun = (retried.value as { run?: { id?: string } } | undefined)?.run?.id as string;
      const [queued] = runRows(r.harness, newRun);
      expect(queued?.["trigger"]).toEqual({ kind: "retry", via: "cli" });
      expect(queued?.["attemptOf"]).toBe(old);
      expect("onInterrupt" in (queued ?? {})).toBe(false);
    });

    test("two retries of one run at once start one run; the other names the attempt", async () => {
      const r = rig();
      stamp(r.harness, "0.9.0", "daemon.ts");
      const old = endedRun(r, "interrupted");
      const [a, b] = await Promise.all([retryOf(r, old), retryOf(r, old)]);
      const answers = await Promise.all([
        submit(r, "runs.retry", old, a),
        submit(r, "runs.retry", old, b),
      ]);
      const started = answers.filter((answer) => answer.receipt?.state === "succeeded");
      const refused = answers.filter((answer) => answer.receipt?.state === "rejected");
      expect(started).toHaveLength(1);
      expect(refused).toHaveLength(1);
      const winner = (started[0]?.value as { run?: { id?: string } }).run?.id;
      expect((refused[0]?.value as { attempt?: string }).attempt).toBe(winner);
      expect(refused[0]?.receipt?.outcome?.code).toBe("conflict");
      const attempts = rowsOf(runsLedger(r.harness)).filter((row) => row["attemptOf"] === old);
      expect(attempts).toHaveLength(1);
    });

    test("only an interrupted or failed run is retried, a kept request is needed, and the state seen must hold", async () => {
      const r = rig();
      stamp(r.harness, "0.9.0", "daemon.ts");
      const done = endedRun(r, "succeeded");
      const ok = await retryOf(r, done);
      expect(ok.ok ? undefined : ok.refusal).toMatchObject({
        code: "conflict",
        current: "succeeded",
        verb: `crewhaus runs create ${HRN} --from ${done}`,
      });
      const lost = endedRun(r, "interrupted", false);
      const gone = await retryOf(r, lost);
      expect(gone.ok ? undefined : gone.refusal).toMatchObject({
        code: "conflict",
        message: "This run's request was not kept: start new work.",
        verb: `crewhaus runs create ${HRN} --input-file <path>`,
      });
      const seen = endedRun(r, "failed");
      const moved = await retryOf(r, seen, { expect: "interrupted" });
      expect(moved.ok ? undefined : moved.refusal).toMatchObject({
        code: "precondition_failed",
        current: "failed",
      });
      const unknown = await retryOf(r, mintRunId());
      expect(unknown.ok ? undefined : unknown.refusal.code).toBe("not_found");
      // Nothing was claimed or queued by a refusal.
      expect(rowsOf(runsLedger(r.harness)).some((row) => row["attemptOf"] !== undefined)).toBe(
        false,
      );
    });
  });

  test("a head with no room for another API run refuses a create and a resume as busy before anything is written", async () => {
    const r = rig();
    const s = starter();
    const home: RunHome = {
      ...s.home,
      apiRunCapacity: () => ({ ok: false, scope: "harness", retryAfterMs: 5000 }),
    };
    const created = await runAdapterFor("cli").createRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "cli",
      runId: mintRunId(),
      input: "x",
      admission: "reject",
      home,
    });
    expect(created.ok ? undefined : created.refusal).toMatchObject({
      code: "unavailable",
      reason: "busy",
      retryAfterMs: 5000,
    });
    expect(inputsOf(r.harness)).toEqual([]);
    expect(rowsOf(runsLedger(r.harness))).toEqual([]);
    const { runId, approval } = await parkedRun(r);
    // Decided, and built: only the cap stands in the way.
    const store = createPendingApprovalStore({ rootDir: sessionRoot(r) });
    expect(await store.resolve(approval.id, "grant", "sam")).not.toBeNull();
    stamp(r.harness, "0.9.0");
    const before = inputsOf(r.harness);
    const resumed = await runAdapterFor("workflow").resumeRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "workflow",
      runId,
      home,
    });
    expect(resumed.ok ? undefined : resumed.refusal).toMatchObject({
      code: "unavailable",
      reason: "busy",
      retryAfterMs: 5000,
    });
    expect(inputsOf(r.harness)).toEqual(before);
    expect(statesOf(r.harness, runId).at(-1)).toBe("waiting-for-approval");
    expect(receiptsOf(r.harness)).toEqual([]);
    expect(s.starts).toEqual([]);
    // With room, the same create is planned.
    const roomy = await runAdapterFor("cli").createRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "cli",
      runId: mintRunId(),
      input: "x",
      admission: "reject",
      home: { ...s.home, apiRunCapacity: () => ({ ok: true }) },
    });
    expect(roomy.ok).toBe(true);
  });

  test("a managed build older than 0.9.0, or none, is refused before acceptance even when asked to queue: no row, no input, no receipt", async () => {
    const r = rig();
    const offline = {
      status: async () => ({ ok: false, code: "unreachable", status: 0, reason: "down" }),
    } as unknown as ControlClient;
    const ask = () =>
      runAdapterFor("managed").createRun({
        harnessDir: r.harness,
        harness: HRN,
        target: "managed",
        runId: mintRunId(),
        input: "Summarise.",
        admission: "queue",
        home: { controlClient: offline, controlTarget: (harnessDir) => ({ harnessDir }) },
      });
    const none = await ask();
    expect(none.ok ? "" : `${none.refusal.code} ${none.refusal.verb}`).toBe(
      "unsupported crewhaus compile",
    );
    stamp(r.harness, "0.8.2", "daemon.ts");
    const old = await ask();
    expect(old.ok ? "" : `${old.refusal.code} ${old.refusal.reason} ${old.refusal.verb}`).toBe(
      "unsupported bundle_too_old crewhaus compile",
    );
    expect(existsSync(join(r.harness, ".crewhaus", "run", "control", "runs"))).toBe(false);
    expect(inputsOf(r.harness)).toEqual([]);
    expect(receiptsOf(r.harness)).toEqual([]);
  });

  test("a shape that takes its work through its own intake is refused with its own words", async () => {
    for (const target of ["channel", "pipeline", "batch", "voice", "research", "browser"]) {
      const plan = await runAdapterFor(target).createRun({
        harnessDir: "/nowhere",
        harness: HRN,
        target,
        runId: mintRunId(),
        input: "x",
        admission: "reject",
        home: {},
      });
      expect(plan.ok ? "" : `${plan.refusal.code} ${plan.refusal.reason}`).toBe(
        "unsupported unsupported_by_shape",
      );
    }
  });

  test("versions compare by number", () => {
    expect(versionAtLeast("0.9.0", "0.9.0")).toBe(true);
    expect(versionAtLeast("0.10.0", "0.9.0")).toBe(true);
    expect(versionAtLeast("0.8.2", "0.9.0")).toBe(false);
    expect(versionAtLeast("garbage", "0.9.0")).toBe(false);
  });
});

/** A managed daemon that answers, and counts how often it was woken. */
function daemon(onWake: () => void = () => undefined) {
  const wakes = { count: 0 };
  const client = {
    status: async () => ({ ok: true, body: { capabilities: ["runs.create"] } }),
    claimRuns: async () => {
      wakes.count += 1;
      onWake();
      return { ok: true };
    },
  } as unknown as ControlClient;
  const home: RunHome = {
    controlClient: client,
    controlTarget: (harnessDir) => ({ harnessDir }),
    now: () => NOW,
  };
  return { home, wakes };
}

describe("whoever asked for a run is asked about again where it starts", () => {
  const ANA = mintId("prn");
  const admissionOf = (harness: string, runId: string) =>
    readClaim(runsLedger(harness), `admit/${runId}`);

  const create = (harness: string, target: string, runId: string, home: RunHome) =>
    runAdapterFor(target).createRun({
      harnessDir: harness,
      harness: HRN,
      target,
      runId,
      input: "Summarise.",
      admission: "queue",
      home,
    });

  /** Settle a removal, as the revoking command does, or as Home's catch-up does. */
  const settles: Readonly<
    Record<string, (h: AccessHome, changes: Awaited<ReturnType<typeof removeMember>>) => unknown>
  > = {
    "its sweep": (h, changes) =>
      h.r.service.revocations.sweep({ changes }, { actor: "sys:reconcile" }),
    "the catch-up": async (h) => {
      const caught = await h.r.service.revocations.catchUp();
      expect(caught.swept).toBe(true);
      expect(await h.r.service.revocations.catchUp()).toEqual({ swept: false });
    },
  };

  for (const target of ["cli", "managed"]) {
    for (const [name, settle] of Object.entries(settles)) {
      test(`${target}: a create planned before its member was removed and submitted after ${name} starts nothing`, async () => {
        const h = await accessHome({ target });
        const { harness } = h.r;
        stamp(harness, "0.9.0", "daemon.ts");
        const ana = await addMember(h, "Ana");
        const s = starter();
        const d = daemon();
        const runId = mintRunId();
        const plan = await create(harness, target, runId, { ...d.home, ...s.home });
        await settle(h, await removeMember(h, ana.principal));

        const done = await submit(h.r, "runs.create", runId, plan, { actor: ana.principal });
        expect([done.receipt?.state, done.receipt?.outcome?.code]).toEqual([
          "rejected",
          "forbidden",
        ]);
        expect(done.receipt?.effects).toEqual([]);
        expect(done.value).toMatchObject({ problem: expect.stringContaining("may not start") });
        expect((done.value as { run?: unknown }).run).toBeUndefined();
        expect(s.starts).toEqual([]);
        expect(d.wakes.count).toBe(0);
        expect(statesOf(harness, runId)).toEqual(["queued", "cancelled"]);
        expect(runRows(harness, runId)[1]).toMatchObject({
          reason: "authority-revoked",
          by: "sys:reconcile",
          cmd: done.receipt?.id,
        });
        expect(inputsOf(harness)).toEqual([]);
        expect(admissionOf(harness, runId).ok).toBe(false);
      });
    }

    test(`${target}: a check that cannot be decided starts no run whose command names a credential or a session, and starts one that names neither`, async () => {
      for (const [who, starts] of [
        [{ actor: ANA, credentialRef: mintId("crd") }, false],
        [{ actor: ANA, sessionRef: mintId("crd") }, false],
        [{ actor: ANA }, true],
      ] as const) {
        const r = rig({ authorizeActor: () => undefined });
        stamp(r.harness, "0.9.0", "daemon.ts");
        const s = starter();
        const d = daemon();
        const runId = mintRunId();
        const plan = await create(r.harness, target, runId, { ...d.home, ...s.home });
        const done = await submit(r, "runs.create", runId, plan, who);
        expect(done.receipt?.state).toBe(starts ? "succeeded" : "rejected");
        expect(statesOf(r.harness, runId)).toEqual(starts ? ["queued"] : ["queued", "cancelled"]);
        expect(s.starts).toHaveLength(starts && target === "cli" ? 1 : 0);
        expect(d.wakes.count).toBe(starts && target === "managed" ? 1 : 0);
        expect(admissionOf(r.harness, runId).ok).toBe(starts && target === "managed");
      }
    });
  }

  for (const target of ["cli", "managed"]) {
    test(`${target}: while the list of harnesses cannot be read, a role on a group starts nothing, and one on the harness does`, async () => {
      let listed = true;
      const h = await accessHome({ target, groups: ["team"], listed: () => listed });
      const { harness } = h.r;
      stamp(harness, "0.9.0", "daemon.ts");
      const ana = await addMember(h, "Ana", "operator", "group:team");
      const bob = await addMember(h, "Bob");
      const s = starter();
      const d = daemon();
      const start = async (who: { readonly actor: string; readonly sessionRef?: string }) => {
        const runId = mintRunId();
        const plan = await create(harness, target, runId, { ...d.home, ...s.home });
        const done = await submit(h.r, "runs.create", runId, plan, who);
        return [
          done.receipt?.state,
          statesOf(harness, runId).at(-1),
          admissionOf(harness, runId).ok,
        ];
      };
      const [refused, starts] = [
        ["rejected", "cancelled", false],
        ["succeeded", "queued", target === "managed"],
      ];
      const session = { sessionRef: signIn(h, ana.principal).session };
      const asAna = [{ actor: ana.principal }, { actor: ana.principal, ...session }];
      for (const who of asAna) expect(await start(who)).toEqual(starts);
      const before = [s.starts.length, d.wakes.count];
      listed = false;
      for (const who of asAna) expect(await start(who)).toEqual(refused);
      expect([s.starts.length, d.wakes.count]).toEqual(before);
      expect(await start({ actor: bob.principal })).toEqual(starts);
      expect(await start({ actor: h.owner })).toEqual(starts);
    });
  }

  test("a list of harnesses that cannot be read by a job's turn is a no there for a role on a group", async () => {
    let listed = true;
    const h = await accessHome({ groups: ["team"], listed: () => listed });
    stamp(h.r.harness, "0.9.0", "daemon.ts");
    const ana = await addMember(h, "Ana", "operator", "group:team");
    const seen: boolean[] = [];
    const runId = mintRunId();
    const plan = await create(h.r.harness, "cli", runId, {
      ...starter().home,
      startRunJob: async (_dir, _apiRun, mayStart) => {
        seen.push(mayStart());
        listed = false;
        seen.push(mayStart());
        return { ok: false, reason: "plan-failed", stage: "spawn", error: new Error("no") };
      },
    });
    const done = await submit(h.r, "runs.create", runId, plan, { actor: ana.principal });
    expect(seen).toEqual([true, false]);
    expect([done.receipt?.state, done.receipt?.outcome?.code]).toEqual(["rejected", "forbidden"]);
    expect(statesOf(h.r.harness, runId)).toEqual(["queued", "cancelled"]);
  });

  test("the start is handed the check, and one refused when its turn comes is a refusal, not a failure", async () => {
    for (const loses of [true, false]) {
      let may = true;
      const asked: unknown[][] = [];
      const r = rig({
        authorizeActor: (...args) => {
          asked.push(args);
          return may;
        },
      });
      const seen: boolean[] = [];
      const runId = mintRunId();
      const plan = await create(r.harness, "cli", runId, {
        startRunJob: async (_dir, _apiRun, mayStart) => {
          seen.push(mayStart());
          may = !loses;
          seen.push(mayStart());
          return { ok: false, reason: "plan-failed", stage: "spawn", error: new Error("no") };
        },
        now: () => NOW,
      });
      const who = { actor: ANA, credentialRef: mintId("crd"), sessionRef: mintId("crd") };
      const done = await submit(r, "runs.create", runId, plan, who);
      expect(seen).toEqual([true, !loses]);
      expect([done.receipt?.state, done.receipt?.outcome?.code]).toEqual(
        loses ? ["rejected", "forbidden"] : ["failed", "unavailable"],
      );
      expect(runRows(r.harness, runId)[1]).toMatchObject({
        state: "cancelled",
        reason: loses ? "authority-revoked" : "not-started",
      });
      // Each time: exactly who asked, for h.run.submit there, through what they came through.
      expect(asked.length).toBeGreaterThan(2);
      for (const args of asked) {
        expect(args).toEqual([
          ANA,
          "h.run.submit",
          runRefOf(HRN, runId),
          who.credentialRef,
          who.sessionRef,
        ]);
      }
    }
  });

  test("a refused run somebody already holds is stopped; one that cannot be is said on the receipt", async () => {
    for (const stops of [true, false]) {
      const runId = mintRunId();
      let harness = "";
      const r = rig({
        authorizeActor: () => {
          // Another process took the run as soon as its row was written.
          if (publishClaim(runsLedger(harness), `run/${runId}`, { pid: 1, host: "x" }).ok) {
            plant(harness, { id: runId, state: "running" });
          }
          return false;
        },
      });
      harness = r.harness;
      const stopped: string[] = [];
      const s = starter();
      const plan = await create(harness, "cli", runId, {
        ...s.home,
        stopRunJob: async (_dir, id) => {
          stopped.push(id);
          return stops;
        },
      });
      const done = await submit(r, "runs.create", runId, plan, { actor: ANA });
      expect(stopped).toEqual([runId]);
      expect(s.starts).toEqual([]);
      expect([done.receipt?.state, done.receipt?.outcome?.code]).toEqual(["rejected", "forbidden"]);
      expect(done.receipt?.effects).toEqual(
        stops
          ? []
          : [{ kind: "run", ref: runRefOf(HRN, runId), status: "failed", note: "not-stopped" }],
      );
    }
  });

  test("a refused run whose claim cannot be taken is said on the receipt: not started, and still queued", async () => {
    const r = rig({ authorizeActor: () => false });
    // A file where the run claims' folder goes.
    const claims = join(r.harness, ".crewhaus", "run", "control", "claims");
    mkdirSync(claims, { recursive: true });
    writeFileSync(join(claims, "run"), "not a folder\n");
    const s = starter();
    const runId = mintRunId();
    const plan = await create(r.harness, "cli", runId, s.home);
    const done = await submit(r, "runs.create", runId, plan, { actor: ANA });
    expect([done.receipt?.state, done.receipt?.outcome?.code]).toEqual(["rejected", "forbidden"]);
    expect(done.receipt?.effects).toEqual([
      { kind: "run", ref: runRefOf(HRN, runId), status: "failed" },
    ]);
    expect(s.starts).toEqual([]);
    expect(statesOf(r.harness, runId)).toEqual(["queued"]);
  });

  test("a managed run waits no longer than the access it was queued with lasts by its own date", async () => {
    const HOUR = 3_600_000;
    for (const [asked, waits] of [
      [undefined, HOUR - 1],
      [24 * HOUR, HOUR - 1],
      [HOUR / 2, HOUR / 2],
    ] as const) {
      const h = await accessHome({ target: "managed" });
      const { harness } = h.r;
      stamp(harness, "0.9.0", "daemon.ts");
      const minted = await h.access.mintServiceToken(
        { principal: h.owner },
        { service: "portal", permissions: ["h.run.submit"], harnesses: [HRN], ttlMs: HOUR },
      );
      if (!minted.ok) throw new Error(minted.reason);
      const { principal, token } = minted.result;
      for (const who of [{ actor: principal, credentialRef: token.id }, { actor: principal }]) {
        const runId = mintRunId();
        const plan = await runAdapterFor("managed").createRun({
          harnessDir: harness,
          harness: HRN,
          target: "managed",
          runId,
          input: "Summarise.",
          admission: "queue",
          ...(asked !== undefined ? { queuedUntil: new Date(NOW + asked).toISOString() } : {}),
          home: daemon().home,
        });
        const done = await submit(h.r, "runs.create", runId, plan, who);
        expect(done.receipt?.state).toBe("succeeded");
        expect(admissionOf(harness, runId).ok).toBe(true);
        expect(runRows(harness, runId)[0]?.["queuedUntil"]).toBe(
          new Date(NOW + waits).toISOString(),
        );
        // Home ends it then too, with no daemon running.
        expect(await expireQueuedRuns(harness, NOW + waits)).toEqual([]);
        expect(await expireQueuedRuns(harness, NOW + waits + 1)).toEqual([runId]);
        expect(statesOf(harness, runId)).toEqual(["queued", "cancelled"]);
      }
      // A member's own access carries no date, so the limit asked for stands.
      const ana = await addMember(h, "Ana");
      const runId = mintRunId();
      const plan = await create(harness, "managed", runId, daemon().home);
      await submit(h.r, "runs.create", runId, plan, { actor: ana.principal });
      expect("queuedUntil" in (runRows(harness, runId)[0] ?? {})).toBe(false);
    }
  });

  test("a managed run is admitted before its daemon is woken; one that cannot be admitted wakes nobody and is withdrawn", async () => {
    const admitted: unknown[] = [];
    const r = rig({ authorizeActor: () => true });
    stamp(r.harness, "0.9.0", "daemon.ts");
    const runId = mintRunId();
    const d = daemon(() => {
      const read = admissionOf(r.harness, runId);
      admitted.push(read.ok && read.content.record);
    });
    const plan = await create(r.harness, "managed", runId, d.home);
    const done = await submit(r, "runs.create", runId, plan, { actor: ANA });
    expect(done.receipt?.state).toBe("succeeded");
    expect(admitted).toEqual([{ run: runId, cmd: done.receipt?.id }]);

    const full = rig({ authorizeActor: () => true });
    stamp(full.harness, "0.9.0", "daemon.ts");
    // A file where the admissions' folder goes.
    const claims = join(full.harness, ".crewhaus", "run", "control", "claims");
    mkdirSync(claims, { recursive: true });
    writeFileSync(join(claims, "admit"), "not a folder\n");
    const other = mintRunId();
    const later = daemon();
    const refused = await submit(
      full,
      "runs.create",
      other,
      await create(full.harness, "managed", other, later.home),
      { actor: ANA },
    );
    expect([refused.receipt?.state, refused.receipt?.outcome?.code]).toEqual([
      "failed",
      "unavailable",
    ]);
    expect(later.wakes.count).toBe(0);
    expect(runRows(full.harness, other).at(-1)).toMatchObject({
      state: "cancelled",
      reason: "not-started",
    });
    expect(inputsOf(full.harness)).toEqual([]);
  });

  test("a resume whoever asks may not start leaves the run parked, its request and its input kept", async () => {
    for (const refusedAt of ["before the start", "at its turn"]) {
      let may = refusedAt === "at its turn";
      const r = rig({ authorizeActor: () => may });
      const { runId, approval } = await parkedRun(r);
      stamp(r.harness, "0.9.0");
      const store = createPendingApprovalStore({ rootDir: sessionRoot(r) });
      expect(await store.resolve(approval.id, "grant", "sam")).not.toBeNull();
      const inputs = inputsOf(r.harness);
      const starts: ApiRunInput[] = [];
      const plan = await runAdapterFor("workflow").resumeRun({
        harnessDir: r.harness,
        harness: HRN,
        target: "workflow",
        runId,
        home: {
          startRunJob: async (_dir, apiRun, mayStart) => {
            starts.push(apiRun);
            may = false;
            expect(mayStart()).toBe(false);
            return { ok: false, reason: "plan-failed", stage: "spawn", error: new Error("no") };
          },
        },
      });
      const done = await submit(r, "runs.resume", runId, plan, { actor: ANA });
      expect([done.receipt?.state, done.receipt?.outcome?.code]).toEqual(["rejected", "forbidden"]);
      expect(starts).toHaveLength(refusedAt === "at its turn" ? 1 : 0);
      expect(statesOf(r.harness, runId).at(-1)).toBe("waiting-for-approval");
      expect(inputsOf(r.harness)).toEqual(inputs);
      expect(inputs).toHaveLength(1);
      expect(approvalOf(r, approval.id)?.consumedAt).toBeUndefined();
    }
  });

  test("a refused retry takes nothing: someone who may start it retries the run", async () => {
    let may = false;
    const r = rig({ authorizeActor: () => may });
    const old = mintRunId();
    for (const state of ["queued", "running", "interrupted"]) plant(r.harness, { id: old, state });
    const inputs = join(r.harness, controlPaths(r.harness).inputsDir);
    mkdirSync(inputs, { recursive: true });
    writeFileSync(
      join(inputs, `${old}.json`),
      `${JSON.stringify({ v: 1, run: old, input: "x" })}\n`,
    );
    const s = starter();
    const retry = async () =>
      submit(
        r,
        "runs.retry",
        old,
        await planRetry({
          harnessDir: r.harness,
          harness: HRN,
          target: "cli",
          runId: old,
          newRunId: mintRunId(),
          envVars: {},
          now: NOW,
          home: s.home,
        }),
        { actor: ANA },
      );
    const refused = await retry();
    expect([refused.receipt?.state, refused.receipt?.outcome?.code]).toEqual([
      "rejected",
      "forbidden",
    ]);
    expect(readClaim(runsLedger(r.harness), `retry/${old}`).ok).toBe(false);
    expect(s.starts).toEqual([]);
    may = true;
    expect((await retry()).receipt?.state).toBe("succeeded");
    expect(s.starts).toHaveLength(1);
  });
});

describe("cancelling a parked job run with no daemon", () => {
  test("with its sessions folder outside the harness, the run is cancelled, the folder is unchanged and the answer says it was not looked at", async () => {
    const r = rig();
    const { runId, approval } = await parkedRun(r);
    const moved = linkSessionsOut(r);
    if (moved === undefined) return;
    const before = [...treeBytes(moved)];
    const plan = await runAdapterFor("workflow").cancelRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "workflow",
      runId,
      home: {},
    });
    const done = await submit(r, "runs.cancel", runId, plan);
    expect(done.receipt?.state).toBe("succeeded");
    expect(done.receipt?.effects?.filter((e) => e.kind === "decisions")).toEqual([
      { kind: "decisions", status: "unknown", observed: "the requests could not be looked at" },
    ]);
    expect((done.value as { problem?: string }).problem).toContain("could not be looked at");
    expect(statesOf(r.harness, runId).at(-1)).toBe("cancelled");
    expect([...treeBytes(moved)]).toEqual(before);
    const still = foldReadOnly(moved).records.find((record) => record.id === approval.id);
    expect(still?.supersededBy).toBeUndefined();
    expect(still?.decision).toBeUndefined();
  });

  const OTHER_RUN = mintRunId();
  const cancelled = async (r: ReturnType<typeof rig>, runId: string) => {
    const of = { harnessDir: r.harness, harness: HRN, target: "workflow", runId, home: {} };
    return submit(r, "runs.cancel", runId, await runAdapterFor("workflow").cancelRun(of));
  };

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "while its own rows take no line it stays parked with what it waits on, and is cancelled later",
    async () => {
      const r = rig();
      const { runId, approval } = await parkedRun(r);
      const rows = join(r.harness, segmentRel(runsLedger(r.harness).records, 1));
      chmodSync(rows, 0o400);
      const refused = await cancelled(r, runId).finally(() => chmodSync(rows, 0o600));
      expect(refused.receipt).toMatchObject({ state: "failed", outcome: { code: "unavailable" } });
      expect(statesOf(r.harness, runId).at(-1)).toBe("waiting-for-approval");
      expect(approvalOf(r, approval.id)?.supersededBy).toBeUndefined();
      expect((await cancelled(r, runId)).receipt?.state).toBe("succeeded");
      expect(approvalOf(r, approval.id)?.supersededBy).toBe(runId);
    },
  );

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "what it waits on is withdrawn with it, also while the approvals take no line",
    async () => {
      const r = rig();
      const { runId, approval } = await parkedRun(r);
      const file = join(sessionRoot(r), "approvals.jsonl");
      chmodSync(file, 0o400);
      const done = await cancelled(r, runId).finally(() => chmodSync(file, 0o600));
      expect(done.receipt?.state).toBe("succeeded");
      expect(statesOf(r.harness, runId).at(-1)).toBe("cancelled");
      expect(approvalOf(r, approval.id)?.supersededBy).toBe(runId);
    },
  );

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
    ["locked", "approvals.d", 0o500],
    ["opened", ".", 0],
  ] as const)(
    "while the approvals can't be %s it stays parked, and is cancelled later",
    async (_, place, mode) => {
      const r = rig();
      const { runId, approval } = await parkedRun(r);
      const folder = join(sessionRoot(r), place);
      chmodSync(folder, mode);
      const refused = await cancelled(r, runId).finally(() => chmodSync(folder, 0o700));
      expect(refused.receipt).toMatchObject({ state: "failed", outcome: { code: "unavailable" } });
      expect((refused.value as { problem?: string }).problem).toContain("can't be withdrawn");
      expect(statesOf(r.harness, runId).at(-1)).toBe("waiting-for-approval");
      expect((await cancelled(r, runId)).receipt?.state).toBe("succeeded");
      expect(approvalOf(r, approval.id)?.supersededBy).toBe(runId);
    },
  );

  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "while no claim can be made the run is cancelled, and a second cancel withdraws what is left",
    async () => {
      const r = rig();
      const before = mintRunId();
      const { runId, approval } = await parkedRun(
        r,
        { continues: before },
        { continues: OTHER_RUN },
      );
      const also = { createdAt: new Date().toISOString() };
      const others = [
        await park(r.harness, "Bash", { command: "pwd" }, { ...also, runId }),
        await park(r.harness, "Bash", { command: "id" }, { ...also, runId: OTHER_RUN }),
        await park(r.harness, "Bash", { command: "df" }, { ...also, runId: before }),
      ];
      const claims = join(sessionRoot(r), "approvals.d", "claims");
      mkdirSync(claims, { recursive: true });
      chmodSync(claims, 0o500);
      const all = [approval.id, ...others.map(({ id }) => id)];
      const first = await cancelled(r, runId).finally(() => chmodSync(claims, 0o700));
      expect(first.receipt?.effects).toContainEqual({
        kind: "decisions",
        status: "failed",
        observed: "4 still open",
      });
      expect((first.value as { problem?: string }).problem).toContain("cancel the run again");
      expect(statesOf(r.harness, runId).at(-1)).toBe("cancelled");
      for (const id of all) expect(approvalOf(r, id)?.supersededBy).toBeUndefined();

      const rows = runRows(r.harness, runId).length;
      const second = await cancelled(r, runId);
      expect(second.receipt).toMatchObject({
        state: "succeeded",
        effects: expect.arrayContaining([
          { kind: "decisions", status: "done", observed: "4 withdrawn" },
        ]),
      });
      for (const id of all) expect(approvalOf(r, id)?.supersededBy).toBe(runId);
      expect(runRows(r.harness, runId)).toHaveLength(rows);
      // With nothing left it is answered as any run that has ended.
      expect((await cancelled(r, runId)).refusal).toBe("conflict run_ended");
    },
  );

  test("a second cancel closes a parked run that a cancelled run left behind", async () => {
    const r = rig();
    const { runId, child, approval } = await parkedRun(r);
    plant(r.harness, { id: runId, state: "cancelled" });
    const store = createPendingApprovalStore({ rootDir: sessionRoot(r) });
    const done = await store.supersedeRun?.([runId, child], { reason: "run-cancelled" });
    expect(done?.superseded).toEqual([approval.id]);
    expect((await cancelled(r, runId)).receipt?.state).toBe("succeeded");
    expect(statesOf(r.harness, child).at(-1)).toBe("cancelled");
    expect((await cancelled(r, runId)).refusal).toBe("conflict run_ended");
  });

  test("a cancel that was cut off is reconciled as done only when nothing of the run is left open", async () => {
    const r = rig();
    const { runId, approval } = await parkedRun(r);
    const [first, second] = [mintId("cmd"), mintId("cmd")];
    const seen = (id: string, run = runId) =>
      reconcileRunCancel({ id, target: runRefOf(HRN, run) } as CommandReceipt, {
        harnessDir: r.harness,
        probe: fakeProbe(),
        now: () => NOW,
      });
    expect(seen(first)).toBe("not-done");
    // The first one's row is there, and a request is still open.
    plant(r.harness, { id: runId, state: "cancelled", cmd: first });
    expect(seen(first)).toBe("unknown");
    expect(seen(second)).toBe("not-done");
    expect((await cancelled(r, runId)).receipt?.state).toBe("succeeded");
    expect(approvalOf(r, approval.id)?.supersededBy).toBe(runId);
    for (const id of [first, second]) expect(seen(id)).toBe("done");
    // What can't be looked at is not said to be done.
    writeFileSync(join(r.harness, ".env"), `CREWHAUS_SESSION_DIR=${tempDir("elsewhere-")}\n`);
    for (const id of [first, second]) expect(seen(id)).toBe("unknown");
    // A run of a tenant keeps its requests there: its row says it all.
    const theirs = mintRunId();
    plant(r.harness, { id: theirs, state: "queued", tenant: "acme" });
    plant(r.harness, { id: theirs, state: "cancelled", tenant: "acme" });
    expect(seen(second, theirs)).toBe("done");
  });

  test("a harness whose own files keep its sessions elsewhere is told that nothing was looked at", async () => {
    const r = rig();
    const { runId } = await parkedRun(r);
    writeFileSync(join(r.harness, ".env"), `CREWHAUS_SESSION_DIR=${tempDir("elsewhere-")}\n`);
    const done = await cancelled(r, runId);
    expect(done.receipt?.effects).toContainEqual({
      kind: "decisions",
      status: "unknown",
      observed: "the requests could not be looked at",
    });
    expect(statesOf(r.harness, runId).at(-1)).toBe("cancelled");
    // Nobody looked, so nobody says that nothing is left.
    expect((await cancelled(r, runId)).receipt).toMatchObject({
      state: "succeeded",
      effects: expect.arrayContaining([expect.objectContaining({ status: "unknown" })]),
    });
  });

  test("a run that was stopped, and left a request, is no cancel's to call undone, and is cancelled again", async () => {
    const r = rig();
    const { runId, approval } = await parkedRun(r);
    // Its own process writes the row, which names no command.
    plant(r.harness, { id: runId, state: "cancelled" });
    const seen = (id: string) =>
      reconcileRunCancel({ id, target: runRefOf(HRN, runId) } as CommandReceipt, {
        harnessDir: r.harness,
        probe: fakeProbe(),
        now: () => NOW,
      });
    expect(seen(mintId("cmd"))).toBe("unknown");
    expect((await cancelled(r, runId)).receipt?.state).toBe("succeeded");
    expect(approvalOf(r, approval.id)?.supersededBy).toBe(runId);
    expect(seen(mintId("cmd"))).toBe("done");
  });

  test("a request of it that can't be withdrawn is named, and the run and the others end", async () => {
    const r = rig();
    const { runId, approval } = await parkedRun(r);
    const also = { runId, createdAt: new Date().toISOString() };
    const other = await park(r.harness, "Bash", { command: "pwd" }, also);
    const claims = join(sessionRoot(r), "approvals.d", "claims", "supersede");
    mkdirSync(join(claims, `${approval.id}.json`), { recursive: true });
    const done = await cancelled(r, runId);
    expect(done.receipt).toMatchObject({
      state: "succeeded",
      effects: expect.arrayContaining([
        { kind: "decisions", status: "done", observed: "1 withdrawn" },
        { kind: "decisions", status: "failed", observed: "1 still open" },
      ]),
    });
    expect((done.value as { problem?: string }).problem).toContain(approval.id);
    expect(statesOf(r.harness, runId).at(-1)).toBe("cancelled");
    expect(approvalOf(r, approval.id)?.supersededBy).toBeUndefined();
    expect(approvalOf(r, other.id)?.supersededBy).toBe(runId);
  });

  test("its request is withdrawn naming the run, its last row is cancelled, its input is gone, and nothing re-drives it", async () => {
    const r = rig();
    const { runId, child, approval } = await parkedRun(r);
    const plan = await runAdapterFor("workflow").cancelRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "workflow",
      runId,
      home: {},
    });
    const done = await submit(r, "runs.cancel", runId, plan);
    expect(done.receipt?.state).toBe("succeeded");
    // The loop run that parked is closed too, so neither id resumes.
    expect(statesOf(r.harness, child)).toEqual(["running", "waiting-for-approval", "cancelled"]);
    const withdrawn = approvalOf(r, approval.id);
    expect(withdrawn?.supersededBy).toBe(runId);
    expect(withdrawn?.supersededReason).toBe("run-cancelled");
    expect(statesOf(r.harness, runId).at(-1)).toBe("cancelled");
    expect(runRows(r.harness, runId).at(-1)?.["cmd"]).toBe(done.receipt?.id);
    expect(inputsOf(r.harness)).toEqual([]);
    expect(
      reconcileRunCancel(done.receipt as CommandReceipt, {
        harnessDir: r.harness,
        probe: fakeProbe(),
        now: () => NOW,
      }),
    ).toBe("done");
    // A grant decided afterwards decides nothing, and no resume starts the run again.
    const store = createPendingApprovalStore({ rootDir: sessionRoot(r) });
    expect(await store.resolve(approval.id, "grant", "sam")).toBeNull();
    const s = starter();
    const resumed = await runAdapterFor("workflow").resumeRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "workflow",
      runId,
      home: s.home,
    });
    expect(resumed.ok ? "" : resumed.refusal.reason).toBe("run_ended");
    expect(s.starts).toHaveLength(0);
  });

  test("the run it continues is withdrawn too", async () => {
    const r = rig();
    const earlier = mintRunId();
    const before = await park(
      r.harness,
      "Bash",
      { command: "pwd" },
      { runId: earlier, createdAt: new Date().toISOString() },
    );
    const { runId } = await parkedRun(r, {}, { continues: earlier });
    const plan = await runAdapterFor("cli").cancelRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "cli",
      runId,
      home: {},
    });
    await submit(r, "runs.cancel", runId, plan);
    expect(approvalOf(r, before.id)?.supersededBy).toBe(runId);
  });

  test("the run's claim, held by this live process since its start, does not stop the withdrawal", async () => {
    const r = rig();
    const { runId, approval } = await parkedRun(r);
    expect(
      publishClaim(runsLedger(r.harness), `run/${runId}`, { pid: process.pid, host: HOST }).ok,
    ).toBe(true);
    const plan = await runAdapterFor("workflow").cancelRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "workflow",
      runId,
      home: {},
    });
    const done = await submit(r, "runs.cancel", runId, plan);
    expect(done.receipt?.state).toBe("succeeded");
    expect(approvalOf(r, approval.id)?.supersededBy).toBe(runId);
  });

  test("a run a resume holds again (preparing after the park) is not cancelled this way, and nothing is withdrawn", async () => {
    const r = rig();
    const { runId, approval } = await parkedRun(r);
    plant(r.harness, { id: runId, state: "preparing", execution: "run_00000000000000bb" });
    const plan = await runAdapterFor("workflow").cancelRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "workflow",
      runId,
      home: {},
    });
    expect(plan.ok ? "" : `${plan.refusal.code} ${plan.refusal.reason}`).toBe(
      "unavailable executor_offline",
    );
    expect(approvalOf(r, approval.id)?.supersededBy).toBeUndefined();
    expect(statesOf(r.harness, runId).at(-1)).toBe("preparing");
  });

  test("a run a resume takes between the plan and its effect: the receipt is rejected, and nothing is withdrawn or closed", async () => {
    const r = rig();
    const { runId, child, approval } = await parkedRun(r);
    const plan = await runAdapterFor("workflow").cancelRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "workflow",
      runId,
      home: {},
    });
    expect(plan.ok).toBe(true);
    // A resume holds the run again before the effect takes the ledger's lock.
    plant(r.harness, { id: runId, state: "preparing", execution: "run_00000000000000bb" });
    const done = await submit(r, "runs.cancel", runId, plan);
    expect(done.receipt?.state).toBe("rejected");
    expect(approvalOf(r, approval.id)?.supersededBy).toBeUndefined();
    expect(statesOf(r.harness, runId).at(-1)).toBe("preparing");
    expect(statesOf(r.harness, child).at(-1)).toBe("waiting-for-approval");
    expect(inputsOf(r.harness)).toEqual([`${runId}.txt`]);
  });

  test("a parked managed run (its row names a tenant) is refused before acceptance: no receipt, and its request stays pending", async () => {
    const r = rig();
    const { runId, approval } = await parkedRun(r, { tenant: "acme" });
    const plan = await runAdapterFor("managed").cancelRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "managed",
      runId,
      home: {},
    });
    expect(plan.ok ? "" : `${plan.refusal.code} ${plan.refusal.reason}`).toBe(
      "unsupported unsupported_by_shape",
    );
    expect(plan.ok ? "" : plan.refusal.remedy).toContain(
      "In the harness's folder, deny what it waits on with `CREWHAUS_SESSION_DIR=<CREWHAUS_TENANTS_ROOT>/<tenant>/sessions crewhaus approvals deny <appr>`",
    );
    expect(receiptsOf(r.harness)).toEqual([]);
    expect(approvalOf(r, approval.id)?.supersededBy).toBeUndefined();
  });

  test("an ended run is refused as run_ended, and an unknown one as not found", async () => {
    const r = rig();
    const runId = mintRunId();
    plant(r.harness, { id: runId, state: "running" });
    plant(r.harness, { id: runId, state: "succeeded" });
    const ended = await runAdapterFor("cli").cancelRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "cli",
      runId,
      home: {},
    });
    expect(ended.ok ? "" : `${ended.refusal.code} ${ended.refusal.reason}`).toBe(
      "conflict run_ended",
    );
    const unknown = await runAdapterFor("cli").cancelRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "cli",
      runId: mintRunId(),
      home: {},
    });
    expect(unknown.ok ? "" : unknown.refusal.code).toBe("not_found");
  });
});

describe("cancelling a queued run races its start", () => {
  test("a claim already held: the receipt is rejected with outcome running, naming the run", async () => {
    const r = rig();
    const runId = mintRunId();
    plant(r.harness, { id: runId, state: "queued" });
    expect(
      publishClaim(runsLedger(r.harness), `run/${runId}`, { pid: 1, host: "elsewhere" }).ok,
    ).toBe(true);
    const plan = await runAdapterFor("cli").cancelRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "cli",
      runId,
      home: {},
    });
    const done = await submit(r, "runs.cancel", runId, plan);
    expect(done.receipt?.state).toBe("rejected");
    expect(done.receipt?.outcome).toMatchObject({ code: "running", run: runId });
    expect(statesOf(r.harness, runId)).toEqual(["queued"]);
  });

  test("an unheld claim: this cancel wins it, once, and the run is cancelled", async () => {
    const r = rig();
    const runId = mintRunId();
    plant(r.harness, { id: runId, state: "queued" });
    const plan = await runAdapterFor("cli").cancelRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "cli",
      runId,
      home: {},
    });
    const done = await submit(r, "runs.cancel", runId, plan);
    expect(done.receipt?.state).toBe("succeeded");
    expect(statesOf(r.harness, runId)).toEqual(["queued", "cancelled"]);
    const claim = readClaim(runsLedger(r.harness), `run/${runId}`);
    expect(claim.ok && claim.content.record["pid"]).toBe(process.pid);
    const fold = foldStates(runsLedger(r.harness));
    expect(fold.ok ? fold.anomalies : fold).toEqual([]);
  });
});

describe("resuming a parked job run", () => {
  test("with its sessions folder outside the harness, it is refused, nothing starts, and the folder is unchanged", async () => {
    const r = rig();
    const { runId } = await parkedRun(r);
    const moved = linkSessionsOut(r);
    if (moved === undefined) return;
    const before = [...treeBytes(moved)];
    const s = starter();
    const answer = await runAdapterFor("workflow").resumeRun({
      harnessDir: r.harness,
      harness: HRN,
      target: "workflow",
      runId,
      home: s.home,
    });
    expect(answer.ok ? "" : `${answer.refusal.code} ${answer.refusal.reason}`).toBe(
      "conflict decisions_unreachable",
    );
    expect(answer.ok ? undefined : answer.refusal.verb).toBeUndefined();
    expect(s.starts).toHaveLength(0);
    expect([...treeBytes(moved)]).toEqual(before);
  });

  test("a decided park is started again under the same run, with the same input file; a pending one is 409", async () => {
    const r = rig();
    const { runId, approval } = await parkedRun(r);
    const s = starter();
    const ask = () =>
      runAdapterFor("workflow").resumeRun({
        harnessDir: r.harness,
        harness: HRN,
        target: "workflow",
        runId,
        home: s.home,
      });
    const pending = await ask();
    expect(pending.ok ? "" : `${pending.refusal.code} ${pending.refusal.reason}`).toBe(
      "conflict decision_pending",
    );
    const store = createPendingApprovalStore({ rootDir: sessionRoot(r) });
    expect(await store.resolve(approval.id, "grant", "sam")).not.toBeNull();
    const workflowStamp = join(r.harness, "dist");
    mkdirSync(workflowStamp, { recursive: true });
    writeFileSync(join(workflowStamp, "agent.ts"), "// bundle\n");
    writeFileSync(
      join(workflowStamp, "package.json"),
      JSON.stringify({
        name: "crewhaus-compiled-bundle",
        crewhaus: { specHash: "x", compiledWith: "0.9.0" },
      }),
    );
    const done = await submit(r, "runs.resume", runId, await ask());
    expect(done.receipt?.state).toBe("succeeded");
    expect(s.starts).toEqual([
      { runId, stdinFile: join(r.harness, controlPaths(r.harness).inputsDir, `${runId}.txt`) },
    ]);
  });

  test("a parked run the API did not start, or whose input is gone, is refused before acceptance and stays parked", async () => {
    const r = rig();
    const s = starter();
    const ask = (runId: string) =>
      runAdapterFor("workflow").resumeRun({
        harnessDir: r.harness,
        harness: HRN,
        target: "workflow",
        runId,
        home: s.home,
      });
    // A run a person started in a terminal: its trigger is not the API's, and it has no input file.
    const cliRun = mintRunId();
    plant(r.harness, { id: cliRun, state: "running", trigger: { kind: "cli" } });
    plant(r.harness, { id: cliRun, state: "waiting-for-approval", trigger: { kind: "cli" } });
    // An API run whose input file is not there any more.
    const { runId: gone } = await parkedRun(r);
    rmSync(join(r.harness, controlPaths(r.harness).inputsDir, `${gone}.txt`));
    for (const runId of [cliRun, gone]) {
      const plan = await ask(runId);
      expect(plan.ok ? "" : `${plan.refusal.code} ${plan.refusal.reason}`).toBe(
        "unsupported not_started_by_api",
      );
      expect(plan.ok ? "" : plan.refusal.verb).toBe(`crewhaus runs resume ${runId}`);
      expect(statesOf(r.harness, runId).at(-1)).toBe("waiting-for-approval");
    }
    expect(receiptsOf(r.harness)).toEqual([]);
    expect(s.starts).toHaveLength(0);
  });

  test("managed and daemon shapes do not resume through the API", async () => {
    for (const target of ["managed", "channel"]) {
      const plan = await runAdapterFor(target).resumeRun({
        harnessDir: "/nowhere",
        harness: HRN,
        target,
        runId: mintRunId(),
        home: {},
      });
      expect(plan.ok ? "" : plan.refusal.reason).toBe("unsupported_by_shape");
    }
  });
});
