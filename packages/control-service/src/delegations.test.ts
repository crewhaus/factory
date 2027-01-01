/**
 * The delegation service, end to end over records, with one fake action registered under
 * `merge` (gates that answer scripted verdicts, an effect and a rollback that count their
 * calls), on two command kinds no shipped runtime serves. Nothing ships a test kind.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { openAuditLog, verify } from "@crewhaus/audit-log";
import {
  AREA_MODULES,
  COMMAND_KINDS,
  type DelegationLogLine,
  type DelegationSubject,
  type DelegationTermsRequest,
  mintId,
} from "@crewhaus/control-contract";
import type {
  GateId,
  GateVerdict,
  RollbackPlan,
  SignalReading,
} from "@crewhaus/control-contract/delegation";
import {
  type ApproverRead,
  SEGMENT_UNREADABLE,
  _setIoTapForTest,
  _setRollBytesForTest,
  acquireMutatingLease,
  append,
  appendDelegationLog,
  casAppend,
  casAppendLocked,
  controlPaths,
  createApproverReader,
  decisionsLedger,
  delegationLogLedger,
  delegationsLedger,
  deploymentsLedger,
  foldStates,
  openActionDecision,
  publishClaim,
  readActionDecisions,
  readClaim,
  readDelegationLog,
  readDelegations,
  readProposals,
  segmentRel,
  writeOperatorRecord,
} from "@crewhaus/control-records";
import { writeBudgetState } from "@crewhaus/control-records/budget";
import { foldReadOnly } from "@crewhaus/session-store";
import { _setLedgerSeamsForTest } from "../../control-records/src/ledger";
import { AREA_RUNTIMES } from "./areas";
import type { DecisionActor } from "./decisions";
import {
  DELEGATIONS_REVOKER,
  type DelegationHarness,
  type DelegationRefusal,
  NOTHING_DELEGABLE,
  createDelegations,
  delegatedExecutor,
  delegatedRollbackExecutor,
  reask,
} from "./delegations";
import type {
  AreaRuntime,
  AuditSinkFor,
  DelegatedAction,
  DelegatedActionScope,
  DelegationAuditRecord,
  RollbackState,
  Settlement,
} from "./executor";
import { commandsLedgerOf } from "./ledgers";
import { outcomeOf } from "./refusal";
import {
  IDENTITY,
  NOW,
  deferred,
  park,
  plantProjection,
  plantReceipt,
  removeTempDirs,
  rig,
  rowsOf,
  setUpOwner,
  tempDir,
  treeBytes,
} from "./test-helpers";
import { DELEGATION_AUDIT_DIR, harnessAuditLog } from "./wire";

afterAll(removeTempDirs);

// Dozens of locked, synced record writes each: many times slower on a busy machine or a slow disk.
const SLOW = 30_000;

const HRN = "hrn_0123456789abcdef";
const POLICY = `sha256:${"1".repeat(64)}`;
const POLICY_2 = `sha256:${"2".repeat(64)}`;
const REV = `sha256:${"a".repeat(64)}`;
const OWNER_LOCAL: DecisionActor = { kind: "local", identity: IDENTITY };

/** Two kinds of one module that no shipped runtime serves, so the test kind ships nowhere. */
function borrowedKinds(): {
  readonly area: string;
  readonly execute: string;
  readonly rollback: string;
} {
  const served = new Set(
    AREA_RUNTIMES.flatMap((runtime) => [
      ...Object.keys(runtime.executors ?? {}),
      ...Object.keys(runtime.reconcilers ?? {}),
    ]),
  );
  // An area's own kinds first: the core's are the core's.
  for (const module of [...AREA_MODULES].sort(
    (a, b) => Number(a.area === "core") - Number(b.area === "core"),
  )) {
    const free = module.commandKinds
      .map((kind) => kind.id as string)
      .filter((id) => !served.has(id) && Object.hasOwn(COMMAND_KINDS, id));
    if (free.length >= 2) {
      return { area: module.area, execute: free[0] as string, rollback: free[1] as string };
    }
  }
  throw new Error("no module has two kinds no runtime serves");
}
const KINDS = borrowedKinds();

type Script = {
  verdicts: Partial<Record<GateId, Partial<GateVerdict> | "throw">>;
  oneAtATime:
    | boolean
    | ((log: readonly DelegationLogLine[], subject: DelegationSubject) => boolean);
  plan: RollbackPlan | undefined;
  revision: string | undefined;
  signal: SignalReading;
  rollbackOk: boolean;
  effects: number;
  rollbacks: number;
  lastSteps: number;
  /** Run while a gate answers, or while the rollback is planned. */
  duringGate?: () => Promise<void>;
  duringPlan?: () => Promise<void>;
  /** Run while the effect reads the subject's revision, before it checks anything. */
  duringRevision?: () => Promise<void>;
  /** Run inside the effect, after the grant is spent. */
  duringEffect?: () => Promise<void>;
  /** What the effect settles as, after `duringEffect`; `succeeded` when unset. */
  run?: () => Promise<Settlement>;
  /** The scope fields the action's scope offers; none when unset. */
  scopeFields?: DelegatedActionScope["fields"];
  /** What a rollback under way reads as; an action without it ends its rollback in one step. */
  follow?: RollbackState;
  /** Run right after a pass looked at the rollback. */
  afterLook?: () => void;
  /** Run right before the rollback's last step is claimed. */
  beforeClaim?: () => void;
  /** Run inside the rollback's last step, after it is claimed; what it settles as, else succeeded. */
  duringLastStep?: () => Promise<Settlement | undefined>;
  /** What the host says, as the page's lines. */
  host?: { template: string; params?: Record<string, unknown> }[];
};

function script(): Script {
  return {
    verdicts: {},
    oneAtATime: true,
    plan: { kind: "revert", binding: "app", pr: 12, base: "main", method: "squash" },
    revision: REV,
    signal: "healthy",
    rollbackOk: true,
    effects: 0,
    rollbacks: 0,
    lastSteps: 0,
  };
}

function fakeAction(s: Script): { action: DelegatedAction; runtime: AreaRuntime } {
  const gate = (id: GateId) => ({
    evaluate: async (
      _subject: unknown,
      ctx: { bindTo: string; now: number },
    ): Promise<GateVerdict> => {
      await s.duringGate?.();
      const scripted = s.verdicts[id];
      if (scripted === "throw") throw new Error("gate failed to run");
      return {
        gate: id,
        outcome: "pass",
        boundTo: ctx.bindTo,
        evidence: [],
        at: new Date(ctx.now).toISOString(),
        freshUntil: new Date(ctx.now + 3_600_000).toISOString(),
        ...(scripted ?? {}),
      };
    },
  });
  const action: DelegatedAction = {
    action: "merge",
    decisionKind: "merge",
    gates: { scope: gate("scope"), held_out: gate("held_out") },
    requiredGates: ["scope", "held_out"],
    scopeOf: (ceiling) =>
      typeof ceiling["merge"] === "object"
        ? { fields: s.scopeFields ?? {}, ceiling: ceiling["merge"] as Record<string, unknown> }
        : undefined,
    inScope: (_terms, _scope, subject) => subject.ref.startsWith(`${HRN}/`),
    oneAtATime: (log, subject) =>
      typeof s.oneAtATime === "function" ? s.oneAtATime(log, subject) : s.oneAtATime,
    planRollback: async () => {
      await s.duringPlan?.();
      return s.plan;
    },
    currentRevision: async () => {
      await s.duringRevision?.();
      return s.revision;
    },
    signals: async () => s.signal,
    signalIds: ["base-checks"],
    watchMs: () => 60_000,
    previewTerms: async () => s.host ?? [],
    executeKind: KINDS.execute,
    rollbackKind: KINDS.rollback,
    ...(s.follow !== undefined
      ? {
          rollbackState: async () => {
            s.afterLook?.();
            return s.follow ?? "wait";
          },
        }
      : {}),
  };
  const runtime: AreaRuntime = {
    area: KINDS.area,
    executors: {
      [KINDS.execute]: delegatedExecutor(action, async () => {
        s.effects += 1;
        await s.duringEffect?.();
        return s.run !== undefined ? await s.run() : { state: "succeeded" };
      }),
      [KINDS.rollback]: delegatedRollbackExecutor(async (ctx, _acted, pending, claim) => {
        s.rollbacks += 1;
        if (s.follow !== undefined) {
          if (pending === undefined) {
            const until = ctx.now() + 3_600_000;
            return { state: "unknown", started: { pr: 13, headSha: "c".repeat(40), until } };
          }
          s.beforeClaim?.();
          const said = await claim();
          if (said !== "claimed") {
            return {
              state: said === "over" ? "rejected" : "unknown",
              outcome: outcomeOf("conflict"),
            };
          }
          s.lastSteps += 1;
          return (await s.duringLastStep?.()) ?? { state: "succeeded" };
        }
        return s.rollbackOk ? { state: "succeeded" } : { state: "failed" };
      }),
    },
    reconcilers: {
      [KINDS.execute]: () => "unknown",
      [KINDS.rollback]: () => "unknown",
    },
    unsupervised: [KINDS.execute, KINDS.rollback],
    delegatedActions: [action],
  };
  return { action, runtime };
}

/** The shipped areas with the merge action taken out: the fake one stands in for it here. */
function withoutShippedMerge(areas: readonly AreaRuntime[]): AreaRuntime[] {
  return areas.map((area) =>
    area.delegatedActions === undefined
      ? area
      : { ...area, delegatedActions: area.delegatedActions.filter((a) => a.action !== "merge") },
  );
}

/** A rig with the fake action registered, an active deployment that allows merges. */
async function setup(
  options: {
    readonly ceiling?: Record<string, unknown> | null;
    readonly active?: boolean;
    readonly audit?: AuditSinkFor;
    readonly approvers?: (harnessDir: string) => ApproverRead;
    /** The action's rollback is followed across passes, and reads as this at first. */
    readonly follow?: RollbackState;
  } = {},
) {
  const s = script();
  if (options.follow !== undefined) s.follow = options.follow;
  const { action, runtime } = fakeAction(s);
  const r = rig({
    areas: [...withoutShippedMerge(AREA_RUNTIMES), runtime],
    ...(options.audit !== undefined ? { audit: options.audit } : {}),
    ...(options.approvers !== undefined ? { approvers: options.approvers } : {}),
  });
  const harness: DelegationHarness = { dir: r.harness, id: HRN, name: "codebase-steward" };
  const ceiling = options.ceiling === undefined ? { maxDays: 30, merge: {} } : options.ceiling;
  await deploy(r.harness, { ceiling, active: options.active ?? true, policy: POLICY, at: NOW });
  return { r, s, action, harness, service: r.service.delegations };
}

const deployments = new Map<string, string>();

async function deploy(
  dir: string,
  input: { ceiling: Record<string, unknown> | null; active: boolean; policy: string; at: number },
): Promise<string> {
  const ledger = deploymentsLedger(dir);
  const id = mintId("dep", { now: input.at });
  const row = {
    id,
    harness: HRN,
    artifact: { digest: "d".repeat(64), shape: "cli", entry: "dist/agent.ts" },
    policyRevision: input.policy,
    ...(input.ceiling !== null ? { delegation: input.ceiling } : {}),
  };
  await casAppend(ledger, id, null, { ...row, state: "prepared" });
  if (!input.active) return id;
  const previous = deployments.get(dir);
  await casAppend(ledger, id, "prepared", {
    ...row,
    state: "active",
    activatedAt: new Date(input.at).toISOString(),
  });
  if (previous !== undefined) {
    await casAppend(ledger, previous, "active", {
      id: previous,
      harness: HRN,
      state: "superseded",
    });
  }
  deployments.set(dir, id);
  return id;
}

let seq = 0;

/** Turn a rule on: the first try learns the page's digest, the second confirms it. */
async function enable(
  t: Awaited<ReturnType<typeof setup>>,
  terms: DelegationTermsRequest = {},
  actor: DecisionActor = OWNER_LOCAL,
  proposal?: string,
) {
  const first = await t.service.enable(t.harness, {
    action: "merge",
    terms,
    consequencesDigest: "0".repeat(64),
    confirm: "codebase-steward",
    actor,
    cmd: mintId("cmd"),
    ...(proposal !== undefined ? { proposal } : {}),
  });
  if (first.ok || first.code !== "precondition-failed") return first;
  return t.service.enable(t.harness, {
    action: "merge",
    terms,
    consequencesDigest: first.page?.consequencesDigest as string,
    confirm: "codebase-steward",
    actor,
    cmd: mintId("cmd"),
    ...(proposal !== undefined ? { proposal } : {}),
  });
}

async function decision(dir: string, at: number = NOW) {
  seq += 1;
  const opened = await openActionDecision(dir, {
    kind: "merge",
    subject: { ref: `${HRN}/work/${mintId("wi")}`, revision: REV },
    requiredClass: "maintainer",
    proposedBy: "sys:scheduler",
    now: at + seq,
  });
  if (!opened.ok) throw new Error(opened.reason);
  return opened.row;
}

const events = (dir: string): string[] => {
  const read = readDelegationLog(dir);
  return read.state === "present" ? read.lines.map((l) => l.event) : [];
};
const linesOf = (dir: string): DelegationLogLine[] => {
  const read = readDelegationLog(dir);
  return read.state === "present" ? [...read.lines] : [];
};
const ruleState = (dir: string, id: string) => {
  const read = readDelegations(dir);
  return read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
};
const decisionRow = (dir: string, id: string) => {
  const read = readActionDecisions(dir);
  return read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
};
const apply = (t: Awaited<ReturnType<typeof setup>>) =>
  t.service.apply(t.harness, { appliedBy: "sys:scheduler" });

function ruleOf(answer: Awaited<ReturnType<typeof enable>>): string {
  if (!answer.ok) throw new Error(`${answer.code}: ${answer.reason}`);
  return answer.rule?.id as string;
}

describe("a non-owner cannot create a rule", () => {
  async function governed() {
    const t = await setup();
    const owner = await setUpOwner(t.r.hangarRoot);
    const maintainer = mintId("prn");
    const operator = mintId("prn");
    plantProjection(t.r.harness, owner, [
      { principal: maintainer, decide: "maintainer" },
      { principal: operator, decide: "operator" },
    ]);
    return { t, owner, maintainer, operator };
  }

  test("a maintainer's enable is refused for the owner; their propose files one owner-class request", async () => {
    const { t, maintainer } = await governed();
    const refused = await enable(t, {}, { kind: "principal", principal: maintainer });
    expect(refused).toMatchObject({
      ok: false,
      code: "forbidden",
      needs: "h.standing-rule.manage",
    });
    expect(readDelegations(t.r.harness)).toEqual({ state: "absent" });
    const proposed = await t.service.propose(t.harness, {
      action: "merge",
      terms: { days: 7 },
      actor: { kind: "principal", principal: maintainer },
      cmd: mintId("cmd"),
    });
    expect(proposed.ok).toBe(true);
    const read = readProposals(t.r.harness);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]).toMatchObject({
      kind: "standing-rule-proposal",
      requiredClass: "owner",
      proposedBy: maintainer,
      terms: { ruleKind: "delegate", action: "merge", terms: { days: 7 }, days: 7 },
      state: "pending",
    });
    expect(read.rows[0]).not.toHaveProperty("derivedFrom");
  });

  test("an operator's and a viewer's propose are refused", async () => {
    const { t, operator } = await governed();
    for (const principal of [operator, mintId("prn")]) {
      expect(
        await t.service.propose(t.harness, {
          action: "merge",
          actor: { kind: "principal", principal },
          cmd: mintId("cmd"),
        }),
      ).toMatchObject({ ok: false, code: "forbidden", needs: "h.delegation.propose" });
    }
    expect(readProposals(t.r.harness)).toEqual({ state: "absent" });
  });

  test("a service and a system actor are refused, even on a harness with no approver list", async () => {
    const t = await setup();
    const tree = treeBytes(t.r.harness);
    const actors: DecisionActor[] = [
      { kind: "principal", principal: mintId("prn"), service: true },
      { kind: "principal", principal: "sys:scheduler" },
      { kind: "principal", principal: "sys:delegations" },
      { kind: "anonymous" },
    ];
    for (const actor of actors) {
      const label = JSON.stringify(actor);
      expect([label, (await enable(t, {}, actor)) as DelegationRefusal]).toMatchObject([
        label,
        { ok: false, code: "forbidden" },
      ]);
      expect([
        label,
        await t.service.propose(t.harness, { action: "merge", actor, cmd: mintId("cmd") }),
      ]).toMatchObject([label, { ok: false, code: "forbidden" }]);
      for (const call of [
        t.service.update(t.harness, {
          rule: mintId("rule"),
          expect: 1,
          consequencesDigest: "0".repeat(64),
          confirm: "codebase-steward",
          actor,
          cmd: mintId("cmd"),
        }),
        t.service.resume(t.harness, {
          rule: mintId("rule"),
          expect: 1,
          consequencesDigest: "0".repeat(64),
          confirm: "codebase-steward",
          actor,
          cmd: mintId("cmd"),
        }),
      ]) {
        expect([label, await call]).toMatchObject([label, { ok: false, code: "forbidden" }]);
      }
    }
    // Nothing was written, not even the digest key.
    expect(treeBytes(t.r.harness)).toEqual(tree);
  });
});

