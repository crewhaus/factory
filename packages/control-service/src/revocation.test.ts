/**
 * Revoking access settles what it left: queued runs cancelled, accepted commands refused,
 * unused approvals asked again, running runs listed or stopped, standing rules listed, over
 * real access records and real run ledgers, with the authority check Home itself passes.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type CommandReceipt, mintId, mintRunId } from "@crewhaus/control-contract";
import * as records from "@crewhaus/control-records";
import {
  type ActionDecisionRow,
  append,
  casAppend,
  decisionsLedger,
  openActionDecision,
  publishClaim,
  readActionDecisions,
  runsLedger,
} from "@crewhaus/control-records";
import {
  type PendingApproval,
  allowSingleOwner,
  createPendingApprovalStore,
  foldReadOnly,
  generateApprovalId,
  hashApprovalInput,
} from "@crewhaus/session-store";
import { isCredentialKey } from "@crewhaus/spec-patch";
import { reask } from "./delegations";
import { commandsLedgerOf, workspaceCommandsLedger } from "./ledgers";
import { expireQueuedRuns } from "./recovery";
import { AUTHORITY_REVOKED } from "./refusal";
import {
  NOT_STOPPED_FAILED,
  NOT_STOPPED_NO_RECEIPT,
  NOT_STOPPED_OFFLINE,
  SWEEP_NOT_MADE,
  SWEPT_FILE,
  harnessesAway,
  harnessesToSweep,
  runsNotChecked,
  runsNotStopped,
  settledCounts,
  sweepWasMade,
} from "./revocation";
import type { RunHome } from "./runs";
import {
  BOOTED,
  HOST,
  ACCESS_HRN as HRN,
  type AccessHome as Home,
  NOW,
  accessHome as home,
  addMember as member,
  ok,
  plantReceipt,
  removeTempDirs,
  removeMember as removed,
  rowsOf,
  signIn,
  tempDir,
} from "./test-helpers";

afterAll(removeTempDirs);
const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const at = (ms: number) => new Date(ms).toISOString();

/** A run row on the harness's run ledger, as a queue or a start writes it. */
function runRow(dir: string, row: Record<string, unknown>): string {
  const id = (row["id"] as string | undefined) ?? mintRunId();
  const answer = append(runsLedger(dir), {
    trigger: { kind: "api" },
    at: at(NOW - 60_000),
    ...row,
    id,
  });
  if (!answer.ok) throw new Error(answer.code);
  return id;
}

function runState(dir: string, id: string): Record<string, unknown> | undefined {
  const fold = records.foldStates(runsLedger(dir));
  if (!fold.ok) throw new Error(fold.reason);
  return fold.objects.get(id)?.record as Record<string, unknown> | undefined;
}

function revokingReceipt(h: Home): CommandReceipt {
  return {
    id: mintId("cmd"),
    v: 1,
    kind: "access.members.remove",
    target: "home/cmd/x",
    actor: h.owner,
    via: "home",
    fingerprint: "f",
    state: "accepted",
    acceptedAt: at(NOW),
    effects: [],
    retry: { retryable: true, safety: "idempotent" },
  };
}

