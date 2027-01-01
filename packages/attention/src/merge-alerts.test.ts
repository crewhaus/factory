/**
 * The inbox's side of delegated merges: a merge decision is a `merge-ready` item decided at
 * the class Home holds for the action, merged or not yet; a rule's rollback and pause are
 * `delegation-alert` items its producer adds; and the guards every producer's item is under
 * (only an acknowledgement or a choice its producer sets aside is settled from the inbox, every
 * act on it is class-checked, and a reader without the content gets closed values only).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type AttentionItem, attentionRef, mintId, mintRunId } from "@crewhaus/control-contract";
import type { GateReason } from "@crewhaus/control-contract/delegation";
import {
  append,
  appendDelegationLog,
  attentionActionsLedger,
  casAppend,
  decisionsLedger,
  delegationsLedger,
  openActionDecision,
  readPage,
} from "@crewhaus/control-records";
import { type DecisionActor, createDecisions } from "@crewhaus/control-service";
import {
  HOUR,
  type Members,
  NOW,
  harnessDir,
  iso,
  tempRoot,
  testFacts,
  treeState,
  withMembers,
} from "./__test__/fleet";
import {
  type ActAnswer,
  type ActDeps,
  acknowledgeItem,
  deferItem,
  dismissItem,
  resolveItem,
} from "./act";
import { _resetAuthorityProducersForTest } from "./authority-producers";
import {
  _resetDelegationProducersForTest,
  registerDelegationProducers,
} from "./delegation-producers";
import { assembleInbox, foldHarness } from "./fold";
import {
  type ProducedItem,
  _resetProducersForTest,
  producerOf,
  registerProducer,
} from "./producers";
import { sentenceOf } from "./sentences";

const HRN = "hrn_0123456789abcdef";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  // Each test registers what it reads; nothing is left registered for another file.
  _resetProducersForTest();
  _resetAuthorityProducersForTest();
  _resetDelegationProducersForTest();
});

function fixture(name: string) {
  const t = tempRoot();
  cleanups.push(t.cleanup);
  const dir = harnessDir(t.root, name);
  const hangarRoot = join(t.root, "hangar");
  mkdirSync(hangarRoot, { recursive: true });
  const now = () => NOW;
  const deps: ActDeps = {
    decisions: createDecisions({
      hangarRoot,
      identity: { username: "sam", hostname: "laptop" },
      now,
    }),
    now,
    members: { hangarRoot, harness: { id: HRN, dir, groups: [] } },
  } as ActDeps;
  const items = (content = false): AttentionItem[] =>
    assembleInbox([foldHarness(dir, testFacts(), NOW, { harness: HRN, content })], NOW, {
      state: "all",
    }).items as AttentionItem[];
  return { dir, hangarRoot, deps, items };
}

const member = (principal: string): DecisionActor => ({ kind: "principal", principal });
const reasonOf = (answer: ActAnswer): string =>
  answer.ok ? "ok" : `${answer.code}/${answer.reason}`;
const actions = (dir: string) => readPage(attentionActionsLedger(dir), { limit: 50 }).items.length;
const one = (items: readonly AttentionItem[], kind: string): AttentionItem => {
  const hit = items.find((i) => i.kind === kind);
  if (hit === undefined) throw new Error(`no ${kind}`);
  return hit;
};

/** A security item a test producer adds, with what the test gives it. */
function produced(over: Partial<ProducedItem["item"]> = {}, key = "producer:one"): ProducedItem {
  return {
    key,
    item: {
      kind: "security",
      harness: HRN,
      source: { kind: "producer", id: "one" },
      title: { template: "advisor.other", params: { screen: "overview" } },
      whyNow: { template: "why.advisor-suggestion", params: {} },
      affected: { runs: [], count: 0 },
      evidence: [],
      choices: [{ id: "act", needs: "operator" }],
      requiredClass: "maintainer",
      state: "open",
      evidenceRev: "0123456789abcdef",
      since: iso(NOW),
      freshness: { asOf: iso(NOW), mode: "direct-fold" },
      ...over,
    },
  };
}

