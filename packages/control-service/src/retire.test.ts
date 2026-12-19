import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { type CommandReceipt, mintId, mintRunId } from "@crewhaus/control-contract";
import {
  append,
  foldStates,
  publishClaim,
  readHomeInstallationBindings,
  readOperatorRecord,
  readStandingRules,
  runsLedger,
} from "@crewhaus/control-records";
import { refreshLeases } from "@crewhaus/github-app";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { createPendingApprovalStore } from "@crewhaus/session-store";
import { leasePathOf } from "@crewhaus/tool-codehost/credentials";
import {
  HARNESS_ID,
  REVOKE,
  interrupting,
  removeRoots,
  seedHome,
  timeOf,
} from "../../github-app/src/test-helpers";
import { fakeGitHub } from "../../service-fakes/src/index";
import { AREA_RUNTIMES, retireRevokers } from "./areas";
import type { RetireRevoker } from "./executor";
import { LIFECYCLE_FILE, reconcileRetire, retireSteps } from "./retire";
import { createStandingRule } from "./rules";
import { NOW, fakeProbe, park, removeTempDirs, tempDir, treeBytes } from "./test-helpers";

afterAll(removeTempDirs);

const ACTOR = `local:#${"a".repeat(64)}`;

function retireReceipt(): CommandReceipt {
  const id = mintId("cmd", { now: NOW });
  return {
    id,
    v: 1,
    kind: "controls.retire",
    target: `home/cmd/${id}`,
    actor: ACTOR,
    via: "cli",
    fingerprint: "f".repeat(64),
    state: "accepted",
    acceptedAt: new Date(NOW).toISOString(),
    executor: { pid: 1, startedAt: new Date(NOW).toISOString(), host: "h", head: "cli" },
    effects: [],
    retry: { retryable: true, safety: "reconcile-first" },
  } as CommandReceipt;
}

function queue(harness: string): string {
  const id = mintRunId();
  const written = append(runsLedger(harness), {
    id,
    state: "queued",
    at: new Date(NOW).toISOString(),
    trigger: "api",
    tenant: "acme",
  });
  if (!written.ok) throw new Error(written.reason);
  return id;
}

function setUp(
  extra: {
    readonly revokers?: readonly RetireRevoker[];
    readonly sessionRoot?: string | null;
  } = {},
) {
  const hangarRoot = tempDir("control-service-home-");
  const harness = tempDir("control-service-harness-");
  const registry = openHangarRegistry({
    root: join(tempDir("control-service-registry-"), "registry"),
    env: {},
  });
  const row = registry.upsert({ dir: harness, specName: "concierge", target: "channel" });
  const receipt = retireReceipt();
  const steps = retireSteps({
    harnessDir: harness,
    harnessId: row.id,
    hangarRoot,
    receipt,
    stop: false,
    now: () => NOW,
    probe: fakeProbe(),
    registry,
    holder: { pid: 1, host: "h" },
    ...(extra.revokers !== undefined ? { revokers: extra.revokers } : {}),
    ...("sessionRoot" in extra ? { sessionRoot: extra.sessionRoot } : {}),
  });
  return { hangarRoot, harness, registry, row, receipt, steps };
}