describe("the sweep", () => {
  test("revoking a service cancels its queued runs and lists the one running; asked to, it stops it", async () => {
    for (const stopRunning of [false, true]) {
      const h = await home();
      const minted = ok(
        await h.access.mintServiceToken(
          { principal: h.owner },
          { service: "portal", permissions: ["h.run.submit"], harnesses: [HRN] },
        ),
      );
      const by = { by: minted.principal, byCredential: minted.token.id };
      const queued = [1, 2, 3].map(() => runRow(h.r.harness, { state: "queued", ...by }));
      const running = runRow(h.r.harness, { state: "running", ...by });
      const changes = await removed(h, minted.principal);
      const stopped: string[] = [];
      const answer = await h.r.service.revocations.sweep(
        { changes },
        {
          actor: h.owner,
          receipt: revokingReceipt(h),
          stopRunning,
          runHomeOf: () => ({
            stopRunJob: async (_dir, runId) => {
              stopped.push(runId);
              return true;
            },
          }),
        },
      );
      for (const id of queued) {
        expect(runState(h.r.harness, id)).toMatchObject({
          state: "cancelled",
          reason: "authority-revoked",
          by: h.owner,
        });
      }
      const counts = settledCounts(answer.effects);
      expect(counts.queuedRuns).toBe(3);
      if (stopRunning) {
        expect(stopped.filter((id) => id === running)).toHaveLength(1);
        expect(counts.stoppedRuns).toBe(1);
        expect(counts.runningRuns).toBe(0);
      } else {
        expect(stopped.filter((id) => id === running)).toHaveLength(0);
        expect(counts.runningRuns).toBe(1);
        expect(answer.effects).toContainEqual({
          kind: "run",
          ref: `${HRN}/run/${running}`,
          status: "skipped",
          note: "still-running",
        });
      }
    }
  });

  test("a queued run whose creator still holds h.run.submit through another grant is untouched", async () => {
    const h = await home();
    const onHarness = await member(h, "Ana");
    ok(
      await h.access.grant(
        { principal: h.owner },
        { member: onHarness.principal, role: "operator", scope: "home" },
      ),
    );
    const run = runRow(h.r.harness, { state: "queued", by: onHarness.principal });
    const done = await h.access.revoke({ principal: h.owner }, onHarness.grant.id);
    if (!done.ok) throw new Error(done.reason);
    const answer = await h.r.service.revocations.sweep(
      { changes: done.changes },
      { actor: h.owner, receipt: revokingReceipt(h) },
    );
    expect(runState(h.r.harness, run)?.["state"]).toBe("queued");
    expect(settledCounts(answer.effects).queuedRuns).toBe(0);
  });

  test("a queued run the follower already claimed is reported already-started, not cancelled", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const run = runRow(h.r.harness, { state: "queued", by: ana.principal });
    expect(publishClaim(runsLedger(h.r.harness), `run/${run}`, { pid: 1, host: "x" }).ok).toBe(
      true,
    );
    const answer = await h.r.service.revocations.sweep(
      { changes: await removed(h, ana.principal) },
      { actor: h.owner, receipt: revokingReceipt(h) },
    );
    expect(runState(h.r.harness, run)?.["state"]).toBe("queued");
    expect(answer.effects).toContainEqual({
      kind: "run",
      ref: `${HRN}/run/${run}`,
      status: "skipped",
      note: "already-started",
    });
  });

  test("an accepted command of a removed member is refused; the owner's is untouched", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const ledger = commandsLedgerOf(h.r.harness);
    const recent = at(NOW - 60_000);
    plantReceipt(ledger, {
      id: "cmd_01jc00000000000000000000f1",
      actor: ana.principal,
      acceptedAt: recent,
    });
    plantReceipt(ledger, {
      id: "cmd_01jc00000000000000000000f2",
      actor: h.owner,
      acceptedAt: recent,
    });
    const answer = await h.r.service.revocations.sweep(
      { changes: await removed(h, ana.principal) },
      { actor: h.owner, receipt: revokingReceipt(h) },
    );
    const refused = h.r.service.commands.get(ledger, "cmd_01jc00000000000000000000f1");
    expect([refused?.state, refused?.outcome]).toEqual(["rejected", AUTHORITY_REVOKED]);
    expect(h.r.service.commands.get(ledger, "cmd_01jc00000000000000000000f2")?.state).toBe(
      "accepted",
    );
    expect(settledCounts(answer.effects).acceptedCommands).toBe(1);
  });

  test("a queued job's accepted receipt is refused while the process that queued it is alive", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const ledger = commandsLedgerOf(h.r.harness);
    const id = "cmd_01jc00000000000000000000f5";
    plantReceipt(ledger, {
      id,
      kind: "controls.stop",
      actor: ana.principal,
      acceptedAt: at(NOW - 60_000),
      // This Home's own stamp, as a submit writes it.
      executor: { pid: 1000, startedAt: at(BOOTED + 1000), host: HOST, head: "server" },
      effects: [{ kind: "job", status: "unknown" }],
    });
    const answer = await h.r.service.revocations.sweep(
      { changes: await removed(h, ana.principal) },
      { actor: h.owner, receipt: revokingReceipt(h) },
    );
    const refused = h.r.service.commands.get(ledger, id);
    expect([refused?.state, refused?.outcome]).toEqual(["rejected", AUTHORITY_REVOKED]);
    expect(settledCounts(answer.effects).acceptedCommands).toBe(1);
  });

  test("a member demoted to viewer has their unused approval asked again", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const root = join(h.r.harness, ".crewhaus", "sessions");
    mkdirSync(root, { recursive: true });
    const store = createPendingApprovalStore({ rootDir: root });
    const input = { path: "/work/out.txt" };
    const record: PendingApproval = {
      id: generateApprovalId(),
      toolName: "Write",
      inputHash: hashApprovalInput("Write", input),
      input,
      runId: "run_x",
      sessionId: "sess_x",
      surface: "single-turn",
      createdAt: new Date().toISOString(),
    };
    await store.persist(record);
    const decided = await store.decide(
      record.id,
      { choice: "grant", actor: { principal: ana.principal } },
      { authorize: () => ({ ok: true, principal: ana.principal }) },
    );
    expect(decided.outcome).toBe("decided");
    // Demoted: the operator grant ends and a viewer grant takes its place.
    ok(
      await h.access.grant(
        { principal: h.owner },
        { member: ana.principal, role: "viewer", scope: `harness:${HRN}` },
      ),
    );
    const done = await h.access.revoke({ principal: h.owner }, ana.grant.id);
    if (!done.ok) throw new Error(done.reason);
    const answer = await h.r.service.revocations.sweep(
      { changes: done.changes },
      { actor: h.owner, receipt: revokingReceipt(h) },
    );
    expect(settledCounts(answer.effects).unusedGrants).toBe(1);
    const after = foldReadOnly(root).records;
    const old = after.find((r) => r.id === record.id);
    expect(old?.supersededReason).toBe("decider-revoked");
    const fresh = after.find((r) => r.id === old?.supersededBy);
    expect(fresh?.decision).toBeUndefined();
    // A store a person reaches cannot record that reason.
    await expect(
      store.supersede(
        fresh?.id as string,
        { actor: { principal: h.owner }, reason: "decider-revoked" },
        { authorize: allowSingleOwner },
      ),
    ).rejects.toThrow("not a reason to supersede");
  });

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "every unused approval of theirs is asked again, also while no line can be written",
    async () => {
      const h = await home();
      const ana = await member(h, "Ana");
      const root = join(h.r.harness, ".crewhaus", "sessions");
      mkdirSync(root, { recursive: true });
      const store = createPendingApprovalStore({ rootDir: root });
      const grants: string[] = [];
      for (const path of ["/work/a.txt", "/work/b.txt", "/work/c.txt"]) {
        const input = { path };
        const id = generateApprovalId();
        grants.push(id);
        await store.persist({
          id,
          toolName: "Write",
          inputHash: hashApprovalInput("Write", input),
          input,
          runId: "run_x",
          sessionId: "sess_x",
          surface: "single-turn",
          createdAt: new Date().toISOString(),
        });
        await store.decide(
          id,
          { choice: "grant", actor: { principal: ana.principal } },
          { authorize: () => ({ ok: true, principal: ana.principal }) },
        );
      }
      const done = await h.access.revoke({ principal: h.owner }, ana.grant.id);
      if (!done.ok) throw new Error(done.reason);
      const files = ["approvals.jsonl", join("approvals.d", "decisions", "000001.jsonl")];
      for (const file of files) chmodSync(join(root, file), 0o400);
      const answer = await h.r.service.revocations
        .sweep({ changes: done.changes }, { actor: h.owner, receipt: revokingReceipt(h) })
        .finally(() => {
          for (const file of files) chmodSync(join(root, file), 0o600);
        });
      expect(answer.effects.filter((e) => e.kind === "decision")).toEqual(
        grants.map((ref) => ({ kind: "decision", ref, status: "done", observed: "asked again" })),
      );
      const reasons = () =>
        grants.map((id) => foldReadOnly(root).records.find((r) => r.id === id)?.supersededReason);
      expect(reasons()).toEqual(["decider-revoked", "decider-revoked", "decider-revoked"]);
      const waiting = foldReadOnly(root).records.filter((r) => r.supersededBy === undefined);
      expect(waiting.map((r) => r.supersedes?.id).sort()).toEqual([...grants].sort());
    },
  );

  test("a sweep made again asks again what the first one could not", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const root = join(h.r.harness, ".crewhaus", "sessions");
    mkdirSync(root, { recursive: true });
    const store = createPendingApprovalStore({ rootDir: root });
    const grants: string[] = [];
    for (const path of ["/work/a.txt", "/work/b.txt"]) {
      const id = generateApprovalId();
      grants.push(id);
      await store.persist({
        id,
        toolName: "Write",
        inputHash: hashApprovalInput("Write", { path }),
        runId: "run_x",
        sessionId: "sess_x",
        surface: "single-turn",
        createdAt: new Date().toISOString(),
      });
      await store.decide(
        id,
        { choice: "grant", actor: { principal: ana.principal } },
        { authorize: () => ({ ok: true, principal: ana.principal }) },
      );
    }
    const done = await h.access.revoke({ principal: h.owner }, ana.grant.id);
    if (!done.ok) throw new Error(done.reason);
    const sweep = async () => {
      const by = { actor: h.owner, receipt: revokingReceipt(h) };
      const answer = await h.r.service.revocations.sweep({ changes: done.changes }, by);
      return answer.effects.filter((e) => e.kind === "decision").map((e) => [e.ref, e.status]);
    };
    const blocked = join(root, "approvals.d", "claims", "supersede", `${grants[0]}.json`);
    mkdirSync(blocked, { recursive: true });
    const warned = spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await sweep()).toEqual([
      [grants[0], "failed"],
      [grants[1], "done"],
    ]);
    warned.mockRestore();
    rmSync(blocked, { recursive: true });
    expect(await sweep()).toEqual([[grants[0], "done"]]);
    expect(await sweep()).toEqual([]);
  });

  test("the catch-up comes back until every approval of theirs is asked again", async () => {
    const h = await home();
    const [ana, ben] = [await member(h, "Ana"), await member(h, "Ben")];
    const root = join(h.r.harness, ".crewhaus", "sessions");
    mkdirSync(root, { recursive: true });
    const store = createPendingApprovalStore({ rootDir: root });
    const id = generateApprovalId();
    await store.persist({
      id,
      toolName: "Write",
      inputHash: hashApprovalInput("Write", { path: "/work/a.txt" }),
      runId: "run_x",
      sessionId: "sess_x",
      surface: "single-turn",
      createdAt: new Date().toISOString(),
    });
    await store.decide(
      id,
      { choice: "grant", actor: { principal: ana.principal } },
      { authorize: () => ({ ok: true, principal: ana.principal }) },
    );
    const { revocations } = h.r.service;
    expect((await revocations.catchUp()).swept).toBe(true);
    const revoke = async (grant: string) => {
      const done = await h.access.revoke({ principal: h.owner }, grant);
      if (!done.ok) throw new Error(done.reason);
    };
    const blocked = join(root, "approvals.d", "claims", "supersede", `${id}.json`);
    mkdirSync(blocked, { recursive: true });
    const decisions = async () => {
      const caught = await revocations.catchUp();
      if (!caught.swept) return "nothing to sweep";
      return caught.effects.filter((e) => e.kind === "decision").map((e) => [e.ref, e.status]);
    };
    await revoke(ana.grant.id);
    expect(await decisions()).toEqual([[id, "failed"]]);
    expect(await decisions()).toEqual([[id, "failed"]]);
    // A change of someone else's access in between does not narrow what is swept again.
    await revoke(ben.grant.id);
    expect(await decisions()).toEqual([[id, "failed"]]);
    // Said once, however often it comes back.
    expect(h.r.warnings.filter((text) => text.includes("asked again"))).toHaveLength(1);
    rmSync(blocked, { recursive: true });
    expect(await decisions()).toEqual([[id, "done"]]);
    expect(await decisions()).toEqual("nothing to sweep");
    const record = foldReadOnly(root).records.find((r) => r.id === id);
    expect(record?.supersededReason).toBe("decider-revoked");
  });

  /** An approval of `who`, not used yet, in the harness's own sessions. */
  async function unused(h: Home, who: string): Promise<{ readonly root: string; id: string }> {
    const root = join(h.r.harness, ".crewhaus", "sessions");
    mkdirSync(root, { recursive: true });
    const store = createPendingApprovalStore({ rootDir: root });
    const id = generateApprovalId();
    await store.persist({
      id,
      toolName: "Write",
      inputHash: hashApprovalInput("Write", { path: "/work/a.txt" }),
      runId: "run_x",
      sessionId: "sess_x",
      surface: "single-turn",
      createdAt: new Date().toISOString(),
    });
    const by = { choice: "grant", actor: { principal: who } } as const;
    await store.decide(id, by, { authorize: () => ({ ok: true, principal: who }) });
    return { root, id };
  }

  test("a catch-up that was cut off is made again whole, whatever changed since", async () => {
    const h = await home();
    const [ana, ben] = [await member(h, "Ana"), await member(h, "Ben")];
    const { root, id } = await unused(h, ana.principal);
    const { revocations } = h.r.service;
    expect((await revocations.catchUp()).swept).toBe(true);
    await h.access.revoke({ principal: h.owner }, ana.grant.id);
    const cut = {
      get id(): string {
        throw new Error("cut off");
      },
      dir: tempDir("revocation-cut-"),
      groups: [],
    };
    h.harnesses.unshift(cut);
    await expect(revocations.catchUp()).rejects.toThrow("cut off");
    h.harnesses.shift();
    await h.access.revoke({ principal: h.owner }, ben.grant.id);
    expect(await revocations.catchUp()).toMatchObject({
      effects: expect.arrayContaining([
        { kind: "decision", ref: id, status: "done", observed: "asked again" },
      ]),
    });
    const record = foldReadOnly(root).records.find((r) => r.id === id);
    expect(record?.supersededReason).toBe("decider-revoked");
  });

  // A folder's mode stops no one on Windows, and root opens whatever a mode says.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "sessions that can't be opened are not taken for no approvals: the catch-up comes back to them",
    async () => {
      const h = await home();
      const ana = await member(h, "Ana");
      const { root, id } = await unused(h, ana.principal);
      const { revocations } = h.r.service;
      await revocations.catchUp();
      await h.access.revoke({ principal: h.owner }, ana.grant.id);
      chmodSync(root, 0);
      const closed = await revocations.catchUp().finally(() => chmodSync(root, 0o700));
      expect(closed).toMatchObject({
        effects: [{ kind: "harness", ref: HRN, status: "unknown" }],
      });
      expect(await revocations.catchUp()).toMatchObject({
        effects: [{ kind: "decision", ref: id, status: "done", observed: "asked again" }],
      });
      expect(await revocations.catchUp()).toEqual({ swept: false });
    },
  );

  /** A merge decision granted by `by`, or left waiting; answers its id. */
  async function mergeGrant(
    h: Home,
    by?: string,
    more: Partial<ActionDecisionRow> = {},
    kind: ActionDecisionRow["kind"] = "merge",
  ) {
    const opened = await openActionDecision(h.r.harness, {
      kind,
      subject: { ref: `${HRN}/work/${mintId("wi")}`, revision: `sha256:${"a".repeat(64)}` },
      requiredClass: "maintainer",
      proposedBy: "sys:outcomes",
      now: NOW - 60_000,
    });
    if (!opened.ok) throw new Error(opened.reason);
    if (by !== undefined) {
      const granted = await casAppend(decisionsLedger(h.r.harness), opened.row.id, "pending", {
        ...opened.row,
        state: "granted",
        decision: "grant",
        decidedAt: at(NOW - 30_000),
        decidedByPrincipal: by,
        ...more,
      } as never);
      expect(granted).toMatchObject({ ok: true, applied: true });
    }
    return opened.row.id;
  }
  const mergeRows = (h: Home) => {
    const read = readActionDecisions(h.r.harness);
    return read.state === "present" ? read.rows : [];
  };
  const askedAgain = (id: string) => ({
    kind: "decision",
    ref: id,
    status: "done",
    observed: "asked again",
  });

  test("a merge a removed or lowered member granted is asked again at its revision, once", async () => {
    for (const [how, by] of [
      ["removed", "catch-up"],
      ["lowered", "catch-up"],
      ["removed", "sweep"],
    ]) {
      const h = await home();
      const ana = await member(h, "Ana", "maintainer");
      const id = await mergeGrant(h, ana.principal);
      const { revocations } = h.r.service;
      // While they may still decide it, it stands.
      expect((await revocations.catchUp()).swept).toBe(true);
      expect(mergeRows(h).map((r) => r.state)).toEqual(["granted"]);
      let changes = [] as Awaited<ReturnType<typeof removed>>;
      if (how === "removed") changes = await removed(h, ana.principal);
      else {
        ok(
          await h.access.grant(
            { principal: h.owner },
            { member: ana.principal, role: "operator", scope: `harness:${HRN}` },
          ),
        );
        expect(await h.access.revoke({ principal: h.owner }, ana.grant.id)).toMatchObject({
          ok: true,
        });
      }
      const pass = async () =>
        by === "sweep"
          ? await revocations.sweep({ changes }, { actor: h.owner, receipt: revokingReceipt(h) })
          : await revocations.catchUp();
      const first = await pass();
      expect(first).toMatchObject({ effects: [askedAgain(id)] });
      const [old, fresh, ...more] = mergeRows(h);
      expect(more).toEqual([]);
      expect(old).toMatchObject({ state: "superseded", supersededReason: "decider-revoked" });
      expect(old?.supersededBy).toBe(fresh?.id as string);
      expect(fresh).toMatchObject({ state: "pending", subject: old?.subject as never });
      // Made again, whole or not, it adds nothing.
      await pass();
      await revocations.sweep({ all: true }, { actor: h.owner });
      expect(mergeRows(h).map((r) => r.state)).toEqual(["superseded", "pending"]);
    }
  });

  test("a rollout a removed member granted is asked again at its revision", async () => {
    const h = await home();
    const ana = await member(h, "Ana", "maintainer");
    const id = await mergeGrant(h, ana.principal, {}, "rollout");
    const changes = await removed(h, ana.principal);
    const by = { actor: h.owner, receipt: revokingReceipt(h) };
    const { effects } = await h.r.service.revocations.sweep({ changes }, by);
    expect(effects).toEqual([askedAgain(id)]);
    const [old, fresh, ...more] = mergeRows(h);
    expect(more).toEqual([]);
    expect(old).toMatchObject({ id, state: "superseded", supersededReason: "decider-revoked" });
    expect(fresh).toMatchObject({
      kind: "rollout",
      state: "pending",
      subject: old?.subject as never,
    });
  });

  test("where the agreement leaves shipping to the owner, a maintainer's merge grant is asked again", async () => {
    const h = await home();
    const ana = await member(h, "Ana", "maintainer");
    const { grant } = ok(
      await h.access.grant(
        { principal: h.owner },
        { member: ana.principal, role: "operator", scope: `harness:${HRN}` },
      ),
    );
    const id = await mergeGrant(h, ana.principal);
    const { revocations } = h.r.service;
    expect(await revocations.catchUp()).toMatchObject({ effects: [] });
    // The row asks for a maintainer, which she stays; the agreement in force asks for the owner.
    const dep = {
      id: mintId("dep"),
      harness: HRN,
      artifact: { digest: "d".repeat(64), shape: "cli", entry: "dist/agent.ts" },
      policyRevision: `sha256:${"1".repeat(64)}`,
      decisionPolicy: { ask: [], raises: { ship: "owner" } },
    };
    const deployments = records.deploymentsLedger(h.r.harness);
    await casAppend(deployments, dep.id, null, { ...dep, state: "prepared" } as never);
    const active = { ...dep, state: "active", activatedAt: at(NOW) };
    await casAppend(deployments, dep.id, "prepared", active as never);
    expect(await revocations.preview(grant.id, h.owner)).toMatchObject({ unusedGrants: 1 });
    expect(mergeRows(h).map((r) => r.state)).toEqual(["granted"]);
    ok(await h.access.revoke({ principal: h.owner }, grant.id));
    expect(await revocations.catchUp()).toMatchObject({ effects: [askedAgain(id)] });
    expect(mergeRows(h).map((r) => r.state)).toEqual(["superseded", "pending"]);
  });

  test("a merge grant whose maker may still decide, or that is used, over or a rule's, stands", async () => {
    const h = await home();
    const ana = await member(h, "Ana", "maintainer");
    const ben = await member(h, "Ben", "maintainer");
    await mergeGrant(h, ben.principal);
    await mergeGrant(h);
    const used = await mergeGrant(h, ana.principal);
    const row = mergeRows(h).find((r) => r.id === used) as ActionDecisionRow;
    await casAppend(decisionsLedger(h.r.harness), used, "granted", {
      ...row,
      state: "consumed",
      consumedAt: at(NOW - 20_000),
    } as never);
    await mergeGrant(h, ana.principal, { expiresAt: at(NOW - 1) });
    await mergeGrant(h, undefined);
    const byRule = await mergeGrant(h);
    expect(
      await h.r.service.decisions.resolveDelegated({
        harnessDir: h.r.harness,
        ref: byRule,
        delegation: { rule: mintId("rule"), revision: 1 },
        appliedBy: "sys:scheduler",
      }),
    ).toMatchObject({ outcome: "decided" });
    // Somebody these records never held is another Home's to settle.
    await mergeGrant(h, mintId("prn"));
    const before = JSON.stringify(rowsOf(decisionsLedger(h.r.harness)));
    const changes = await removed(h, ana.principal);
    const by = { actor: h.owner, receipt: revokingReceipt(h) };
    expect((await h.r.service.revocations.sweep({ changes }, by)).effects).toEqual([]);
    expect(await h.r.service.revocations.catchUp()).toMatchObject({ swept: true, effects: [] });
    expect(JSON.stringify(rowsOf(decisionsLedger(h.r.harness)))).toBe(before);
  });

  test("decisions that cannot be read leave their harness unknown, said once", async () => {
    const h = await home();
    const ana = await member(h, "Ana", "maintainer");
    await mergeGrant(h, ana.principal);
    const changes = await removed(h, ana.principal);
    const read = spyOn(records, "readActionDecisions").mockReturnValue({
      state: "unreadable",
      reason: "closed",
    } as never);
    spies.push(read);
    const by = { actor: h.owner, receipt: revokingReceipt(h) };
    expect((await h.r.service.revocations.sweep({ changes }, by)).effects).toEqual([
      { kind: "harness", ref: HRN, status: "unknown" },
    ]);
  });

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "a merge grant stands while it can't be asked again, and the catch-up comes back to it",
    async () => {
      const h = await home();
      const ana = await member(h, "Ana", "maintainer");
      const id = await mergeGrant(h, ana.principal);
      const { revocations } = h.r.service;
      await revocations.catchUp();
      await removed(h, ana.principal);
      const file = join(h.r.harness, records.segmentRel(decisionsLedger(h.r.harness).records, 1));
      chmodSync(file, 0o400);
      const failed = { effects: [{ kind: "decision", ref: id, status: "failed" }] };
      try {
        expect(await revocations.catchUp()).toMatchObject(failed);
        expect(await revocations.catchUp()).toMatchObject(failed);
        expect(mergeRows(h).map((r) => r.state)).toEqual(["granted"]);
      } finally {
        chmodSync(file, 0o600);
      }
      expect(await revocations.catchUp()).toMatchObject({ effects: [askedAgain(id)] });
      expect(mergeRows(h).map((r) => r.state)).toEqual(["superseded", "pending"]);
      expect(await revocations.catchUp()).toEqual({ swept: false });
    },
  );

  test("a merge spent before it could be asked again gets no second question", async () => {
    const h = await home();
    const ana = await member(h, "Ana", "maintainer");
    const id = await mergeGrant(h, ana.principal);
    const [read] = mergeRows(h) as [ActionDecisionRow];
    await casAppend(decisionsLedger(h.r.harness), id, "granted", {
      ...read,
      state: "consumed",
      consumedAt: at(NOW),
    } as never);
    const { revision } = read.subject;
    expect(await reask(h.r.harness, read, "decider-revoked", revision, NOW)).toBeUndefined();
    expect(mergeRows(h).map((r) => r.state)).toEqual(["consumed"]);
  });

  test("standing rules the principal made are listed for review, never removed", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const rules = spyOn(h.r.service.rules, "list").mockReturnValue({
      rules: [
        {
          id: "rule_01jc0000000000000000000001",
          kind: "allow",
          tool: "Bash",
          pattern: "Bash(ls)",
          createdBy: ana.principal,
          reason: "approval",
          createdAt: at(NOW),
          expiresAt: at(NOW + 1),
          state: "active",
          verb: "x",
        },
      ],
      proposals: [],
      legacy: [],
      unreadable: [],
    });
    spies.push(rules);
    const answer = await h.r.service.revocations.sweep(
      { changes: await removed(h, ana.principal) },
      { actor: h.owner, receipt: revokingReceipt(h) },
    );
    expect(answer.effects).toContainEqual({
      kind: "rule",
      ref: `${HRN}/rule/rule_01jc0000000000000000000001`,
      status: "skipped",
      note: "review",
    });
    expect(settledCounts(answer.effects).standingRules).toBe(1);
  });

  test("its effects name ids only: no field holds a secret's name, and no display name appears", async () => {
    const h = await home();
    const ana = await member(h, "Ana Lima");
    runRow(h.r.harness, { state: "queued", by: ana.principal });
    const answer = await h.r.service.revocations.sweep(
      { changes: await removed(h, ana.principal) },
      { actor: h.owner, receipt: revokingReceipt(h) },
    );
    expect(answer.effects.length).toBeGreaterThan(0);
    const names = new Set(answer.effects.flatMap((effect) => Object.keys(effect)));
    expect([...names].filter(isCredentialKey)).toEqual([]);
    expect(JSON.stringify(answer.effects)).not.toContain("Ana");
  });

  test("a queued run, however old, is cancelled when its creator loses access", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const old = runRow(h.r.harness, {
      state: "queued",
      by: ana.principal,
      at: at(NOW - 8 * 24 * 60 * 60 * 1000),
    });
    const answer = await h.r.service.revocations.sweep(
      { changes: await removed(h, ana.principal) },
      { actor: h.owner, receipt: revokingReceipt(h) },
    );
    expect(runState(h.r.harness, old)).toMatchObject({
      state: "cancelled",
      reason: "authority-revoked",
    });
    expect(settledCounts(answer.effects).queuedRuns).toBe(1);
  });

  test("a command being carried out keeps its own settlement through a sweep and a catch-up", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const inEffect = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let effects = 0;
    const submitted = h.r.service.commands.submit(
      {
        kind: "controls.stop",
        target: `home/harness/${HRN}`,
        actor: ana.principal,
        ledger: { harness: h.r.harness },
        via: "cli",
      },
      async () => {
        effects += 1;
        entered();
        await hold;
        return { settle: { state: "succeeded" }, value: undefined };
      },
    );
    const first = await Promise.race([inEffect.then(() => "in"), submitted]);
    if (first !== "in") throw new Error(`submit answered first: ${JSON.stringify(first)}`);
    const swept = await h.r.service.revocations.sweep(
      { changes: await removed(h, ana.principal) },
      { actor: h.owner, receipt: revokingReceipt(h) },
    );
    const caught = await h.r.service.revocations.catchUp();
    release();
    const done = await submitted;
    if (!done.ok) throw new Error("submit refused");
    expect(effects).toBe(1);
    expect(done.receipt.state).toBe("succeeded");
    expect(h.r.service.commands.get(commandsLedgerOf(h.r.harness), done.receipt.id)?.state).toBe(
      "succeeded",
    );
    expect(settledCounts(swept.effects).acceptedCommands).toBe(0);
    expect(caught.swept && settledCounts(caught.effects).acceptedCommands).toBe(0);
  });

  test("a full catch-up leaves a still-authorized member's own self-service command alone", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const ledger = workspaceCommandsLedger(h.r.hangarRoot);
    // Nobody is carrying it out (its executor is gone), and the base permission of its kind
    // is one Ana does not hold: only the operation's own qualifier lets her act on her token.
    plantReceipt(ledger, {
      id: "cmd_01jc00000000000000000000f4",
      kind: "access.tokens.revoke",
      target: "home/cmd/cmd_01jc00000000000000000000f4",
      actor: ana.principal,
      acceptedAt: at(NOW - 60_000),
    });
    const caught = await h.r.service.revocations.catchUp();
    expect(caught.swept).toBe(true);
    expect(h.r.service.commands.get(ledger, "cmd_01jc00000000000000000000f4")?.state).toBe(
      "accepted",
    );
    expect(caught.swept && settledCounts(caught.effects).acceptedCommands).toBe(0);
  });

  test("revoking one harness's grant opens only that harness's ledgers, among fifty", async () => {
    const h = await home({ extra: 49 });
    const ana = await member(h, "Ana");
    const done = await h.access.revoke({ principal: h.owner }, ana.grant.id);
    if (!done.ok) throw new Error(done.reason);
    const roots: string[] = [];
    const real = records.foldStates;
    const counted = spyOn(records, "foldStates").mockImplementation(((
      ledger: records.Ledger,
      ...rest: unknown[]
    ) => {
      roots.push(ledger.root);
      return (real as (...args: unknown[]) => unknown)(ledger, ...rest);
    }) as never);
    spies.push(counted);
    await h.r.service.revocations.sweep(
      { changes: done.changes },
      { actor: h.owner, receipt: revokingReceipt(h) },
    );
    expect(roots.length).toBeGreaterThan(0);
    expect([...new Set(roots)].sort()).toEqual([h.r.harness, h.r.hangarRoot].sort());
  });
});