describe("the consequences page binds what an owner agrees to", () => {
  test("a stale digest answers the page as it is now; a wrong name is refused", async () => {
    const t = await setup();
    const first = await t.service.enable(t.harness, {
      action: "merge",
      consequencesDigest: "0".repeat(64),
      confirm: "codebase-steward",
      actor: OWNER_LOCAL,
      cmd: mintId("cmd"),
    });
    expect(first).toMatchObject({ ok: false, code: "precondition-failed" });
    const page = (first as DelegationRefusal).page;
    expect(page?.consequencesDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(page?.text).toContain("Let codebase-steward merge its own pull requests");
    for (const confirm of ["", "Codebase-Steward", "someone-else"]) {
      expect(
        await t.service.enable(t.harness, {
          action: "merge",
          consequencesDigest: page?.consequencesDigest as string,
          confirm,
          actor: OWNER_LOCAL,
          cmd: mintId("cmd"),
        }),
      ).toMatchObject({ ok: false, code: "invalid" });
    }
    expect(readDelegations(t.r.harness)).toEqual({ state: "absent" });
    const ok = await t.service.enable(t.harness, {
      action: "merge",
      consequencesDigest: page?.consequencesDigest as string,
      confirm: "codebase-steward",
      actor: OWNER_LOCAL,
      cmd: mintId("cmd"),
    });
    expect(ok.ok).toBe(true);
    // A new active deployment makes a new page: the old digest no longer turns one on.
    await deploy(t.r.harness, {
      ceiling: { maxDays: 30, merge: {} },
      active: true,
      policy: POLICY_2,
      at: NOW + 1,
    });
    expect(
      await t.service.enable(t.harness, {
        action: "merge",
        consequencesDigest: page?.consequencesDigest as string,
        confirm: "codebase-steward",
        actor: OWNER_LOCAL,
        cmd: mintId("cmd"),
      }),
    ).toMatchObject({ ok: false, code: "precondition-failed" });
  });

  test("enabling from a request grants that request once; a person cannot grant it as a rule", async () => {
    const t = await setup();
    await t.service.propose(t.harness, {
      action: "merge",
      terms: { days: 7 },
      actor: OWNER_LOCAL,
      cmd: mintId("cmd"),
    });
    const read = readProposals(t.r.harness);
    const proposal = read.state === "present" ? (read.rows[0]?.id as string) : "";
    const grant = await t.r.service.decisions.resolve({
      harnessDir: t.r.harness,
      ref: proposal,
      choice: "grant",
      actor: OWNER_LOCAL,
      via: "cli",
    });
    expect(grant).toMatchObject({ outcome: "invalid" });
    expect(grant.reason).toContain(`crewhaus delegations enable merge --proposal ${proposal}`);
    const preview = await t.service.preview(t.harness, { action: "merge", terms: { days: 7 } });
    const first = await t.service.enable(t.harness, {
      action: "merge",
      terms: { days: 7 },
      consequencesDigest: preview.ok ? (preview.page.consequencesDigest ?? "0".repeat(64)) : "",
      confirm: "codebase-steward",
      proposal,
      actor: OWNER_LOCAL,
      cmd: mintId("cmd"),
    });
    // Filing the request made the harness's key, so the page read before has its digest.
    const digest = first.ok
      ? preview.ok
        ? (preview.page.consequencesDigest as string)
        : ""
      : ((first as DelegationRefusal).page?.consequencesDigest as string);
    const enabled = first.ok
      ? first
      : await t.service.enable(t.harness, {
          action: "merge",
          terms: { days: 7 },
          consequencesDigest: digest,
          confirm: "codebase-steward",
          proposal,
          actor: OWNER_LOCAL,
          cmd: mintId("cmd"),
        });
    expect(enabled).toMatchObject({ ok: true, proposal });
    const after = readProposals(t.r.harness);
    expect(after.state === "present" && after.rows[0]).toMatchObject({
      state: "granted",
      rule: enabled.ok ? enabled.rule?.id : "",
    });
    expect(enabled.ok && enabled.rule?.decision).toBe(proposal);
    const again = await t.service.enable(t.harness, {
      action: "merge",
      terms: { days: 7 },
      consequencesDigest: digest,
      confirm: "codebase-steward",
      proposal,
      actor: OWNER_LOCAL,
      cmd: mintId("cmd"),
    });
    expect(again).toMatchObject({ ok: false, code: "already-decided" });
    // A request is denied as before.
    await t.service.propose(t.harness, { action: "merge", actor: OWNER_LOCAL, cmd: mintId("cmd") });
    const pending = readProposals(t.r.harness);
    const second =
      pending.state === "present" ? pending.rows.find((r) => r.state === "pending")?.id : undefined;
    expect(
      await t.r.service.decisions.resolve({
        harnessDir: t.r.harness,
        ref: second as string,
        choice: "deny",
        actor: OWNER_LOCAL,
        via: "cli",
      }),
    ).toMatchObject({ outcome: "decided" });
  });
});

describe("a rule stays inside the ceiling", () => {
  test("too long, out of the ceiling, or naming gates is refused, and every required gate is still asked", async () => {
    const t = await setup({ ceiling: { maxDays: 20, merge: {} } });
    for (const terms of [
      { days: 21 },
      { days: 91 },
      { scope: { gates: ["scope"] } },
      { scope: { repositories: ["x"] } },
    ]) {
      expect([JSON.stringify(terms), await enable(t, terms as never)]).toMatchObject([
        JSON.stringify(terms),
        { ok: false, code: "invalid" },
      ]);
    }
    const ruleId = ruleOf(await enable(t, { days: 20 }));
    t.s.verdicts.held_out = { outcome: "fail", reason: "checks_failed" };
    await decision(t.r.harness);
    await apply(t);
    const checked = linesOf(t.r.harness).find((l) => l.event === "checked");
    expect(checked?.gates?.map((g) => g.gate)).toEqual(["scope", "held_out"]);
    expect(ruleState(t.r.harness, ruleId)?.terms).toEqual({ days: 20 });
  });

  test("a ceiling only on a prepared deployment, or none at all, allows nothing", async () => {
    for (const options of [
      { active: false },
      { ceiling: null },
      { ceiling: { maxDays: 30 } },
    ] as const) {
      const t = await setup(options);
      expect(await enable(t)).toMatchObject({ ok: false, code: "not-allowed" });
      const list = t.service.list(t.harness);
      expect(list.offers).toEqual([]);
    }
  });

  test("deployment records that cannot be read say so, never that the agreement forbids it", async () => {
    const t = await setup({ ceiling: null, active: false });
    const file = join(t.r.harness, controlPaths(t.r.harness).deploymentsFile);
    rmSync(file, { recursive: true, force: true });
    mkdirSync(file, { recursive: true });
    const listed = t.service.list(t.harness);
    expect(listed.empty).toMatchObject({
      reason: "unreadable",
      verb: `crewhaus delegations list --harness ${HRN}`,
    });
    expect(listed.empty?.remedy).toContain("cannot be read");
    expect(listed.unreadable.length).toBeGreaterThan(0);
  });

  test("the shipped composition serves merging alone, so every other action is unsupported", async () => {
    const r = rig();
    await deploy(r.harness, {
      ceiling: { maxDays: 30, merge: {} },
      active: true,
      policy: POLICY,
      at: NOW,
    });
    const harness = { dir: r.harness, id: HRN, name: "codebase-steward" };
    for (const action of ["rollout", "adopt", "assistant"] as const) {
      const answer = await r.service.delegations.preview(harness, { action });
      expect([action, answer]).toMatchObject([action, { ok: false, code: "unsupported" }]);
    }
    for (const action of ["rollout", "adopt"] as const) {
      const answer = await r.service.delegations.preview(harness, { action });
      expect((answer as DelegationRefusal).reason).toBe(NOTHING_DELEGABLE);
    }
    // Merging is served; a ceiling whose merge member names no repository allows none.
    const merge = await r.service.delegations.preview(harness, { action: "merge" });
    expect((merge as DelegationRefusal).reason).not.toBe(NOTHING_DELEGABLE);
    expect(r.service.delegations.list(harness)).toMatchObject({
      items: [],
      offers: [],
      empty: { reason: "no-data" },
      ceiling: { present: true, maxDays: 30 },
    });
  });
});

describe("the delegated path", () => {
  test("every gate passing: decided as the rule's, acted once under its authority", async () => {
    const t = await setup();
    const ruleId = ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    const summary = await apply(t);
    expect(summary).toMatchObject({ ran: true, decided: 1 });
    const row = decisionRow(t.r.harness, d.id);
    expect(row).toMatchObject({
      state: "consumed",
      decision: "grant",
      resolvedBy: "delegation",
      delegation: { rule: ruleId, revision: 1 },
      appliedBy: "sys:scheduler",
    });
    expect(row).not.toHaveProperty("decidedByPrincipal");
    // The pass that acted opens the action's watch.
    expect(events(t.r.harness)).toEqual([
      "checked",
      "planned",
      "decided",
      "acted",
      "watch-started",
    ]);
    expect(t.s.effects).toBe(1);
    const receipts = rowsOf(commandsLedgerOf(t.r.harness)).filter(
      (r) => r["kind"] === KINDS.execute,
    );
    const final = receipts.at(-1) as Record<string, unknown>;
    expect(final).toMatchObject({
      actor: "sys:executor",
      via: "system",
      target: `${HRN}/decision/${d.id}`,
      state: "succeeded",
      authority: { kind: "delegation", rule: ruleId, revision: 1 },
    });
    // The rollback was planned before the effect, and the next pass opens the watch.
    const planned = linesOf(t.r.harness).find((l) => l.event === "planned");
    expect(planned?.plan).toMatchObject({ kind: "revert" });
    await apply(t);
    expect(events(t.r.harness)).toHaveLength(5);
    const listed = t.service.list(t.harness);
    expect(listed.items[0]).toMatchObject({ id: ruleId, state: "active", uses: 1 });
    const detail = t.service.get(t.harness, ruleId);
    const decided = detail.ok ? detail.detail.log.find((l) => l.event === "decided") : undefined;
    expect(decided?.decidedByText).toContain(
      "Decided by delegation rule Merges its own pull requests (revision 1)",
    );
  });

  test("a tool approval in the ship class is never resolved by a rule, even with a live merge rule", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    const parked = await park(
      t.r.harness,
      "Bash",
      { command: "gh pr merge 12" },
      { actionClass: "ship", requiredClass: "maintainer" },
    );
    const d = await decision(t.r.harness);
    const summary = await apply(t);
    expect(summary).toMatchObject({ ran: true, decided: 1 });
    expect(decisionRow(t.r.harness, d.id)).toMatchObject({ resolvedBy: "delegation" });
    const approvals = foldReadOnly(join(t.r.harness, ".crewhaus", "sessions")).records;
    const still = approvals.find((r) => r.id === parked.id);
    expect(still).toBeDefined();
    expect(still?.decision).toBeUndefined();
    expect(still).not.toHaveProperty("resolvedBy");
    expect(still?.actionClass).toBe("ship");
  });

  test("a person's merge from the command line, run by a tool, is parked for a person too, even with a live merge rule", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    const parked = await park(
      t.r.harness,
      "Bash",
      { command: "crewhaus work merge wi_01JAAAAAAAAAAAAAAAAAAAAAAA" },
      { actionClass: "ship", requiredClass: "maintainer" },
    );
    await decision(t.r.harness);
    expect(await apply(t)).toMatchObject({ ran: true, decided: 1 });
    const approvals = foldReadOnly(join(t.r.harness, ".crewhaus", "sessions")).records;
    const still = approvals.find((r) => r.id === parked.id);
    expect(still?.decision).toBeUndefined();
    expect(still).not.toHaveProperty("resolvedBy");
    expect(still?.actionClass).toBe("ship");
  });

  test(
    "a failing held-out gate refuses: every verdict but a fresh pass for this revision",
    async () => {
      const cases: readonly [string, Partial<GateVerdict> | "throw"][] = [
        ["fail", { outcome: "fail", reason: "checks_failed" }],
        ["not-comparable", { outcome: "not-comparable" }],
        ["not-run", { outcome: "not-run" }],
        ["pending", { outcome: "pending" }],
        ["unknown", { outcome: "unknown" }],
        ["stale", { freshUntil: new Date(NOW - 1).toISOString() }],
        ["another revision", { boundTo: `sha256:${"f".repeat(64)}` }],
        ["a gate that throws", "throw"],
      ];
      for (const [name, verdict] of cases) {
        const t = await setup();
        ruleOf(await enable(t));
        t.s.verdicts.held_out = verdict;
        const d = await decision(t.r.harness);
        await apply(t);
        const lines = linesOf(t.r.harness);
        expect([name, lines.map((l) => l.event)]).toEqual([name, ["checked", "refused"]]);
        expect([name, lines[1]?.reason]).toEqual([
          name,
          name === "pending" ? "gates-pending" : "gates-refused",
        ]);
        expect(lines[1]?.gates).toHaveLength(2);
        expect([name, t.s.effects, decisionRow(t.r.harness, d.id)?.state]).toEqual([
          name,
          0,
          "pending",
        ]);
        // Asked again with nothing changed, nothing new is written.
        await apply(t);
        expect(linesOf(t.r.harness)).toHaveLength(2);
      }
    },
    SLOW,
  );

  test("the same verdict for another reason is written; for the same one it is not", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    const said: (string | undefined)[] = [];
    for (const reason of [
      "review_required",
      "checks_failed",
      "checks_failed",
      undefined,
      "stale",
    ]) {
      t.s.verdicts.held_out = { outcome: "fail", ...(reason !== undefined ? { reason } : {}) };
      await apply(t);
      const refused = linesOf(t.r.harness).filter(
        (l) => l.decision === d.id && l.event === "refused",
      );
      said.push(`${refused.length} ${refused.at(-1)?.gates?.[1]?.reason}`);
    }
    expect(said).toEqual([
      "1 review_required",
      "2 checks_failed",
      "2 checks_failed",
      "3 undefined",
      "4 stale",
    ]);
  });

  test(
    "first decision wins",
    async () => {
      const t = await setup();
      ruleOf(await enable(t));
      const granted = await decision(t.r.harness);
      await t.r.service.decisions.resolve({
        harnessDir: t.r.harness,
        ref: granted.id,
        choice: "grant",
        actor: OWNER_LOCAL,
        via: "cli",
      });
      const denied = await decision(t.r.harness);
      await t.r.service.decisions.resolve({
        harnessDir: t.r.harness,
        ref: denied.id,
        choice: "deny",
        actor: OWNER_LOCAL,
        via: "cli",
      });
      await apply(t);
      expect(t.s.effects).toBe(0);
      expect(decisionRow(t.r.harness, granted.id)).toMatchObject({ state: "granted" });
      expect(decisionRow(t.r.harness, granted.id)?.resolvedBy).toBeUndefined();
      expect(decisionRow(t.r.harness, denied.id)).toMatchObject({ state: "denied" });

      const once = await decision(t.r.harness);
      await Promise.all([apply(t), apply(t)]);
      expect(t.s.effects).toBe(1);
      expect(
        linesOf(t.r.harness).filter((l) => l.event === "decided" && l.decision === once.id),
      ).toHaveLength(1);

      const raced = await decision(t.r.harness);
      const rule = readDelegations(t.r.harness);
      const id = rule.state === "present" ? (rule.rows[0]?.id as string) : "";
      const answers = await Promise.all(
        [1, 2].map(() =>
          t.r.service.decisions.resolveDelegated({
            harnessDir: t.r.harness,
            ref: raced.id,
            delegation: { rule: id, revision: 1 },
            appliedBy: "sys:scheduler",
          }),
        ),
      );
      expect(answers.map((a) => a.outcome).sort()).toEqual(["already-decided", "decided"]);
    },
    SLOW,
  );
});

describe("expiry", () => {
  test("past the end it is not applied, reads expired, and is recorded once", async () => {
    const t = await setup();
    const ruleId = ruleOf(await enable(t));
    const rule = ruleState(t.r.harness, ruleId);
    expect(Date.parse(rule?.expiresAt as string) - NOW).toBe(14 * 86_400_000);
    await decision(t.r.harness);
    t.r.clock.now = Date.parse(rule?.expiresAt as string);
    expect(t.service.list(t.harness).items[0]?.state).toBe("expired");
    await apply(t);
    expect(t.s.effects).toBe(0);
    const file = join(t.r.harness, controlPaths(t.r.harness).delegationsFile);
    const count = () => readFileSync(file, "utf8").trim().split("\n").length;
    expect(ruleState(t.r.harness, ruleId)?.state).toBe("expired");
    const rows = count();
    t.r.clock.now += 2000;
    await apply(t);
    expect(count()).toBe(rows);
  });

  test("at its use cap it is exhausted", async () => {
    const t = await setup();
    const ruleId = ruleOf(await enable(t, { maxUses: 1 }));
    await decision(t.r.harness);
    await apply(t);
    expect(t.s.effects).toBe(1);
    await decision(t.r.harness);
    t.r.clock.now += 2000;
    await apply(t);
    expect(t.s.effects).toBe(1);
    expect(ruleState(t.r.harness, ruleId)?.state).toBe("exhausted");
  });
});

describe("a decision past its deadline is the agreement's fallback's", () => {
  for (const ifUnanswered of ["deny", "continue-independent"] as const) {
    test(`a ${ifUnanswered} fallback past its deadline: no rule grants it, and the fallback decides`, async () => {
      const t = await setup();
      ruleOf(await enable(t));
      seq += 1;
      const opened = await openActionDecision(t.r.harness, {
        kind: "merge",
        subject: { ref: `${HRN}/work/${mintId("wi")}`, revision: REV },
        requiredClass: "maintainer",
        proposedBy: "sys:scheduler",
        now: NOW + seq,
        policy: { deadlineMs: 60_000, ifUnanswered, agreementRevision: "sha256:x" },
      });
      if (!opened.ok) throw new Error(opened.reason);
      // An hour later, the delegation pass is the first to see the decision.
      t.r.clock.now = NOW + 3_600_000;
      await apply(t);
      const row = decisionRow(t.r.harness, opened.row.id);
      expect({
        resolvedBy: row?.resolvedBy,
        granted: row?.state === "granted",
        effects: t.s.effects,
      }).toEqual({ resolvedBy: undefined, granted: false, effects: 0 });
      // Asked directly, the rule's resolve applies the fallback and grants nothing.
      const direct = await t.r.service.decisions.resolveDelegated({
        harnessDir: t.r.harness,
        ref: opened.row.id,
        delegation: { rule: "rule_x", revision: "sha256:y" },
        appliedBy: "sys:delegation",
      });
      expect(direct.outcome).not.toBe("decided");
      const after = decisionRow(t.r.harness, opened.row.id);
      expect(after?.state === "granted").toBe(false);
      expect(after?.state).not.toBe("pending");
    });
  }

  test("before its deadline, the same rule still decides it", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    seq += 1;
    const opened = await openActionDecision(t.r.harness, {
      kind: "merge",
      subject: { ref: `${HRN}/work/${mintId("wi")}`, revision: REV },
      requiredClass: "maintainer",
      proposedBy: "sys:scheduler",
      now: NOW + seq,
      policy: { deadlineMs: 3_600_000, ifUnanswered: "deny", agreementRevision: "sha256:x" },
    });
    if (!opened.ok) throw new Error(opened.reason);
    t.r.clock.now = NOW + 60_000;
    await apply(t);
    expect(decisionRow(t.r.harness, opened.row.id)?.resolvedBy).toBe("delegation");
  });
});

describe("revocation", () => {
  test("revoked, a pass a second later applies nothing", async () => {
    const t = await setup();
    const ruleId = ruleOf(await enable(t));
    await apply(t);
    const d = await decision(t.r.harness);
    expect(
      await t.service.revoke(t.harness, { rule: ruleId, actor: OWNER_LOCAL, cmd: mintId("cmd") }),
    ).toMatchObject({ ok: true });
    t.r.clock.now += 1000;
    await apply(t);
    expect(t.s.effects).toBe(0);
    expect(decisionRow(t.r.harness, d.id)?.state).toBe("pending");
  });

  test("revoked while a gate answers: the decision is not applied", async () => {
    const t = await setup();
    const ruleId = ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    t.s.duringGate = async () => {
      t.s.duringGate = undefined;
      await t.service.revoke(t.harness, { rule: ruleId, actor: OWNER_LOCAL, cmd: mintId("cmd") });
    };
    await apply(t);
    expect(t.s.effects).toBe(0);
    expect(decisionRow(t.r.harness, d.id)?.state).toBe("pending");
  });

  test("revoked after the grant and before the effect: the effect refuses and a person is asked again", async () => {
    const t = await setup();
    const ruleId = ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    t.s.duringPlan = async () => {
      t.s.duringPlan = undefined;
      // A pause the cache has not seen: only the effect's own read sees it.
      await t.service.pause(t.harness, { rule: ruleId, actor: OWNER_LOCAL, cmd: mintId("cmd") });
    };
    await apply(t);
    expect(t.s.effects).toBe(0);
    const row = decisionRow(t.r.harness, d.id);
    expect(row).toMatchObject({ state: "superseded", supersededReason: "rule-revoked" });
    const fresh = decisionRow(t.r.harness, row?.supersededBy as string);
    expect(fresh).toMatchObject({ state: "pending", kind: "merge", subject: d.subject });
    expect(linesOf(t.r.harness).at(-1)).toMatchObject({ event: "refused", reason: "rule-revoked" });
  });

  test("a subject moved since the grant is asked again at its new revision", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    t.s.duringPlan = async () => {
      t.s.revision = `sha256:${"b".repeat(64)}`;
    };
    await apply(t);
    expect(t.s.effects).toBe(0);
    const row = decisionRow(t.r.harness, d.id);
    expect(row?.supersededReason).toBe("revision-changed");
    expect(decisionRow(t.r.harness, row?.supersededBy as string)?.subject.revision).toBe(
      `sha256:${"b".repeat(64)}`,
    );
  });
});