describe("a producer's item, from the inbox", () => {
  test("an act choice its producer does not set aside is refused, and nothing is recorded", async () => {
    _resetProducersForTest();
    const f = fixture("produced-act");
    registerProducer("security", { templates: ["advisor.other"], fold: () => [produced()] });
    const m: Members = await withMembers(f.hangarRoot, { id: HRN, dir: f.dir });
    const item = one(f.items(), "security");
    const before = treeState(f.dir);
    const answer = await resolveItem(
      { dir: f.dir, item, actor: member(m.maintainer), via: "home", choice: "act" },
      f.deps,
    );
    expect(reasonOf(answer)).toBe("conflict/not_startable");
    expect(treeState(f.dir)).toEqual(before);
    expect(actions(f.dir)).toBe(0);
  });

  test("an operator's dismiss and acknowledge on a maintainer's item are refused for its class", async () => {
    _resetProducersForTest();
    const f = fixture("produced-class");
    registerProducer("security", { templates: ["advisor.other"], fold: () => [produced()] });
    const m = await withMembers(f.hangarRoot, { id: HRN, dir: f.dir });
    const item = one(f.items(), "security");
    expect(item.requiredClass).toBe("maintainer");
    const before = treeState(f.dir);
    const by = member(m.operator);
    expect(
      reasonOf(
        await dismissItem(
          { dir: f.dir, item, actor: by, via: "home", reasonCode: "not-a-problem" },
          f.deps,
        ),
      ),
    ).toBe("forbidden/class");
    expect(
      reasonOf(await acknowledgeItem({ dir: f.dir, item, actor: by, via: "home" }, f.deps)),
    ).toBe("forbidden/class");
    expect(treeState(f.dir)).toEqual(before);
    // The maintainer may.
    expect(
      (
        await acknowledgeItem(
          { dir: f.dir, item, actor: member(m.maintainer), via: "home" },
          f.deps,
        )
      ).ok,
    ).toBe(true);
  });

  test("a reader without the content gets closed values only", () => {
    _resetProducersForTest();
    const f = fixture("produced-closed");
    const ESC = "\u001b[31m";
    const SUB = "$(id)";
    registerProducer("security", {
      templates: ["advisor.other"],
      fold: () => [
        produced({
          title: { template: "advisor.other", params: { screen: ESC, other: SUB, n: 3 } },
          whyNow: { template: "why.advisor-suggestion", params: { why: `${SUB}${ESC}` } },
          source: { kind: "producer", id: SUB },
          evidence: [
            { kind: "run", ref: SUB, label: ESC },
            { kind: "run", ref: `${HRN}/run/x`, label: SUB },
          ],
          affected: { runs: [SUB, `run_${ESC}`], count: 2 },
          choices: [
            { id: SUB, needs: "operator" },
            { id: "act", needs: "operator" },
          ],
          requiredClass: "nobody" as never,
        }),
      ],
    });
    const items = f.items(false);
    const text = JSON.stringify(items);
    expect(items.some((i) => i.kind === "security")).toBe(true);
    expect(text).not.toContain(SUB);
    expect(text).not.toContain(ESC);
    expect(text).not.toContain("\\u001b");
    const item = one(items, "security");
    expect(item.choices.map((c) => c.id)).toEqual(["act"]);
    expect(item.requiredClass).toBe("owner");
    expect(item.title.params).toEqual({ n: 3 });
  });

  test("every field a producer sets is served closed or not at all, one this build does not know included", () => {
    _resetProducersForTest();
    const f = fixture("produced-closed-fields");
    const ESC = "\u001b[31m";
    const SUB = "$(id)";
    const bad = `${SUB}${ESC}`;
    const planted = {
      source: { kind: "producer", id: bad },
      title: { template: "advisor.other", params: { [bad]: 1, screen: bad } },
      whyNow: { template: "why.advisor-suggestion", params: { [SUB]: ESC } },
      affected: { runs: [bad], count: bad },
      evidence: [
        { kind: bad, ref: `${HRN}/run/${mintRunId({ now: NOW })}`, label: "run" },
        { kind: "run", ref: bad, label: bad },
      ],
      choices: [
        { id: bad, needs: bad, cliTwin: bad, nullReason: bad },
        { id: "act", needs: bad, cliTwin: bad, nullReason: bad, permission: bad },
      ],
      recommendation: { choiceId: "act", reason: { template: bad, params: { x: bad } } },
      deadline: { at: bad, source: "agreement" },
      ifUnanswered: { template: `if-unanswered.${bad}` },
      requiredClass: bad,
      state: bad,
      resolution: { how: "decided", at: iso(NOW), via: bad },
      cause: { id: bad, kind: "message", label: bad },
      binding: { digestPrefix: bad },
      asks: { count: bad, refusedAt: bad },
      previous: bad,
      body: { text: bad },
      sensitivity: bad,
      assignee: bad,
      deferral: { until: bad, reasonCode: bad, deadlineMoved: false },
      snoozedUntil: bad,
      previously: { how: bad, at: bad, evidenceRev: bad },
      anomalies: bad,
      freshness: { asOf: bad, mode: bad, stale: bad, note: bad },
      // A field a later contract might add.
      laterField: bad,
    } as unknown as Partial<ProducedItem["item"]>;
    registerProducer("security", {
      templates: ["advisor.other"],
      fold: () => [
        produced(planted, "producer:planted"),
        // Each half of a pair alone is not enough either.
        produced(
          {
            deadline: { at: iso(NOW), source: bad as never },
            cause: { id: "ok", kind: bad as never, label: "ok" },
            asks: { count: 2, refusedAt: bad },
            previous: `${HRN}/run/${mintRunId({ now: NOW })}`,
            ifUnanswered: { template: "why.waiting" },
          },
          "producer:half",
        ),
      ],
    });
    const text = JSON.stringify(f.items(false));
    expect(text).not.toContain(SUB);
    expect(text).not.toContain(ESC);
    expect(text).not.toContain("\\u001b");
    expect(text).not.toContain("laterField");
    const items = f.items(false).filter((i) => i.kind === "security");
    expect(items).toHaveLength(2);
    const first = items.find((i) => i.bodyWithheld === true);
    expect(first).toMatchObject({
      state: "open",
      requiredClass: "owner",
      affected: { runs: [], count: 0 },
      evidence: [],
      source: { kind: "producer", id: "producer:planted" },
      freshness: { asOf: iso(NOW), mode: "direct-fold" },
    });
    for (const field of [
      "recommendation",
      "deadline",
      "ifUnanswered",
      "resolution",
      "cause",
      "binding",
      "asks",
      "previous",
      "body",
      "sensitivity",
      "assignee",
      "deferral",
      "snoozedUntil",
      "previously",
      "anomalies",
    ]) {
      expect(first).not.toHaveProperty(field);
    }
    const half = items.find((i) => i.bodyWithheld !== true);
    expect(half).not.toHaveProperty("deadline");
    expect(half).not.toHaveProperty("cause");
    expect(half).not.toHaveProperty("previous");
    expect(half).not.toHaveProperty("ifUnanswered");
    expect(half?.asks).toEqual({ count: 2 });
  });

  test("a reader without the content keeps every well-formed closed field", () => {
    _resetProducersForTest();
    const f = fixture("produced-well-formed");
    const run = mintRunId({ now: NOW });
    const fields = {
      state: "assigned" as const,
      deadline: { at: iso(NOW + HOUR), source: "agreement" as const },
      ifUnanswered: { template: "if-unanswered.waits" },
      cause: { id: "provider:anthropic", kind: "credential" as const, label: "anthropic" },
      binding: { digestPrefix: "0123abcd" },
      asks: { count: 2, refusedAt: iso(NOW - HOUR) },
      previous: attentionRef(`att_${"0".repeat(26)}`),
      assignee: mintId("prn"),
      sensitivity: "people" as const,
      evidence: [{ kind: "run", ref: `${HRN}/run/${run}`, label: "run" }],
      affected: { runs: [run], count: 1 },
      recommendation: {
        choiceId: "act",
        reason: { template: "recommend.refused-before", params: {} },
      },
      freshness: { asOf: iso(NOW - HOUR), mode: "projection" as const, stale: true },
    };
    registerProducer("security", {
      templates: ["advisor.other"],
      fold: () => [produced({ ...fields, body: { text: "kept from this reader" } })],
    });
    const item = one(f.items(false), "security");
    expect(item).toMatchObject({ ...fields, bodyWithheld: true });
    expect(item).not.toHaveProperty("body");
    // A reader of the content gets the same fields, and the body.
    expect(one(f.items(true), "security")).toMatchObject({
      ...fields,
      body: { text: "kept from this reader" },
    });
  });
});

