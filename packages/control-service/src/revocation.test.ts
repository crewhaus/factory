/**
 * Revoking access settles what it left: queued runs cancelled, accepted commands refused,
 * unused approvals asked again, running runs listed or stopped, standing rules listed, over
 * real access records and real run ledgers, with the authority check Home itself passes.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AccessChange,
  type AccessHandle,
  ensureAccessSetUp,
  localActorOf,
  openAccess,
} from "@crewhaus/access-control";
import { type CommandReceipt, mintId, mintRunId } from "@crewhaus/control-contract";
import * as records from "@crewhaus/control-records";
import { append, publishClaim, runsLedger } from "@crewhaus/control-records";
import {
  type PendingApproval,
  allowSingleOwner,
  createPendingApprovalStore,
  foldReadOnly,
  generateApprovalId,
  hashApprovalInput,
} from "@crewhaus/session-store";
import { isCredentialKey } from "@crewhaus/spec-patch";
import { commandsLedgerOf, workspaceCommandsLedger } from "./ledgers";
import { homeAuthorizeActor } from "./queued-authority";
import { AUTHORITY_REVOKED } from "./refusal";
import { type RevocationHarness, SWEPT_FILE, settledCounts } from "./revocation";
import { IDENTITY, NOW, plantReceipt, removeTempDirs, rig, rowsOf, tempDir } from "./test-helpers";

afterAll(removeTempDirs);
const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const HRN = "hrn_0123456789abcdef";
const at = (ms: number) => new Date(ms).toISOString();

type Home = {
  readonly r: ReturnType<typeof rig>;
  readonly access: AccessHandle;
  readonly owner: string;
  readonly harnesses: RevocationHarness[];
  readonly harness: RevocationHarness;
};

/** A Home with access records, one registered harness and the authority check Home passes. */
async function home(options: { readonly extra?: number; readonly target?: string } = {}) {
  const hangarRoot = tempDir("revocation-home-");
  const harnesses: RevocationHarness[] = [];
  const setUp = await ensureAccessSetUp(hangarRoot, {
    localActor: localActorOf(IDENTITY),
    now: () => NOW,
  });
  if (!setUp.ok) throw new Error(setUp.reason);
  const access = openAccess(hangarRoot, {
    now: () => NOW,
    harnesses: () => harnesses.map((h) => ({ id: h.id, dir: h.dir, groups: h.groups })),
  });
  const authorizeActor = homeAuthorizeActor({
    hangarRoot,
    groupsOf: (hrn) => harnesses.find((h) => h.id === hrn)?.groups ?? [],
    now: () => NOW,
  });
  const r = rig({
    hangarRoot,
    mode: "server",
    authorizeActor,
    registeredHarnesses: () => harnesses,
  });
  const harness: RevocationHarness = {
    id: HRN,
    dir: r.harness,
    groups: [],
    target: options.target ?? "cli",
  };
  harnesses.push(harness);
  for (let i = 0; i < (options.extra ?? 0); i++) {
    const dir = tempDir("revocation-extra-");
    harnesses.push({ id: `hrn_${(i + 1).toString(16).padStart(16, "0")}`, dir, groups: [] });
  }
  return { r, access, owner: setUp.result.owner, harnesses, harness } satisfies Home;
}

function ok<T>(answer: { ok: true; result: T } | { ok: false; reason: string }): T {
  if (!answer.ok) throw new Error(answer.reason);
  return answer.result;
}

async function member(h: Home, name: string, role = "operator", scope = `harness:${HRN}`) {
  return ok(
    await h.access.grant({ principal: h.owner }, { member: name, create: true, role, scope }),
  );
}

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

async function removed(h: Home, who: string): Promise<readonly AccessChange[]> {
  const done = await h.access.removeMember({ principal: h.owner }, who);
  if (!done.ok) throw new Error(done.reason);
  return done.changes;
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

describe("the preview", () => {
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
});