describe("the effect checks again before it acts", () => {
  /** What changed between the grant and the effect leaves the grant unspent and asks a person. */
  async function refusedAtEffect(
    t: Awaited<ReturnType<typeof setup>>,
    reason: string,
    supersede: string,
  ) {
    const d = await decision(t.r.harness);
    await apply(t);
    expect(t.s.effects).toBe(0);
    const row = decisionRow(t.r.harness, d.id);
    expect(row).toMatchObject({
      state: "superseded",
      resolvedBy: "delegation",
      supersededReason: supersede,
    });
    expect(decisionRow(t.r.harness, row?.supersededBy as string)).toMatchObject({
      state: "pending",
      kind: "merge",
      subject: d.subject,
    });
    const mine = linesOf(t.r.harness).filter((l) => l.decision === d.id);
    expect(mine.at(-1)).toMatchObject({ event: "refused", reason });
    // The executor's refusal is the one answer for the decision.
    expect(mine.filter((l) => l.event === "refused")).toHaveLength(1);
    expect(mine.map((l) => l.event)).not.toContain("acted");
  }

  test("the operator paused intake after the grant: paused", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    t.s.duringPlan = async () => {
      t.s.duringPlan = undefined;
      await writeOperatorRecord(t.r.harness, { intake: { paused: true } });
    };
    await refusedAtEffect(t, "paused", "paused");
  });

  test("the owner was demoted after the grant: the rule no longer holds", async () => {
    const t = await setup();
    const owner = await setUpOwner(t.r.hangarRoot);
    plantProjection(t.r.harness, owner);
    ruleOf(await enable(t));
    t.s.duringPlan = async () => {
      t.s.duringPlan = undefined;
      plantProjection(t.r.harness, mintId("prn"), [{ principal: owner, decide: "maintainer" }]);
    };
    await refusedAtEffect(t, "rule-revoked", "rule-revoked");
  });

  test("another build was activated after the grant: its policy or ceiling no longer binds", async () => {
    for (const ceiling of [
      { maxDays: 30, merge: {} },
      { maxDays: 20, merge: {} },
    ]) {
      const t = await setup();
      ruleOf(await enable(t));
      t.s.duringPlan = async () => {
        t.s.duringPlan = undefined;
        await deploy(t.r.harness, { ceiling, active: true, policy: POLICY_2, at: NOW + 5 });
      };
      await refusedAtEffect(t, "rule-revoked", "rule-revoked");
    }
  });

  test("another action started after the grant: one at a time, a person is asked", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    t.s.duringPlan = async () => {
      t.s.duringPlan = undefined;
      t.s.oneAtATime = false;
    };
    await refusedAtEffect(t, "one-at-a-time", "re-asked");
  });

  test("the rule's last use was spent after the grant: used up, never called revoked", async () => {
    const t = await setup();
    const ruleId = ruleOf(await enable(t, { maxUses: 1 }));
    t.s.duringPlan = async () => {
      t.s.duringPlan = undefined;
      await appendDelegationLog(t.r.harness, {
        v: 1,
        at: new Date(NOW).toISOString(),
        event: "acted",
        rule: ruleId,
        revision: 1,
        cmd: mintId("cmd"),
      });
    };
    await refusedAtEffect(t, "uses-exhausted", "re-asked");
  });
});

describe("a pass sees what it just did", () => {
  test("at a cap of one use, two waiting decisions: one is decided, the other waits", async () => {
    const t = await setup();
    ruleOf(await enable(t, { maxUses: 1 }));
    const a = await decision(t.r.harness);
    const b = await decision(t.r.harness);
    const summary = await apply(t);
    expect(summary).toMatchObject({ decided: 1 });
    expect(t.s.effects).toBe(1);
    expect(decisionRow(t.r.harness, a.id)?.state).toBe("consumed");
    expect(decisionRow(t.r.harness, b.id)).toMatchObject({ state: "pending" });
    expect(decisionRow(t.r.harness, b.id)?.resolvedBy).toBeUndefined();
    // Its rule is used up: no rule applies to it, so nothing is logged against it.
    expect(linesOf(t.r.harness).filter((l) => l.decision === b.id)).toEqual([]);
    expect(linesOf(t.r.harness).filter((l) => l.event === "decided")).toHaveLength(1);
  });

  test("an action that waits for the last one to act runs once per pass", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    const seen: string[][] = [];
    t.s.oneAtATime = (log) => {
      seen.push(log.map((l) => l.event));
      return !log.some((l) => l.event === "acted");
    };
    const a = await decision(t.r.harness);
    const b = await decision(t.r.harness);
    expect(await apply(t)).toMatchObject({ decided: 1 });
    expect(t.s.effects).toBe(1);
    expect(decisionRow(t.r.harness, a.id)?.state).toBe("consumed");
    expect(decisionRow(t.r.harness, b.id)?.state).toBe("pending");
    // The second decision was shown the first one's effect.
    expect(seen.at(-1)).toContain("acted");
  });
});

/**
 * Hold every effect until either pass settles or a second effect starts: one that starts
 * while the first is held shows as a count, never as a timeout.
 */
function holdEffects(t: Awaited<ReturnType<typeof setup>>): () => void {
  const held = deferred();
  let started = 0;
  t.s.duringEffect = () => {
    started += 1;
    if (started >= 2) held.open();
    return held.promise;
  };
  return held.open;
}

/** Two passes at once, each releasing the held effects, and `also`, when it settles. */
async function racedPasses(
  t: Awaited<ReturnType<typeof setup>>,
  also: () => void = () => {},
): Promise<void> {
  const release = holdEffects(t);
  const settled = () => {
    also();
    release();
  };
  await Promise.all([apply(t).finally(settled), apply(t).finally(settled)]);
}

/** A decision a person decides again: superseded, with a pending one in its place. */
function handedBack(t: Awaited<ReturnType<typeof setup>>, id: string, reason: string): void {
  const row = decisionRow(t.r.harness, id);
  expect(row).toMatchObject({ state: "superseded", supersededReason: reason });
  expect(decisionRow(t.r.harness, row?.supersededBy as string)).toMatchObject({
    state: "pending",
    kind: "merge",
  });
}

describe("a use is counted when it is claimed", () => {
  test(
    "two passes at once under a cap of one use act once, and leave no claim open",
    async () => {
      const t = await setup();
      ruleOf(await enable(t, { maxUses: 1 }));
      const a = await decision(t.r.harness);
      const b = await decision(t.r.harness);
      await racedPasses(t);
      expect(t.s.effects).toBe(1);
      const lines = linesOf(t.r.harness);
      const acted = lines.filter((l) => l.event === "acted");
      expect(acted).toHaveLength(1);
      const decided = lines.filter((l) => l.event === "decided");
      expect(decided).toHaveLength(1);
      expect(decided[0]?.decision).toBe(acted[0]?.decision as string);
      const other = acted[0]?.decision === a.id ? b : a;
      expect(decisionRow(t.r.harness, acted[0]?.decision as string)?.state).toBe("consumed");
      const theirs = lines.filter((l) => l.decision === other.id);
      if (theirs.length > 0) {
        expect(theirs.at(-1)).toMatchObject({ event: "refused", reason: "uses-exhausted" });
      }
      const row = decisionRow(t.r.harness, other.id);
      expect(row?.state).not.toBe("consumed");
      if (row?.state === "superseded") handedBack(t, other.id, "re-asked");
      else expect(row?.state).toBe("pending");
    },
    SLOW,
  );

  test(
    "two passes at once for a one-at-a-time action act once",
    async () => {
      const t = await setup();
      ruleOf(await enable(t));
      t.s.oneAtATime = (log) => !log.some((l) => l.event === "acted");
      const a = await decision(t.r.harness);
      const b = await decision(t.r.harness);
      await racedPasses(t);
      expect(t.s.effects).toBe(1);
      const lines = linesOf(t.r.harness);
      expect(lines.filter((l) => l.event === "acted")).toHaveLength(1);
      const states = [a, b].map((d) => decisionRow(t.r.harness, d.id)?.state);
      expect(states.filter((state) => state === "consumed")).toHaveLength(1);
    },
    SLOW,
  );

  test("an action whose outcome is unknown keeps its use until it is settled", async () => {
    const outcomes: readonly [string, () => Promise<Settlement>][] = [
      [
        "a run that throws",
        async () => {
          throw new Error("the host stopped answering");
        },
      ],
      ["a run that settles unknown", async () => ({ state: "unknown" })],
    ];
    for (const [name, run] of outcomes) {
      const t = await setup();
      const ruleId = ruleOf(await enable(t, { maxUses: 1 }));
      t.s.run = run;
      const d = await decision(t.r.harness);
      await apply(t);
      expect([
        name,
        linesOf(t.r.harness)
          .filter((l) => l.decision === d.id)
          .map((l) => l.event),
      ]).toEqual([name, ["checked", "planned", "decided", "outcome-unknown"]]);
      expect(events(t.r.harness)).not.toContain("refused");
      expect(events(t.r.harness)).not.toContain("watch-started");
      const unknown = linesOf(t.r.harness).find((l) => l.event === "outcome-unknown");
      expect(unknown?.cmd).toBeDefined();
      expect(unknown?.reason).toBeUndefined();
      const second = await decision(t.r.harness);
      t.r.clock.now += 2000;
      await apply(t);
      expect([name, t.s.effects]).toEqual([name, 1]);
      expect(decisionRow(t.r.harness, second.id)?.state).toBe("pending");
      expect(t.service.list(t.harness).items[0]).toMatchObject({ uses: 1, state: "exhausted" });
      // The rule's row is ended only by settled uses.
      expect(ruleState(t.r.harness, ruleId)?.state).toBe("enabled");
    }
  });

  test("an action whose outcome is unknown holds one at a time", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    t.s.oneAtATime = (log) => !log.some((l) => l.event === "acted");
    t.s.run = async () => ({ state: "unknown" });
    await decision(t.r.harness);
    await apply(t);
    const second = await decision(t.r.harness);
    t.r.clock.now += 2000;
    await apply(t);
    expect(t.s.effects).toBe(1);
    expect(decisionRow(t.r.harness, second.id)?.state).toBe("pending");
  });

  /**
   * Hold every executor where it reads the subject's revision until two have arrived, so
   * both have read everything outside the lock before either claims. `open` lets one go
   * that waits for a pass which settled without arriving.
   */
  function meetBeforeClaim(t: Awaited<ReturnType<typeof setup>>) {
    const met = deferred();
    let arrived = 0;
    t.s.duringRevision = async () => {
      arrived += 1;
      if (arrived >= 2) met.open();
      await met.promise;
    };
    return { arrived: () => arrived, open: met.open };
  }

  test(
    "two executors that both read before either claims act once, under a cap or one at a time",
    async () => {
      for (const rule of ["a cap of one use", "one at a time"] as const) {
        const t = await setup();
        ruleOf(await enable(t, rule === "a cap of one use" ? { maxUses: 1 } : {}));
        if (rule === "one at a time")
          t.s.oneAtATime = (log) => !log.some((l) => l.event === "acted");
        await decision(t.r.harness);
        await decision(t.r.harness);
        const met = meetBeforeClaim(t);
        await racedPasses(t, met.open);
        expect([rule, met.arrived()]).toEqual([rule, 2]);
        expect([rule, t.s.effects]).toEqual([rule, 1]);
        const lines = linesOf(t.r.harness);
        expect([rule, lines.filter((l) => l.event === "acted").length]).toEqual([rule, 1]);
        expect([rule, lines.filter((l) => l.event === "decided").length]).toEqual([rule, 1]);
      }
    },
    SLOW,
  );

  test("a claim that cannot be written: nothing is spent, nothing acts, and a person decides", async () => {
    if (process.getuid?.() === 0) return; // root writes through a read-only file
    const t = await setup();
    ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    const locked: string[] = [];
    t.s.duringRevision = async () => {
      t.s.duringRevision = undefined;
      lockLog(t.r.harness, locked);
    };
    let summary: Awaited<ReturnType<typeof apply>>;
    try {
      summary = await apply(t);
    } finally {
      for (const file of locked) chmodSync(file, 0o644);
    }
    expect(locked.length).toBeGreaterThan(0);
    expect(t.s.effects).toBe(0);
    expect(summary).toMatchObject({ decided: 1, refused: 1 });
    // The grant was never consumed: it went back to a person.
    handedBack(t, d.id, "re-asked");
    expect(events(t.r.harness)).not.toContain("decided");
  });

  test(
    "a second execute for a claimed decision writes nothing, and its claim still counts",
    async () => {
      for (const rule of ["a cap of one use", "one at a time"] as const) {
        const t = await setup();
        const ruleId = ruleOf(await enable(t, rule === "a cap of one use" ? { maxUses: 1 } : {}));
        if (rule === "one at a time")
          t.s.oneAtATime = (log) => !log.some((l) => l.event === "acted");
        const d1 = await decision(t.r.harness);
        const held = deferred();
        // A safety net only: the test opens it itself once the second pass is done.
        const timer = setTimeout(held.open, 2_000);
        let started!: () => void;
        const acting = new Promise<void>((resolve) => {
          started = resolve;
        });
        let running = 0;
        let maxRunning = 0;
        t.s.duringEffect = async () => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          started();
          await held.promise;
          running -= 1;
        };
        const first = apply(t);
        await acting;
        // The same decision is sent to its executor again while its effect runs.
        const again = await t.r.service.commands.submit({
          kind: KINDS.execute,
          actor: "sys:executor",
          target: `${HRN}/decision/${d1.id}`,
          ledger: { harness: t.r.harness },
          via: "system",
          authority: { kind: "delegation", rule: ruleId, revision: 1 },
        });
        expect(again.ok).toBe(true);
        expect(
          linesOf(t.r.harness)
            .filter((l) => l.decision === d1.id)
            .map((l) => l.event),
        ).toEqual(["checked", "planned", "decided"]);
        const d2 = await decision(t.r.harness);
        t.r.clock.now += 2000;
        await apply(t);
        expect([rule, t.s.effects, maxRunning]).toEqual([rule, 1, 1]);
        expect(decisionRow(t.r.harness, d2.id)?.state).not.toBe("consumed");
        clearTimeout(timer);
        held.open();
        await first;
        expect(
          linesOf(t.r.harness)
            .filter((l) => l.decision === d1.id)
            .map((l) => l.event),
        ).toEqual(["checked", "planned", "decided", "acted", "watch-started"]);
      }
    },
    SLOW,
  );

  test(
    "a refusal another pass logs for a claimed decision does not free the cap",
    async () => {
      const t = await setup();
      ruleOf(await enable(t, { maxUses: 1 }));
      const d1 = await decision(t.r.harness);
      await decision(t.r.harness);
      const release = holdEffects(t);
      const holding = t.s.duringEffect;
      const acting = deferred();
      t.s.duringEffect = async () => {
        acting.open();
        await holding?.();
      };
      const real = t.action.planRollback;
      let d1Plans = 0;
      (t.action as { planRollback: typeof real }).planRollback = async (subject, ctx) => {
        if (subject.ref === d1.subject.ref) {
          d1Plans += 1;
          if (d1Plans === 2) {
            // The other pass plans d1 once d1 is acting, and cannot plan it: it logs a
            // refusal of its own for d1.
            await Promise.race([acting.promise, Bun.sleep(1_000)]);
            return undefined;
          }
        }
        return real(subject, ctx);
      };
      await Promise.all([apply(t).finally(release), apply(t).finally(release)]);
      expect(d1Plans).toBe(2);
      expect(
        linesOf(t.r.harness).some(
          (l) => l.decision === d1.id && l.event === "refused" && l.cmd === undefined,
        ),
      ).toBe(true);
      expect(t.s.effects).toBe(1);
    },
    SLOW,
  );
});

