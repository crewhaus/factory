import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandReceipt } from "@crewhaus/control-contract";
import * as records from "@crewhaus/control-records";
import {
  publishClaim,
  readClaim,
  readOperatorRecord,
  writeOperatorRecord,
} from "@crewhaus/control-records";
import { createMemoryJobStore } from "@crewhaus/harness-supervisor";
import { CORE_RUNTIME, reconcileDaemonStart } from "./core-runtime";
import { type AreaRuntime, type Reconciliation, executorDead, withOwnStartTime } from "./executor";
import { commandsLedgerOf, workspaceCommandsLedger } from "./ledgers";
import { retireSteps } from "./retire";
import {
  BOOTED,
  HOST,
  NOW,
  type Rig,
  fakeProbe,
  plantReceipt,
  removeTempDirs,
  rig,
  rowsOf,
  tempDir,
} from "./test-helpers";

afterAll(removeTempDirs);

const CMD = "cmd_01m76e6f05hp514w9j4v3qymkt";
const iso = (ms: number): string => new Date(ms).toISOString();

function stateOf(harness: string, id = CMD): string | undefined {
  const rows = rowsOf(commandsLedgerOf(harness)).filter((row) => row["id"] === id);
  return rows.at(-1)?.["state"] as string | undefined;
}

function lastRow(harness: string, id = CMD): Record<string, unknown> | undefined {
  return rowsOf(commandsLedgerOf(harness))
    .filter((row) => row["id"] === id)
    .at(-1);
}

/** The core's executors with a reconciler that answers what the test says. */
function answering(answer: Reconciliation): AreaRuntime {
  const reconcile = (): Reconciliation => answer;
  return {
    ...CORE_RUNTIME,
    reconcilers: {
      ...CORE_RUNTIME.reconcilers,
      "controls.start": reconcile,
      "controls.restart": reconcile,
    },
  };
}

describe("a crash between persist and execute", () => {
  test("an accepted stop whose process died runs once, and a second recovery runs nothing", async () => {
    const r = rig({ pid: 1000 });
    plantReceipt(commandsLedgerOf(r.harness), { id: CMD });
    const first = await r.service.commands.recover({ harness: r.harness });
    expect(first).toEqual({ redispatched: 1, reconciled: 0, unknown: 0 });
    expect(r.supervisor.calls.filter((call) => call === "stop")).toHaveLength(1);
    expect(stateOf(r.harness)).toBe("succeeded");
    expect(rowsOf(commandsLedgerOf(r.harness)).map((row) => row["state"])).toEqual([
      "accepted",
      "running",
      "succeeded",
    ]);
    const again = await r.service.commands.recover({ harness: r.harness });
    expect(again).toEqual({ redispatched: 0, reconciled: 0, unknown: 0 });
    expect(r.supervisor.calls.filter((call) => call === "stop")).toHaveLength(1);
  });
});

