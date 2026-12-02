/**
 * The agreement's fallbacks (#517): applied at the deadline, once, as the agreement's, from
 * the harness's own records alone. Every clock here is given: nothing reads the wall clock.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attIdFromDigest, attentionKey, mintId } from "@crewhaus/control-contract";
import {
  attentionActionsLedger,
  casAppend,
  decisionsLedger,
  foldStates,
  openActionDecision,
  readActionDecisions,
} from "@crewhaus/control-records";
import {
  allowSingleOwner,
  createPendingApprovalStore,
  foldReadOnly,
} from "@crewhaus/session-store";
import type { DecisionActor } from "./decisions";
import { applyDueBeforeAct, applyDueFallbacks, hasDueFallback } from "./fallbacks";
import { NOW, park, plantProjection, removeTempDirs, rig, tempDir } from "./test-helpers";

afterAll(removeTempDirs);

const DAY = 86_400_000;
const HOUR = 3_600_000;
const REVISION = "sha256:agreement";
const SESSIONS = (harness: string) => join(harness, ".crewhaus", "sessions");
const HRN = "hrn_00000000000000c1";

const parkDue = (
  harness: string,
  ifUnanswered: "deny" | "continue-independent" | "defer" | "pause-lane",
) =>
  park(
    harness,
    "Write",
    { path: "a.md" },
    {
      expiresAt: new Date(NOW + DAY).toISOString(),
      ifUnanswered,
      agreementRevision: REVISION,
      actionClass: "draft",
    },
  );

const recordOf = (harness: string, id: string) =>
  foldReadOnly(SESSIONS(harness)).records.find((r) => r.id === id);

/** Every line of the harness's decision log, segment by segment. */
const logLines = (harness: string): Record<string, unknown>[] => {
  const dir = join(SESSIONS(harness), "approvals.d", "decisions");
  let names: string[] = [];
  try {
    names = readdirSync(dir)
      .filter((n) => n.endsWith(".jsonl"))
      .sort();
  } catch {
    return [];
  }
  return names.flatMap((name) =>
    readFileSync(join(dir, name), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>),
  );
};

async function openDec(
  harness: string,
  ifUnanswered: "deny" | "continue-independent" | "defer" | "pause-lane",
) {
  const opened = await openActionDecision(harness, {
    kind: "merge",
    subject: { ref: `${HRN}/work/${mintId("wi")}`, revision: "1" },
    requiredClass: "maintainer",
    proposedBy: "sys:scheduler",
    now: NOW,
    policy: { deadlineMs: DAY, ifUnanswered, agreementRevision: REVISION },
  });
  if (!opened.ok) throw new Error(opened.reason);
  return opened.row;
}

const decRow = (harness: string, id: string) => {
  const read = readActionDecisions(harness);
  return read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
};

/** A pass that can pause the harness: it pauses, and the operator record says paused. */
const pass = (harness: string, now: number, pause: () => Promise<boolean> = async () => true) =>
  applyDueFallbacks(harness, { now, appliedBy: "sys:scheduler", pause });