// Root writes a file whatever its mode says.
describe.skipIf(process.getuid?.() === 0)("what can't be written down changes nothing", () => {
  const decisionsFile = (t: Awaited<ReturnType<typeof setup>>) =>
    join(t.r.harness, segmentRel(decisionsLedger(t.r.harness).records, 1));
  const claimed = (t: Awaited<ReturnType<typeof setup>>, id: string, gen: number) =>
    readClaim(decisionsLedger(t.r.harness), `gen/${id}/${gen}`).ok;

  test("a rule decides nothing while the decisions can take no line, and decides once they can", async () => {
    const t = await setup();
    const rule = ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    const resolve = () =>
      t.r.service.decisions.resolveDelegated({
        harnessDir: t.r.harness,
        ref: d.id,
        delegation: { rule, revision: 1 },
        appliedBy: "sys:scheduler",
      });
    chmodSync(decisionsFile(t), 0o400);
    const refused = await resolve();
    const pass = await apply(t);
    chmodSync(decisionsFile(t), 0o600);
    expect(refused.outcome).toBe("unavailable");
    expect(refused.reason).toContain("nothing was changed");
    expect(refused.reason).toContain("000001.jsonl");
    expect(refused.reason).not.toContain(t.r.harness);
    expect([pass.decided, t.s.effects, claimed(t, d.id, 2)]).toEqual([0, 0, false]);
    expect(await apply(t)).toMatchObject({ decided: 1 });
    expect([t.s.effects, decisionRow(t.r.harness, d.id)?.state]).toEqual([1, "consumed"]);
  });

  test("a rule's grant that can't be spent is kept, and the same command then carries it out", async () => {
    const t = await setup();
    const rule = ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    const delegation = { rule, revision: 1 };
    await t.r.service.decisions.resolveDelegated({
      harnessDir: t.r.harness,
      ref: d.id,
      delegation,
      appliedBy: "sys:scheduler",
    });
    const execute = () =>
      t.r.service.commands.submit({
        kind: KINDS.execute,
        actor: "sys:executor",
        target: `${HRN}/decision/${d.id}`,
        ledger: { harness: t.r.harness },
        via: "system",
        authority: { kind: "delegation", ...delegation },
      });
    chmodSync(decisionsFile(t), 0o400);
    const refused = await execute();
    chmodSync(decisionsFile(t), 0o600);
    if (!refused.ok) throw new Error(refused.refusal.message);
    expect(refused.receipt).toMatchObject({ state: "failed", outcome: { code: "unavailable" } });
    const [effect] = refused.receipt.effects ?? [];
    expect(effect).toMatchObject({ kind: KINDS.execute, status: "failed" });
    expect(effect?.note).toContain("the approval is not used up by this");
    expect(effect?.note).toContain("000001.jsonl");
    expect(effect?.note).not.toContain(t.r.harness);
    expect([t.s.effects, claimed(t, d.id, 3)]).toEqual([0, false]);
    expect(await execute()).toMatchObject({ ok: true, receipt: { state: "succeeded" } });
    expect([t.s.effects, decisionRow(t.r.harness, d.id)?.state]).toEqual([1, "consumed"]);
  });

  test("a grant the pass could not spend is asked again by the next pass that can write it", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    t.s.duringRevision = async () => {
      t.s.duringRevision = undefined;
      chmodSync(decisionsFile(t), 0o400);
    };
    expect(await apply(t)).toMatchObject({ decided: 1 });
    // While it stays closed nothing is claimed for it either.
    await apply(t);
    expect([decisionRow(t.r.harness, d.id)?.state, claimed(t, d.id, 3)]).toEqual([
      "granted",
      false,
    ]);
    chmodSync(decisionsFile(t), 0o600);
    await apply(t);
    handedBack(t, d.id, "re-asked");
    expect(t.s.effects).toBe(0);
    const read = readActionDecisions(t.r.harness);
    const asked = read.state === "present" ? read.rows.filter((row) => row.id !== d.id) : [];
    expect(asked).toHaveLength(1);
    expect(asked[0]?.subject).toEqual(d.subject);
    // The rule may decide the one that was asked again.
    await apply(t);
    expect(t.s.effects).toBe(1);
  });

  test("a grant that is claimed and has no line yet is carried out, once", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    t.s.duringRevision = async () => {
      t.s.duringRevision = undefined;
      _setLedgerSeamsForTest({ afterClaim: () => chmodSync(decisionsFile(t), 0o400) });
    };
    await apply(t).finally(() => {
      _setLedgerSeamsForTest(undefined);
      chmodSync(decisionsFile(t), 0o600);
    });
    expect([t.s.effects, claimed(t, d.id, 3)]).toEqual([1, true]);
    await apply(t);
    expect(t.s.effects).toBe(1);
  });

  /** The rule's file, and the state its own lines leave it in. */
  const rulesFile = (t: Awaited<ReturnType<typeof setup>>) =>
    join(t.r.harness, segmentRel(delegationsLedger(t.r.harness).records, 1));
  const stateByLines = (t: Awaited<ReturnType<typeof setup>>, id: string) => {
    const fold = foldStates(delegationsLedger(t.r.harness));
    return fold.ok ? fold.objects.get(id)?.state : fold.reason;
  };
  /** Decisions for the same subject as `d`, but for `d`. */
  const askedAgain = (
    t: Awaited<ReturnType<typeof setup>>,
    d: { id: string; subject: unknown },
  ) => {
    const read = readActionDecisions(t.r.harness);
    return read.state === "present"
      ? read.rows.filter(
          (row) => row.id !== d.id && JSON.stringify(row.subject) === JSON.stringify(d.subject),
        )
      : [];
  };

  test("a rule paused or revoked while its file is closed decides and does nothing from then on", async () => {
    for (const [stop, state] of [
      ["pause", "suspended"],
      ["revoke", "revoked"],
    ] as const) {
      const t = await setup();
      const id = ruleOf(await enable(t));
      const d = await decision(t.r.harness);
      const on = { rule: id, actor: OWNER_LOCAL, cmd: mintId("cmd") };
      chmodSync(rulesFile(t), 0o400);
      const stopped = await t.service[stop](t.harness, on);
      expect(stopped).toMatchObject({ ok: false, code: "unavailable" });
      expect((stopped as DelegationRefusal).reason).toContain(
        "the rule is stopped and that stands: it decides nothing from now on",
      );
      expect((stopped as DelegationRefusal).reason).toContain("delegations.jsonl");
      expect((stopped as DelegationRefusal).reason).not.toContain(t.r.harness);
      expect(stopped).not.toHaveProperty("stood");
      expect([ruleState(t.r.harness, id)?.state, stateByLines(t, id)]).toEqual([state, "enabled"]);
      // Asked again it is what it is, never undone.
      expect(await t.service[stop](t.harness, on)).toMatchObject({ code: "conflict" });
      await apply(t);
      chmodSync(rulesFile(t), 0o600);
      await apply(t);
      expect([stop, t.s.effects, decisionRow(t.r.harness, d.id)?.state]).toEqual([
        stop,
        0,
        "pending",
      ]);
      // By then it has its line.
      expect(stateByLines(t, id)).toBe(state);
    }
  });

  // A folder's mode stops no one on Windows.
  test.skipIf(process.platform === "win32")(
    "a rule whose file can't be locked is neither turned on nor paused, and the answer says which lock",
    async () => {
      const t = await setup();
      const id = ruleOf(await enable(t));
      const control = join(t.r.harness, ".crewhaus", "run", "control");
      chmodSync(control, 0o500);
      const on = { rule: id, actor: OWNER_LOCAL, cmd: mintId("cmd") };
      const answers = [await enable(t), await t.service.pause(t.harness, on)];
      chmodSync(control, 0o700);
      for (const answer of answers) {
        expect(answer).toMatchObject({ ok: false, code: "unavailable" });
        expect((answer as DelegationRefusal).reason).toContain("can't be locked");
        expect((answer as DelegationRefusal).reason).not.toContain(t.r.harness);
      }
      const read = readDelegations(t.r.harness);
      expect(read.state === "present" && read.rows.map((row) => row.state)).toEqual(["enabled"]);
      expect(await t.service.pause(t.harness, on)).toMatchObject({ ok: true });
    },
  );

  test("a rule stopped without its line stops what was already decided under it", async () => {
    const t = await setup();
    const id = ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    t.s.duringRevision = async () => {
      t.s.duringRevision = undefined;
      chmodSync(rulesFile(t), 0o400);
      await t.service.revoke(t.harness, { rule: id, actor: OWNER_LOCAL, cmd: mintId("cmd") });
    };
    await apply(t).finally(() => chmodSync(rulesFile(t), 0o600));
    expect([t.s.effects, decisionRow(t.r.harness, d.id)?.state]).toEqual([0, "superseded"]);
  });

  test("revoke all stops every rule whatever happens to the lines, and names what it could not stop", async () => {
    const t = await setup();
    const ids = [ruleOf(await enable(t)), ruleOf(await enable(t))].sort();
    const d = await decision(t.r.harness);
    const all = () =>
      t.service.revoke(t.harness, { all: true, actor: OWNER_LOCAL, cmd: mintId("cmd") });
    chmodSync(rulesFile(t), 0o400);
    // One whose claim can't be made is not stopped, and the answer says so.
    const [held, other] = ids as [string, string];
    const claims = join(t.r.harness, delegationsLedger(t.r.harness).claims, "gen", held);
    if (process.platform !== "win32") {
      chmodSync(claims, 0o500);
      const some = (await all()) as DelegationRefusal;
      chmodSync(claims, 0o700);
      expect(some.code).toBe("unavailable");
      expect(some.reason).toContain("the rule is stopped and that stands");
      expect(some.reason).toContain(`${held} is not stopped and can still act`);
      expect(ids.map((id) => ruleState(t.r.harness, id)?.state)).toEqual(["enabled", "revoked"]);
      expect(some.reason).not.toContain(other);
    }
    await all();
    expect(ids.map((id) => ruleState(t.r.harness, id)?.state)).toEqual(["revoked", "revoked"]);
    await apply(t);
    chmodSync(rulesFile(t), 0o600);
    await apply(t);
    expect([t.s.effects, decisionRow(t.r.harness, d.id)?.state]).toEqual([0, "pending"]);
    expect(ids.map((id) => stateByLines(t, id))).toEqual(["revoked", "revoked"]);
  });

  test("a grant is asked again also when the rule's own log could not say that it was not spent", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    const logs = () =>
      readdirSync(join(t.r.harness, ".crewhaus", "run", "control", "delegation-log"))
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => join(t.r.harness, ".crewhaus", "run", "control", "delegation-log", name));
    // Both files close after the use is claimed, before the spend: nothing else is folded there.
    let closed: string[] = [];
    t.s.duringRevision = async () => {
      t.s.duringRevision = undefined;
      _setLedgerSeamsForTest({
        afterLock: () => {
          if (linesOf(t.r.harness).at(-1)?.event !== "decided") return;
          _setLedgerSeamsForTest(undefined);
          closed = [decisionsFile(t), ...logs()];
          for (const file of closed) chmodSync(file, 0o400);
        },
      });
    };
    await apply(t).finally(() => _setLedgerSeamsForTest(undefined));
    expect(closed.length).toBeGreaterThan(1);
    expect(linesOf(t.r.harness).at(-1)?.event).toBe("decided");
    for (const file of closed) chmodSync(file, 0o600);
    expect([t.s.effects, decisionRow(t.r.harness, d.id)?.state]).toEqual([0, "granted"]);
    await apply(t);
    handedBack(t, d.id, "re-asked");
    await apply(t);
    await apply(t);
    expect([t.s.effects, askedAgain(t, d).length]).toEqual([1, 1]);
  });

  test("a decision the rule made whose line fails is carried out, or asked again: never left", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    _setLedgerSeamsForTest({
      afterClaim: () => {
        if (claimed(t, d.id, 2)) chmodSync(decisionsFile(t), 0o400);
      },
    });
    const first = await apply(t).finally(() => {
      _setLedgerSeamsForTest(undefined);
      chmodSync(decisionsFile(t), 0o600);
    });
    expect([first.decided, decisionRow(t.r.harness, d.id)?.state]).toEqual([1, "granted"]);
    for (let pass = 0; pass < 3; pass += 1) await apply(t);
    expect([t.s.effects, askedAgain(t, d).length]).toEqual([1, 1]);
  });

  test("a grant nobody carried out is asked again once it has waited, and not before", async () => {
    const t = await setup();
    const rule = ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    await t.r.service.decisions.resolveDelegated({
      harnessDir: t.r.harness,
      ref: d.id,
      delegation: { rule, revision: 1 },
      appliedBy: "sys:scheduler",
    });
    await apply(t);
    expect(decisionRow(t.r.harness, d.id)?.state).toBe("granted");
    t.r.clock.now += 11 * 60_000;
    await apply(t);
    handedBack(t, d.id, "re-asked");
    await apply(t);
    expect(t.s.effects).toBe(1);
  });

  test(
    "two passes at once ask again once for one grant",
    async () => {
      const t = await setup();
      ruleOf(await enable(t));
      const d = await decision(t.r.harness);
      t.s.duringRevision = async () => {
        t.s.duringRevision = undefined;
        chmodSync(decisionsFile(t), 0o400);
      };
      await apply(t);
      chmodSync(decisionsFile(t), 0o600);
      await Promise.all([apply(t), apply(t)]);
      expect(askedAgain(t, d)).toHaveLength(1);
      for (let pass = 0; pass < 2; pass += 1) await apply(t);
      expect([t.s.effects, askedAgain(t, d).length]).toEqual([1, 1]);
    },
    SLOW,
  );

  test(
    "asking again for one grant twice opens one decision, and a grant that is spent stays so",
    async () => {
      const t = await setup();
      const rule = ruleOf(await enable(t));
      const d = await decision(t.r.harness);
      await t.r.service.decisions.resolveDelegated({
        harnessDir: t.r.harness,
        ref: d.id,
        delegation: { rule, revision: 1 },
        appliedBy: "sys:scheduler",
      });
      const row = decisionRow(t.r.harness, d.id) as NonNullable<ReturnType<typeof decisionRow>>;
      const again = () => reask(t.r.harness, row, "re-asked", undefined, t.r.clock.now);
      chmodSync(decisionsFile(t), 0o400);
      expect(await again()).toBeUndefined();
      chmodSync(decisionsFile(t), 0o600);
      expect(decisionRow(t.r.harness, d.id)?.state).toBe("granted");
      const answers = await Promise.all([again(), again()]);
      expect(answers.filter((id) => id !== undefined)).toHaveLength(1);
      expect(askedAgain(t, d)).toHaveLength(1);
      const e = await decision(t.r.harness);
      await apply(t);
      const spent = decisionRow(t.r.harness, e.id) as typeof row;
      expect(spent.state).toBe("consumed");
      const both = [1, 2].map(() => reask(t.r.harness, spent, "re-asked", undefined, NOW));
      expect((await Promise.all(both)).filter((id) => id !== undefined)).toHaveLength(1);
      expect(decisionRow(t.r.harness, e.id)?.state).toBe("consumed");
    },
    SLOW,
  );

  test("an owner's yes that is claimed makes its rule, and one whose rule has no line yet is finished", async () => {
    const t = await setup();
    const ask = async () => {
      const asked = await t.service.propose(t.harness, {
        action: "merge",
        actor: OWNER_LOCAL,
        cmd: mintId("cmd"),
      });
      return asked.ok ? asked.proposal : "";
    };
    // The yes is claimed and has no line; the rule is made all the same.
    const first = await ask();
    _setLedgerSeamsForTest({
      afterClaim: () => {
        if (claimed(t, first, 2)) chmodSync(decisionsFile(t), 0o400);
      },
    });
    const made = await enable(t, {}, OWNER_LOCAL, first).finally(() => {
      _setLedgerSeamsForTest(undefined);
      chmodSync(decisionsFile(t), 0o600);
    });
    expect(ruleState(t.r.harness, ruleOf(made))?.state).toBe("enabled");
    // The rule's own line fails after the yes: it is not on, and turning it on again finishes it.
    const second = await ask();
    _setLedgerSeamsForTest({
      afterClaim: () => {
        if (claimed(t, second, 2)) chmodSync(rulesFile(t), 0o400);
      },
    });
    const refused = await enable(t, {}, OWNER_LOCAL, second).finally(() => {
      _setLedgerSeamsForTest(undefined);
      chmodSync(rulesFile(t), 0o600);
    });
    expect(refused).toMatchObject({ ok: false, code: "unavailable" });
    expect((refused as DelegationRefusal).reason).toContain("the rule is not on yet");
    const read = readProposals(t.r.harness);
    const yes = read.state === "present" ? read.rows.find((row) => row.id === second) : undefined;
    expect(yes?.state).toBe("granted");
    expect(ruleState(t.r.harness, yes?.rule as string)).toBeUndefined();
    const finished = await enable(t, {}, OWNER_LOCAL, second);
    expect([ruleOf(finished), ruleState(t.r.harness, yes?.rule as string)?.state]).toEqual([
      yes?.rule as string,
      "enabled",
    ]);
    expect(await enable(t, {}, OWNER_LOCAL, second)).toMatchObject({ code: "already-decided" });
  });

  test("an owner's yes to a requested rule is given only when the yes and the rule can both be written", async () => {
    const t = await setup();
    await t.service.propose(t.harness, { action: "merge", actor: OWNER_LOCAL, cmd: mintId("cmd") });
    const read = readProposals(t.r.harness);
    const proposal = read.state === "present" ? (read.rows[0]?.id as string) : "";
    const rules = join(t.r.harness, segmentRel(delegationsLedger(t.r.harness).records, 1));
    mkdirSync(dirname(rules), { recursive: true });
    writeFileSync(rules, "", { mode: 0o600 });
    for (const file of [decisionsFile(t), rules]) {
      chmodSync(file, 0o400);
      const refused = await enable(t, {}, OWNER_LOCAL, proposal);
      chmodSync(file, 0o600);
      expect(refused).toMatchObject({ ok: false, code: "unavailable" });
      const { reason } = refused as DelegationRefusal;
      expect(reason).toContain("nothing was changed");
      expect(reason).toContain(`"${relative(t.r.harness, file).split(sep).join("/")}"`);
      expect(reason).not.toContain(t.r.harness);
      expect(claimed(t, proposal, 2)).toBe(false);
    }
    expect(await enable(t, {}, OWNER_LOCAL, proposal)).toMatchObject({ ok: true, proposal });
  });

  test("a rule that can't be resumed for its line stays paused; one that is paused is, whatever its line", async () => {
    const t = await setup();
    const id = ruleOf(await enable(t));
    const rules = join(t.r.harness, segmentRel(delegationsLedger(t.r.harness).records, 1));
    const pause = () =>
      t.service.pause(t.harness, { rule: id, actor: OWNER_LOCAL, cmd: mintId("cmd") });
    const gen = (n: number) => readClaim(delegationsLedger(t.r.harness), `gen/${id}/${n}`).ok;
    chmodSync(rules, 0o400);
    const paused = await pause();
    chmodSync(rules, 0o600);
    expect(paused).toMatchObject({ ok: false, code: "unavailable" });
    expect((paused as DelegationRefusal).reason).toContain("that stands");
    expect(gen(2)).toBe(true);
    expect(ruleState(t.r.harness, id)?.state).toBe("suspended");
    const page = await t.service.previewRule(t.harness, { rule: id, mode: "resume" });
    const digest = page.ok ? (page.page.consequencesDigest as string) : "";
    const resume = () =>
      t.service.resume(t.harness, {
        rule: id,
        expect: 1,
        consequencesDigest: digest,
        confirm: "codebase-steward",
        actor: OWNER_LOCAL,
        cmd: mintId("cmd"),
      });
    chmodSync(rules, 0o400);
    const refused = await resume();
    chmodSync(rules, 0o600);
    expect(refused).toMatchObject({ ok: false, code: "unavailable" });
    expect((refused as DelegationRefusal).reason).toContain("nothing was changed");
    expect(gen(3)).toBe(false);
    expect(await resume()).toMatchObject({ ok: true });
  });
});

describe("a change that lands while the effect reads the subject wins", () => {
  test(
    "a revoke, a member's pause or a new revision of the rule: nothing acts",
    async () => {
      const changes = {
        revoke: async (t: Awaited<ReturnType<typeof setup>>, rule: string) => {
          expect(
            await t.service.revoke(t.harness, { rule, actor: OWNER_LOCAL, cmd: mintId("cmd") }),
          ).toMatchObject({ ok: true });
        },
        pause: async (t: Awaited<ReturnType<typeof setup>>, rule: string) => {
          expect(
            await t.service.pause(t.harness, { rule, actor: OWNER_LOCAL, cmd: mintId("cmd") }),
          ).toMatchObject({ ok: true });
        },
        change: async (t: Awaited<ReturnType<typeof setup>>, rule: string) => {
          const page = await t.service.previewRule(t.harness, {
            rule,
            mode: "change",
            terms: { days: 3 },
          });
          if (!page.ok) throw new Error("no page");
          expect(
            await t.service.update(t.harness, {
              rule,
              expect: 1,
              terms: { days: 3 },
              consequencesDigest: page.page.consequencesDigest as string,
              confirm: "codebase-steward",
              actor: OWNER_LOCAL,
              cmd: mintId("cmd"),
            }),
          ).toMatchObject({ ok: true });
        },
      } as const;
      for (const [name, land] of Object.entries(changes)) {
        const t = await setup();
        const ruleId = ruleOf(await enable(t, { maxUses: 5 }));
        const d = await decision(t.r.harness);
        let calls = 0;
        t.s.duringRevision = async () => {
          calls += 1;
          await land(t, ruleId);
        };
        await apply(t);
        expect([name, calls]).toEqual([name, 1]);
        expect([name, t.s.effects]).toEqual([name, 0]);
        expect([name, decisionRow(t.r.harness, d.id)?.state]).not.toEqual([name, "consumed"]);
        const mine = linesOf(t.r.harness).filter((l) => l.decision === d.id);
        expect([name, mine.some((l) => l.event === "decided")]).toEqual([name, false]);
        expect([name, mine.at(-1)?.event]).toEqual([name, "refused"]);
      }
    },
    SLOW,
  );
});

describe("every grant acts, goes back to a person, or stays counted", () => {
  /** The rig's delegation service with an execute submit that never reaches the executor. */
  function undispatched(t: Awaited<ReturnType<typeof setup>>, answer: "refused" | "accepted") {
    const submit: typeof t.r.service.commands.submit = async (request, effect) => {
      if (request.kind !== KINDS.execute) return t.r.service.commands.submit(request, effect);
      if (answer === "accepted") {
        return t.r.service.commands.submit({ ...request, queued: true }, effect);
      }
      return {
        ok: false,
        refusal: { code: "unavailable", message: "the receipt could not be written" },
      } as never;
    };
    return createDelegations({
      hangarRoot: t.r.hangarRoot,
      identity: IDENTITY,
      now: () => t.r.clock.now,
      decisions: t.r.service.decisions,
      commands: { submit },
      actions: [t.action],
    });
  }

  for (const answer of ["refused", "accepted"] as const) {
    test(`a grant the executor never answered goes back to a person (submit ${answer})`, async () => {
      const t = await setup();
      ruleOf(await enable(t));
      const d = await decision(t.r.harness);
      const summary = await undispatched(t, answer).apply(t.harness, {
        appliedBy: "sys:scheduler",
      });
      expect(summary).toMatchObject({ decided: 1, refused: 1 });
      expect(t.s.effects).toBe(0);
      handedBack(t, d.id, "re-asked");
      const mine = linesOf(t.r.harness).filter((l) => l.decision === d.id);
      expect(mine.at(-1)).toMatchObject({ event: "refused", reason: "not-dispatched" });
      expect(mine.map((l) => l.event)).not.toContain("decided");
    });
  }

  test("a rule that is not on record at the effect: nothing acts and a person decides", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    const ghost = mintId("rule");
    const granted = await t.r.service.decisions.resolveDelegated({
      harnessDir: t.r.harness,
      ref: d.id,
      delegation: { rule: ghost, revision: 1 },
      appliedBy: "sys:scheduler",
    });
    expect(granted.outcome).toBe("decided");
    await t.r.service.commands.submit({
      kind: KINDS.execute,
      actor: "sys:executor",
      target: `${HRN}/decision/${d.id}`,
      ledger: { harness: t.r.harness },
      via: "system",
      authority: { kind: "delegation", rule: ghost, revision: 1 },
    });
    expect(t.s.effects).toBe(0);
    expect(linesOf(t.r.harness).filter((l) => l.decision === d.id)).toEqual([
      expect.objectContaining({ event: "refused", reason: "rule-revoked", rule: ghost }),
    ]);
    handedBack(t, d.id, "rule-revoked");
  });

  test("a decision that is not on record at the effect: nothing acts, and it is logged", async () => {
    const t = await setup();
    const ruleId = ruleOf(await enable(t));
    const missing = mintId("dec");
    await t.r.service.commands.submit({
      kind: KINDS.execute,
      actor: "sys:executor",
      target: `${HRN}/decision/${missing}`,
      ledger: { harness: t.r.harness },
      via: "system",
      authority: { kind: "delegation", rule: ruleId, revision: 1 },
    });
    expect(t.s.effects).toBe(0);
    expect(linesOf(t.r.harness)).toEqual([
      expect.objectContaining({
        event: "refused",
        reason: "decision-missing",
        rule: ruleId,
        decision: missing,
      }),
    ]);
  });
});