/** Who asked for a run, as its `queued` row names them. */
type By = { readonly by: string; readonly byCredential?: string; readonly bySession?: string };

/** A run that is going, as the product writes one: only its `queued` row names who asked. */
function going(dir: string, by: By, state: "preparing" | "running" = "running"): string {
  const id = runRow(dir, { state: "queued", ...by });
  const execution = "run_00000000000000aa";
  runRow(dir, { id, state: "preparing", execution });
  if (state === "running") runRow(dir, { id, state: "running", execution });
  return id;
}

/** A head that stops what it is asked to, and says what it was asked. */
function stopper(answer: (runId: string) => boolean = () => true) {
  const asked: string[] = [];
  const runHome: RunHome = {
    stopRunJob: async (_dir, runId) => {
      asked.push(runId);
      return answer(runId);
    },
  };
  return { asked, runHomeOf: () => runHome };
}

/** Sweep these changes with `stopRunning`, as the revoke commands do. */
function stopping(h: Home, changes: Parameters<typeof sweepOf>[1], head = stopper()) {
  return sweepOf(h, changes, {
    receipt: revokingReceipt(h),
    stopRunning: true,
    runHomeOf: head.runHomeOf,
  });
}

function sweepOf(
  h: Home,
  changes: Awaited<ReturnType<typeof removed>>,
  options: Record<string, unknown>,
) {
  return h.r.service.revocations.sweep({ changes }, { actor: h.owner, ...options });
}