describe("whose process is alive", () => {
  const ownedBy = (executor: Record<string, unknown>) => ({
    id: CMD,
    executor: { pid: 999, host: HOST, head: "cli", ...executor },
  });

  test("a live executor is skipped: nothing runs and nothing is written", async () => {
    const probe = fakeProbe({ 1000: { alive: true }, 999: { alive: true, start: BOOTED + 500 } });
    const r = rig({ pid: 1000, probe });
    plantReceipt(commandsLedgerOf(r.harness), ownedBy({ startedAt: iso(BOOTED + 500) }));
    expect(await r.service.commands.recover({ harness: r.harness })).toEqual({
      redispatched: 0,
      reconciled: 0,
      unknown: 0,
    });
    expect(r.supervisor.calls).toEqual([]);
    expect(stateOf(r.harness)).toBe("accepted");
  });

  test("the same pid with a start time 3 seconds off is another process: the receipt is recovered", async () => {
    const probe = fakeProbe({ 1000: { alive: true }, 999: { alive: true, start: BOOTED + 3500 } });
    const r = rig({ pid: 1000, probe });
    plantReceipt(commandsLedgerOf(r.harness), ownedBy({ startedAt: iso(BOOTED + 500) }));
    await r.service.commands.recover({ harness: r.harness });
    expect(r.supervisor.calls).toContain("stop");
    expect(stateOf(r.harness)).toBe("succeeded");
  });

  test("an unconfirmed stamp with a live pid is judged by its pid alone: skipped", async () => {
    const probe = fakeProbe({ 1000: { alive: true }, 999: { alive: true, start: BOOTED + 9000 } });
    const r = rig({ pid: 1000, probe });
    plantReceipt(
      commandsLedgerOf(r.harness),
      ownedBy({ startedAt: iso(BOOTED + 500), probed: false }),
    );
    await r.service.commands.recover({ harness: r.harness });
    expect(r.supervisor.calls).toEqual([]);
    expect(stateOf(r.harness)).toBe("accepted");
  });

  test("an executor that started before the machine booted is dead, whatever its pid answers", async () => {
    const probe = fakeProbe({ 1000: { alive: true }, 999: { alive: true, start: BOOTED - 5000 } });
    const r = rig({ pid: 1000, probe });
    plantReceipt(commandsLedgerOf(r.harness), ownedBy({ startedAt: iso(BOOTED - 5000) }));
    await r.service.commands.recover({ harness: r.harness });
    expect(r.supervisor.calls).toContain("stop");
  });
});