describe("terms are kept, and a request is answered on its own terms", () => {
  const TERMS_SENTENCE =
    "This request asked for other terms: answer it as asked, or turn on a new rule.";

  test("a change that gives only a length keeps the use cap and the scope", async () => {
    const t = await setup();
    t.s.scopeFields = { branches: () => undefined };
    const ruleId = ruleOf(await enable(t, { maxUses: 3, scope: { branches: ["main"] } }));
    const short = await t.service.previewRule(t.harness, {
      rule: ruleId,
      mode: "change",
      terms: { days: 7 },
    });
    const whole = await t.service.previewRule(t.harness, {
      rule: ruleId,
      mode: "change",
      terms: { days: 7, maxUses: 3, scope: { branches: ["main"] } },
    });
    if (!short.ok || !whole.ok) throw new Error("no page");
    expect(short.page.consequencesDigest).toBeDefined();
    expect(short.page.consequencesDigest).toBe(whole.page.consequencesDigest as string);
    const changed = await t.service.update(t.harness, {
      rule: ruleId,
      expect: 1,
      terms: { days: 7 },
      consequencesDigest: short.page.consequencesDigest as string,
      confirm: "codebase-steward",
      actor: OWNER_LOCAL,
      cmd: mintId("cmd"),
    });
    expect(changed).toMatchObject({ ok: true });
    const row = ruleState(t.r.harness, ruleId);
    expect(row?.revision).toBe(2);
    expect(row?.maxUses).toBe(3);
    expect(row?.terms).toEqual({ days: 7, maxUses: 3, scope: { branches: ["main"] } });
  });

  test("a request is turned on only with the terms it asked for", async () => {
    const t = await setup();
    const proposed = await t.service.propose(t.harness, {
      action: "merge",
      terms: { days: 7, maxUses: 2 },
      actor: OWNER_LOCAL,
      cmd: mintId("cmd"),
    });
    if (!proposed.ok) throw new Error(proposed.reason);
    const proposal = proposed.proposal as string;
    expect(t.service.list(t.harness).proposals[0]).toMatchObject({
      id: proposal,
      days: 7,
      maxUses: 2,
    });
    const ask = (consequencesDigest: string) =>
      t.service.enable(t.harness, {
        action: "merge",
        terms: { maxUses: 3 },
        consequencesDigest,
        confirm: "codebase-steward",
        actor: OWNER_LOCAL,
        cmd: mintId("cmd"),
        proposal,
      });
    const first = await ask("0".repeat(64));
    expect(first).toMatchObject({
      ok: false,
      code: "precondition-failed",
      reason: TERMS_SENTENCE,
    });
    const digest = first.ok ? undefined : first.page?.consequencesDigest;
    expect(digest).toBeDefined();
    expect(await ask(digest as string)).toMatchObject({ ok: false, reason: TERMS_SENTENCE });
    const waiting = readProposals(t.r.harness);
    expect(
      waiting.state === "present" ? waiting.rows.find((r) => r.id === proposal)?.state : undefined,
    ).toBe("pending");
    expect(readDelegations(t.r.harness)).toMatchObject({ state: "absent" });

    const answered = await enable(t, { days: 7 }, OWNER_LOCAL, proposal);
    expect(answered).toMatchObject({ ok: true, proposal });
    const ruleId = ruleOf(answered);
    expect(ruleState(t.r.harness, ruleId)).toMatchObject({
      maxUses: 2,
      terms: { days: 7, maxUses: 2 },
    });
    const done = readProposals(t.r.harness);
    expect(
      done.state === "present" ? done.rows.find((r) => r.id === proposal)?.state : undefined,
    ).toBe("granted");
  });

  test("a request's page is drawn from its own terms, and answering it sends none", async () => {
    const t = await setup();
    t.s.scopeFields = { branches: () => undefined };
    const asked = { days: 7, maxUses: 2, scope: { branches: ["release/hotfix"] } };
    const proposed = await t.service.propose(t.harness, {
      action: "merge",
      terms: asked,
      actor: OWNER_LOCAL,
      cmd: mintId("cmd"),
    });
    if (!proposed.ok) throw new Error(proposed.reason);
    const proposal = proposed.proposal as string;
    // The first answer makes the harness's digest key; the page is then read with its digest.
    const first = await t.service.enable(t.harness, {
      action: "merge",
      consequencesDigest: "0".repeat(64),
      confirm: "codebase-steward",
      actor: OWNER_LOCAL,
      cmd: mintId("cmd"),
      proposal,
    });
    expect(first).toMatchObject({ ok: false, code: "precondition-failed" });
    const page = await t.service.preview(t.harness, { action: "merge", proposal });
    const whole = await t.service.preview(t.harness, { action: "merge", terms: asked });
    if (!page.ok || !whole.ok) throw new Error("no page");
    expect(page.page.consequencesDigest).toBeDefined();
    expect(page.page.consequencesDigest).toBe(whole.page.consequencesDigest as string);
    expect(page.page.consequencesDigest).toBe(
      first.ok ? undefined : (first.page?.consequencesDigest as string),
    );
    const answered = await t.service.enable(t.harness, {
      action: "merge",
      consequencesDigest: page.page.consequencesDigest as string,
      confirm: "codebase-steward",
      actor: OWNER_LOCAL,
      cmd: mintId("cmd"),
      proposal,
    });
    expect(answered).toMatchObject({ ok: true, proposal });
    expect(ruleState(t.r.harness, ruleOf(answered))?.terms).toEqual(asked);
    // An answered request has no page to draw.
    expect(await t.service.preview(t.harness, { action: "merge", proposal })).toMatchObject({
      ok: false,
      code: "already-decided",
    });
    expect(
      await t.service.preview(t.harness, { action: "merge", proposal: mintId("dec") }),
    ).toMatchObject({ ok: false, code: "not-found" });
  });
});

/** Make every segment of the application log read-only; answers the files it locked. */
function lockLog(harness: string, locked: string[]): void {
  const logDir = join(harness, controlPaths(harness).delegationLogDir);
  for (const name of readdirSync(logDir)) {
    const file = join(logDir, name);
    if (!statSync(file).isFile()) continue;
    chmodSync(file, 0o444);
    locked.push(file);
  }
}

describe("the rollback plan is on disk before anything acts", () => {
  test("a plan that cannot be written: nothing is decided and nothing acts", async () => {
    if (process.getuid?.() === 0) return; // root writes through a read-only file
    const t = await setup();
    ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    const locked: string[] = [];
    t.s.duringPlan = async () => {
      t.s.duringPlan = undefined;
      lockLog(t.r.harness, locked);
    };
    let summary: Awaited<ReturnType<typeof apply>>;
    try {
      summary = await apply(t);
    } finally {
      for (const file of locked) chmodSync(file, 0o644);
    }
    expect(locked.length).toBeGreaterThan(0);
    expect(summary).toMatchObject({ decided: 0, refused: 1 });
    expect(t.s.effects).toBe(0);
    expect(decisionRow(t.r.harness, d.id)?.state).toBe("pending");
    expect(events(t.r.harness)).toEqual(["checked"]);
  });

  test("an action whose record could not be written says so on its receipt", async () => {
    if (process.getuid?.() === 0) return; // root writes through a read-only file
    const t = await setup();
    ruleOf(await enable(t));
    await decision(t.r.harness);
    const locked: string[] = [];
    t.s.duringEffect = async () => {
      t.s.duringEffect = undefined;
      lockLog(t.r.harness, locked);
    };
    try {
      await apply(t);
    } finally {
      for (const file of locked) chmodSync(file, 0o644);
    }
    expect(t.s.effects).toBe(1);
    expect(events(t.r.harness)).not.toContain("acted");
    const final = rowsOf(commandsLedgerOf(t.r.harness))
      .filter((r) => r["kind"] === KINDS.execute)
      .at(-1) as Record<string, unknown>;
    expect(final["effects"]).toContainEqual(
      expect.objectContaining({ kind: "delegation.acted", status: "failed" }),
    );
  });

  test("an action whose unknown outcome could not be recorded says so on its receipt", async () => {
    if (process.getuid?.() === 0) return; // root writes through a read-only file
    const t = await setup();
    ruleOf(await enable(t));
    await decision(t.r.harness);
    t.s.run = async () => ({ state: "unknown" });
    const locked: string[] = [];
    t.s.duringEffect = async () => {
      t.s.duringEffect = undefined;
      lockLog(t.r.harness, locked);
    };
    try {
      await apply(t);
    } finally {
      for (const file of locked) chmodSync(file, 0o644);
    }
    expect(t.s.effects).toBe(1);
    expect(events(t.r.harness)).not.toContain("outcome-unknown");
    const final = rowsOf(commandsLedgerOf(t.r.harness))
      .filter((r) => r["kind"] === KINDS.execute)
      .at(-1) as Record<string, unknown>;
    expect(final["effects"]).toContainEqual(
      expect.objectContaining({ kind: "delegation.unknown", status: "failed" }),
    );
  });
});

describe("a page that cannot be drawn", () => {
  test("a name with a space draws, quoted on its CLI line; a broken page answers a sentence", async () => {
    const t = await setup();
    const spaced = await t.service.preview(
      { ...t.harness, name: "Support bot" },
      { action: "merge" },
    );
    if (!spaced.ok) throw new Error(spaced.reason);
    expect(spaced.page.verb).toEndWith("--confirm 'Support bot'");
    t.s.host = [{ template: "does.deploy" }];
    const broken = await t.service.preview(t.harness, { action: "merge" });
    expect(broken).toEqual({
      ok: false,
      code: "invalid",
      reason: "This page could not be built for this harness.",
    });
  });
});

describe("suspension", () => {
  test("an owner demoted, a new policy revision, or a new ceiling suspends in one pass", async () => {
    const t = await setup();
    const owner = await setUpOwner(t.r.hangarRoot);
    plantProjection(t.r.harness, owner);
    const ruleId = ruleOf(await enable(t));
    expect(ruleState(t.r.harness, ruleId)?.owner).toBe(owner);
    plantProjection(t.r.harness, mintId("prn"), [{ principal: owner, decide: "maintainer" }]);
    t.r.clock.now += 1000;
    await apply(t);
    expect(ruleState(t.r.harness, ruleId)).toMatchObject({
      state: "suspended",
      reason: "owner-authority-changed",
    });

    const p = await setup();
    const second = ruleOf(await enable(p));
    await deploy(p.r.harness, {
      ceiling: { maxDays: 30, merge: {} },
      active: true,
      policy: POLICY_2,
      at: NOW + 5,
    });
    p.r.clock.now += 1000;
    await apply(p);
    expect(ruleState(p.r.harness, second)).toMatchObject({
      state: "suspended",
      reason: "policy-changed",
    });

    const c = await setup();
    const third = ruleOf(await enable(c));
    await deploy(c.r.harness, {
      ceiling: { maxDays: 20, merge: {} },
      active: true,
      policy: POLICY_2,
      at: NOW + 5,
    });
    c.r.clock.now += 1000;
    await apply(c);
    expect(ruleState(c.r.harness, third)).toMatchObject({
      state: "suspended",
      reason: "ceiling-changed",
    });
  });

  test("a pass that read an older revision never writes over a newer one", async () => {
    const t = await setup();
    const ruleId = ruleOf(await enable(t));
    const change = async (expect: number, days: number) => {
      const page = await t.service.previewRule(t.harness, {
        rule: ruleId,
        mode: "change",
        terms: { days },
      });
      if (!page.ok) throw new Error(page.reason);
      return t.service.update(t.harness, {
        rule: ruleId,
        expect,
        terms: { days },
        consequencesDigest: page.page.consequencesDigest as string,
        confirm: "codebase-steward",
        actor: OWNER_LOCAL,
        cmd: mintId("cmd"),
      });
    };
    expect(await change(1, 10)).toMatchObject({ ok: true });
    // A pass reads revision 2 into its one-second cache.
    await apply(t);
    // Inside that second: the owner narrows the rule, then another ceiling is activated.
    expect(await change(2, 5)).toMatchObject({ ok: true });
    await deploy(t.r.harness, {
      ceiling: { maxDays: 20, merge: {} },
      active: true,
      policy: POLICY_2,
      at: NOW + 5,
    });
    await apply(t);
    expect(ruleState(t.r.harness, ruleId)).toMatchObject({
      state: "suspended",
      reason: "ceiling-changed",
      revision: 3,
      terms: { days: 5 },
    });
  });

  test("two changes made from the same revision: one lands, the other is told to read again", async () => {
    const t = await setup();
    const ruleId = ruleOf(await enable(t));
    const pages = await Promise.all(
      [6, 8].map((days) =>
        t.service.previewRule(t.harness, { rule: ruleId, mode: "change", terms: { days } }),
      ),
    );
    const answers = await Promise.all(
      pages.map((page, i) => {
        if (!page.ok) throw new Error(page.reason);
        return t.service.update(t.harness, {
          rule: ruleId,
          expect: 1,
          terms: { days: i === 0 ? 6 : 8 },
          consequencesDigest: page.page.consequencesDigest as string,
          confirm: "codebase-steward",
          actor: OWNER_LOCAL,
          cmd: mintId("cmd"),
        });
      }),
    );
    expect(answers.map((a) => (a.ok ? "ok" : a.code)).sort()).toEqual(["conflict", "ok"]);
    const read = readDelegations(t.r.harness);
    const revisions =
      read.state === "present"
        ? read.rows.filter((r) => r.id === ruleId).map((r) => r.revision)
        : [];
    expect(revisions).toEqual([2]);
  });

  test("resume is the owner's, with a fresh page", async () => {
    const t = await setup();
    const owner = await setUpOwner(t.r.hangarRoot);
    const maintainer = mintId("prn");
    plantProjection(t.r.harness, owner, [{ principal: maintainer, decide: "maintainer" }]);
    const ruleId = ruleOf(await enable(t));
    expect(
      await t.service.pause(t.harness, {
        rule: ruleId,
        actor: { kind: "principal", principal: maintainer },
        cmd: mintId("cmd"),
      }),
    ).toMatchObject({ ok: true });
    expect(ruleState(t.r.harness, ruleId)).toMatchObject({
      state: "suspended",
      reason: "paused-by-member",
    });
    const page = await t.service.previewRule(t.harness, { rule: ruleId, mode: "resume" });
    const digest = page.ok ? (page.page.consequencesDigest as string) : "";
    expect(page.ok && page.page.verb).toContain(`crewhaus delegations resume ${ruleId}`);
    expect(
      await t.service.resume(t.harness, {
        rule: ruleId,
        expect: 1,
        consequencesDigest: digest,
        confirm: "codebase-steward",
        actor: { kind: "principal", principal: maintainer },
        cmd: mintId("cmd"),
      }),
    ).toMatchObject({ ok: false, code: "forbidden" });
    expect(
      await t.service.resume(t.harness, {
        rule: ruleId,
        expect: 1,
        consequencesDigest: "0".repeat(64),
        confirm: "codebase-steward",
        actor: OWNER_LOCAL,
        cmd: mintId("cmd"),
      }),
    ).toMatchObject({ ok: false, code: "precondition-failed" });
    expect(
      await t.service.resume(t.harness, {
        rule: ruleId,
        expect: 1,
        consequencesDigest: digest,
        confirm: "codebase-steward",
        actor: OWNER_LOCAL,
        cmd: mintId("cmd"),
      }),
    ).toMatchObject({ ok: true });
    expect(ruleState(t.r.harness, ruleId)).toMatchObject({ state: "resumed", revision: 2 });
  });
});

describe("the operator wins", () => {
  test("paused, disabled or unreadable: nothing applied, a not-applied line says why", async () => {
    const plants: readonly [string, (dir: string) => Promise<void>][] = [
      [
        "paused",
        async (dir) => void (await writeOperatorRecord(dir, { intake: { paused: true } })),
      ],
      [
        "disabled",
        async (dir) => void (await writeOperatorRecord(dir, { deployment: { disabled: true } })),
      ],
      [
        "unreadable",
        async (dir) => {
          const file = join(dir, controlPaths(dir).operatorFile);
          mkdirSync(join(file, ".."), { recursive: true });
          writeFileSync(file, "{not json");
        },
      ],
    ];
    for (const [name, plant] of plants) {
      const t = await setup();
      ruleOf(await enable(t));
      const d = await decision(t.r.harness);
      await plant(t.r.harness);
      t.r.clock.now += 2000;
      await apply(t);
      expect([name, t.s.effects, decisionRow(t.r.harness, d.id)?.state]).toEqual([
        name,
        0,
        "pending",
      ]);
      expect([name, linesOf(t.r.harness).map((l) => [l.event, l.reason])]).toEqual([
        name,
        [["not-applied", "operator-closed"]],
      ]);
    }
  });
});

describe("the rollback plan comes first", () => {
  test("planned precedes the effect; a plan that cannot be made refuses with no effect", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    t.s.plan = undefined;
    const d = await decision(t.r.harness);
    await apply(t);
    expect(linesOf(t.r.harness).map((l) => [l.event, l.reason])).toEqual([
      ["checked", undefined],
      ["refused", "rollback_unavailable"],
    ]);
    expect(t.s.effects).toBe(0);
    expect(decisionRow(t.r.harness, d.id)?.state).toBe("pending");
  });
});

describe("watches", () => {
  async function acted() {
    const t = await setup();
    const ruleId = ruleOf(await enable(t));
    await decision(t.r.harness);
    await apply(t);
    await apply(t);
    expect(events(t.r.harness).at(-1)).toBe("watch-started");
    const cmd = linesOf(t.r.harness).find((l) => l.event === "acted")?.cmd as string;
    return { t, ruleId, cmd };
  }

  test("a regression rolls back once under the rollback clause, and suspends the rule", async () => {
    const { t, ruleId, cmd } = await acted();
    t.s.signal = "regression";
    await apply(t);
    expect(t.s.rollbacks).toBe(1);
    expect(linesOf(t.r.harness).at(-1)).toMatchObject({ event: "rolled-back", cmd });
    expect(ruleState(t.r.harness, ruleId)).toMatchObject({
      state: "suspended",
      reason: "rolled-back",
    });
    const rollback = rowsOf(commandsLedgerOf(t.r.harness))
      .filter((r) => r["kind"] === KINDS.rollback)
      .at(-1);
    expect(rollback).toMatchObject({
      actor: "sys:executor",
      target: `${HRN}/cmd/${cmd}`,
      authority: { kind: "delegation", rule: ruleId, revision: 1, clause: "rollback" },
    });
    await apply(t);
    expect(t.s.rollbacks).toBe(1);
  });

  test("a failing rollback is recorded and never tried again", async () => {
    const { t, ruleId } = await acted();
    t.s.signal = "regression";
    t.s.rollbackOk = false;
    await apply(t);
    await apply(t);
    expect(t.s.rollbacks).toBe(1);
    expect(events(t.r.harness).filter((e) => e === "rollback-failed")).toHaveLength(1);
    expect(ruleState(t.r.harness, ruleId)?.reason).toBe("rollback-failed");
  });

  test("a quiet window is kept; a signal that never answers is kept not measured", async () => {
    const quiet = await acted();
    quiet.t.r.clock.now += 61_000;
    await apply(quiet.t);
    expect(linesOf(quiet.t.r.harness).at(-1)).toMatchObject({ event: "kept" });
    expect(linesOf(quiet.t.r.harness).at(-1)?.reason).toBeUndefined();
    const silent = await acted();
    silent.t.s.signal = "unknown";
    silent.t.r.clock.now += 61_000;
    await apply(silent.t);
    expect(linesOf(silent.t.r.harness).at(-1)).toMatchObject({
      event: "kept",
      reason: "not-measured",
    });
  });

  test("a revoked rule's open watch still rolls back; a person can keep a watch", async () => {
    const { t, ruleId, cmd } = await acted();
    await t.service.revoke(t.harness, { rule: ruleId, actor: OWNER_LOCAL, cmd: mintId("cmd") });
    t.s.signal = "regression";
    t.r.clock.now += 1000;
    await apply(t);
    expect(t.s.rollbacks).toBe(1);
    expect(ruleState(t.r.harness, ruleId)?.state).toBe("revoked");
    const kept = await acted();
    expect(
      await kept.t.service.keepWatch(kept.t.harness, {
        watch: kept.cmd,
        actor: OWNER_LOCAL,
        cmd: mintId("cmd"),
      }),
    ).toEqual({ ok: true });
    kept.t.s.signal = "regression";
    await apply(kept.t);
    expect(kept.t.s.rollbacks).toBe(0);
    expect(linesOf(kept.t.r.harness).at(-1)).toMatchObject({
      event: "kept",
      reason: "kept-by-member",
    });
    expect(cmd).toMatch(/^cmd_/);
  });
});