describe("retire with the sessions folder outside the harness", () => {
  test("expires no approval there, says so, and leaves the folder as it was", async () => {
    const s = setUp();
    const parked = await park(s.harness, "Write", { path: "out.txt" });
    const sessions = join(s.harness, ".crewhaus", "sessions");
    const other = tempDir("control-service-harness-b-");
    mkdirSync(join(other, ".crewhaus"), { recursive: true });
    const moved = join(other, ".crewhaus", "sessions");
    renameSync(sessions, moved);
    try {
      symlinkSync(moved, sessions, "dir");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    const before = [...treeBytes(moved)];
    expect(await s.steps.expireDecisions()).toMatchObject({ ok: true });
    expect(s.steps.effects()).toContainEqual({
      kind: "retire.approvals",
      status: "skipped",
      observed: "sessions folder outside the harness",
    });
    expect([...treeBytes(moved)]).toEqual(before);
    const store = createPendingApprovalStore({ rootDir: moved, now: () => new Date(NOW) });
    expect((await store.list()).map((r) => r.id)).toEqual([parked.id]);
  });

  test("a session root given as unreachable expires nothing", async () => {
    const s = setUp({ sessionRoot: null });
    await park(s.harness, "Write", { path: "out.txt" });
    const sessions = join(s.harness, ".crewhaus", "sessions");
    const before = [...treeBytes(sessions)];
    expect(await s.steps.expireDecisions()).toMatchObject({ ok: true });
    expect(s.steps.effects().map((e) => [e.kind, e.status])).toEqual([
      ["retire.approvals", "skipped"],
    ]);
    expect([...treeBytes(sessions)]).toEqual(before);
  });
});

describe("retire's own steps", () => {
  test("disable, queued runs, approvals, standing rules, the lifecycle line and the registry row", async () => {
    const s = setUp();
    const queued = queue(s.harness);
    const parked = await park(s.harness, "Write", { path: "out.txt" });
    const rule = await createStandingRule({
      harnessDir: s.harness,
      tool: "Write",
      pattern: "Write(out.txt)",
      createdBy: ACTOR,
      reason: "approval",
      expiresAt: new Date(NOW + 86_400_000).toISOString(),
      now: NOW,
    } as never);
    expect(rule.ok).toBe(true);

    expect(await s.steps.stopAndDisable()).toMatchObject({ ok: true });
    const operator = readOperatorRecord.refresh(s.harness);
    expect(operator).toMatchObject({
      state: "present",
      record: { deployment: { disabled: true, by: ACTOR, cmd: s.receipt.id } },
    });

    expect(await s.steps.cancelQueuedRuns()).toMatchObject({ ok: true });
    const runs = foldStates(runsLedger(s.harness));
    if (!runs.ok) throw new Error(runs.reason);
    expect(runs.objects.get(queued)?.state).toBe("cancelled");
    expect(existsSync(join(s.harness, ".crewhaus", "run", "control", "claims"))).toBe(true);

    expect(await s.steps.expireDecisions()).toMatchObject({ ok: true });
    const store = createPendingApprovalStore({ rootDir: join(s.harness, ".crewhaus", "sessions") });
    expect(
      (
        await store.decide(parked.id, { choice: "grant", actor: {} }, {
          authorize: () => ({ ok: true }),
        } as never)
      ).outcome,
    ).toBe("expired");
    const logDir = join(s.harness, ".crewhaus", "sessions", "approvals.d", "decisions");
    const decisionLog = readdirSync(logDir)
      .map((name) => readFileSync(join(logDir, name), "utf8"))
      .join("");
    expect(decisionLog).toContain('"reason":"retired"');

    expect(await s.steps.revokeStandingRules()).toMatchObject({ ok: true });
    const rules = readStandingRules(s.harness);
    expect(rules.state === "present" ? rules.rows.map((r) => r.state) : []).toEqual(["revoked"]);

    expect(await s.steps.revokeConnections()).toMatchObject({ ok: true });
    expect(await s.steps.recordLifecycle()).toMatchObject({ ok: true });
    const lines = readFileSync(join(s.hangarRoot, LIFECYCLE_FILE), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l));
    expect(lines).toEqual([
      {
        type: "harness.retired",
        harness: s.row.id,
        at: new Date(NOW).toISOString(),
        by: ACTOR,
        cmd: s.receipt.id,
      },
    ]);
    expect(await s.steps.archiveRegistryRow()).toMatchObject({ ok: true });
    expect(s.registry.get(s.row.id)?.archived).toEqual({
      at: new Date(NOW).toISOString(),
      by: ACTOR,
      cmd: s.receipt.id,
    });

    expect(s.steps.effects().map((e) => [e.kind, e.status])).toEqual([
      ["retire.disable", "done"],
      ["retire.runs", "done"],
      ["retire.approvals", "done"],
      ["retire.rules", "done"],
      ["retire.connections", "skipped"],
      ["retire.lifecycle", "done"],
      ["retire.registry", "done"],
    ]);

    const ctx = { harnessDir: s.harness, probe: fakeProbe(), now: () => NOW };
    expect(await reconcileRetire(s.receipt, { ...ctx, hangarRoot: s.hangarRoot })).toBe("done");
    expect(await reconcileRetire(retireReceipt(), { ...ctx, hangarRoot: s.hangarRoot })).toBe(
      "unknown",
    );
    expect(await reconcileRetire(s.receipt, ctx)).toBe("unknown");
  });

  test("a queued run whose claim another process holds is left queued, and the step fails", async () => {
    const s = setUp();
    const queued = queue(s.harness);
    const held = publishClaim(runsLedger(s.harness), `run/${queued}`, { pid: 99, host: "h" });
    expect(held.ok).toBe(true);
    const outcome = await s.steps.cancelQueuedRuns();
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain("already running");
    const runs = foldStates(runsLedger(s.harness));
    if (!runs.ok) throw new Error(runs.reason);
    expect(runs.objects.get(queued)?.state).toBe("queued");
    expect(s.steps.effects()).toEqual([
      { kind: "retire.runs", status: "failed", observed: "0 cancelled", note: "already running" },
    ]);
  });

  test("with --stop the head's stop runs first; a stop that fails disables nothing", async () => {
    const s = setUp();
    const calls: string[] = [];
    const stopping = retireSteps({
      harnessDir: s.harness,
      hangarRoot: s.hangarRoot,
      receipt: s.receipt,
      stop: true,
      stopDaemon: async () => {
        calls.push(readOperatorRecord.refresh(s.harness).state);
        return { ok: false, detail: "not adopted" };
      },
      now: () => NOW,
    });
    expect(await stopping.stopAndDisable()).toEqual({
      step: "stopAndDisable",
      ok: false,
      detail: "not adopted",
    });
    expect(calls).toEqual(["absent"]);
    expect(readOperatorRecord.refresh(s.harness)).toEqual({ state: "absent" });
  });

  test("after the archive took its state, the harness is disabled where it lives again", async () => {
    const s = setUp();
    expect(await s.steps.stopAndDisable()).toMatchObject({ ok: true });
    // The archive moves `.crewhaus`, operator record and all.
    rmSync(join(s.harness, ".crewhaus"), { recursive: true, force: true });
    expect(readOperatorRecord.refresh(s.harness)).toEqual({ state: "absent" });
    expect(await s.steps.keepDisabled()).toMatchObject({ step: "keepDisabled", ok: true });
    expect(readOperatorRecord.refresh(s.harness)).toMatchObject({
      state: "present",
      record: {
        rev: 1,
        desired: "stopped",
        deployment: { disabled: true, by: ACTOR, cmd: s.receipt.id },
      },
    });
    expect(s.steps.effects().map((e) => [e.kind, e.status, e.observed])).toEqual([
      ["retire.disable", "done", "rev 1"],
      ["retire.keep-disabled", "done", "rev 1"],
    ]);
  });

  test("a live record that can't be read is left alone, and the step says so", async () => {
    const s = setUp();
    mkdirSync(join(s.harness, ".crewhaus", "run", "control", "operator.json"), {
      recursive: true,
    });
    const outcome = await s.steps.keepDisabled();
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain("crewhaus daemon disable");
    expect(s.steps.effects()).toEqual([{ kind: "retire.keep-disabled", status: "failed" }]);
  });

  test("with the shipped revokers, a harness that has nothing to end still says to revoke its connections", async () => {
    const s = setUp({ revokers: retireRevokers(AREA_RUNTIMES) });
    expect(retireRevokers(AREA_RUNTIMES).length).toBeGreaterThan(0);
    const outcome = await s.steps.revokeConnections();
    expect(outcome).toMatchObject({ ok: true });
    expect(outcome.detail).toBe(
      "none are registered here; revoke this harness's channel and service credentials where they were issued",
    );
    expect(s.steps.effects().map((e) => [e.kind, e.status])).toEqual([
      ["retire.connections", "skipped"],
    ]);
  });

  test("a revoker that ends something keeps the connections guidance unless it ends connections", async () => {
    const ending: RetireRevoker = {
      name: "rules",
      plan: async () => [],
      revoke: async () => [{ kind: "retire.rules-extra", status: "done", observed: "1 revoked" }],
    };
    const s = setUp({ revokers: [ending] });
    const outcome = await s.steps.revokeConnections();
    expect(outcome.detail).toContain(
      "revoke this harness's channel and service credentials where they were issued",
    );
    expect(s.steps.effects().map((e) => [e.kind, e.status])).toEqual([
      ["retire.rules-extra", "done"],
      ["retire.connections", "skipped"],
    ]);
    const t = setUp({ revokers: [{ ...ending, connections: true }] });
    expect((await t.steps.revokeConnections()).detail).toBe("1 revoker(s) ran");
  });

  test("an unregistered harness's row is skipped", async () => {
    const s = setUp();
    const other = retireSteps({
      harnessDir: tempDir(),
      hangarRoot: s.hangarRoot,
      receipt: s.receipt,
      stop: false,
      now: () => NOW,
      registry: s.registry,
    });
    expect(await other.archiveRegistryRow()).toMatchObject({ ok: true });
    expect(other.effects()).toEqual([
      { kind: "retire.registry", status: "skipped", note: "not registered" },
    ]);
  });

  test("retire marks only the registry row of its own directory", async () => {
    const s = setUp();
    // A directory with no row of its own, given another harness's id: no row is archived.
    const elsewhere = retireSteps({
      harnessDir: tempDir("control-service-copy-"),
      harnessId: s.row.id,
      hangarRoot: s.hangarRoot,
      receipt: s.receipt,
      stop: false,
      now: () => NOW,
      registry: s.registry,
    });
    expect(await elsewhere.archiveRegistryRow()).toEqual({
      step: "archiveRegistryRow",
      ok: true,
      detail: "not registered in Home",
    });
    expect(elsewhere.effects()).toEqual([
      { kind: "retire.registry", status: "skipped", note: "not registered" },
    ]);
    expect(s.registry.get(s.row.id)?.archived).toBeUndefined();
    // Its own row, matched by its directory, is archived.
    expect(await s.steps.archiveRegistryRow()).toMatchObject({ ok: true });
    expect(s.registry.get(s.row.id)?.archived?.cmd).toBe(s.receipt.id);
  });

  test("a directory's row that carries another id than the harness's own is left as it is", async () => {
    const s = setUp();
    const other = s.registry.upsert({
      dir: tempDir("control-service-other-"),
      specName: "other",
      target: "channel",
    });
    const mismatched = retireSteps({
      harnessDir: s.harness,
      harnessId: other.id,
      hangarRoot: s.hangarRoot,
      receipt: s.receipt,
      stop: false,
      now: () => NOW,
      registry: s.registry,
    });
    expect(await mismatched.archiveRegistryRow()).toMatchObject({
      ok: true,
      detail: "not registered in Home",
    });
    expect(mismatched.effects()).toEqual([
      { kind: "retire.registry", status: "skipped", note: "not registered" },
    ]);
    expect(s.registry.get(s.row.id)?.archived).toBeUndefined();
    expect(s.registry.get(other.id)?.archived).toBeUndefined();
  });
});