describe("a daemon start", () => {
  test("accepted before the machine booted: unknown, never started", async () => {
    const r = rig({ pid: 1000 });
    plantReceipt(commandsLedgerOf(r.harness), {
      id: CMD,
      kind: "controls.start",
      acceptedAt: iso(BOOTED - 60_000),
      executor: { pid: 999, startedAt: iso(BOOTED - 120_000), host: HOST, head: "cli" },
      retry: { retryable: true, safety: "reconcile-first" },
    });
    expect(await r.service.commands.recover({ harness: r.harness })).toEqual({
      redispatched: 0,
      reconciled: 0,
      unknown: 1,
    });
    expect(r.supervisor.calls).toEqual([]);
    const row = lastRow(r.harness);
    expect(row?.["state"]).toBe("unknown");
    expect(row?.["outcome"]).toEqual({
      code: "interrupted",
      message: "not started: the machine restarted",
    });
  });

  test("accepted before the machine booted, in the installed service: reconciled, then run once", async () => {
    const r = rig({ pid: 1000, mode: "resident", harnessDirs: () => [] });
    plantReceipt(commandsLedgerOf(r.harness), {
      id: CMD,
      kind: "controls.start",
      acceptedAt: iso(BOOTED - 60_000),
      executor: { pid: 999, startedAt: iso(BOOTED - 120_000), host: HOST, head: "resident" },
      retry: { retryable: true, safety: "reconcile-first" },
    });
    // No runfile: the start did not happen, so it runs, stamped by the service.
    expect(await r.service.commands.recover({ harness: r.harness })).toEqual({
      redispatched: 1,
      reconciled: 0,
      unknown: 0,
    });
    expect(r.supervisor.calls.filter((call) => call === "start")).toHaveLength(1);
    const running = rowsOf(commandsLedgerOf(r.harness)).find((row) => row["state"] === "running");
    expect((running?.["executor"] as { head?: string } | undefined)?.head).toBe("resident");
    expect(lastRow(r.harness)?.["state"]).toBe("succeeded");
  });

  test("a start another start overtook stays superseded in the installed service too", async () => {
    const r = rig({ pid: 1000, mode: "resident" });
    plantReceipt(commandsLedgerOf(r.harness), {
      id: CMD,
      kind: "controls.start",
      acceptedAt: iso(BOOTED - 60_000),
      executor: { pid: 999, startedAt: iso(BOOTED - 120_000), host: HOST, head: "resident" },
      retry: { retryable: true, safety: "reconcile-first" },
    });
    plantReceipt(commandsLedgerOf(r.harness), {
      id: "cmd_01m76e6f05hp514w9j4v3qymkz",
      kind: "controls.stop",
      acceptedAt: iso(BOOTED - 30_000),
      state: "succeeded",
    });
    await r.service.commands.recover({ harness: r.harness });
    expect(r.supervisor.calls).toEqual([]);
    expect(lastRow(r.harness)?.["outcome"]).toEqual({
      code: "interrupted",
      message: "superseded by a later command",
    });
  });

  const acceptedStart = (harness: string, state = "accepted") =>
    plantReceipt(commandsLedgerOf(harness), {
      id: CMD,
      kind: "controls.start",
      state: state as CommandReceipt["state"],
      retry: { retryable: true, safety: "reconcile-first" },
    });

  test("accepted after boot, process dead, the reconciler saw it start: succeeded, start never called", async () => {
    const r = rig({ pid: 1000, areas: [answering("done")] });
    acceptedStart(r.harness);
    expect(await r.service.commands.recover({ harness: r.harness })).toMatchObject({
      reconciled: 1,
    });
    expect(r.supervisor.calls).toEqual([]);
    expect(stateOf(r.harness)).toBe("succeeded");
  });

  test("accepted after boot, the reconciler saw no daemon: start is called once", async () => {
    const r = rig({ pid: 1000, areas: [answering("not-done")] });
    acceptedStart(r.harness);
    expect(await r.service.commands.recover({ harness: r.harness })).toMatchObject({
      redispatched: 1,
    });
    expect(r.supervisor.calls.filter((call) => call === "start")).toHaveLength(1);
    expect(stateOf(r.harness)).toBe("succeeded");
  });

  test("accepted after boot, the reconciler cannot tell: unknown, needs a decision", async () => {
    const r = rig({ pid: 1000, areas: [answering("unknown")] });
    acceptedStart(r.harness);
    expect(await r.service.commands.recover({ harness: r.harness })).toMatchObject({ unknown: 1 });
    expect(r.supervisor.calls).toEqual([]);
    expect(lastRow(r.harness)?.["outcome"]).toEqual({
      code: "interrupted",
      message: "interrupted, needs a decision",
    });
  });

  for (const [answer, state] of [
    ["done", "succeeded"],
    ["not-done", "failed"],
    ["unknown", "unknown"],
  ] as const) {
    test(`running and not safe to repeat: the reconciler's ${answer} makes it ${state}`, async () => {
      const r = rig({ pid: 1000, areas: [answering(answer)] });
      acceptedStart(r.harness, "running");
      await r.service.commands.recover({ harness: r.harness });
      expect(r.supervisor.calls).toEqual([]);
      expect(stateOf(r.harness)).toBe(state);
    });
  }
});