const refOf = (run: string) => `${HRN}/run/${run}`;

describe("the runs a revocation stops are the ones the revoked access started", () => {
  test("one of a service's two tokens: its run stops, the other token's goes on and is not listed", async () => {
    const h = await home();
    const mint = async () =>
      ok(
        await h.access.mintServiceToken(
          { principal: h.owner },
          { service: "portal", permissions: ["h.run.submit"], harnesses: [HRN] },
        ),
      );
    const [first, second] = [await mint(), await mint()];
    expect(second.principal).toBe(first.principal);
    const dir = h.r.harness;
    const theirs = going(dir, { by: first.principal, byCredential: first.token.id });
    const starting = going(dir, { by: first.principal, byCredential: first.token.id }, "preparing");
    going(dir, { by: second.principal, byCredential: second.token.id });

    // The preview lists exactly what a stop would stop.
    const preview = await h.r.service.revocations.preview(first.token.id, h.owner);
    if ("refused" in preview) throw new Error(preview.refused);
    expect([...preview.runningRuns].map((row) => row.run).sort()).toEqual(
      [theirs, starting].sort(),
    );

    const done = await h.access.revoke({ principal: h.owner }, first.token.id);
    if (!done.ok) throw new Error(done.reason);
    const listed = await sweepOf(h, done.changes, { receipt: revokingReceipt(h) });
    expect(listed.effects.map((effect) => [effect.ref, effect.note]).sort()).toEqual(
      [
        [refOf(theirs), "still-running"],
        [refOf(starting), "still-running"],
      ].sort(),
    );

    const head = stopper();
    const answer = await stopping(h, done.changes, head);
    expect([...head.asked].sort()).toEqual([theirs, starting].sort());
    expect(settledCounts(answer.effects)).toMatchObject({ stoppedRuns: 2, runningRuns: 0 });
  });

  test("a removed member: every run of theirs stops, whatever token or session began it", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const bob = await member(h, "Bob");
    const dir = h.r.harness;
    const theirs = [
      going(dir, { by: ana.principal }),
      going(dir, { by: ana.principal, byCredential: mintId("crd") }),
      going(dir, { by: ana.principal, bySession: mintId("crd") }, "preparing"),
    ];
    going(dir, { by: bob.principal });
    // A run nobody asked for: a daemon's own, which names no one on any row.
    runRow(dir, { state: "running" });
    const head = stopper();
    const answer = await stopping(h, await removed(h, ana.principal), head);
    expect([...head.asked].sort()).toEqual([...theirs].sort());
    expect(settledCounts(answer.effects).stoppedRuns).toBe(3);
  });

  test("a grant lowered on one harness stops a run only when they may no longer run there", async () => {
    for (const [role, stops] of [
      ["operator", 0],
      ["viewer", 1],
    ] as const) {
      const h = await home();
      const ana = await member(h, "Ana", role);
      going(h.r.harness, { by: ana.principal });
      const head = stopper();
      const answer = await stopping(
        h,
        [
          {
            kind: "grant.lowered",
            grant: ana.grant.id,
            principal: ana.principal,
            role,
            from: "maintainer",
            scope: `harness:${HRN}`,
          },
        ],
        head,
      );
      expect([role, head.asked.length]).toEqual([role, stops]);
      expect(settledCounts(answer.effects)).toMatchObject({ stoppedRuns: stops, runningRuns: 0 });
    }
  });

  test("a check that cannot be decided stops a run that names a session, and is said of one that names neither", async () => {
    const h = await home({ authorize: () => () => undefined });
    const ana = await member(h, "Ana");
    const named = going(h.r.harness, { by: ana.principal, bySession: mintId("crd") });
    going(h.r.harness, { by: ana.principal });
    const head = stopper();
    const answer = await stopping(h, await removed(h, ana.principal), head);
    expect(head.asked).toEqual([named]);
    const unknown = answer.effects.filter((effect) => effect.status === "unknown");
    expect(unknown).toEqual([
      { kind: "harness", ref: HRN, status: "unknown", note: "running-runs" },
    ]);
    expect(runsNotChecked(answer.effects)).toEqual([HRN]);
  });

  test("a run whose row does not say readably what it came through is never taken for one that names nothing", async () => {
    for (const damaged of [{ byCredential: 7 }, { bySession: "dev_x" }] as never[]) {
      // Asked without what it came through, the answer would be yes.
      const h = await home({ authorize: () => () => true });
      const ana = await member(h, "Ana");
      const queued = runRow(h.r.harness, {
        state: "queued",
        by: ana.principal,
        ...(damaged as object),
      });
      const running = going(h.r.harness, { by: ana.principal, ...(damaged as object) });
      const head = stopper();
      const answer = await stopping(h, await removed(h, ana.principal), head);
      expect(head.asked).toEqual([running]);
      expect(runState(h.r.harness, queued)?.["state"]).toBe("queued");
      expect(answer.effects).toContainEqual({ kind: "harness", ref: HRN, status: "unknown" });
      expect(runsNotChecked(answer.effects)).toEqual([]);
    }
  });

  test("a resumed run is judged by whoever asked for it and by whoever last resumed it", async () => {
    const resumed = (h: Home, run: string, actor: string, ago: number, state = "succeeded") =>
      plantReceipt(commandsLedgerOf(h.r.harness), {
        id: mintId("cmd"),
        kind: "runs.resume",
        target: refOf(run),
        actor,
        acceptedAt: at(NOW - ago),
        state,
      } as never);
    for (const [who, stops] of [
      ["Ana", true],
      ["Bob", true],
      ["Cem", false],
      ["Dia", false],
    ] as const) {
      const h = await home();
      const people = new Map<string, string>();
      for (const name of ["Ana", "Bob", "Cem", "Dia"]) {
        people.set(name, (await member(h, name)).principal);
      }
      const of = (name: string) => people.get(name) as string;
      const run = going(h.r.harness, { by: of("Ana") });
      // Cem resumed it first; it parked again, and Bob resumed it. Dia's resume was refused.
      resumed(h, run, of("Bob"), 1_000);
      resumed(h, run, of("Cem"), 60_000);
      resumed(h, run, of("Dia"), 500, "rejected");
      const head = stopper();
      await stopping(h, await removed(h, of(who)), head);
      expect([who, head.asked]).toEqual([who, stops ? [run] : []]);
    }
  });

  test("while the receipts cannot be read, who resumed a running run cannot be told, and that is said", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const bob = await member(h, "Bob");
    going(h.r.harness, { by: ana.principal });
    const changes = await removed(h, bob.principal);
    const real = records.foldStates;
    const commands = commandsLedgerOf(h.r.harness);
    spies.push(
      spyOn(records, "foldStates").mockImplementation(((ledger: records.Ledger) =>
        JSON.stringify(ledger.records) === JSON.stringify(commands.records) &&
        ledger.root === h.r.harness
          ? { ok: false, code: "io-error", path: "", reason: "gone" }
          : real(ledger)) as never),
    );
    const head = stopper();
    const answer = await stopping(h, changes, head);
    expect(head.asked).toEqual([]);
    expect(runsNotChecked(answer.effects)).toEqual([HRN]);
  });

  test("a queued run claimed as the sweep reaches it is stopped, when asked to", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const run = runRow(h.r.harness, { state: "queued", by: ana.principal });
    // Its start wins the claim, and writes its row, right before the sweep asks for it.
    const real = records.publishClaim;
    let started = 0;
    spies.push(
      spyOn(records, "publishClaim").mockImplementation((...args) => {
        if (args[1] === `run/${run}` && started === 0) {
          started += 1;
          expect(real(args[0], args[1], { pid: 1, host: "x" }).ok).toBe(true);
          runRow(h.r.harness, { id: run, state: "running" });
        }
        return real(...args);
      }),
    );
    const head = stopper();
    const answer = await stopping(h, await removed(h, ana.principal), head);
    expect(started).toBe(1);
    expect(head.asked).toEqual([run]);
    expect(answer.effects).toContainEqual({
      kind: "run",
      ref: refOf(run),
      status: "done",
      observed: "stopped",
    });
  });

  test("a part of the run ledger that cannot be read is said once, and the runs that can be told are still stopped", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const run = going(h.r.harness, { by: ana.principal });
    const dir = join(h.r.harness, ".crewhaus", "run", "control", "runs");
    const segment = readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .sort()
      .at(-1) as string;
    appendFileSync(join(dir, segment), "not a row\n");
    const head = stopper();
    const answer = await stopping(h, await removed(h, ana.principal), head);
    expect(head.asked).toEqual([run]);
    expect(answer.effects.filter((effect) => effect.status === "unknown")).toHaveLength(1);
  });
});