describe("a tool approval past its deadline", () => {
  for (const fallback of ["deny", "continue-independent"] as const) {
    test(`${fallback}: settled once as the agreement's deny, by a system actor, never a person`, async () => {
      const { harness } = rig();
      const p = await parkDue(harness, fallback);
      expect((await pass(harness, NOW + DAY - 1)).applied).toEqual([]);
      const first = await pass(harness, NOW + DAY + 1);
      expect(first.applied).toEqual([{ ref: p.id, outcome: fallback }]);
      expect(first.pause).toBe(false);
      const record = recordOf(harness, p.id);
      expect(record).toMatchObject({
        decision: "deny",
        resolvedBy: "policy",
        appliedBy: "sys:scheduler",
        ifUnanswered: fallback,
      });
      expect(record).not.toHaveProperty("decidedByPrincipal");
      const decided = logLines(harness).filter((l) => l["event"] === "decide");
      expect(decided).toHaveLength(1);
      expect(decided[0]).toMatchObject({
        choice: "deny",
        resolvedBy: "policy",
        agreementRevision: REVISION,
        appliedBy: "sys:scheduler",
      });
      // A second pass changes nothing.
      expect((await pass(harness, NOW + 2 * DAY)).applied).toEqual([]);
      expect(logLines(harness).filter((l) => l["event"] === "decide")).toHaveLength(1);
    });
  }

  test("defer: put off once by the deadline's own length, then it ends as expired", async () => {
    const { harness } = rig();
    const p = await parkDue(harness, "defer");
    expect((await pass(harness, NOW + DAY + 1)).applied).toEqual([{ ref: p.id, outcome: "defer" }]);
    // Applied a millisecond late, it waits the deadline's own length from then.
    const moved = recordOf(harness, p.id);
    expect(Date.parse(moved?.deferredUntil as string)).toBe(NOW + 2 * DAY + 1);
    expect(moved?.decision).toBeUndefined();
    expect(logLines(harness).find((l) => l["event"] === "defer")).toMatchObject({
      reason: "policy-fallback",
      by: "sys:scheduler",
      resolvedBy: "policy",
      agreementRevision: REVISION,
    });
    // Before the moved deadline nothing more happens.
    expect((await pass(harness, NOW + 2 * DAY)).applied).toEqual([]);
    expect((await pass(harness, NOW + 2 * DAY + 2)).applied).toEqual([
      { ref: p.id, outcome: "expired" },
    ]);
    expect(recordOf(harness, p.id)?.expiredAt).toBeDefined();
    expect((await pass(harness, NOW + 3 * DAY)).applied).toEqual([]);
    expect(logLines(harness).filter((l) => l["event"] === "defer")).toHaveLength(1);
  });

  test("pause-lane: the harness is paused once, and the request keeps waiting", async () => {
    const { harness } = rig();
    const p = await parkDue(harness, "pause-lane");
    const first = await pass(harness, NOW + DAY + 1);
    expect(first).toMatchObject({ applied: [{ ref: p.id, outcome: "pause-lane" }], pause: true });
    expect(recordOf(harness, p.id)?.decision).toBeUndefined();
    const second = await pass(harness, NOW + DAY + 2);
    expect(second).toMatchObject({ applied: [], pause: false });
    expect(hasDueFallback(harness, { now: NOW + DAY + 3 })).toBe(false);
  });

  test("pause-lane: a pass that cannot pause leaves it due, and a failed pause is tried again", async () => {
    const { harness } = rig();
    const p = await parkDue(harness, "pause-lane");
    // No way to pause: nothing is claimed, and it stays due for a pass that can.
    const none = await applyDueFallbacks(harness, { now: NOW + DAY + 1, appliedBy: "sys:runtime" });
    expect(none).toMatchObject({ applied: [], pause: false });
    expect(hasDueFallback(harness, { now: NOW + DAY + 1 })).toBe(true);
    let calls = 0;
    const failing = await pass(harness, NOW + DAY + 2, async () => {
      calls += 1;
      return false;
    });
    expect(failing).toMatchObject({ applied: [], pause: false });
    expect(failing.problems.join(" ")).toContain("could not be paused");
    expect(hasDueFallback(harness, { now: NOW + DAY + 3 })).toBe(true);
    const retried = await pass(harness, NOW + DAY + 3, async () => {
      calls += 1;
      return true;
    });
    expect(retried).toMatchObject({ applied: [{ ref: p.id, outcome: "pause-lane" }], pause: true });
    expect(calls).toBe(2);
    expect(hasDueFallback(harness, { now: NOW + DAY + 4 })).toBe(false);
    expect(recordOf(harness, p.id)?.decision).toBeUndefined();
  });

  test("a person's decision before the deadline wins: no fallback is applied", async () => {
    const { harness } = rig();
    const p = await parkDue(harness, "deny");
    const store = createPendingApprovalStore({
      rootDir: SESSIONS(harness),
      now: () => new Date(NOW + 1000),
    });
    await store.decide(p.id, { choice: "grant", actor: {} }, { authorize: allowSingleOwner });
    expect(hasDueFallback(harness, { now: NOW + 2 * DAY })).toBe(false);
    expect((await pass(harness, NOW + 2 * DAY)).applied).toEqual([]);
    expect(recordOf(harness, p.id)).toMatchObject({ decision: "grant" });
    expect(recordOf(harness, p.id)).not.toHaveProperty("resolvedBy");
  });

  test("a person deciding after the deadline is told it was already decided", async () => {
    const r = rig();
    const owner = mintId("prn");
    plantProjection(r.harness, owner);
    const p = await parkDue(r.harness, "deny");
    r.clock.now = NOW + DAY + 1;
    const late = await r.service.decisions.resolve({
      harnessDir: r.harness,
      ref: p.id,
      choice: "grant",
      actor: { kind: "principal", principal: owner } as DecisionActor,
      via: "home",
    });
    expect(late.outcome).toBe("already-decided");
    expect(recordOf(r.harness, p.id)).toMatchObject({
      decision: "deny",
      resolvedBy: "policy",
      appliedBy: "sys:runtime",
    });
  });

  test("deferred by a person, it is due only at the deadline the deferral moved", async () => {
    const { harness } = rig();
    const p = await parkDue(harness, "deny");
    const store = createPendingApprovalStore({
      rootDir: SESSIONS(harness),
      now: () => new Date(NOW + 1000),
    });
    const until = new Date(NOW + 3 * DAY).toISOString();
    const deferred = await store.defer(
      p.id,
      { until, reason: "scheduled", actor: {} },
      { authorize: allowSingleOwner },
    );
    expect(deferred.outcome).toBe("deferred");
    expect((await pass(harness, NOW + DAY + 1)).applied).toEqual([]);
    expect((await pass(harness, NOW + 3 * DAY - 1)).applied).toEqual([]);
    expect((await pass(harness, NOW + 3 * DAY + 1)).applied).toEqual([
      { ref: p.id, outcome: "deny" },
    ]);
  });

  test("a person cannot defer with the agreement's own reason", async () => {
    const { harness } = rig();
    const p = await parkDue(harness, "deny");
    const store = createPendingApprovalStore({
      rootDir: SESSIONS(harness),
      now: () => new Date(NOW),
    });
    await expect(
      store.defer(
        p.id,
        { until: new Date(NOW + DAY).toISOString(), reason: "policy-fallback", actor: {} },
        { authorize: allowSingleOwner },
      ),
    ).rejects.toThrow("is not a reason to defer");
  });
});

