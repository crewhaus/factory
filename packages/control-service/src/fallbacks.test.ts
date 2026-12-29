/**
 * The agreement's fallbacks (#517): applied at the deadline, once, as the agreement's, from
 * the harness's own records alone. Every clock here is given: nothing reads the wall clock.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { attIdFromDigest, attentionKey, mintId } from "@crewhaus/control-contract";
import {
  attentionActionsLedger,
  casAppend,
  decisionsLedger,
  foldStates,
  openActionDecision,
  readActionDecisions,
  segmentRel,
} from "@crewhaus/control-records";
import {
  allowSingleOwner,
  createPendingApprovalStore,
  foldReadOnly,
} from "@crewhaus/session-store";
import * as sessionStore from "@crewhaus/session-store";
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

// Root writes a file whatever its mode says, and a folder's mode stops no one on Windows.
const root = process.getuid?.() === 0;
const noFolders = root || process.platform === "win32";
const controlOf = (harness: string, ...under: string[]) =>
  join(harness, ".crewhaus", "run", "control", ...under);

/** `act` while `path` takes nothing. */
async function closed<T>(path: string, act: () => Promise<T>): Promise<T> {
  const was = statSync(path);
  chmodSync(path, was.isDirectory() ? 0o500 : 0o400);
  try {
    return await act();
  } finally {
    chmodSync(path, was.mode);
  }
}