describe("running and safe to repeat", () => {
  test("two recoverers race: one claim winner, one run again", async () => {
    const probe = fakeProbe({ 1000: { alive: true }, 2000: { alive: true } });
    const a = rig({ pid: 1000, probe });
    const b = rig({ pid: 2000, probe, harness: a.harness, hangarRoot: a.hangarRoot });
    plantReceipt(commandsLedgerOf(a.harness), { id: CMD, state: "running" });
    const [one, two] = await Promise.all([
      a.service.commands.recover({ harness: a.harness }),
      b.service.commands.recover({ harness: a.harness }),
    ]);
    expect((one?.redispatched ?? 0) + (two?.redispatched ?? 0)).toBe(1);
    const stops = [...a.supervisor.calls, ...b.supervisor.calls].filter((call) => call === "stop");
    expect(stops).toHaveLength(1);
    expect(stateOf(a.harness)).toBe("succeeded");
  });

  test("a claim left by a recoverer that died too: unknown, and nothing runs again", async () => {
    const r = rig({ pid: 1000 });
    const ledger = commandsLedgerOf(r.harness);
    plantReceipt(ledger, { id: CMD, state: "running" });
    const claimed = publishClaim(ledger, `recover/${CMD}`, {
      id: CMD,
      executor: { pid: 998, startedAt: iso(BOOTED + 10), host: HOST, head: "server" },
    });
    expect(claimed.ok).toBe(true);
    expect(await r.service.commands.recover({ harness: r.harness })).toMatchObject({ unknown: 1 });
    expect(r.supervisor.calls).toEqual([]);
    expect(stateOf(r.harness)).toBe("unknown");
  });

  test("a claim another recovery gave up meanwhile, or that cannot be read now, settles nothing", async () => {
    for (const damaged of [false, true]) {
      const r = rig({ pid: 1000 });
      const ledger = commandsLedgerOf(r.harness);
      plantReceipt(ledger, { id: CMD, state: "running" });
      if (damaged) {
        expect(publishClaim(ledger, `recover/${CMD}`, { id: CMD }).ok).toBe(true);
        const at = join(r.harness, ".crewhaus/run/control/claims/recover", `${CMD}.json`);
        writeFileSync(at, "not a claim\n");
      }
      const real = records.publishClaim;
      const taken = spyOn(records, "publishClaim").mockImplementation((...args) =>
        args[1] === `recover/${CMD}`
          ? { ok: false, code: "exists", path: args[1], reason: "it is taken" }
          : real(...args),
      );
      try {
        const before = rowsOf(ledger).length;
        expect(await r.service.commands.recover({ harness: r.harness })).toMatchObject({
          unknown: 0,
          redispatched: 0,
        });
        expect(taken.mock.calls.filter((args) => args[1] === `recover/${CMD}`)).toHaveLength(1);
        expect(rowsOf(ledger)).toHaveLength(before);
        expect(stateOf(r.harness)).toBe("running");
        expect(r.supervisor.calls).toEqual([]);
      } finally {
        taken.mockRestore();
      }
      if (damaged) continue;
      // The next recovery claims it again, and runs it once.
      await r.service.commands.recover({ harness: r.harness });
      expect(stateOf(r.harness)).toBe("succeeded");
    }
  });

  test("a check that cannot be decided once it is claimed leaves it running and unclaimed; a recovery that can decide runs it once", async () => {
    // Asked before the claim, and again after it.
    const answers: (boolean | undefined)[] = [true, undefined];
    const r = rig({ pid: 1000, authorizeActor: () => answers.shift() });
    const ledger = commandsLedgerOf(r.harness);
    plantReceipt(ledger, {
      id: CMD,
      state: "running",
      actor: "prn_01jc000000000000000000000e",
      credentialRef: "crd_01jc000000000000000000000e",
    });
    const before = rowsOf(ledger).length;
    expect(await r.service.commands.recover({ harness: r.harness })).toMatchObject({
      redispatched: 0,
      unknown: 0,
    });
    expect(answers).toEqual([]);
    expect(r.supervisor.calls).toEqual([]);
    expect(rowsOf(ledger)).toHaveLength(before);
    expect(stateOf(r.harness)).toBe("running");
    expect(readClaim(ledger, `recover/${CMD}`)).toMatchObject({ ok: false, code: "not-found" });

    answers.push(true, true);
    expect(await r.service.commands.recover({ harness: r.harness })).toMatchObject({
      redispatched: 1,
    });
    expect(r.supervisor.calls.filter((call) => call === "stop")).toHaveLength(1);
    expect(stateOf(r.harness)).toBe("succeeded");
  });
});