describe("a run that was to be stopped and was not says why", () => {
  /** A removed member's running run, and the sweep that is asked to stop it. */
  async function asked(options: (run: string, dir: string) => Record<string, unknown>) {
    const h = await home();
    const ana = await member(h, "Ana");
    const run = going(h.r.harness, { by: ana.principal });
    const answer = await sweepOf(h, await removed(h, ana.principal), {
      receipt: revokingReceipt(h),
      stopRunning: true,
      ...options(run, h.r.harness),
    });
    return { run, effects: answer.effects.filter((effect) => effect.kind === "run") };
  }

  const cases: readonly (readonly [string, string, Record<string, unknown>])[] = [
    ["no receipt", NOT_STOPPED_NO_RECEIPT, { ...stopper(), receipt: undefined }],
    ["no way to the harness's runs", NOT_STOPPED_OFFLINE, {}],
    ["a head that holds no jobs", NOT_STOPPED_OFFLINE, { runHomeOf: () => ({}) }],
    ["a stop that answers no", NOT_STOPPED_FAILED, stopper(() => false)],
    [
      "a stop that throws",
      NOT_STOPPED_FAILED,
      stopper(() => {
        throw new Error("gone");
      }),
    ],
  ];
  for (const [name, why, options] of cases) {
    test(`${name}: ${why}`, async () => {
      const { run, effects } = await asked(() => options);
      expect(effects).toEqual([
        { kind: "run", ref: refOf(run), status: "failed", note: "not-stopped", observed: why },
      ]);
      expect(runsNotStopped(effects)).toEqual([{ harness: HRN, run, why }] as never);
      expect(settledCounts(effects)).toMatchObject({ stoppedRuns: 0, runningRuns: 1 });
    });
  }

  test("one that ended meanwhile is neither stopped nor left running", async () => {
    const { run, effects } = await asked((id, dir) =>
      stopper(() => {
        runRow(dir, { id, state: "succeeded" });
        return false;
      }),
    );
    expect(effects).toEqual([{ kind: "run", ref: refOf(run), status: "skipped", note: "ended" }]);
    expect(runsNotStopped(effects)).toEqual([]);
    expect(settledCounts(effects)).toMatchObject({ stoppedRuns: 0, runningRuns: 0 });
  });
});