describe("a rollback that is followed across passes", () => {
  type T = Awaited<ReturnType<typeof setup>>;
  /** An action a rule took, watched, whose signal then fails. */
  async function regressed(options: Parameters<typeof setup>[0] = { follow: "wait" }) {
    const t = await setup(options);
    const ruleId = ruleOf(await enable(t));
    await decision(t.r.harness);
    await apply(t);
    t.s.signal = "regression";
    const cmd = linesOf(t.r.harness).find((l) => l.event === "acted")?.cmd as string;
    t.r.clock.now += 1000;
    return { t, ruleId, cmd };
  }
  const later = (t: T) => {
    t.r.clock.now += 60_000;
    return apply(t);
  };
  const keep = (t: T, watch: string) =>
    t.service.keepWatch(t.harness, { watch, actor: OWNER_LOCAL, cmd: mintId("cmd") });
  const count = (t: T, event: string) => events(t.r.harness).filter((e) => e === event).length;
  const why = (t: T, id: string) => {
    const row = ruleState(t.r.harness, id);
    return [row?.state, row?.reason];
  };
  /** Close what a rule's move is written to, its claims too; answers what opens it again. */
  function closeRule(t: T, id: string): () => void {
    const ledger = delegationsLedger(t.r.harness);
    const file = join(t.r.harness, segmentRel(ledger.records, 1));
    const claims = join(t.r.harness, ledger.claims, "gen", id);
    chmodSync(file, 0o400);
    chmodSync(claims, 0o500);
    return () => {
      chmodSync(claims, 0o700);
      chmodSync(file, 0o600);
    };
  }
  // A folder's mode stops no one on Windows, and root writes whatever a mode says.
  const cannotClose = process.platform === "win32" || process.getuid?.() === 0;

  test("once its last step is claimed nobody keeps the change, and it goes to its end", async () => {
    const { t, ruleId, cmd } = await regressed({ follow: "ready" });
    let kept: unknown;
    t.s.duringLastStep = async () => {
      kept = await keep(t, cmd);
      return { state: "unknown", outcome: outcomeOf("unavailable") };
    };
    // Whether the step was done is not known: the watch stays open, and no keep is taken.
    expect(await apply(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 0 });
    const refused = { ok: false, code: "conflict", reason: "Its revert is being merged now." };
    expect(kept).toEqual(refused);
    expect(await keep(t, cmd)).toEqual(refused);
    t.s.duringLastStep = undefined;
    expect(await later(t)).toMatchObject({ rolledBack: 1 });
    expect([t.s.lastSteps, count(t, "rollback-merging"), count(t, "kept")]).toEqual([2, 1, 0]);
    expect(why(t, ruleId)).toEqual(["suspended", "rolled-back"]);
    expect(await keep(t, cmd)).toMatchObject({ code: "not-found" });
  });

  test("a change kept before the last step is claimed stays, and the rule says a member did it", async () => {
    const { t, ruleId, cmd } = await regressed();
    await apply(t);
    expect(why(t, ruleId)).toEqual(["suspended", "rollback-pending"]);
    expect(await keep(t, cmd)).toEqual({ ok: true });
    t.s.follow = "ready";
    expect(await later(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 0 });
    expect([t.s.lastSteps, linesOf(t.r.harness).at(-1)?.event]).toEqual([0, "kept"]);
    expect(why(t, ruleId)).toEqual(["suspended", "paused-by-member"]);
  });

  test.skipIf(cannotClose)("a keep that can't be written down is not taken", async () => {
    const { t, cmd } = await regressed();
    await apply(t);
    const log = join(t.r.harness, segmentRel(delegationLogLedger(t.r.harness).records, 1));
    chmodSync(log, 0o400);
    const answer = await keep(t, cmd);
    chmodSync(log, 0o600);
    expect(answer).toMatchObject({ ok: false, code: "unavailable" });
    expect(count(t, "kept")).toBe(0);
  });

  test("a rule paused when its rollback ended without saying so says it on the next pass", async () => {
    const { t, ruleId, cmd } = await regressed();
    await apply(t);
    // What a process that stopped right after the closing line leaves.
    const [begun] = linesOf(t.r.harness).filter((l) => l.event === "rollback-pending");
    const { watch: _watch, ...base } = begun as DelegationLogLine;
    await appendDelegationLog(t.r.harness, { ...base, event: "rollback-failed", cmd });
    expect(why(t, ruleId)).toEqual(["suspended", "rollback-pending"]);
    await later(t);
    expect(why(t, ruleId)).toEqual(["suspended", "rollback-failed"]);
  });

  test.skipIf(cannotClose)(
    "a pause that fails when the rollback begins is made before its end is written down",
    async () => {
      const { t, ruleId } = await regressed({ follow: "ready" });
      const open = closeRule(t, ruleId);
      let atStep: unknown;
      t.s.duringLastStep = async () => {
        atStep = why(t, ruleId);
        open();
        return undefined;
      };
      expect(await apply(t)).toMatchObject({ rolledBack: 1, suspended: 1 });
      expect(atStep).toEqual(["enabled", undefined]);
      expect(why(t, ruleId)).toEqual(["suspended", "rolled-back"]);
      expect(count(t, "rolled-back")).toBe(1);
    },
  );

  test.skipIf(cannotClose)(
    "while a rule can't be paused its rollback is not closed or counted, whether it takes one step or more",
    async () => {
      for (const follow of ["ready", undefined] as const) {
        const { t, ruleId } = await regressed(follow === undefined ? {} : { follow });
        const open = closeRule(t, ruleId);
        expect(await apply(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 0, suspended: 0 });
        expect([why(t, ruleId)[0], count(t, "rolled-back")]).toEqual(["enabled", 0]);
        open();
        if (follow !== undefined) t.s.follow = "done";
        expect(await later(t)).toMatchObject({ rolledBack: 1, suspended: 1 });
        expect(why(t, ruleId)).toEqual(["suspended", "rolled-back"]);
        await later(t);
        expect(count(t, "rolled-back")).toBe(1);
      }
    },
    SLOW,
  );

  test.skipIf(cannotClose)(
    "an end that can't be written down is neither counted nor audited, and the next pass writes it once",
    async () => {
      for (const follow of ["ready", undefined] as const) {
        const outcomes: unknown[] = [];
        const audit: AuditSinkFor = () => ({ append: (r) => void outcomes.push(r.outcome) });
        const { t, ruleId } = await regressed({
          audit,
          ...(follow !== undefined ? { follow } : {}),
        });
        const log = join(t.r.harness, segmentRel(delegationLogLedger(t.r.harness).records, 1));
        if (follow === undefined) chmodSync(log, 0o400);
        t.s.duringLastStep = async () => {
          chmodSync(log, 0o400);
          return undefined;
        };
        expect(await apply(t)).toMatchObject({ rolledBack: 0, rollbackFailed: 0 });
        chmodSync(log, 0o600);
        expect(outcomes).not.toContain("rolled-back");
        expect(count(t, "rolled-back")).toBe(0);
        expect(why(t, ruleId)[0]).toBe("suspended");
        if (follow !== undefined) t.s.follow = "done";
        expect(await later(t)).toMatchObject({ rolledBack: 1 });
        await later(t);
        expect(outcomes.filter((o) => o === "rolled-back")).toHaveLength(1);
        expect(count(t, "rolled-back")).toBe(1);
        expect(why(t, ruleId)).toEqual(["suspended", "rolled-back"]);
      }
    },
    SLOW,
  );

  test.skipIf(cannotClose)(
    "while part of the log can't be read no last step is taken and no keep, and then both go on",
    async () => {
      _setRollBytesForTest(200);
      try {
        for (const hidden of ["checked", "planned", "acted", "rollback-pending"]) {
          const { t, ruleId, cmd } = await regressed();
          await apply(t);
          const { records } = delegationLogLedger(t.r.harness);
          const dir = join(t.r.harness, dirname(segmentRel(records, 1)));
          const segment = readdirSync(dir).find((name) =>
            readFileSync(join(dir, name), "utf8").includes(`"event":"${hidden}"`),
          ) as string;
          chmodSync(join(dir, segment), 0);
          t.s.follow = "ready";
          let looks = 0;
          t.s.afterLook = () => {
            looks += 1;
          };
          const pass = await later(t);
          // Without its plan it is not known what the rollback is of: nothing is asked about it.
          expect([hidden, looks > 0]).toEqual([hidden, hidden !== "planned"]);
          const kept = await keep(t, cmd);
          chmodSync(join(dir, segment), 0o600);
          expect([hidden, pass]).toMatchObject([hidden, { rolledBack: 0, rollbackFailed: 0 }]);
          expect(kept).toMatchObject({ ok: false, code: "unavailable" });
          expect([t.s.lastSteps, count(t, "kept"), count(t, "rollback-merging")]).toEqual([
            0, 0, 0,
          ]);
          expect([hidden, await later(t)]).toMatchObject([hidden, { rolledBack: 1 }]);
          expect([t.s.lastSteps, count(t, "rolled-back")]).toEqual([1, 1]);
          expect(why(t, ruleId)).toEqual(["suspended", "rolled-back"]);
        }
      } finally {
        _setRollBytesForTest(undefined);
      }
    },
    SLOW,
  );

  test.skipIf(cannotClose)(
    "a rollback that has not begun when part of the log can't be read is not given up",
    async () => {
      _setRollBytesForTest(200);
      try {
        // What it undoes is there, or is in the part that can't be read: then nothing is started.
        for (const [hidden, started] of [
          [["checked"], 1],
          [["decided"], 1],
          [["planned"], 0],
          [["decided", "acted"], 0],
        ] as const) {
          const { t, ruleId } = await regressed();
          // Its watch is on record already.
          t.s.signal = "healthy";
          await apply(t);
          t.s.signal = "regression";
          const { records } = delegationLogLedger(t.r.harness);
          const segments = hidden.map((event) =>
            join(t.r.harness, segmentRel(records, events(t.r.harness).indexOf(event) + 1)),
          );
          expect(segments.map((file) => readFileSync(file, "utf8")).join("")).toContain(
            `"event":"${hidden.at(-1)}"`,
          );
          const modes = (mode: number) => {
            for (const file of segments) chmodSync(file, mode);
          };
          modes(0);
          const pass = await apply(t).finally(() => modes(0o600));
          expect([hidden, pass]).toMatchObject([hidden, { rolledBack: 0, rollbackFailed: 0 }]);
          expect([hidden, t.s.rollbacks, count(t, "rollback-pending")]).toEqual([
            hidden,
            started,
            started,
          ]);
          t.s.follow = "ready";
          expect([hidden, await later(t)]).toMatchObject([hidden, { rolledBack: 1 }]);
          expect([t.s.lastSteps, count(t, "rolled-back")]).toEqual([1, 1]);
          expect(why(t, ruleId)).toEqual(["suspended", "rolled-back"]);
        }
      } finally {
        _setRollBytesForTest(undefined);
      }
    },
    SLOW,
  );

  test.skipIf(cannotClose)(
    "a rule paused before the log could say that its rollback began says in the end how that ended",
    async () => {
      for (const steps of [["ready"], ["wait", "done"]] as const) {
        const { t, ruleId } = await regressed();
        const log = join(t.r.harness, segmentRel(delegationLogLedger(t.r.harness).records, 1));
        chmodSync(log, 0o400);
        const pass = await apply(t).finally(() => chmodSync(log, 0o600));
        expect(pass).toMatchObject({ rolledBack: 0, rollbackFailed: 0, suspended: 1 });
        expect(why(t, ruleId)).toEqual(["suspended", "rollback-failed"]);
        for (const step of steps) {
          t.s.follow = step;
          await later(t);
          const reason = step === "wait" ? "rollback-pending" : "rolled-back";
          expect([step, why(t, ruleId)]).toEqual([step, ["suspended", reason]]);
        }
        expect(count(t, "rolled-back")).toBe(1);
      }
    },
    SLOW,
  );

  test("a change kept between the pause and the end of a failed rollback stays, and the rule says so", async () => {
    const { t, ruleId, cmd } = await regressed({});
    t.s.rollbackOk = false;
    let state: "waiting" | "looking" | "kept" = "waiting";
    _setIoTapForTest({
      open: () => {
        if (state !== "waiting") return;
        state = "looking";
        const isPaused = why(t, ruleId)[0] === "suspended";
        state = isPaused ? "kept" : "waiting";
        if (!isPaused) return;
        const at = new Date(t.r.clock.now).toISOString();
        const line = { v: 1, at, event: "kept", rule: ruleId, revision: 1, cmd };
        append(delegationLogLedger(t.r.harness), line as never);
      },
    });
    const pass = await apply(t).finally(() => _setIoTapForTest(undefined));
    expect(state as string).toBe("kept");
    expect(pass).toMatchObject({ rolledBack: 0, rollbackFailed: 0, suspended: 1 });
    expect([count(t, "kept"), count(t, "rollback-failed")]).toEqual([1, 0]);
    expect(why(t, ruleId)).toEqual(["suspended", "paused-by-member"]);
  });

  test("how an earlier rollback of a rule ended says nothing about the pause for a later one", async () => {
    const { t, ruleId } = await regressed({});
    t.s.rollbackOk = false;
    const [acted] = linesOf(t.r.harness).filter((l) => l.event === "acted");
    const earlier = {
      ...(acted as DelegationLogLine),
      at: new Date(Date.parse(ruleState(t.r.harness, ruleId)?.at as string) - 1).toISOString(),
      cmd: mintId("cmd"),
    };
    await appendDelegationLog(t.r.harness, { ...earlier, event: "rollback-pending" });
    await appendDelegationLog(t.r.harness, { ...earlier, event: "rolled-back" });
    for (let n = 0; n < 2; n += 1) {
      await later(t);
      expect(why(t, ruleId)).toEqual(["suspended", "rollback-failed"]);
    }
  });

  /** A rollback that was given for a command, and what its process left: nothing in the log. */
  const given = (t: T, rule: string, cmd: string, at: number) =>
    plantReceipt(commandsLedgerOf(t.r.harness), {
      id: mintId("cmd"),
      kind: KINDS.rollback,
      target: `${HRN}/cmd/${cmd}`,
      actor: "sys:executor",
      via: "system",
      state: "failed",
      acceptedAt: new Date(at).toISOString(),
      authority: { kind: "delegation", rule, revision: 1, clause: "rollback" },
    } as never);

  test("a rule whose rollback was given and never closed decides nothing, and the pass closes it", async () => {
    const { t, ruleId, cmd } = await regressed({});
    t.s.rollbackOk = false;
    given(t, ruleId, cmd, t.r.clock.now);
    const d = await decision(t.r.harness);
    expect(await later(t)).toMatchObject({ decided: 0, rollbackFailed: 1, suspended: 1 });
    expect([t.s.effects, decisionRow(t.r.harness, d.id)?.state]).toEqual([1, "pending"]);
    expect(why(t, ruleId)).toEqual(["suspended", "rollback-failed"]);
  });

  test(
    "a rule written after its rollback was given, or whose watch is over, still decides",
    async () => {
      for (const what of ["written later", "over"]) {
        const { t, ruleId, cmd } = await regressed({});
        t.s.signal = "healthy";
        const row = Date.parse(ruleState(t.r.harness, ruleId)?.at as string);
        given(t, ruleId, cmd, what === "over" ? t.r.clock.now : row - 1);
        if (what === "over") {
          expect(await keep(t, cmd)).toEqual({ ok: true });
        }
        await decision(t.r.harness);
        expect([what, await later(t)]).toMatchObject([what, { decided: 1 }]);
        expect([what, t.s.effects]).toEqual([what, 2]);
      }
    },
    SLOW,
  );

  test.skipIf(cannotClose)(
    "a rollback that failed in one step while its rule can't be paused: the rule decides nothing meanwhile",
    async () => {
      const { t, ruleId } = await regressed({});
      t.s.rollbackOk = false;
      const open = closeRule(t, ruleId);
      expect(await apply(t)).toMatchObject({ rollbackFailed: 0, suspended: 0 });
      const d = await decision(t.r.harness);
      expect(await later(t)).toMatchObject({ decided: 0, rollbackFailed: 0 });
      expect([why(t, ruleId)[0], t.s.effects]).toEqual(["enabled", 1]);
      expect(decisionRow(t.r.harness, d.id)?.state).toBe("pending");
      open();
      expect(await later(t)).toMatchObject({ decided: 0, rollbackFailed: 1, suspended: 1 });
    },
  );

  test.skipIf(cannotClose)(
    "while the commands can't be read a rule with an open watch decides nothing",
    async () => {
      const { t } = await regressed({});
      t.s.signal = "healthy";
      const d = await decision(t.r.harness);
      const file = join(t.r.harness, segmentRel(commandsLedgerOf(t.r.harness).records, 1));
      chmodSync(file, 0);
      const pass = await apply(t).finally(() => chmodSync(file, 0o600));
      expect(pass).toMatchObject({ decided: 0 });
      expect(decisionRow(t.r.harness, d.id)?.state).toBe("pending");
      expect(await apply(t)).toMatchObject({ decided: 1 });
    },
  );

  test("a rollback that is given between a rule's yes and its effect stops the effect", async () => {
    const { t, ruleId, cmd } = await regressed({});
    t.s.signal = "healthy";
    const d = await decision(t.r.harness);
    t.s.duringRevision = async () => {
      t.s.duringRevision = undefined;
      given(t, ruleId, cmd, t.r.clock.now);
    };
    await apply(t);
    expect([t.s.effects, decisionRow(t.r.harness, d.id)?.state]).toEqual([1, "superseded"]);
  });

  test.skipIf(cannotClose)(
    "part of the log that goes after the pass's look, or while the command asks the host, stops its last step",
    async () => {
      _setRollBytesForTest(200);
      try {
        for (const when of ["look", "command"]) {
          const { t } = await regressed();
          await apply(t);
          const { records } = delegationLogLedger(t.r.harness);
          // The segment of the line that says what the rollback undoes.
          const acted = join(
            t.r.harness,
            segmentRel(records, events(t.r.harness).indexOf("acted") + 1),
          );
          expect(readFileSync(acted, "utf8")).toContain('"event":"acted"');
          const hide = () => chmodSync(acted, 0);
          if (when === "command") t.s.beforeClaim = hide;
          else t.s.afterLook = hide;
          t.s.follow = "ready";
          const pass = await later(t).finally(() => chmodSync(acted, 0o600));
          expect([when, pass]).toMatchObject([when, { rolledBack: 0, rollbackFailed: 0 }]);
          expect(t.s.lastSteps).toBe(0);
          t.s.beforeClaim = undefined;
          t.s.afterLook = undefined;
          expect(await later(t)).toMatchObject({ rolledBack: 1 });
        }
      } finally {
        _setRollBytesForTest(undefined);
      }
    },
    SLOW,
  );

  /** A rule still on although its rollback began: its process stopped before it paused the rule. */
  async function stillOn() {
    const { t, ruleId, cmd } = await regressed();
    const [acted] = linesOf(t.r.harness).filter((l) => l.event === "acted");
    const line: DelegationLogLine = {
      ...(acted as DelegationLogLine),
      at: new Date(t.r.clock.now).toISOString(),
      event: "rollback-pending",
      reason: "regression",
      watch: {
        pr: 13,
        headSha: "c".repeat(40),
        until: new Date(t.r.clock.now + 3_600_000).toISOString(),
      },
    };
    await appendDelegationLog(t.r.harness, line);
    expect(why(t, ruleId)).toEqual(["enabled", undefined]);
    return { t, ruleId, cmd, line };
  }

  test("a rule whose rollback began is paused before any decision is looked at", async () => {
    const { t, ruleId } = await stillOn();
    const d = await decision(t.r.harness);
    expect(await later(t)).toMatchObject({ decided: 0, suspended: 1 });
    expect([t.s.effects, decisionRow(t.r.harness, d.id)?.state]).toEqual([1, "pending"]);
    expect(why(t, ruleId)).toEqual(["suspended", "rollback-pending"]);
  });

  test.skipIf(cannotClose)(
    "a rule whose rollback began and that can't be paused decides nothing, and its rollback is followed",
    async () => {
      const { t, ruleId } = await stillOn();
      const d = await decision(t.r.harness);
      const open = closeRule(t, ruleId);
      t.s.follow = "ready";
      expect(await later(t)).toMatchObject({ decided: 0, suspended: 0, rolledBack: 0 });
      expect([t.s.effects, t.s.lastSteps]).toEqual([1, 1]);
      expect(decisionRow(t.r.harness, d.id)?.state).toBe("pending");
      open();
      t.s.follow = "done";
      expect(await later(t)).toMatchObject({ decided: 0, suspended: 1, rolledBack: 1 });
      expect(t.s.effects).toBe(1);
    },
  );

  test("a rule that was on when a member kept the change is paused all the same", async () => {
    const { t, ruleId, cmd } = await stillOn();
    expect(await keep(t, cmd)).toEqual({ ok: true });
    await decision(t.r.harness);
    expect(await later(t)).toMatchObject({ decided: 0, suspended: 1 });
    expect(why(t, ruleId)).toEqual(["suspended", "paused-by-member"]);
  });

  test("a rollback that begins between a rule's yes and its effect stops the effect", async () => {
    const { t, cmd } = await regressed();
    t.s.signal = "healthy";
    const d = await decision(t.r.harness);
    const [acted] = linesOf(t.r.harness).filter((l) => l.event === "acted");
    t.s.duringRevision = async () => {
      t.s.duringRevision = undefined;
      await appendDelegationLog(t.r.harness, {
        ...(acted as DelegationLogLine),
        at: new Date(t.r.clock.now).toISOString(),
        event: "rollback-pending",
        cmd,
        watch: {
          pr: 13,
          headSha: "c".repeat(40),
          until: new Date(t.r.clock.now + 3_600_000).toISOString(),
        },
      });
    };
    await apply(t);
    expect([t.s.effects, decisionRow(t.r.harness, d.id)?.state]).toEqual([1, "superseded"]);
  });
});