describe("left alone", () => {
  test("a receipt already unknown is the reconcile sweep's", async () => {
    const r = rig({ pid: 1000 });
    plantReceipt(commandsLedgerOf(r.harness), { id: CMD, state: "unknown" });
    const before = rowsOf(commandsLedgerOf(r.harness)).length;
    expect(before).toBe(2);
    expect(stateOf(r.harness)).toBe("unknown");
    await r.service.commands.recover({ harness: r.harness });
    expect(rowsOf(commandsLedgerOf(r.harness))).toHaveLength(before);
    expect(r.supervisor.calls).toEqual([]);
  });

  test("a job's receipt is the job queue's, in direct mode", async () => {
    const r = rig({ pid: 1000 });
    plantReceipt(commandsLedgerOf(r.harness), {
      id: CMD,
      kind: "legacy.submitJob",
      effects: [{ kind: "job", status: "unknown" }],
    });
    expect(await r.service.commands.recover({ harness: r.harness })).toEqual({
      redispatched: 0,
      reconciled: 0,
      unknown: 0,
    });
    expect(stateOf(r.harness)).toBe("accepted");
  });

  test("a legacy kind has no executor: unknown, needs a decision", async () => {
    const r = rig({ pid: 1000 });
    plantReceipt(commandsLedgerOf(r.harness), { id: CMD, kind: "legacy.setPin" });
    expect(await r.service.commands.recover({ harness: r.harness })).toMatchObject({ unknown: 1 });
    expect(stateOf(r.harness)).toBe("unknown");
  });
});

describe("a daemon command a later one overtook", () => {
  const LATER = "cmd_01m76e6f05hp514w9j4v3qymkz";
  const SUPERSEDED = { code: "interrupted", message: "superseded by a later command" };

  test("a stop a dead CLI left, then a start through Home: Home's recovery never stops the daemon", async () => {
    const r = rig({ pid: 1000, mode: "server" });
    plantReceipt(commandsLedgerOf(r.harness), {
      id: CMD,
      kind: "controls.stop",
      acceptedAt: iso(NOW - 3_600_000),
    });
    plantReceipt(commandsLedgerOf(r.harness), {
      id: LATER,
      kind: "controls.start",
      via: "home",
      state: "succeeded",
      acceptedAt: iso(NOW - 60_000),
      executor: { pid: 1000, startedAt: iso(BOOTED + 1000), host: HOST, head: "server" },
      retry: { retryable: true, safety: "reconcile-first" },
    });
    expect(await r.service.commands.recover("all")).toEqual({
      redispatched: 0,
      reconciled: 0,
      unknown: 1,
    });
    expect(r.supervisor.calls).toEqual([]);
    expect(lastRow(r.harness)?.["state"]).toBe("unknown");
    expect(lastRow(r.harness)?.["outcome"]).toEqual(SUPERSEDED);
    expect(stateOf(r.harness, LATER)).toBe("succeeded");
  });

  test("a start whose reconciler saw no daemon, then a stop: the start is never run again", async () => {
    const r = rig({ pid: 1000, areas: [answering("not-done")] });
    plantReceipt(commandsLedgerOf(r.harness), {
      id: CMD,
      kind: "controls.start",
      acceptedAt: iso(NOW - 3_600_000),
      retry: { retryable: true, safety: "reconcile-first" },
    });
    plantReceipt(commandsLedgerOf(r.harness), {
      id: LATER,
      kind: "controls.stop",
      state: "succeeded",
      acceptedAt: iso(NOW - 60_000),
      executor: { pid: 1000, startedAt: iso(BOOTED + 1000), host: HOST, head: "cli" },
    });
    expect(await r.service.commands.recover({ harness: r.harness })).toEqual({
      redispatched: 0,
      reconciled: 0,
      unknown: 1,
    });
    expect(r.supervisor.calls).toEqual([]);
    expect(lastRow(r.harness)?.["outcome"]).toEqual(SUPERSEDED);
  });

  test("a drain is overtaken the same way, and the latest command still runs", async () => {
    const r = rig({ pid: 1000 });
    plantReceipt(commandsLedgerOf(r.harness), {
      id: CMD,
      kind: "controls.drain",
      acceptedAt: iso(NOW - 3_600_000),
    });
    plantReceipt(commandsLedgerOf(r.harness), {
      id: LATER,
      kind: "controls.stop",
      acceptedAt: iso(NOW - 60_000),
    });
    expect(await r.service.commands.recover({ harness: r.harness })).toEqual({
      redispatched: 1,
      reconciled: 0,
      unknown: 1,
    });
    expect(r.supervisor.calls).not.toContain("drain");
    expect(r.supervisor.calls.filter((call) => call === "stop")).toHaveLength(1);
    expect(lastRow(r.harness)?.["outcome"]).toEqual(SUPERSEDED);
    expect(stateOf(r.harness, LATER)).toBe("succeeded");
  });

  test("in Home's ledger, a command on another harness overtakes nothing", async () => {
    const r = rig({ pid: 1000, mode: "server", harnessDirs: () => [] });
    const ledger = workspaceCommandsLedger(r.hangarRoot);
    plantReceipt(ledger, { id: CMD, acceptedAt: iso(NOW - 3_600_000) });
    plantReceipt(ledger, {
      id: LATER,
      target: "home/harness/hrn_fedcba9876543210",
      state: "succeeded",
      acceptedAt: iso(NOW - 60_000),
    });
    // The first stop's harness is registered with a live directory, so it runs again.
    expect(await r.service.commands.recover("all")).toMatchObject({ redispatched: 1 });
    expect(r.supervisor.calls).toContain("stop");
  });
});