describe("a decision (dec_) past its deadline", () => {
  for (const fallback of ["deny", "continue-independent"] as const) {
    test(`${fallback}: settled once by compare-and-swap as the agreement's, by a system actor`, async () => {
      const { harness } = rig();
      const d = await openDec(harness, fallback);
      expect(Date.parse(d.expiresAt)).toBe(NOW + DAY);
      expect((await pass(harness, NOW + DAY - 1)).applied).toEqual([]);
      expect((await pass(harness, NOW + DAY + 1)).applied).toEqual([
        { ref: d.id, outcome: fallback },
      ]);
      expect(decRow(harness, d.id)).toMatchObject({
        state: "denied",
        decision: "deny",
        resolvedBy: "policy",
        appliedBy: "sys:scheduler",
        agreementRevision: REVISION,
      });
      expect(decRow(harness, d.id)).not.toHaveProperty("decidedByPrincipal");
      expect((await pass(harness, NOW + 2 * DAY)).applied).toEqual([]);
    });
  }

  test("defer, then expired at the moved deadline; pause-lane pauses once", async () => {
    const { harness } = rig();
    const deferred = await openDec(harness, "defer");
    const paused = await openDec(harness, "pause-lane");
    const first = await pass(harness, NOW + DAY + 1);
    expect(first.applied).toEqual([
      { ref: deferred.id, outcome: "defer" },
      { ref: paused.id, outcome: "pause-lane" },
    ]);
    expect(first.pause).toBe(true);
    // Put off once and paused once: nothing is due again until the deferral ends.
    expect(hasDueFallback(harness, { now: NOW + DAY + 2 })).toBe(false);
    expect((await pass(harness, NOW + DAY + 2)).applied).toEqual([]);
    expect(hasDueFallback(harness, { now: NOW + 2 * DAY + 1 })).toBe(true);
    const ended = await pass(harness, NOW + 2 * DAY + 1);
    expect(ended.applied).toEqual([{ ref: deferred.id, outcome: "expired" }]);
    expect(decRow(harness, deferred.id)?.state).toBe("expired");
    expect(decRow(harness, paused.id)?.state).toBe("pending");
  });

  test("a decision claimed before the fallback wins; the fallback loses", async () => {
    const { harness } = rig();
    const d = await openDec(harness, "deny");
    const granted = {
      ...d,
      state: "granted",
      decision: "grant",
      decidedAt: new Date(NOW).toISOString(),
    };
    const cas = await casAppend(decisionsLedger(harness), d.id, "pending", granted as never);
    expect(cas.ok && cas.applied).toBe(true);
    expect((await pass(harness, NOW + DAY + 1)).applied).toEqual([]);
    expect(decRow(harness, d.id)?.state).toBe("granted");
  });

  test("put off in the inbox, it still gets its fallback at its own recorded deadline", async () => {
    const { harness } = rig();
    const d = await openDec(harness, "deny");
    // The deferral as attention writes it: on its own actions ledger, keyed by the item's
    // `att_` id, with the round the item is in.
    const ledger = attentionActionsLedger(harness);
    const att = attIdFromDigest(
      new Uint8Array(
        createHash("sha256")
          .update(attentionKey(HRN, "merge-ready", `dec:${d.id}`), "utf8")
          .digest(),
      ),
    );
    const deferred = await casAppend(ledger, att, null, {
      v: 1,
      id: att,
      state: "deferred",
      event: "deferred",
      at: new Date(NOW).toISOString(),
      by: mintId("prn"),
      via: "home",
      evidenceRev: "rev-1",
      until: new Date(NOW + 9 * DAY).toISOString(),
      reasonCode: "awaiting-someone",
      round: d.createdAt,
    });
    expect(deferred).toMatchObject({ ok: true, applied: true });
    // Attention's fold reads it as put off.
    const fold = foldStates(ledger);
    expect(fold.ok && fold.objects.get(att)?.state).toBe("deferred");
    // The fallback still lands at the decision's own deadline, not the deferral's.
    expect((await pass(harness, Date.parse(d.expiresAt) - 1)).applied).toEqual([]);
    expect((await pass(harness, Date.parse(d.expiresAt))).applied).toEqual([
      { ref: d.id, outcome: "deny" },
    ]);
    expect(decRow(harness, d.id)?.state).toBe("denied");
  });

  test("a merge decision with a four-hour deny fallback is denied at four hours", async () => {
    const { harness } = rig();
    const opened = await openActionDecision(harness, {
      kind: "merge",
      subject: { ref: `${HRN}/work/${mintId("wi")}`, revision: "1" },
      requiredClass: "maintainer",
      proposedBy: "sys:outcomes",
      now: NOW,
      policy: { deadlineMs: 4 * HOUR, ifUnanswered: "deny", agreementRevision: REVISION },
    });
    if (!opened.ok) throw new Error(opened.reason);
    expect((await pass(harness, NOW + 4 * HOUR - 1)).applied).toEqual([]);
    expect((await pass(harness, NOW + 4 * HOUR)).applied).toEqual([
      { ref: opened.row.id, outcome: "deny" },
    ]);
    expect(decRow(harness, opened.row.id)).toMatchObject({ state: "denied", resolvedBy: "policy" });
  });

  test("an act on an overdue decision applies the fallback first", async () => {
    const { harness } = rig();
    const d = await openDec(harness, "deny");
    await applyDueBeforeAct(d.id, { harnessDir: harness }, NOW + DAY + 1);
    expect(decRow(harness, d.id)).toMatchObject({ state: "denied", appliedBy: "sys:runtime" });
  });
});