describe("the preview", () => {
  test("counts a merge the member granted and nothing used, and writes nothing", async () => {
    const h = await home();
    const ana = await member(h, "Ana", "maintainer");
    const opened = await openActionDecision(h.r.harness, {
      kind: "merge",
      subject: { ref: `${HRN}/work/${mintId("wi")}`, revision: `sha256:${"a".repeat(64)}` },
      requiredClass: "maintainer",
      proposedBy: "sys:outcomes",
      now: NOW,
    });
    if (!opened.ok) throw new Error(opened.reason);
    const ledger = decisionsLedger(h.r.harness);
    await casAppend(ledger, opened.row.id, "pending", {
      ...opened.row,
      state: "granted",
      decision: "grant",
      decidedByPrincipal: ana.principal,
    } as never);
    const file = join(h.r.harness, records.segmentRel(ledger.records, 1));
    const before = readFileSync(file, "utf8");
    expect(await h.r.service.revocations.preview(ana.principal, h.owner)).toMatchObject({
      unusedGrants: 1,
      unknown: [],
    });
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("counts what removing a member would settle, against the records it would leave, and writes nothing", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const run = runRow(h.r.harness, { state: "queued", by: ana.principal });
    const running = runRow(h.r.harness, { state: "running", by: ana.principal });
    plantReceipt(commandsLedgerOf(h.r.harness), {
      id: "cmd_01jc00000000000000000000f3",
      actor: ana.principal,
      acceptedAt: at(NOW - 60_000),
    });
    const before = [
      JSON.stringify(rowsOf(runsLedger(h.r.harness))),
      JSON.stringify(rowsOf(commandsLedgerOf(h.r.harness))),
      JSON.stringify(h.access.load()),
    ];
    const preview = await h.r.service.revocations.preview(ana.principal, h.owner);
    expect(preview).toEqual({
      queuedRuns: 1,
      acceptedCommands: 1,
      unusedGrants: 0,
      deviceRequests: 0,
      runningRuns: [{ harness: HRN, run: running }],
      standingRules: [],
      unknown: [],
    });
    expect([
      JSON.stringify(rowsOf(runsLedger(h.r.harness))),
      JSON.stringify(rowsOf(commandsLedgerOf(h.r.harness))),
      JSON.stringify(h.access.load()),
    ]).toEqual(before);
    expect(runState(h.r.harness, run)?.["state"]).toBe("queued");
    expect(await h.r.service.revocations.preview("nope", h.owner)).toMatchObject({
      refused: expect.any(String),
    });
  });
});

describe("the catch-up", () => {
  test("finishes a sweep that stopped part-way, moves the watermark, and then writes nothing", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const first = runRow(h.r.harness, { state: "queued", by: ana.principal });
    const second = runRow(h.r.harness, { state: "queued", by: ana.principal });
    await removed(h, ana.principal);
    // The sweep that should have followed stopped after the first run.
    const { cancelQueuedRun } = await import("./runs");
    const row = runState(h.r.harness, first);
    expect(
      cancelQueuedRun(
        h.r.harness,
        { ...(row as Record<string, unknown>), id: first },
        { by: h.owner, reason: "authority-revoked" },
        at(NOW),
      ).kind,
    ).toBe("cancelled");
    const rowsBefore = rowsOf(runsLedger(h.r.harness)).filter((r) => r["id"] === first).length;

    const caught = await h.r.service.revocations.catchUp();
    expect(caught.swept).toBe(true);
    expect(runState(h.r.harness, first)?.["state"]).toBe("cancelled");
    expect(runState(h.r.harness, second)).toMatchObject({
      state: "cancelled",
      reason: "authority-revoked",
      by: "sys:reconcile",
    });
    expect(rowsOf(runsLedger(h.r.harness)).filter((r) => r["id"] === first)).toHaveLength(
      rowsBefore,
    );
    const mark = JSON.parse(readFileSync(join(h.r.hangarRoot, SWEPT_FILE), "utf8"));
    const snapshot = h.access.load();
    expect(mark).toMatchObject({
      v: 1,
      accessRev: snapshot.state === "present" ? snapshot.snapshot.epoch : -1,
    });

    const before = JSON.stringify(rowsOf(runsLedger(h.r.harness)));
    const receipts = JSON.stringify(rowsOf(commandsLedgerOf(h.r.harness)));
    expect(await h.r.service.revocations.catchUp()).toEqual({ swept: false });
    expect(JSON.stringify(rowsOf(runsLedger(h.r.harness)))).toBe(before);
    expect(JSON.stringify(rowsOf(commandsLedgerOf(h.r.harness)))).toBe(receipts);
  });

  const markOf = (h: Home): unknown =>
    JSON.parse(readFileSync(join(h.r.hangarRoot, SWEPT_FILE), "utf8")).accessRev;
  const revOf = (h: Home): number => {
    const read = h.access.load();
    return read.state === "present" ? read.snapshot.epoch : -1;
  };

  /** A Home whose catch-up is current, with two members; and what each pass answers. */
  async function current(options: Parameters<typeof home>[0] = {}) {
    const h = await home(options);
    const ana = await member(h, "Ana");
    const bob = await member(h, "Bob");
    expect((await h.r.service.revocations.catchUp()).swept).toBe(true);
    expect(markOf(h)).toBe(revOf(h));
    return { h, ana, bob };
  }

  test("a queued run whose claim cannot be taken holds its place: the next pass cancels it, whatever changed since", async () => {
    const { h, ana, bob } = await current();
    const run = runRow(h.r.harness, { state: "queued", by: ana.principal });
    // A file where the run claims' folder goes.
    const claims = join(h.r.harness, ".crewhaus", "run", "control", "claims", "run");
    mkdirSync(dirname(claims), { recursive: true });
    writeFileSync(claims, "not a folder\n");
    await removed(h, ana.principal);
    const held = markOf(h);
    const first = await h.r.service.revocations.catchUp();
    expect(first.swept && first.effects).toEqual([
      { kind: "run", ref: refOf(run), status: "failed" },
    ]);
    expect(markOf(h)).toBe(held);
    expect(runState(h.r.harness, run)?.["state"]).toBe("queued");

    rmSync(claims);
    // Another change, which names someone else.
    await removed(h, bob.principal);
    expect((await h.r.service.revocations.catchUp()).swept).toBe(true);
    expect(runState(h.r.harness, run)).toMatchObject({
      state: "cancelled",
      reason: "authority-revoked",
    });
    expect(markOf(h)).toBe(revOf(h));
  });

  /** A Home whose catch-up is current, with a run Ana queued from a device's session. */
  async function onDevice() {
    const { h, ana } = await current();
    const { session, revoke } = signIn(h, ana.principal);
    const run = runRow(h.r.harness, { state: "queued", by: ana.principal, bySession: session });
    expect(await h.r.service.revocations.catchUp()).toEqual({ swept: false });
    return { h, run, revoke };
  }
  const cancelledFor = { state: "cancelled", reason: "authority-revoked" };

  test("a device signed out with the revision still at the mark is swept", async () => {
    const { h, run, revoke } = await onDevice();
    revoke();
    const held = markOf(h);
    expect((await h.r.service.revocations.catchUp()).swept).toBe(true);
    expect(runState(h.r.harness, run)).toMatchObject(cancelledFor);
    expect(markOf(h)).toBe(held);
    expect(await h.r.service.revocations.catchUp()).toEqual({ swept: false });
  });

  test("one whose run could not be cancelled is swept again, with the revision still at the mark", async () => {
    const { h, run, revoke } = await onDevice();
    const claims = join(h.r.harness, ".crewhaus", "run", "control", "claims", "run");
    mkdirSync(dirname(claims), { recursive: true });
    writeFileSync(claims, "not a folder\n");
    revoke();
    expect((await h.r.service.revocations.catchUp()).swept).toBe(true);
    expect(runState(h.r.harness, run)?.["state"]).toBe("queued");
    rmSync(claims);
    expect((await h.r.service.revocations.catchUp()).swept).toBe(true);
    expect(runState(h.r.harness, run)).toMatchObject(cancelledFor);
    expect(await h.r.service.revocations.catchUp()).toEqual({ swept: false });
  });

  test("a mark ahead of the records comes back to where they stand", async () => {
    const { h, run, revoke } = await onDevice();
    const ahead = { v: 1, accessRev: revOf(h) + 50, at: at(NOW) };
    writeFileSync(join(h.r.hangarRoot, SWEPT_FILE), `${JSON.stringify(ahead)}\n`);
    revoke();
    expect((await h.r.service.revocations.catchUp()).swept).toBe(true);
    expect(runState(h.r.harness, run)).toMatchObject(cancelledFor);
    expect(markOf(h)).toBe(revOf(h));
  });

  test("a list of harnesses that cannot be read is no empty one: the pass fails and holds its place", async () => {
    let listed = true;
    const { h, ana } = await current({ listed: () => listed });
    const run = runRow(h.r.harness, { state: "queued", by: ana.principal });
    const changes = await removed(h, ana.principal);
    const held = markOf(h);
    listed = false;
    await expect(sweepOf(h, changes, {})).rejects.toThrow("the list cannot be read");
    for (const _ of [1, 2]) {
      await expect(h.r.service.revocations.catchUp()).rejects.toThrow("the list cannot be read");
    }
    expect(markOf(h)).toBe(held);
    expect(await h.r.service.revocations.preview(h.owner, h.owner)).toMatchObject({
      refused: expect.stringContaining("list of harnesses"),
    });
    listed = true;
    expect((await h.r.service.revocations.catchUp()).swept).toBe(true);
    expect(runState(h.r.harness, run)).toMatchObject(cancelledFor);
    expect(markOf(h)).toBe(revOf(h));
  });

  test("what waits for somebody these records never held is another Home's to settle, and holds nothing back", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const other = mintId("prn");
    const [theirs, anas] = [other, ana.principal].map((by) =>
      runRow(h.r.harness, { state: "queued", by, bySession: mintId("crd"), cmd: mintId("cmd") }),
    ) as [string, string];
    const command = (actor: string, ledger = commandsLedgerOf(h.r.harness)) => {
      const id = mintId("cmd");
      plantReceipt(ledger, { id, actor, acceptedAt: at(NOW) });
      return () => h.r.service.commands.get(ledger, id)?.state;
    };
    const waiting = command(other);
    const own = [
      command(ana.principal),
      // Home's own ledger is written by this Home alone.
      command(other, workspaceCommandsLedger(h.r.hangarRoot)),
    ];
    await removed(h, ana.principal);
    // With no mark yet, the pass covers everything.
    expect((await h.r.service.revocations.catchUp()).swept).toBe(true);
    expect([runState(h.r.harness, theirs)?.["state"], waiting()]).toEqual(["queued", "accepted"]);
    expect(runState(h.r.harness, anas)).toMatchObject(cancelledFor);
    expect(own.map((state) => state())).toEqual(["rejected", "rejected"]);
    expect(markOf(h)).toBe(revOf(h));
  });

  test("what rests on a group nobody can name now stays queued, through every pass, until it can be told", async () => {
    let grouped = true;
    const h = await home({ groups: ["team"], grouped: () => grouped });
    const ana = await member(h, "Ana", "operator", "group:team");
    const bob = await member(h, "Bob");
    const { session } = signIn(h, ana.principal);
    const run = (row: Record<string, unknown>) =>
      runRow(h.r.harness, { state: "queued", cmd: mintId("cmd"), ...row });
    const waits = [run({ by: ana.principal }), run({ by: ana.principal, bySession: session })];
    const { revocations } = h.r.service;
    const minute = () =>
      expireQueuedRuns(h.r.harness, NOW, { mayStart: (asker) => revocations.mayStart(HRN, asker) });
    const states = () => waits.map((id) => runState(h.r.harness, id)?.["state"]);
    grouped = false;
    const bobs = run({ by: bob.principal });
    expect(await revocations.preview(bob.principal, h.owner)).toMatchObject({ queuedRuns: 1 });
    await sweepOf(h, await removed(h, bob.principal), {});
    expect(runState(h.r.harness, bobs)).toMatchObject(cancelledFor);
    const caught = await revocations.catchUp();
    expect(caught.swept && caught.effects).toEqual([
      { kind: "harness", ref: HRN, status: "unknown" },
    ]);
    expect(await minute()).toEqual([]);
    expect(states()).toEqual(["queued", "queued"]);
    grouped = true;
    expect((await revocations.catchUp()).swept).toBe(true);
    expect(await minute()).toEqual([]);
    expect(states()).toEqual(["queued", "queued"]);
    // Out of the group, it is a no.
    h.harnesses[0] = { ...h.harness, groups: [] };
    expect((await minute()).sort()).toEqual([...waits].sort());
  });

  test("a harness whose folder is not there is named as not looked at, and holds nothing back", async () => {
    const { h, ana } = await current();
    const run = runRow(h.r.harness, { state: "queued", by: ana.principal });
    const gone = "hrn_00000000000000aa";
    h.harnesses.push({ id: gone, dir: join(h.r.hangarRoot, "gone"), groups: [], away: true });
    const preview = await h.r.service.revocations.preview(ana.principal, h.owner);
    expect(preview).toMatchObject({ queuedRuns: 1, unknown: [gone] });
    const changes = await removed(h, ana.principal);
    const answer = await sweepOf(h, changes, { stopRunning: true, receipt: revokingReceipt(h) });
    expect(harnessesAway(answer.effects)).toEqual([gone]);
    // Apart from one whose runs could not be read, which a next pass can settle.
    expect(runsNotChecked(answer.effects)).toEqual([]);
    expect(sweepWasMade(answer.effects)).toBe(true);
    expect(runState(h.r.harness, run)?.["state"]).toBe("cancelled");
    expect((await h.r.service.revocations.catchUp()).swept).toBe(true);
    expect(markOf(h)).toBe(revOf(h));
    expect(await h.r.service.revocations.catchUp()).toEqual({ swept: false });
  });

  test("a command whose move cannot be written holds it too", async () => {
    const { h, ana, bob } = await current();
    const ledger = commandsLedgerOf(h.r.harness);
    const id = "cmd_01jc00000000000000000000f6";
    plantReceipt(ledger, { id, actor: ana.principal, acceptedAt: at(NOW - 60_000) });
    const full = spyOn(records, "casAppend").mockImplementation(async () => {
      throw new Error("no space left");
    });
    spies.push(full);
    await removed(h, ana.principal);
    const held = markOf(h);
    const first = await h.r.service.revocations.catchUp();
    expect(first.swept && first.effects).toEqual([{ kind: "command", ref: id, status: "failed" }]);
    expect(markOf(h)).toBe(held);
    full.mockRestore();
    await removed(h, bob.principal);
    expect((await h.r.service.revocations.catchUp()).swept).toBe(true);
    expect(h.r.service.commands.get(ledger, id)?.state).toBe("rejected");
    expect(markOf(h)).toBe(revOf(h));
  });

  test("a pass that throws is swept whole again on the next", async () => {
    const { h, ana, bob } = await current();
    const run = runRow(h.r.harness, { state: "queued", by: ana.principal });
    const real = records.foldStates;
    const broken = spyOn(records, "foldStates").mockImplementation(((ledger: records.Ledger) => {
      if (ledger.root === h.r.harness) throw new Error("gone");
      return real(ledger);
    }) as never);
    spies.push(broken);
    await removed(h, ana.principal);
    const held = markOf(h);
    await expect(h.r.service.revocations.catchUp()).rejects.toThrow("gone");
    expect(markOf(h)).toBe(held);
    broken.mockRestore();
    await removed(h, bob.principal);
    await h.r.service.revocations.catchUp();
    expect(runState(h.r.harness, run)?.["state"]).toBe("cancelled");
    expect(markOf(h)).toBe(revOf(h));
  });

  test("a queued run whose session cannot be checked holds it; one that names nothing does not", async () => {
    let answers = false;
    const { h, ana } = await current({
      authorize:
        (real) =>
        (...args) =>
          args[4] !== undefined && !answers ? undefined : real(...args),
    });
    const [one, two] = [1, 2].map(() =>
      runRow(h.r.harness, { state: "queued", by: ana.principal, bySession: mintId("crd") }),
    ) as [string, string];
    await removed(h, ana.principal);
    const held = markOf(h);
    const first = await h.r.service.revocations.catchUp();
    // Said once for the harness, and nothing was cancelled on a guess.
    expect(first.swept && first.effects).toEqual([
      { kind: "harness", ref: HRN, status: "unknown" },
    ]);
    expect(markOf(h)).toBe(held);
    for (const run of [one, two]) expect(runState(h.r.harness, run)?.["state"]).toBe("queued");
    answers = true;
    await h.r.service.revocations.catchUp();
    for (const run of [one, two]) expect(runState(h.r.harness, run)?.["state"]).toBe("cancelled");
    expect(markOf(h)).toBe(revOf(h));
  });
});