describe("a retire's disable outranks earlier unfinished deployment controls", () => {
  const SUPERSEDED = { code: "interrupted", message: "superseded by a later command" };

  /** Disable the harness as a retire does, under a workspace `controls.retire`; its id. */
  async function retireDisable(r: Rig): Promise<string> {
    const answer = await r.service.commands.submit(
      { kind: "controls.retire", ledger: "workspace", via: "cli", body: {} },
      async (receipt) => {
        const steps = retireSteps({
          harnessDir: r.harness,
          hangarRoot: r.hangarRoot,
          receipt,
          stop: false,
          now: () => r.clock.now,
          probe: r.probe,
        });
        const disabled = await steps.stopAndDisable();
        const kept = await steps.keepDisabled();
        return {
          settle: {
            state: disabled.ok && kept.ok ? "succeeded" : "failed",
            effects: [...steps.effects()],
          },
          value: undefined,
        };
      },
    );
    if (!answer.ok) throw new Error(answer.refusal.message);
    return answer.receipt.id;
  }

  const deploymentOf = (harness: string) => {
    const read = readOperatorRecord.refresh(harness);
    return read.state === "present" ? read.record.deployment : undefined;
  };

  for (const mode of ["direct", "server"] as const) {
    test(`an enable accepted before the retire settles superseded and the harness stays disabled (${mode})`, async () => {
      const r = rig({ pid: 1000, mode });
      plantReceipt(commandsLedgerOf(r.harness), {
        id: CMD,
        kind: "controls.enable",
        acceptedAt: iso(NOW - 3_600_000),
      });
      const retired = await retireDisable(r);
      expect(deploymentOf(r.harness)).toMatchObject({ disabled: true, cmd: retired });
      r.clock.now = NOW + 60_000;
      const counts = await r.service.commands.recover(
        mode === "direct" ? { harness: r.harness } : "all",
      );
      expect(counts.unknown).toBeGreaterThanOrEqual(1);
      expect(counts.redispatched).toBe(0);
      expect(lastRow(r.harness)?.["state"]).toBe("unknown");
      expect(lastRow(r.harness)?.["outcome"]).toEqual(SUPERSEDED);
      expect(deploymentOf(r.harness)).toMatchObject({ disabled: true, cmd: retired });
    });
  }

  test("an enable accepted after the retire's disable is the operator's, and runs again", async () => {
    const r = rig({ pid: 1000 });
    await retireDisable(r);
    plantReceipt(commandsLedgerOf(r.harness), {
      id: CMD,
      kind: "controls.enable",
      acceptedAt: iso(NOW + 30_000),
    });
    r.clock.now = NOW + 60_000;
    expect(await r.service.commands.recover({ harness: r.harness })).toMatchObject({
      unknown: 0,
    });
    expect(stateOf(r.harness)).toBe("succeeded");
    expect(deploymentOf(r.harness)).toMatchObject({ disabled: false, cmd: CMD });
  });

  test("a disable accepted before a recorded enable's write runs again, and the harness ends disabled", async () => {
    const r = rig({ pid: 1000 });
    const ledger = commandsLedgerOf(r.harness);
    const enable = "cmd_01m76e6f05hp514w9j4v3qymka";
    plantReceipt(ledger, {
      id: enable,
      kind: "controls.enable",
      acceptedAt: iso(NOW - 120_000),
      state: "succeeded",
    });
    // The enable, accepted first, recorded its block after the disable below was accepted.
    const written = await writeOperatorRecord(r.harness, {
      deployment: {
        disabled: false,
        since: iso(NOW - 30_000),
        by: `local:#${"a".repeat(64)}`,
        cmd: enable,
      },
    });
    expect(written.ok).toBe(true);
    plantReceipt(ledger, { id: CMD, kind: "controls.disable", acceptedAt: iso(NOW - 60_000) });
    expect(await r.service.commands.recover({ harness: r.harness })).toMatchObject({
      redispatched: 1,
      unknown: 0,
    });
    expect(stateOf(r.harness)).toBe("succeeded");
    expect(deploymentOf(r.harness)).toMatchObject({ disabled: true, cmd: CMD });
  });

  test("an enable on a harness with no operator record runs again", async () => {
    const r = rig({ pid: 1000 });
    plantReceipt(commandsLedgerOf(r.harness), {
      id: CMD,
      kind: "controls.enable",
      acceptedAt: iso(NOW - 3_600_000),
    });
    expect(deploymentOf(r.harness)).toBeUndefined();
    expect(await r.service.commands.recover({ harness: r.harness })).toMatchObject({
      unknown: 0,
    });
    expect(stateOf(r.harness)).toBe("succeeded");
    expect(deploymentOf(r.harness)).toMatchObject({ disabled: false, cmd: CMD });
  });
});