describe("what can't be written or read holds back nothing else", () => {
  test.skipIf(root)("while the approvals take no line, all that is due is settled", async () => {
    const { harness } = rig();
    // A deferral is its line: it is named, and made once the line can be written.
    const later = await parkDue(harness, "defer");
    const denied = [await parkDue(harness, "deny"), await parkDue(harness, "continue-independent")];
    const paused = await parkDue(harness, "pause-lane");
    const merge = await openDec(harness, "deny");
    const file = join(SESSIONS(harness), "approvals.jsonl");
    const first = await closed(file, () => pass(harness, NOW + DAY + 1));
    expect(first.pause).toBe(true);
    expect(first.problems).toHaveLength(1);
    expect(first.problems[0]).toStartWith(`no fallback could be applied to ${later.id}: `);
    expect(first.applied.map(({ ref }) => ref)).toEqual([
      ...denied.map(({ id }) => id),
      merge.id,
      paused.id,
    ]);
    for (const { id } of denied) {
      expect(recordOf(harness, id)).toMatchObject({ decision: "deny", resolvedBy: "policy" });
    }
    // Nothing else is left to settle, and the lines are added.
    expect(await pass(harness, NOW + DAY + 2)).toMatchObject({
      applied: [{ ref: later.id, outcome: "defer" }],
      problems: [],
    });
    await parkDue(harness, "deny");
    expect(logLines(harness).filter((l) => l["event"] === "decide")).toHaveLength(2);
  });

  test.skipIf(noFolders)(
    "approvals that can't be locked are said once, and the merges are settled",
    async () => {
      const { harness } = rig();
      const due = [await parkDue(harness, "deny"), await parkDue(harness, "deny")];
      const folder = join(SESSIONS(harness), "approvals.d");
      // Whoever applies it is asked for with each request that is tried: here with none.
      let tried = 0;
      const options = {
        now: NOW + DAY + 1,
        get appliedBy() {
          tried += 1;
          return "sys:scheduler";
        },
      };
      await closed(folder, () => applyDueFallbacks(harness, options));
      expect(tried).toBe(0);
      const merge = await openDec(harness, "deny");
      const first = await closed(folder, () => pass(harness, NOW + DAY + 1));
      expect(first.applied).toEqual([{ ref: merge.id, outcome: "deny" }]);
      expect(first.problems).toEqual([
        expect.stringContaining(
          `no fallback could be applied to ${due.map(({ id }) => id).join(", ")}: `,
        ),
      ]);
      const second = await pass(harness, NOW + DAY + 2);
      expect(second.applied.map(({ ref }) => ref)).toEqual(due.map(({ id }) => id));
    },
  );

  test.skipIf(noFolders)(
    "while the decisions take no line, or can't be locked, the approvals are settled and the pass says why",
    async () => {
      // Without its line a decision stands all the same; without the lock no other one is tried.
      for (const [stand, ...place] of [[true, "decisions", "000001.jsonl"], [false]] as const) {
        const { harness } = rig();
        const denied = await parkDue(harness, "deny");
        const merges = [await openDec(harness, "deny"), await openDec(harness, "deny")];
        const first = await closed(controlOf(harness, ...place), () =>
          pass(harness, NOW + DAY + 1),
        );
        expect(first.applied).toEqual(
          [denied, ...(stand ? merges : [])].map(({ id }) => ({ ref: id, outcome: "deny" })),
        );
        expect(first.problems).toEqual([
          stand
            ? expect.stringContaining("the decisions stand, but their lines can't be written yet: ")
            : expect.stringMatching(/^no fallback could be applied to dec_/),
        ]);
        if (stand) for (const { id } of merges) expect(decRow(harness, id)?.state).toBe("denied");
        await pass(harness, NOW + DAY + 2);
        // By then each has its line.
        const fold = foldStates(decisionsLedger(harness));
        for (const { id } of merges) {
          expect(fold.ok && fold.objects.get(id)?.state).toBe("denied");
        }
      }
    },
  );

  test("one whose record or claim is damaged is named, and what is due behind it is settled", async () => {
    const { harness } = rig();
    const [odd, unread] = [await parkDue(harness, "defer"), await parkDue(harness, "deny")];
    const file = join(SESSIONS(harness), "approvals.jsonl");
    const lines = readFileSync(file, "utf8").replace(
      `"id":"${odd.id}"`,
      `"id":"${odd.id}","places":[1e999]`,
    );
    writeFileSync(file, lines);
    const claims = join(SESSIONS(harness), "approvals.d", "claims", "supersede");
    mkdirSync(claims, { recursive: true });
    writeFileSync(join(claims, `${unread.id}.json`), "{");
    const sound = await parkDue(harness, "deny");
    const first = await pass(harness, NOW + DAY + 1);
    expect(first.applied).toEqual([{ ref: sound.id, outcome: "deny" }]);
    expect(first.problems).toEqual([expect.stringContaining(`${odd.id}, ${unread.id}: `)]);
    expect(recordOf(harness, unread.id)?.decision).toBeUndefined();
  });

  test("approvals that can't be read are said, never taken for none", async () => {
    const { harness } = rig();
    await parkDue(harness, "deny");
    const merge = await openDec(harness, "deny");
    const file = join(SESSIONS(harness), "approvals.jsonl");
    rmSync(file);
    mkdirSync(file);
    const first = await pass(harness, NOW + DAY + 1);
    expect(first.applied).toEqual([{ ref: merge.id, outcome: "deny" }]);
    expect(first.problems).toEqual([expect.stringContaining("the approvals cannot be read: ")]);
  });

  test("requests whose claim can't be made are named, the first few by id, and the others are settled", async () => {
    const { harness } = rig();
    const damaged = [];
    for (let i = 0; i < 7; i += 1) damaged.push(await parkDue(harness, "deny"));
    const sound = await parkDue(harness, "deny");
    const claims = join(SESSIONS(harness), "approvals.d", "claims", "decision");
    for (const { id } of damaged) mkdirSync(join(claims, `${id}.json`), { recursive: true });
    const first = await pass(harness, NOW + DAY + 1);
    expect(first.applied).toEqual([{ ref: sound.id, outcome: "deny" }]);
    const named = damaged.slice(0, 5).map(({ id }) => id);
    expect(first.problems).toEqual([
      expect.stringContaining(`no fallback could be applied to ${named.join(", ")} and 2 more: `),
    ]);
  });

  test("a merge whose claim is damaged is named, and the others are settled", async () => {
    const { harness } = rig();
    const [damaged, ...others] = [
      await openDec(harness, "deny"),
      await openDec(harness, "deny"),
      await openDec(harness, "deny"),
    ];
    writeFileSync(controlOf(harness, "claims", "gen", damaged?.id ?? "", "2.json"), "{");
    const first = await pass(harness, NOW + DAY + 1);
    expect(first.problems).toEqual([expect.stringContaining(damaged?.id ?? "?")]);
    expect(first.applied.map(({ ref }) => ref).sort()).toEqual(others.map(({ id }) => id).sort());
  });

  test("records that can't be read are something to do, and the pass names them", async () => {
    const approvals = rig().harness;
    expect(hasDueFallback(approvals, { now: NOW })).toBe(false);
    // A folder in the place of the file: nothing reads it.
    mkdirSync(join(SESSIONS(approvals), "approvals.jsonl"), { recursive: true });
    expect(hasDueFallback(approvals, { now: NOW })).toBe(true);
    expect((await pass(approvals, NOW)).problems).toEqual([
      expect.stringContaining("the approvals cannot be read"),
    ]);

    const merges = rig().harness;
    await openDec(merges, "deny");
    expect(hasDueFallback(merges, { now: NOW })).toBe(false);
    const segment = join(merges, segmentRel(decisionsLedger(merges).records, 1));
    rmSync(segment);
    mkdirSync(segment);
    expect(hasDueFallback(merges, { now: NOW })).toBe(true);
    expect((await pass(merges, NOW)).problems).toEqual([
      expect.stringContaining("the decisions cannot be read"),
    ]);
  });

  test.skipIf(noFolders)(
    "sessions that can't be opened are something to do, and the pass names them and settles the rest",
    async () => {
      const { harness } = rig();
      const denied = await parkDue(harness, "deny");
      const merge = await openDec(harness, "deny");
      const late = NOW + DAY + 1;
      chmodSync(SESSIONS(harness), 0);
      try {
        expect(hasDueFallback(harness, { now: NOW })).toBe(true);
        const first = await pass(harness, late);
        expect(first.applied).toEqual([{ ref: merge.id, outcome: "deny" }]);
        expect(first.problems).toEqual([expect.stringContaining("the approvals cannot be read: ")]);
      } finally {
        chmodSync(SESSIONS(harness), 0o700);
      }
      expect((await pass(harness, late)).applied).toEqual([{ ref: denied.id, outcome: "deny" }]);
      expect(hasDueFallback(harness, { now: late })).toBe(false);
    },
  );

  test("approvals whose reader fails are something to do, and the pass names why", async () => {
    const { harness } = rig();
    expect(hasDueFallback(harness, { now: NOW })).toBe(false);
    const reader = spyOn(sessionStore, "foldReadOnly").mockImplementation(() => {
      throw new Error("no such place");
    });
    try {
      expect(hasDueFallback(harness, { now: NOW })).toBe(true);
      expect((await pass(harness, NOW)).problems).toEqual([
        "the approvals cannot be read: no such place",
      ]);
    } finally {
      reader.mockRestore();
    }
  });

  test("a merge whose one deferral can't be read, or holds no time, is named, and nobody decides it", async () => {
    for (const damage of [
      () => "{",
      (claim: string) => claim.replace(/"until":"[^"]+"/, '"until":"soon"'),
      (claim: string) => claim.replace(/"until":"[^"]+"/, '"until":"2"'),
    ]) {
      const { harness } = rig();
      const merge = await openDec(harness, "defer");
      await pass(harness, NOW + DAY + 1);
      const claim = controlOf(harness, "claims", "fallback", `${merge.id}.json`);
      const was = readFileSync(claim, "utf8");
      expect(damage(was)).not.toBe(was);
      writeFileSync(claim, damage(was));
      const late = NOW + 5 * DAY;
      expect(hasDueFallback(harness, { now: late })).toBe(true);
      expect(await pass(harness, late)).toMatchObject({
        applied: [],
        problems: [expect.stringContaining(merge.id)],
      });
      const act = applyDueBeforeAct(merge.id, { harnessDir: harness }, late);
      await expect(act).rejects.toThrow();
      expect(decRow(harness, merge.id)?.state).toBe("pending");
      // Once it is there again, the deferral has run out.
      writeFileSync(claim, was);
      expect((await pass(harness, late + 1)).applied).toEqual([
        { ref: merge.id, outcome: "expired" },
      ]);
    }
  });

  test.skipIf(noFolders)(
    "a merge whose deferral or pause can't be claimed is named, and both are made in the next pass",
    async () => {
      const { harness } = rig();
      const merges = [await openDec(harness, "defer"), await openDec(harness, "pause-lane")];
      const first = await closed(controlOf(harness, "claims"), () => pass(harness, NOW + DAY + 1));
      expect(first).toMatchObject({ applied: [], pause: false });
      expect(first.problems).toHaveLength(1);
      for (const { id } of merges) expect(first.problems[0]).toContain(id);
      const second = await pass(harness, NOW + DAY + 2);
      expect(second.applied.map(({ outcome }) => outcome)).toEqual(["defer", "pause-lane"]);
    },
  );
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

  test("its module, and what it imports here, import nothing that resolves Home's root", () => {
    const records = ["@crewhaus/control-contract", "@crewhaus/control-records"];
    for (const [file, imported] of [
      ["fallbacks.ts", [...records, "@crewhaus/session-store", "./unwritten"]],
      ["unwritten.ts", ["@crewhaus/control-records", "@crewhaus/session-store", "./refusal"]],
      ["refusal.ts", []],
    ] as const) {
      const text = readFileSync(join(import.meta.dir, file), "utf8");
      // A type is gone once the module is built.
      const loaded = [...text.matchAll(/^(?:import|export)(?! type\b)[^;]*?from\s+"([^"]+)"/gm)];
      expect([file, loaded.map((m) => m[1]).sort()]).toEqual([file, [...imported].sort()]);
      expect(text).not.toContain("HANGAR_ROOT");
      expect(text).not.toContain("hangarRoot");
      expect(text).not.toContain("attentionActionsLedger");
    }
  });
});