describe("whether whoever asked for a waiting run may still start it", () => {
  test("ends with the device they queued it from, and not with their own sign-out", async () => {
    const h = await home();
    const ana = await member(h, "Ana");
    const [left, taken] = [signIn(h, ana.principal), signIn(h, ana.principal)];
    const all = () =>
      [left, taken].map(({ session }) =>
        h.r.service.revocations.mayStart(HRN, { by: ana.principal, bySession: session }),
      );
    expect(all()).toEqual([true, true]);
    left.signOut();
    expect(all()).toEqual([true, true]);
    taken.revoke();
    expect(all()).toEqual([true, false]);
  });

  test("is asked through exactly what they came through; no answer is given where none can be", async () => {
    let decides = true;
    let listed = true;
    const h = await home({
      listed: () => listed,
      authorize:
        (real) =>
        (...args) =>
          decides ? real(...args) : undefined,
    });
    h.harnesses[0] = { ...h.harness, groups: ["team"] };
    const minted = [1, 2].map(async () =>
      ok(
        await h.access.mintServiceToken(
          { principal: h.owner },
          { service: "portal", permissions: ["h.run.submit"], harnesses: [HRN] },
        ),
      ),
    );
    const one = await (minted[0] as (typeof minted)[number]);
    const two = await (minted[1] as (typeof minted)[number]);
    const ana = await member(h, "Ana", "operator", "group:team");
    const { mayStart } = h.r.service.revocations;
    const by = one.principal;
    const all = () => [
      mayStart(HRN, { by, byCredential: one.token.id }),
      mayStart(HRN, { by, byCredential: two.token.id }),
      mayStart(HRN, { by: ana.principal }),
      mayStart(HRN, { by: h.owner }),
    ];
    expect(all()).toEqual([true, true, true, true]);
    ok(await h.access.revoke({ principal: h.owner }, one.token.id));
    expect(all()).toEqual([false, true, true, true]);
    // Which groups the harness is in is not known now.
    listed = false;
    expect(all()).toEqual([false, true, undefined, true]);
    listed = true;
    h.harnesses[0] = h.harness;
    expect(all()).toEqual([false, true, false, true]);
    // Somebody another Home let in, and a row that does not say what they came through.
    expect(mayStart(HRN, { by: mintId("prn") })).toBeUndefined();
    expect(mayStart(HRN, { by: ana.principal, unreadable: true })).toBeUndefined();
    decides = false;
    expect(all()).toEqual([undefined, undefined, undefined, true]);
  });
});

test("a sweep visits every harness on the list, and says which folders are not there", () => {
  const here = tempDir("control-service-here-");
  const row = { groups: ["team"], target: "cli", missingSince: null };
  const away = join(here, "gone");
  expect(
    harnessesToSweep([
      { ...row, id: "hrn_a", dir: here },
      { ...row, id: "hrn_b", dir: away },
      { ...row, id: "hrn_c", dir: here, missingSince: at(NOW) },
      { ...row, id: "hrn_d", dir: here, archived: {} },
      { ...row, id: "hrn_e", dir: away, archived: {} },
      { ...row, id: "hrn_f", dir: away, kind: "remote" },
    ]).map(({ id, away }) => [id, away === true]),
  ).toEqual([
    ["hrn_a", false],
    ["hrn_b", true],
    ["hrn_c", true],
    ["hrn_d", false],
  ]);
  expect(sweepWasMade(SWEEP_NOT_MADE)).toBe(false);
  expect(settledCounts(SWEEP_NOT_MADE).unknown).toBe(1);
});