describe("Home's recovery", () => {
  test("covers every registered harness and Home's ledger, and settles a job that never reached the queue", async () => {
    const other = tempDir("control-service-harness-");
    const r = rig({ pid: 1000, mode: "server" });
    const r2 = rig({
      pid: 1000,
      mode: "server",
      hangarRoot: r.hangarRoot,
      harness: r.harness,
      harnessDirs: () => [r.harness, other],
    });
    const store = createMemoryJobStore();
    r2.service.jobs.wrapStore(store);
    store.append({
      jobId: "job_1",
      harnessDir: r.harness,
      kind: "eval",
      argv: ["eval"],
      mutating: true,
      state: "pending",
      enqueuedAt: iso(NOW),
      commandId: "cmd_01m76e6f05hp514w9j4v3qymkv",
    });
    const job = {
      kind: "legacy.evalLaunch",
      effects: [{ kind: "job", status: "unknown" as const }],
    };
    plantReceipt(commandsLedgerOf(r.harness), { id: CMD, ...job });
    plantReceipt(commandsLedgerOf(r.harness), { id: "cmd_01m76e6f05hp514w9j4v3qymkv", ...job });
    plantReceipt(commandsLedgerOf(other), { id: "cmd_01m76e6f05hp514w9j4v3qymkw" });
    plantReceipt(workspaceCommandsLedger(r.hangarRoot), {
      id: "cmd_01m76e6f05hp514w9j4v3qymkx",
      kind: "legacy.scan",
    });
    const counts = await r2.service.commands.recover("all");
    expect(counts).toEqual({ redispatched: 1, reconciled: 0, unknown: 2 });
    expect(stateOf(r.harness, CMD)).toBe("unknown");
    expect(stateOf(r.harness, "cmd_01m76e6f05hp514w9j4v3qymkv")).toBe("accepted");
    expect(stateOf(other, "cmd_01m76e6f05hp514w9j4v3qymkw")).toBe("succeeded");
    const home = rowsOf(workspaceCommandsLedger(r.hangarRoot));
    expect(home.at(-1)?.["state"]).toBe("unknown");
  });

  test("the installed service settles a job that never reached the queue as Home in a window does", async () => {
    const r = rig({ pid: 1000, mode: "resident" });
    r.service.jobs.wrapStore(createMemoryJobStore());
    plantReceipt(commandsLedgerOf(r.harness), {
      id: CMD,
      kind: "legacy.evalLaunch",
      effects: [{ kind: "job", status: "unknown" }],
    });
    expect(await r.service.commands.recover("all")).toEqual({
      redispatched: 0,
      reconciled: 0,
      unknown: 1,
    });
    expect(lastRow(r.harness)?.["outcome"]).toEqual({
      code: "interrupted",
      message: "interrupted, needs a decision",
    });
  });

  test("a harness with no control tree is read and nothing is created", async () => {
    const empty = tempDir("control-service-empty-");
    const r = rig({ pid: 1000, mode: "server", harnessDirs: () => [empty] });
    expect(await r.service.commands.recover("all")).toEqual({
      redispatched: 0,
      reconciled: 0,
      unknown: 0,
    });
    expect((await import("node:fs")).readdirSync(empty)).toEqual([]);
    expect(r.warnings).toEqual([]);
  });
});