describe("retiring a harness Home issued a GitHub token to", () => {
  for (const confirmed of [true, false]) {
    const end = confirmed
      ? "one revoke request, no lease file and no binding on Home's side"
      : "a token GitHub did not confirm over fails the step, naming it and its time";
    test(end, async () => {
      const fake = fakeGitHub();
      try {
        const seeded = await seedHome(fake);
        await refreshLeases({ ...seeded, harnesses: [{ id: HARNESS_ID, dir: seeded.harnessDir }] });
        const { home } = interrupting(seeded, {
          match: REVOKE,
          ...(confirmed ? {} : { answer: () => new Response(null, { status: 502 }) }),
        });
        const steps = retireSteps({
          harnessDir: home.harnessDir,
          harnessId: HARNESS_ID,
          hangarRoot: home.hangarRoot,
          receipt: retireReceipt(),
          stop: false,
          now: () => NOW,
          probe: fakeProbe(),
          holder: { pid: 1, host: "h" },
          revokers: retireRevokers(AREA_RUNTIMES),
          github: { secrets: home.secrets, ports: home.ports },
        });
        const lease = join(home.harnessDir, leasePathOf("app"));
        expect(existsSync(lease)).toBe(true);
        const answer = await steps.revokeConnections();
        const revokes = fake.requests().filter((r) => r === "DELETE /installation/token");
        expect(existsSync(lease)).toBe(false);
        const left = readHomeInstallationBindings(home.hangarRoot);
        if (left.state === "unreadable") throw new Error(left.reason);
        expect(left.state === "present" ? left.bindings[HARNESS_ID] : undefined).toBeUndefined();
        if (confirmed) {
          expect(answer).toMatchObject({ ok: true });
          expect(revokes).toHaveLength(1);
          expect(fake.revokedTokens()).toEqual([fake.issuedTokens()[0]?.token as string]);
        } else {
          expect(answer).toMatchObject({ ok: false });
          expect(JSON.stringify(answer)).toContain(
            `It is valid until ${timeOf(fake.issuedTokens()[0])}.`,
          );
        }
      } finally {
        await fake.stop();
        removeRoots();
      }
    }, 20_000); // A whole Home and its app are made, and a loopback GitHub is asked.
  }
});