describe("a merge decision is a merge-ready item", () => {
  async function merge(f: ReturnType<typeof fixture>, requiredClass: "operator" | "maintainer") {
    const opened = await openActionDecision(f.dir, {
      kind: "merge",
      subject: { ref: `${HRN}/work/${mintId("wi")}`, revision: `sha256:${"a".repeat(64)}` },
      requiredClass,
      proposedBy: "sys:outcomes",
      now: NOW,
    });
    if (!opened.ok) throw new Error(opened.reason);
    return opened.row;
  }

  test("merged or not yet, decided at maintainer at least, whatever its row says", async () => {
    const f = fixture("merge-ready");
    const row = await merge(f, "operator");
    const m = await withMembers(f.hangarRoot, { id: HRN, dir: f.dir });
    const item = one(f.items(), "merge-ready");
    expect(item.title.template).toBe("merge-ready.pending");
    expect(item.whyNow.template).toBe("why.decision-open");
    expect(item.requiredClass).toBe("maintainer");
    expect(item.choices.map((c) => [c.id, c.needs])).toEqual([
      ["merge", "maintainer"],
      ["not-yet", "maintainer"],
    ]);
    const before = readPage(decisionsLedger(f.dir), { limit: 10 }).items.length;
    // An operator is refused for the class, here and at the decision service.
    const refused = await resolveItem(
      { dir: f.dir, item, actor: member(m.operator), via: "home", choice: "merge" },
      f.deps,
    );
    expect(reasonOf(refused)).toBe("forbidden/class");
    const direct = await f.deps.decisions.resolve({
      harnessDir: f.dir,
      ref: row.id,
      choice: "grant",
      actor: member(m.operator),
    } as never);
    expect(direct).toMatchObject({ outcome: "forbidden" });
    expect(readPage(decisionsLedger(f.dir), { limit: 10 }).items.length).toBe(before);
    expect(actions(f.dir)).toBe(0);
    // A maintainer's merge is a grant.
    const merged = await resolveItem(
      { dir: f.dir, item, actor: member(m.maintainer), via: "home", choice: "merge" },
      f.deps,
    );
    expect(merged.ok).toBe(true);
    const after = readPage(decisionsLedger(f.dir), { limit: 10 }).items.find(
      (i) => i.record["id"] === row.id,
    );
    expect(after?.record).toMatchObject({ state: "granted", decision: "grant" });
  });

  test("why a rule did not merge it: a failed check first, else the first gate, in closed words", async () => {
    const f = fixture("merge-why");
    const row = await merge(f, "maintainer");
    const why = async (
      ...gates: readonly (readonly ["scope" | "host" | "held_out", "pass" | "fail", GateReason?])[]
    ) => {
      await appendDelegationLog(f.dir, {
        v: 1,
        at: iso(NOW),
        event: gates.length === 0 ? "not-applied" : "refused",
        rule: mintId("rule"),
        revision: 1,
        decision: row.id,
        subject: row.subject,
        reason: gates.length === 0 ? "out-of-scope" : "gates-refused",
        ...(gates.length === 0
          ? {}
          : {
              gates: gates.map(([gate, outcome, reason]) => ({
                gate,
                outcome,
                boundTo: row.subject.revision,
                evidence: [],
                at: iso(NOW),
                freshUntil: iso(NOW + HOUR),
                ...(reason !== undefined ? { reason } : {}),
              })),
            }),
      });
      return one(f.items(), "merge-ready").whyNow;
    };
    const because = (gate: string, reason: string, also?: readonly [string, string]) => ({
      template: "why.merge-not-applied",
      params: {
        gate,
        reason,
        ...(also !== undefined ? { alsoGate: also[0], alsoReason: also[1] } : {}),
      },
    });
    const failed = because("held_out", "checks_failed");
    expect(await why(["scope", "pass"], ["held_out", "fail", "checks_failed"])).toEqual(failed);
    // Then the gate that stops the rule.
    expect(
      await why(["scope", "fail", "over_limit"], ["held_out", "fail", "checks_failed"]),
    ).toEqual(because("held_out", "checks_failed", ["scope", "over_limit"]));
    const review = because("held_out", "checks_failed", ["host", "review_required"]);
    expect(
      await why(["host", "fail", "review_required"], ["held_out", "fail", "checks_failed"]),
    ).toEqual(review);
    // A pass that asks no gate takes nothing back.
    expect(await why()).toEqual(review);
    const large = because("scope", "over_limit");
    expect(await why(["scope", "fail", "over_limit"], ["held_out", "pass"])).toEqual(large);
    expect(await why()).toEqual(large);
  });

  test("until a pass looks at a new base, what the last one said of the same commit, and that it was an earlier base", async () => {
    const f = fixture("merge-rebased");
    const row = await merge(f, "maintainer");
    const head = "c".repeat(40);
    await appendDelegationLog(f.dir, {
      v: 1,
      at: iso(NOW),
      event: "refused",
      rule: mintId("rule"),
      revision: 1,
      decision: mintId("dec"),
      subject: { ...row.subject, revision: `sha256:${"b".repeat(64)}` },
      reason: "gates-refused",
      gates: (
        [
          ["host", "review_required"],
          ["held_out", "checks_failed"],
        ] as const
      ).map(([gate, reason]) => ({
        gate,
        outcome: "fail",
        boundTo: `sha256:${"b".repeat(64)}`,
        evidence: [row.subject.ref, `${HRN}/commit/${head}`],
        at: iso(NOW),
        freshUntil: iso(NOW + HOUR),
        reason,
      })),
    });
    const why = (published: string) => {
      const facts = {
        ...testFacts(),
        mergeItem: () => ({ pr: 7, binding: "app", head: published }),
      };
      const inbox = foldHarness(f.dir, facts, NOW, { harness: HRN, content: true });
      const { items } = assembleInbox([inbox], NOW, { state: "all" });
      return one(items as AttentionItem[], "merge-ready").whyNow;
    };
    const said = why(head);
    expect(said).toEqual({
      template: "why.merge-not-applied",
      params: {
        gate: "held_out",
        reason: "checks_failed",
        base: "earlier",
        alsoGate: "host",
        alsoReason: "review_required",
        alsoBase: "earlier",
      },
    });
    expect(sentenceOf(said)).toBe(
      "Not merged automatically: the held-out checks did not pass (checks failed, on an earlier base), and the code host is not ready to merge it (a review is required, on an earlier base).",
    );
    expect(why("d".repeat(40)).template).toBe("why.decision-open");
  });

  test("put off in the inbox, it is deferred in attention's own fold", async () => {
    const f = fixture("merge-defer");
    await merge(f, "maintainer");
    const m = await withMembers(f.hangarRoot, { id: HRN, dir: f.dir });
    const item = one(f.items(), "merge-ready");
    const answer = await deferItem(
      {
        dir: f.dir,
        item,
        actor: member(m.maintainer),
        via: "home",
        until: iso(NOW + 9 * 24 * HOUR),
        reason: "awaiting-someone",
      },
      f.deps,
    );
    expect(answer.ok).toBe(true);
    expect(actions(f.dir)).toBe(1);
    expect(one(f.items(), "merge-ready").state).toBe("deferred");
  });

  test("a protected environment's vote is decided at maintainer at least", async () => {
    const f = fixture("quorum-floor");
    append(decisionsLedger(f.dir), {
      id: mintId("dec"),
      kind: "deploy-quorum",
      state: "pending",
      createdAt: iso(NOW),
      expiresAt: iso(NOW + 24 * HOUR),
      requiredClass: "operator",
      subject: {
        spec: "steward",
        environment: "production",
        version: "v3",
        specHash: `sha256:${"b".repeat(64)}`,
      },
    });
    const item = one(f.items(), "deploy-approval");
    expect(item.requiredClass).toBe("maintainer");
  });
});