describe("the daemon-start reconciler", () => {
  const ACCEPTED = NOW - 10_000;
  const receipt = { acceptedAt: iso(ACCEPTED) } as CommandReceipt;

  function withRunfile(pid: number, startMs: number): string {
    const dir = tempDir("control-service-runfile-");
    mkdirSync(join(dir, ".crewhaus", "run"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "run", "daemon.json"),
      JSON.stringify({ v: 1, pid, pidStartTimeMs: startMs, argvFingerprint: "f" }),
    );
    return dir;
  }

  const check = (dir: string, probe: ReturnType<typeof fakeProbe>) =>
    reconcileDaemonStart(receipt, { harnessDir: dir, probe, now: () => NOW });

  test("a live daemon that started after acceptance is done", () => {
    const dir = withRunfile(50, ACCEPTED + 100);
    expect(check(dir, fakeProbe({ 50: { alive: true, start: ACCEPTED + 100 } }))).toBe("done");
  });

  test("no runfile, a gone pid, or a recycled one is not done", () => {
    expect(check(tempDir(), fakeProbe())).toBe("not-done");
    const dir = withRunfile(50, ACCEPTED + 100);
    expect(check(dir, fakeProbe())).toBe("not-done");
    expect(check(dir, fakeProbe({ 50: { alive: true, start: ACCEPTED + 9000 } }))).toBe("not-done");
  });

  test("an unanswered probe, or a daemon older than the command, is unknown", () => {
    const dir = withRunfile(50, ACCEPTED + 100);
    expect(check(dir, fakeProbe({ 50: { alive: undefined } }))).toBe("unknown");
    expect(check(dir, fakeProbe({ 50: { alive: true } }))).toBe("unknown");
    const older = withRunfile(51, ACCEPTED - 60_000);
    expect(check(older, fakeProbe({ 51: { alive: true, start: ACCEPTED - 60_000 } }))).toBe(
      "unknown",
    );
  });
});

describe("a head's own start time", () => {
  test("comes from its own clock, and every other pid from the probe", () => {
    const probe = fakeProbe({ 50: { alive: true, start: 1234 } });
    const own = withOwnStartTime(probe, 77);
    const started = own.startTimeMs(77) as number;
    expect(Math.abs(started - (Date.now() - process.uptime() * 1000))).toBeLessThan(1000);
    expect(own.startTimeMs(50)).toBe(1234);
    expect(own.isAlive(50)).toBe(true);
    expect(own.isAlive(77)).toBe(false);
  });

  test("a stamp taken from it is judged alive later by a probe that reads the pid a second off", () => {
    const own = withOwnStartTime(fakeProbe(), 77);
    const stamp = {
      pid: 77,
      startedAt: new Date(own.startTimeMs(77) as number).toISOString(),
      host: HOST,
      head: "cli",
    };
    const later = fakeProbe({ 77: { alive: true, start: (own.startTimeMs(77) as number) - 1000 } });
    expect(executorDead(stamp, later, HOST, BOOTED)).toBe(false);
  });
});
