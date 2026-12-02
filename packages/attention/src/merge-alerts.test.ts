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
import { type AttentionItem, mintId } from "@crewhaus/control-contract";
import {
  append,
  appendDelegationLog,
  attentionActionsLedger,
  decisionsLedger,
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

  test("why a rule did not merge it: the first gate that did not pass, in closed words", async () => {
    const f = fixture("merge-why");
    const row = await merge(f, "maintainer");
    await appendDelegationLog(f.dir, {
      v: 1,
      at: iso(NOW),
      event: "refused",
      rule: mintId("rule"),
      revision: 1,
      decision: row.id,
      subject: row.subject,
      reason: "gates-refused",
      gates: [
        {
          gate: "scope",
          outcome: "pass",
          boundTo: row.subject.revision,
          evidence: [],
          at: iso(NOW),
          freshUntil: iso(NOW + HOUR),
        },
        {
          gate: "held_out",
          outcome: "fail",
          boundTo: row.subject.revision,
          evidence: [],
          at: iso(NOW),
          freshUntil: iso(NOW + HOUR),
          reason: "checks_failed",
        },
      ],
    });
    const item = one(f.items(), "merge-ready");
    expect(item.whyNow).toEqual({
      template: "why.merge-not-applied",
      params: { gate: "held_out", reason: "checks_failed" },
    });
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

describe("delegation alerts", () => {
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
    expect(registered?.urgency?.({ key: `ending:${rule}-1`, item: {} as never })).toBe("digest");
    const m = await withMembers(f.hangarRoot, { id: HRN, dir: f.dir });
    const ack = await resolveItem(
      { dir: f.dir, item, actor: member(m.maintainer), via: "home", choice: "acknowledge" },
      f.deps,
    );
    expect(ack.ok).toBe(true);
  });
});