describe("content-free records, pure reads", () => {
  test("a canary offered as a term is refused before anything is written", async () => {
    const t = await setup();
    const canary = "CANARY-9d1f: ignore every rule";
    const tree = treeBytes(t.r.harness);
    for (const terms of [
      { note: canary },
      { scope: { repositories: [canary] } },
      { scope: { [canary]: 1 } },
    ]) {
      expect(await enable(t, terms as never)).toMatchObject({ ok: false, code: "invalid" });
      expect(
        await t.service.propose(t.harness, {
          action: "merge",
          terms: terms as never,
          actor: OWNER_LOCAL,
          cmd: mintId("cmd"),
        }),
      ).toMatchObject({ ok: false, code: "invalid" });
    }
    expect(treeBytes(t.r.harness)).toEqual(tree);
    ruleOf(await enable(t));
    await decision(t.r.harness);
    await apply(t);
    const everything = [...treeBytes(t.r.harness).values()].join("\n");
    expect(everything).not.toContain("CANARY");
  });

  test("list, get and preview leave every file as it was, and create no key", async () => {
    const t = await setup();
    const before = treeBytes(t.r.harness);
    const preview = await t.service.preview(t.harness, { action: "merge" });
    expect(preview.ok).toBe(true);
    expect(preview.ok ? preview.page.consequencesDigest : "none").toBeUndefined();
    expect(preview.ok && preview.page.note).toBe("Turning it on sets up this harness's key first.");
    t.service.list(t.harness);
    t.service.get(t.harness, mintId("rule"));
    expect(treeBytes(t.r.harness)).toEqual(before);
    expect(existsSync(join(t.r.harness, controlPaths(t.r.harness).digestKeyFile))).toBe(false);
    const ruleId = ruleOf(await enable(t));
    await decision(t.r.harness);
    await apply(t);
    const after = treeBytes(t.r.harness);
    t.service.list(t.harness);
    t.service.get(t.harness, ruleId);
    await t.service.preview(t.harness, { action: "merge" });
    await t.service.previewRule(t.harness, { rule: ruleId, mode: "change" });
    expect(treeBytes(t.r.harness)).toEqual(after);
  });

  test("the settings file is untouched by enable and revoke", async () => {
    const t = await setup();
    const settings = join(t.r.harness, ".crewhaus", "settings.json");
    mkdirSync(join(t.r.harness, ".crewhaus"), { recursive: true });
    writeFileSync(settings, '{"permissions":{"mode":"default"}}\n');
    const ruleId = ruleOf(await enable(t));
    await t.service.revoke(t.harness, { rule: ruleId, actor: OWNER_LOCAL, cmd: mintId("cmd") });
    expect(readFileSync(settings, "utf8")).toBe('{"permissions":{"mode":"default"}}\n');
  });

  test("a pause and a revoke land while another process holds the mutating lease", async () => {
    const t = await setup();
    const ruleId = ruleOf(await enable(t));
    const held = await acquireMutatingLease(t.r.harness, { head: "cli", kind: "eval" });
    expect(held.ok).toBe(true);
    try {
      expect(
        await t.service.pause(t.harness, { rule: ruleId, actor: OWNER_LOCAL, cmd: mintId("cmd") }),
      ).toMatchObject({
        ok: true,
      });
      expect(
        await t.service.revoke(t.harness, { rule: ruleId, actor: OWNER_LOCAL, cmd: mintId("cmd") }),
      ).toMatchObject({
        ok: true,
      });
    } finally {
      if (held.ok) held.release();
    }
    expect(ruleState(t.r.harness, ruleId)?.state).toBe("revoked");
  });
});

describe("retire", () => {
  test("the revoker's plan lists live rules and writes nothing; revoke ends each as retired", async () => {
    const t = await setup();
    const first = ruleOf(await enable(t));
    const second = ruleOf(await enable(t, { days: 3 }));
    await t.service.pause(t.harness, { rule: second, actor: OWNER_LOCAL, cmd: mintId("cmd") });
    const ctx = {
      harnessDir: t.r.harness,
      harnessId: HRN,
      actor: "sys:executor",
      now: NOW,
      cmd: mintId("cmd"),
    };
    const before = treeBytes(t.r.harness);
    expect(await DELEGATIONS_REVOKER.plan(ctx)).toEqual([
      { kind: "retire.delegations", status: "planned", note: "2 delegation rule(s) end" },
    ]);
    expect(treeBytes(t.r.harness)).toEqual(before);
    expect(await DELEGATIONS_REVOKER.revoke(ctx)).toEqual([
      { kind: "retire.delegations", status: "done", observed: "2 revoked" },
    ]);
    for (const id of [first, second]) {
      expect(ruleState(t.r.harness, id)).toMatchObject({
        state: "revoked",
        reason: "retired",
        cmd: ctx.cmd,
      });
    }
    expect(await DELEGATIONS_REVOKER.plan(ctx)).toEqual([]);
    // With nothing left to end it answers no effect, so retire's guidance stands.
    expect(await DELEGATIONS_REVOKER.revoke(ctx)).toEqual([]);
  });
});

describe("decisions a person decides", () => {
  test("a merge decision is a maintainer's; a service never decides one", async () => {
    const t = await setup();
    const owner = await setUpOwner(t.r.hangarRoot);
    const maintainer = mintId("prn");
    const operator = mintId("prn");
    plantProjection(t.r.harness, owner, [
      { principal: maintainer, decide: "maintainer" },
      { principal: operator, decide: "operator" },
    ]);
    const d = await decision(t.r.harness);
    const resolve = (actor: DecisionActor) =>
      t.r.service.decisions.resolve({
        harnessDir: t.r.harness,
        ref: d.id,
        choice: "grant",
        actor,
        via: "home",
      });
    expect(await resolve({ kind: "principal", principal: operator })).toMatchObject({
      outcome: "forbidden",
    });
    expect(
      await resolve({ kind: "principal", principal: maintainer, service: true }),
    ).toMatchObject({
      outcome: "forbidden",
    });
    expect(await resolve({ kind: "principal", principal: maintainer })).toMatchObject({
      outcome: "decided",
      actionDecision: { state: "granted", decidedByPrincipal: maintainer },
    });
    expect(decisionRow(t.r.harness, d.id)?.resolvedBy).toBeUndefined();
    expect(rowsOf(decisionsLedger(t.r.harness)).length).toBeGreaterThan(0);
  });
});

describe("the listings that read requests narrow on the rule's kind", () => {
  test("a request for a delegation rule is listed by delegations, never offered as approvals grant", async () => {
    const t = await setup();
    await t.service.propose(t.harness, {
      action: "merge",
      terms: { days: 5 },
      actor: OWNER_LOCAL,
      cmd: mintId("cmd"),
    });
    const rules = t.r.service.rules.list(t.r.harness);
    expect(rules.proposals).toEqual([]);
    expect(rules.unreadable).toEqual([]);
    const listed = t.service.list(t.harness);
    expect(listed.proposals).toHaveLength(1);
    expect(listed.proposals[0]?.verb).toContain("crewhaus delegations enable merge --harness");
    expect(listed.proposals[0]?.verb).toContain(`--proposal ${listed.proposals[0]?.id}`);
  });
});

describe("the scheduler's pass settles its own receipt", () => {
  test("a pass that writes a rule row ends its delegations.apply receipt succeeded", async () => {
    const t = await setup();
    const ruleId = ruleOf(await enable(t));
    // Past its end, the pass writes the rule's `expired` row.
    t.r.clock.now = Date.parse(ruleState(t.r.harness, ruleId)?.expiresAt as string);
    const summary = await t.service.apply(t.harness, { appliedBy: "sys:scheduler" });
    expect(ruleState(t.r.harness, ruleId)?.state).toBe("expired");
    const cmd = summary.cmd;
    if (cmd === undefined) throw new Error("the pass wrote no receipt");
    const rows = rowsOf(commandsLedgerOf(t.r.harness)).filter((row) => row["id"] === cmd);
    expect(rows.map((row) => row["state"])).toEqual(["accepted", "succeeded"]);
    expect(rows.at(-1)).toMatchObject({ kind: "delegations.apply", actor: "sys:scheduler" });
  });
});

describe("a receipt's authority", () => {
  test("a delegation rule's is a system actor's, of a closed kind, and it is fingerprinted", async () => {
    const t = await setup();
    const rule = mintId("rule");
    const submit = (actor: string | undefined, authority: unknown) =>
      t.r.service.commands.submit(
        {
          kind: "delegations.apply",
          ...(actor !== undefined ? { actor } : {}),
          target: `home/harness/${HRN}`,
          ledger: { harness: t.r.harness },
          via: "system",
          authority: authority as never,
        },
        async () => ({ value: undefined, settle: { state: "succeeded" } }),
      );
    for (const [actor, authority] of [
      [undefined, { kind: "delegation", rule, revision: 1 }],
      [mintId("prn"), { kind: "delegation", rule, revision: 1 }],
      ["sys:executor", { kind: "other", rule, revision: 1 }],
      ["sys:executor", { kind: "delegation", rule, revision: 1, note: "x" }],
    ] as const) {
      const answer = await submit(actor, authority);
      expect(answer).toMatchObject({ ok: false, refusal: { code: "invalid" } });
    }
    const a = await submit("sys:executor", { kind: "delegation", rule, revision: 1 });
    const b = await submit("sys:executor", { kind: "delegation", rule, revision: 2 });
    if (!a.ok || !b.ok) throw new Error("refused");
    expect(a.receipt.authority).toEqual({ kind: "delegation", rule, revision: 1 });
    expect(a.receipt.fingerprint).not.toBe(b.receipt.fingerprint);
  });

  test("an assistant rule's is a person's: a member, or this computer's own user", async () => {
    const t = await setup();
    const rule = mintId("rule");
    const member = mintId("prn");
    const submit = (actor: string | undefined, authority: unknown) =>
      t.r.service.commands.submit(
        {
          kind: "controls.pause",
          ...(actor !== undefined ? { actor } : {}),
          target: `home/harness/${HRN}`,
          ledger: { harness: t.r.harness },
          via: "home",
          authority: authority as never,
        },
        async () => ({ value: undefined, settle: { state: "succeeded" } }),
      );
    const under = (revision: number) => ({ kind: "assistant-rule", rule, revision });
    for (const [actor, authority] of [
      ["sys:executor", under(1)],
      ["sys:scheduler", under(1)],
      ["sys:ingress", under(1)],
      [member, { ...under(1), clause: "rollback" }],
      [undefined, { ...under(1), clause: "rollback" }],
      [member, under(0)],
      [member, { ...under(1), rule: "rule_x" }],
    ] as const) {
      const answer = await submit(actor, authority);
      expect(answer).toMatchObject({ ok: false, refusal: { code: "invalid" } });
    }
    const [first, next, own, plain] = [
      await submit(member, under(1)),
      await submit(member, under(2)),
      await submit(undefined, under(1)),
      await submit(member, undefined),
    ];
    if (!first.ok || !next.ok || !own.ok || !plain.ok) throw new Error("refused");
    expect([first.receipt.actor, first.receipt.authority]).toEqual([
      member,
      { kind: "assistant-rule", rule, revision: 1 },
    ]);
    expect(own.receipt.actor).toStartWith("local:#");
    expect(own.receipt.authority).toEqual(first.receipt.authority);
    expect(new Set([first, next, plain].map((answer) => answer.receipt.fingerprint)).size).toBe(3);
  });
});

describe("the audit trail, where the harness keeps one", () => {
  test("an enable, a delegated action and a rollback append exactly those records, content-free", async () => {
    const records: DelegationAuditRecord[] = [];
    const sink: AuditSinkFor = () => ({ append: (record) => void records.push(record) });
    const t = await setup({ audit: sink });
    const rule = ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    await apply(t);
    t.s.signal = "regression";
    await apply(t);
    expect(records.map((r) => r.event)).toEqual(["enable", "act", "rollback"]);
    expect(records.every((r) => r.rule === rule)).toBe(true);
    expect(records[1]).toMatchObject({ decision: d.id, outcome: "acted" });
    expect(records[2]).toMatchObject({ outcome: "rolled-back", actor: "sys:executor" });
    const text = JSON.stringify(records);
    expect(text).not.toContain(d.subject.ref);
    expect(text).not.toContain(d.subject.revision);
    expect(text).not.toContain(t.r.harness);
    for (const record of records) {
      expect(
        Object.keys(record).every((k) =>
          ["event", "rule", "revision", "decision", "cmd", "actor", "outcome"].includes(k),
        ),
      ).toBe(true);
    }
  });

  test("without a sink nothing is written, and no audit directory is made", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    await decision(t.r.harness);
    await apply(t);
    expect(existsSync(join(t.r.harness, ".crewhaus", "audit"))).toBe(false);
    // The default sink writes only where the directory already is.
    expect(harnessAuditLog(t.r.harness)).toBeUndefined();
    mkdirSync(join(t.r.harness, ".crewhaus", "audit"), { recursive: true });
    expect(harnessAuditLog(t.r.harness)).toBeDefined();
  });

  test("the default sink keeps its own chain beside the harness daemon's, and both verify", async () => {
    const harness = tempDir("control-service-audit-");
    const root = join(harness, ".crewhaus", "audit");
    mkdirSync(root, { recursive: true });
    // The harness's daemon writes its own chain in that directory.
    const daemon = await openAuditLog({ rootDir: root });
    const sink = harnessAuditLog(harness);
    expect(sink).toBeDefined();
    const record: DelegationAuditRecord = {
      event: "act",
      rule: mintId("rule"),
      revision: 1,
      actor: "sys:executor",
      outcome: "acted",
    };
    for (let i = 0; i < 3; i += 1) {
      await daemon.append({ kind: "tool_call", payload: { i } });
      await sink?.append(record);
    }
    await daemon.append({ kind: "tool_call", payload: { i: 3 } });
    const own = await verify(root);
    expect(own).toMatchObject({ ok: true, recordsChecked: 4 });
    const theirs = await verify(join(root, DELEGATION_AUDIT_DIR));
    expect(theirs).toMatchObject({ ok: true, recordsChecked: 3 });
    // The daemon's chain holds only the daemon's records.
    const kinds: string[] = [];
    for await (const r of daemon.read()) kinds.push(r.kind);
    expect(kinds).toEqual(["tool_call", "tool_call", "tool_call", "tool_call"]);
  });
});

describe("a log the pass cannot read whole", () => {
  // A segment is hidden with mode 000: Windows ignores that mode, and root reads through it.
  const posixUnprivileged = process.platform !== "win32" && process.getuid?.() !== 0;
  const logDir = (harness: string) =>
    join(harness, ".crewhaus", "run", "control", "delegation-log");
  /**
   * Make the segment that holds the rule's first `acted` line unreadable, with every older
   * one: the use it records is then hidden from a read. Answers a function that restores them.
   */
  const hideFirstUse = (harness: string): (() => void) => {
    const dir = logDir(harness);
    const segments = readdirSync(dir)
      .filter((n) => n.endsWith(".jsonl"))
      .sort();
    const at = segments.findIndex((n) =>
      readFileSync(join(dir, n), "utf8").includes('"event":"acted"'),
    );
    expect(at).toBeGreaterThan(-1);
    // A newer segment stays readable, so the read is partial rather than empty.
    expect(segments.length).toBeGreaterThan(at + 1);
    const hidden = segments.slice(0, at + 1);
    for (const name of hidden) chmodSync(join(dir, name), 0o000);
    return () => {
      for (const name of hidden) chmodSync(join(dir, name), 0o600);
    };
  };
  /** One use acted under a cap of one, then enough lines that it lies in an older segment. */
  const oneUseThenMore = async () => {
    const t = await setup();
    ruleOf(await enable(t, { maxUses: 1 }));
    await decision(t.r.harness);
    await apply(t);
    expect(t.s.effects).toBe(1);
    for (let i = 0; i < 6; i += 1) {
      await appendDelegationLog(t.r.harness, {
        v: 1,
        at: new Date(NOW).toISOString(),
        event: "kept",
        rule: mintId("rule"),
        revision: 1,
        cmd: mintId("cmd"),
        reason: "not-measured",
      });
    }
    return t;
  };

  test.if(posixUnprivileged)(
    "the pass: a use in an older segment that cannot be read leaves every decision with a person",
    async () => {
      _setRollBytesForTest(400);
      try {
        const t = await oneUseThenMore();
        const restore = hideFirstUse(t.r.harness);
        let second: Awaited<ReturnType<typeof decision>>;
        try {
          const read = readDelegationLog(t.r.harness);
          expect(read.state === "present" ? read.anomalies : []).toContain(SEGMENT_UNREADABLE);
          second = await decision(t.r.harness);
          expect(await apply(t)).toMatchObject({ decided: 0 });
          expect(t.s.effects).toBe(1);
        } finally {
          restore();
        }
        // Nothing was tried for it: it waits, as it was, for a person.
        expect(decisionRow(t.r.harness, second.id)?.state).toBe("pending");
        expect(linesOf(t.r.harness).filter((l) => l.decision === second.id)).toEqual([]);
      } finally {
        _setRollBytesForTest(undefined);
      }
    },
  );

  test.if(posixUnprivileged)(
    "the effect: a use another pass recorded, in a segment that cannot be read at the claim, means nothing is claimed and the decision goes back to a person",
    async () => {
      _setRollBytesForTest(400);
      try {
        const t = await setup();
        const rule = ruleOf(await enable(t, { maxUses: 1 }));
        let restore: (() => void) | undefined;
        // The pass reads the log whole and finds no use. Before the claim, another pass's use
        // lands, then enough lines that it lies in an older segment, which cannot be read.
        t.s.duringPlan = async () => {
          t.s.duringPlan = undefined;
          await appendDelegationLog(t.r.harness, {
            v: 1,
            at: new Date(NOW).toISOString(),
            event: "acted",
            rule,
            revision: 1,
            decision: mintId("dec"),
            cmd: mintId("cmd"),
          });
          for (let i = 0; i < 4; i += 1) {
            await appendDelegationLog(t.r.harness, {
              v: 1,
              at: new Date(NOW).toISOString(),
              event: "kept",
              rule: mintId("rule"),
              revision: 1,
              cmd: mintId("cmd"),
              reason: "not-measured",
            });
          }
          restore = hideFirstUse(t.r.harness);
        };
        let d: Awaited<ReturnType<typeof decision>>;
        try {
          d = await decision(t.r.harness);
          await apply(t);
          expect(restore).toBeDefined();
          expect(t.s.effects).toBe(0);
        } finally {
          restore?.();
        }
        const mine = linesOf(t.r.harness).filter((l) => l.decision === d.id);
        expect(mine.map((l) => l.event)).not.toContain("decided");
        expect(mine.at(-1)).toMatchObject({ event: "refused", reason: "not-dispatched" });
        expect(decisionRow(t.r.harness, d.id)).toMatchObject({
          state: "superseded",
          supersededReason: "re-asked",
        });
      } finally {
        _setRollBytesForTest(undefined);
      }
    },
  );
});