describe("the applier reads only the harness's own records", () => {
  test("with Home's root a regular file, every outcome still applies", async () => {
    const saved = process.env["CREWHAUS_HANGAR_ROOT"];
    const blocker = join(tempDir("fallbacks-home-"), "not-a-directory");
    writeFileSync(blocker, "x");
    process.env["CREWHAUS_HANGAR_ROOT"] = blocker;
    try {
      const { harness } = rig();
      const ids = await Promise.all(
        (["deny", "continue-independent", "defer", "pause-lane"] as const).map((f) =>
          parkDue(harness, f),
        ),
      );
      const done = await pass(harness, NOW + DAY + 1);
      expect(done.problems).toEqual([]);
      expect(done.applied.map((a) => a.ref).sort()).toEqual(ids.map((p) => p.id).sort());
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, "CREWHAUS_HANGAR_ROOT");
      else process.env["CREWHAUS_HANGAR_ROOT"] = saved;
    }
  });

  test("its module imports nothing that resolves Home's root", () => {
    const text = readFileSync(join(import.meta.dir, "fallbacks.ts"), "utf8");
    const specifiers = [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(specifiers.length).toBeGreaterThan(2);
    expect(specifiers.sort()).toEqual([
      "@crewhaus/control-contract",
      "@crewhaus/control-records",
      "@crewhaus/session-store",
    ]);
    expect(text).not.toContain("HANGAR_ROOT");
    expect(text).not.toContain("hangarRoot");
    expect(text).not.toContain("attentionActionsLedger");
  });
});