/** A merge rule paused while its rollback is under way. */
async function plantRule(dir: string, id: string): Promise<void> {
  const row = {
    v: 1,
    at: iso(NOW),
    id,
    kind: "delegate",
    action: "merge",
    revision: 1,
    scope: { harness: HRN },
    terms: { days: 7 },
    termsDigest: "a".repeat(64),
    ceilingDigest: `sha256:${"b".repeat(64)}`,
    policyRevision: `sha256:${"c".repeat(64)}`,
    consequencesDigest: "d".repeat(64),
    expiresAt: iso(NOW + 7 * 24 * HOUR),
    owner: `local:#${"e".repeat(64)}`,
    cmd: mintId("cmd"),
  };
  await casAppend(delegationsLedger(dir), id, null, { ...row, state: "enabled" });
  const paused = { ...row, state: "suspended", reason: "rollback-pending" };
  const moved = await casAppend(delegationsLedger(dir), id, "enabled", paused);
  expect(moved).toMatchObject({ ok: true, applied: true });
}

describe("delegation alerts", () => {
  for (const end of ["rolled-back", "rollback-failed", "kept", "superseded-by-person"] as const) {
    test(`a rollback in progress is said until it ends: ${end}`, async () => {
      _resetProducersForTest();
      _resetDelegationProducersForTest();
      registerDelegationProducers();
      const f = fixture("alert-pending");
      const [rule, decision, cmd] = [mintId("rule"), mintId("dec"), mintId("cmd")];
      const subject = { ref: `${HRN}/work/${mintId("wi")}`, revision: "r1" };
      const line = (more: Record<string, unknown>) =>
        appendDelegationLog(f.dir, {
          v: 1,
          at: iso(NOW),
          rule,
          revision: 1,
          decision,
          subject,
          ...more,
        } as never);
      const plan = { kind: "revert", binding: "app", pr: 12, base: "main", method: "squash" };
      await line({ event: "planned", plan });
      const watch = { pr: 13, headSha: "a".repeat(40), until: iso(NOW + HOUR) };
      await line({ event: "rollback-pending", cmd, reason: "regression", watch });
      // Its rule is paused for that reason: the one alert says both.
      await plantRule(f.dir, rule);
      const alerts = () => f.items().filter((i) => i.kind === "delegation-alert");
      expect(alerts().map((i) => i.title)).toEqual([
        { template: "delegation-alert.rollback-pending", params: { pr: 12, rule } },
      ]);
      expect(
        sentenceOf({ template: "delegation-alert.rollback-pending", params: { pr: 12 } }),
      ).toBe(
        "The base's checks failed after the merge of pull request #12. Its revert is open and merges once its checks pass.",
      );
      await line({ event: end, cmd, reason: "regression" });
      // Its own alert says how a rollback ended; a rule still paused after a keep has one too.
      const reason = "paused-by-member";
      expect(alerts().map((i) => i.title)).toEqual([
        end === "rolled-back" || end === "rollback-failed"
          ? { template: `delegation-alert.${end}`, params: { pr: 12, rule } }
          : { template: "delegation-alert.suspended", params: { reason, rule } },
      ]);
    });
  }

  test("a rollback is heard of at once; acknowledging it sets it aside, and nothing else acts", async () => {
    _resetProducersForTest();
    _resetDelegationProducersForTest();
    registerDelegationProducers();
    const f = fixture("alert");
    const rule = mintId("rule");
    const decision = mintId("dec");
    const cmd = mintId("cmd");
    for (const line of [
      {
        event: "planned" as const,
        plan: { kind: "revert", binding: "app", pr: 12, base: "main", method: "squash" },
      },
      { event: "rolled-back" as const, cmd, reason: "regression" },
    ]) {
      await appendDelegationLog(f.dir, {
        v: 1,
        at: iso(NOW),
        rule,
        revision: 1,
        decision,
        subject: { ref: `${HRN}/work/${mintId("wi")}`, revision: "r1" },
        ...line,
      });
    }
    const item = one(f.items(), "delegation-alert");
    expect(item.title).toEqual({
      template: "delegation-alert.rolled-back",
      params: { pr: 12, rule },
    });
    expect(item.choices.map((c) => c.id)).toEqual(["acknowledge", "inspect", "resume", "turn-off"]);
    expect(item.choices.find((c) => c.id === "turn-off")?.cliTwin).toBe(
      `crewhaus delegations revoke ${rule}`,
    );
    const registered = producerOf("delegation-alert");
    expect(registered?.urgency?.({ key: `rolled-back:${cmd}`, item: {} as never })).toBe(
      "immediate",
    );
    expect(registered?.urgency?.({ key: `rollback-pending:${cmd}`, item: {} as never })).toBe(
      "immediate",
    );
    expect(registered?.urgency?.({ key: `ending:${rule}-1`, item: {} as never })).toBe("digest");
    const m = await withMembers(f.hangarRoot, { id: HRN, dir: f.dir });
    const ack = await resolveItem(
      { dir: f.dir, item, actor: member(m.maintainer), via: "home", choice: "acknowledge" },
      f.deps,
    );
    expect(ack.ok).toBe(true);
  });
});