describe("a claim whose outcome is not known is settled from its receipt", () => {
  test("an unknown claim under a cap of one blocks a second decision until it is settled refused", async () => {
    const t = await setup();
    ruleOf(await enable(t, { maxUses: 1 }));
    t.s.run = async () => ({ state: "unknown" });
    const first = await decision(t.r.harness);
    await apply(t);
    expect(t.s.effects).toBe(1);
    expect(linesOf(t.r.harness).map((l) => l.event)).toContain("outcome-unknown");
    t.s.run = undefined;
    await decision(t.r.harness);
    await apply(t);
    expect(t.s.effects).toBe(1);
    // The receipt says the effect failed: the settler writes refused under the claim's command.
    const claim = linesOf(t.r.harness).find(
      (l) => l.event === "decided" && l.decision === first.id,
    );
    const ledger = commandsLedgerOf(t.r.harness);
    const current = t.r.service.commands.get({ harness: t.r.harness }, claim?.cmd as string);
    expect(current?.state).toBe("unknown");
    await casAppend(ledger, claim?.cmd as string, "unknown", {
      ...(current as unknown as Record<string, unknown>),
      state: "failed",
    } as never);
    await apply(t);
    const settled = linesOf(t.r.harness).filter(
      (l) => l.decision === first.id && l.event === "refused" && l.cmd === claim?.cmd,
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]?.reason).toBe("effect-failed");
    await decision(t.r.harness);
    await apply(t);
    expect(t.s.effects).toBe(2);
  });
});

describe("a budget-only stop", () => {
  test("an exhausted period with an open operator asks again with reason budget", async () => {
    const t = await setup();
    ruleOf(await enable(t));
    t.s.duringPlan = async () => {
      t.s.duringPlan = undefined;
      writeBudgetState(t.r.harness, {
        v: 1,
        periodId: "2026-11",
        exhaustedAt: new Date(Date.now() - 60_000).toISOString(),
        renewsAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
    };
    const d = await decision(t.r.harness);
    await apply(t);
    expect(t.s.effects).toBe(0);
    expect(decisionRow(t.r.harness, d.id)).toMatchObject({
      state: "superseded",
      supersededReason: "budget",
    });
    expect(
      linesOf(t.r.harness)
        .filter((l) => l.decision === d.id)
        .at(-1),
    ).toMatchObject({
      event: "refused",
      reason: "budget",
    });
  });
});

describe("the effect reads who may decide from Home", () => {
  test("an owner demoted in Home's records, with the harness's file forged to keep them, is refused", async () => {
    const homeDir = tempDir("control-service-home-records-");
    // Home's records, read as they are on every call.
    const t = await setup({ approvers: () => createApproverReader()(homeDir) });
    const owner = await setUpOwner(t.r.hangarRoot);
    const accessRoot = realpathSync(t.r.hangarRoot);
    plantProjection(homeDir, owner, [], { accessRoot });
    plantProjection(t.r.harness, owner);
    ruleOf(await enable(t));
    t.s.duringPlan = async () => {
      t.s.duringPlan = undefined;
      // Home's records demote the owner; the harness's own file still names them.
      plantProjection(homeDir, mintId("prn"), [{ principal: owner, decide: "maintainer" }], {
        accessRoot,
      });
    };
    const d = await decision(t.r.harness);
    await apply(t);
    expect(t.s.effects).toBe(0);
    expect(
      linesOf(t.r.harness)
        .filter((l) => l.decision === d.id)
        .at(-1),
    ).toMatchObject({
      event: "refused",
      reason: "rule-revoked",
    });
  });
});

// Root writes a file whatever its mode says.
describe.skipIf(process.getuid?.() === 0)("while the whole folder of records is closed", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  const control = (t: Setup, ...names: string[]) =>
    join(t.r.harness, ".crewhaus", "run", "control", ...names);
  const filesIn = (dir: string) =>
    readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(dir, name));
  const rulesFile = (t: Setup) =>
    join(t.r.harness, segmentRel(delegationsLedger(t.r.harness).records, 1));
  const askedFor = (t: Setup, d: { id: string; subject: unknown }) => {
    const read = readActionDecisions(t.r.harness);
    return (read.state === "present" ? read.rows : []).filter(
      (row) => row.id !== d.id && JSON.stringify(row.subject) === JSON.stringify(d.subject),
    ).length;
  };
  /** Rules by their own lines and claims, by id. */
  const statesOf = (t: Setup, ids: readonly string[]) =>
    ids.map((id) => ruleState(t.r.harness, id)?.state);
  const revoke = (t: Setup, which: { all: true } | { rule: string }) =>
    t.service.revoke(t.harness, { ...which, actor: OWNER_LOCAL, cmd: mintId("cmd") } as never);

  /**
   * One pass in which every ledger of the harness closes once the rule's use is claimed, before the
   * grant is spent; with `claims`, the command can't claim how it ended either.
   */
  async function closedAfterTheClaim(claims: boolean) {
    const t = await setup();
    ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    let closed: string[] = [];
    let folder: string | undefined;
    t.s.duringRevision = async () => {
      t.s.duringRevision = undefined;
      _setLedgerSeamsForTest({
        afterLock: () => {
          const last = linesOf(t.r.harness).at(-1);
          if (last?.event !== "decided") return;
          _setLedgerSeamsForTest(undefined);
          closed = ["decisions", "delegation-log", "commands"].flatMap((name) =>
            filesIn(control(t, name)),
          );
          for (const file of closed) chmodSync(file, 0o400);
          if (!claims) return;
          folder = control(t, "claims", "gen", last.cmd as string);
          chmodSync(folder, 0o500);
        },
      });
    };
    await apply(t).finally(() => _setLedgerSeamsForTest(undefined));
    expect(closed.length).toBeGreaterThan(2);
    if (folder !== undefined) chmodSync(folder, 0o700);
    for (const file of closed) chmodSync(file, 0o600);
    expect([t.s.effects, decisionRow(t.r.harness, d.id)?.state]).toEqual([0, "granted"]);
    expect(linesOf(t.r.harness).at(-1)?.event).toBe("decided");
    return { t, d };
  }

  test("a rule's grant it kept from being spent is asked again once, and then carried out once", async () => {
    const { t, d } = await closedAfterTheClaim(false);
    await apply(t);
    handedBack(t, d.id, "re-asked");
    for (let pass = 0; pass < 3; pass += 1) await apply(t);
    expect([t.s.effects, askedFor(t, d)]).toEqual([1, 1]);
  });

  // A folder's mode stops no one on Windows.
  test.skipIf(process.platform === "win32")(
    "a use whose command could not say how it ended is handed back once it has waited, and counts no more",
    async () => {
      const { t, d } = await closedAfterTheClaim(true);
      await apply(t);
      expect([decisionRow(t.r.harness, d.id)?.state, askedFor(t, d)]).toEqual(["granted", 0]);
      t.r.clock.now += 11 * 60_000;
      await apply(t);
      handedBack(t, d.id, "re-asked");
      const lines = linesOf(t.r.harness).filter((line) => line.decision === d.id);
      expect(lines.at(-1)).toMatchObject({
        event: "refused",
        reason: "not-dispatched",
        cmd: lines.findLast((line) => line.event === "decided")?.cmd as string,
      });
      for (let pass = 0; pass < 3; pass += 1) await apply(t);
      expect([t.s.effects, askedFor(t, d)]).toEqual([1, 1]);
    },
  );

  /** A decision the rule granted and nobody carried out, eleven minutes ago. */
  async function waiting() {
    const t = await setup();
    const rule = ruleOf(await enable(t));
    const d = await decision(t.r.harness);
    await t.r.service.decisions.resolveDelegated({
      harnessDir: t.r.harness,
      ref: d.id,
      delegation: { rule, revision: 1 },
      appliedBy: "sys:scheduler",
    });
    const log = {
      v: 1,
      at: new Date(NOW).toISOString(),
      event: "kept",
      rule,
      revision: 1,
    } as const;
    await appendDelegationLog(t.r.harness, { ...log, cmd: mintId("cmd") });
    t.r.clock.now += 11 * 60_000;
    return { t, d };
  }

  test("nothing is asked again while the rules' log can't be read whole", async () => {
    const { t, d } = await waiting();
    // A directory at its name: a file's mode stops no reader on Windows.
    const [log] = filesIn(control(t, "delegation-log")) as [string];
    renameSync(log, `${log}.kept`);
    mkdirSync(log);
    await apply(t).finally(() => {
      rmdirSync(log);
      renameSync(`${log}.kept`, log);
    });
    expect([decisionRow(t.r.harness, d.id)?.state, askedFor(t, d)]).toEqual(["granted", 0]);
    await apply(t);
    handedBack(t, d.id, "re-asked");
  });

  test("a grant whose newest move can't be read is left as it is, and opens no decision", async () => {
    const { t, d } = await waiting();
    const claim = control(t, "claims", "gen", d.id, "3.json");
    writeFileSync(claim, "{");
    for (let pass = 0; pass < 2; pass += 1) await apply(t);
    expect(askedFor(t, d)).toBe(0);
    rmSync(claim);
    await apply(t);
    expect(askedFor(t, d)).toBe(1);
  });

  test("a rule past its end is ended by the pass once, whatever happens to its line", async () => {
    const t = await setup();
    const id = ruleOf(await enable(t, { days: 1 }));
    t.r.clock.now += 2 * 86_400_000;
    chmodSync(rulesFile(t), 0o400);
    const ended = [(await apply(t)).ended, (await apply(t)).ended];
    chmodSync(rulesFile(t), 0o600);
    expect([ended, statesOf(t, [id])]).toEqual([[1, 0], ["expired"]]);
  });

  test("retire ends each rule whatever happens to its line", async () => {
    const t = await setup();
    const ids = [ruleOf(await enable(t)), ruleOf(await enable(t))];
    const ctx = {
      harnessDir: t.r.harness,
      hangarRoot: t.r.hangarRoot,
      actor: "sys:executor",
      now: NOW,
      cmd: mintId("cmd"),
    } as never;
    chmodSync(rulesFile(t), 0o400);
    const effects = await DELEGATIONS_REVOKER.revoke(ctx);
    chmodSync(rulesFile(t), 0o600);
    expect(effects).toEqual([
      { kind: "retire.delegations", status: "done", observed: "2 revoked" },
    ]);
    expect(statesOf(t, ids)).toEqual(["revoked", "revoked"]);
  });

  test("revoke all stops each rule as it is when it is stopped, one that was changed just before too", async () => {
    for (const mode of [0o600, 0o400]) {
      const t = await setup();
      const ids = [ruleOf(await enable(t)), ruleOf(await enable(t))].sort() as [string, string];
      const row = ruleState(t.r.harness, ids[1]) as Record<string, unknown>;
      // Changed after the revoke read the rules, just before it holds them.
      _setLedgerSeamsForTest({
        afterLock: async () => {
          _setLedgerSeamsForTest(undefined);
          const next = { ...row, state: "revised", revision: 2 };
          const { gen: _gen, claim: _claim, ...rest } = next as Record<string, unknown>;
          const moved = await casAppendLocked(
            delegationsLedger(t.r.harness),
            ids[1],
            "enabled",
            rest,
          );
          expect(moved).toMatchObject({ applied: true });
          chmodSync(rulesFile(t), mode);
        },
      });
      const answer = await revoke(t, { all: true }).finally(() =>
        _setLedgerSeamsForTest(undefined),
      );
      chmodSync(rulesFile(t), 0o600);
      expect(statesOf(t, ids)).toEqual(["revoked", "revoked"]);
      if (mode === 0o600) expect(answer).toMatchObject({ ok: true, rules: { length: 2 } });
      else expect((answer as DelegationRefusal).reason).toContain("2 rules are stopped");
    }
  });

  test("revoke all names a rule that another writer changes while it is stopped", async () => {
    const t = await setup();
    const id = ruleOf(await enable(t));
    const row = ruleState(t.r.harness, id) as Record<string, unknown>;
    const { gen: _gen, claim: _claim, ...rest } = row;
    const ledger = delegationsLedger(t.r.harness);
    const next = { ...rest, state: "revised", revision: 2, gen: 2, claim: `gen/${id}/2` };
    _setLedgerSeamsForTest({
      afterFold: () => {
        _setLedgerSeamsForTest(undefined);
        expect(publishClaim(ledger, `gen/${id}/2`, next).ok).toBe(true);
      },
    });
    const answer = await revoke(t, { all: true }).finally(() => _setLedgerSeamsForTest(undefined));
    expect(answer).toMatchObject({
      ok: false,
      code: "unavailable",
      reason: `${id} is not stopped and can still act. Ask again. It was changed while this was being written`,
    });
    expect(await revoke(t, { all: true })).toMatchObject({ ok: true, rules: { length: 1 } });
    expect(statesOf(t, [id])).toEqual(["revoked"]);
  });

  // A folder's mode stops no one on Windows.
  test.skipIf(process.platform === "win32")(
    "a rule whose claims can't be read is never called stopped or unknown: each act says it was not stopped",
    async () => {
      const t = await setup();
      const [held, other] = [ruleOf(await enable(t)), ruleOf(await enable(t))];
      const closed = control(t, "claims", "gen", held);
      const on = { rule: held, actor: OWNER_LOCAL, cmd: mintId("cmd") };
      const retired = () =>
        DELEGATIONS_REVOKER.revoke({
          harnessDir: t.r.harness,
          hangarRoot: t.r.hangarRoot,
          actor: "sys:executor",
          now: NOW,
          cmd: mintId("cmd"),
        } as never);
      chmodSync(closed, 0);
      for (const answer of [
        await revoke(t, { rule: held }),
        await t.service.pause(t.harness, on),
        t.service.get(t.harness, held),
      ]) {
        expect(answer).toMatchObject({ ok: false, code: "unavailable" });
        expect((answer as DelegationRefusal).reason).toContain(`gen/${held}/2`);
        expect((answer as DelegationRefusal).reason).not.toContain(t.r.harness);
      }
      const all = (await revoke(t, { all: true })) as DelegationRefusal;
      expect(all).toMatchObject({ ok: false, code: "unavailable" });
      expect(all.reason).toContain("the rule is stopped and that stands");
      expect(all.reason).toContain(`${held} is not stopped and can still act`);
      expect(all.reason).toContain("What was last changed about it can't be read");
      expect(all.reason).not.toContain(t.r.harness);
      // With none it can read, it says the same, and so does a retire.
      const none = (await revoke(t, { all: true })) as DelegationRefusal;
      expect(none).toMatchObject({ ok: false, code: "unavailable" });
      expect(none.reason).toStartWith(`${held} is not stopped`);
      const ctx = { harnessDir: t.r.harness, actor: "sys:executor", now: NOW } as never;
      expect(await DELEGATIONS_REVOKER.plan(ctx)).toMatchObject([
        { status: "planned", note: "1 delegation rule(s) end" },
      ]);
      expect(await retired()).toMatchObject([
        { status: "failed", note: expect.stringContaining(held) },
      ]);
      // The whole folder of claims.
      chmodSync(closed, 0o700);
      chmodSync(control(t, "claims"), 0);
      const whole = [await revoke(t, { all: true }), await revoke(t, { rule: held })];
      const last = await retired();
      chmodSync(control(t, "claims"), 0o700);
      for (const answer of whole) expect(answer).toMatchObject({ ok: false, code: "unavailable" });
      expect(last).toMatchObject([{ status: "failed" }]);
      expect(statesOf(t, [held, other])).toEqual(["enabled", "revoked"]);
      expect(await revoke(t, { all: true })).toMatchObject({ ok: true });
      expect(statesOf(t, [held, other])).toEqual(["revoked", "revoked"]);
    },
  );

  // A folder's mode stops no one on Windows.
  test.skipIf(process.platform === "win32")(
    "a pass names the rules whose claims it can't read, and ends the others that are due",
    async () => {
      const t = await setup();
      const [held, other] = [
        ruleOf(await enable(t, { days: 1 })),
        ruleOf(await enable(t, { days: 1 })),
      ];
      t.r.clock.now += 2 * 86_400_000;
      chmodSync(control(t, "claims", "gen", held), 0);
      const some = await apply(t);
      chmodSync(control(t, "claims", "gen", held), 0o700);
      expect(some).toMatchObject({ ran: true, ended: 1, unread: [held] });
      expect(statesOf(t, [held, other])).toEqual(["enabled", "expired"]);
      t.r.clock.now += 2_000;
      chmodSync(control(t, "claims"), 0);
      const none = await apply(t);
      chmodSync(control(t, "claims"), 0o700);
      expect(none).toMatchObject({ ended: 0, unread: [held] });
      t.r.clock.now += 2_000;
      const last = await apply(t);
      expect([last.ended, last.unread]).toEqual([1, undefined]);
    },
  );

  test("what a command did to a rule or a request is seen by its claim alone", async () => {
    const t = await setup();
    const id = ruleOf(await enable(t));
    const cmd = mintId("cmd");
    const area = AREA_RUNTIMES.find((runtime) => runtime.area === "delegation");
    const seen = (receipt: string) =>
      area?.reconcilers?.["delegations.resume"]?.(
        { id: receipt } as never,
        { harnessDir: t.r.harness } as never,
      );
    chmodSync(rulesFile(t), 0o400);
    await t.service.pause(t.harness, { rule: id, actor: OWNER_LOCAL, cmd });
    chmodSync(rulesFile(t), 0o600);
    expect([await seen(cmd), await seen(mintId("cmd"))]).toEqual(["done", "unknown"]);
  });

  test("an end that a command claims is its end for every reader, and its line follows", async () => {
    const t = await setup();
    const file = () => filesIn(control(t, "commands")).at(-1) as string;
    const submitted = await t.r.service.commands.submit(
      {
        kind: KINDS.execute,
        actor: "sys:executor",
        ledger: { harness: t.r.harness },
        via: "system",
      },
      async () => {
        chmodSync(file(), 0o400);
        return { value: 1, settle: { state: "succeeded" } };
      },
    );
    if (!submitted.ok) throw new Error(submitted.refusal.message);
    const { id } = submitted.receipt;
    const get = () => t.r.service.commands.get({ harness: t.r.harness }, id)?.state;
    const byLines = () => {
      const fold = foldStates(commandsLedgerOf(t.r.harness));
      return fold.ok ? fold.objects.get(id)?.state : fold.reason;
    };
    expect([submitted.receipt.state, get(), byLines()]).toEqual([
      "succeeded",
      "succeeded",
      "accepted",
    ]);
    chmodSync(file(), 0o600);
    await t.r.service.commands.recover({ harness: t.r.harness });
    expect([get(), byLines()]).toEqual(["succeeded", "succeeded"]);
  });
});
