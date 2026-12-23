/**
 * Two things a harness knows that disagree, as the inbox shows and settles them: the item is
 * named by its evidence, says what it is about to nobody, and is asked about once. What a
 * person chose holds for that evidence, whatever other conflict came and went between.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type AttentionItem, mintId } from "@crewhaus/control-contract";
import { attentionActionsLedger, readPage, writeIndexRecord } from "@crewhaus/control-records";
import { type DecisionActor, createDecisions } from "@crewhaus/control-service";
import {
  DAY,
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
  type PreferRequest,
  type StartAnswer,
  acknowledgeItem,
  dismissItem,
  reopenItem,
  resolveItem,
} from "./act";
import { withAdvisorSnapshots } from "./advisor-snapshot";
import {
  _resetConflictProducersForTest,
  knowledgeConflictItems,
  registerConflictProducers,
} from "./conflict-producers";
import {
  CONFLICT_ENTRIES_MAX,
  type ConflictSnapshot,
  type KnowledgeConflictFact,
  conflictSnapshotRecord,
  conflictSnapshotRel,
  parseConflictSnapshot,
  readConflictSnapshot,
} from "./conflict-snapshot";
import { assembleInbox, foldHarness } from "./fold";
import { _resetProducersForTest, producerOf } from "./producers";

const HRN = "hrn_0123456789abcdef";
const REV = "0123456789abcdef";
const OTHER_REV = "fedcba9876543210";
const fact = (n: number) => `${HRN}/knowledge/facts~bot~-~mem_${String(n).padStart(16, "0")}`;

const conflict = (over: Partial<KnowledgeConflictFact> = {}): KnowledgeConflictFact => ({
  kind: "fact",
  a: { ref: fact(1), at: iso(NOW - 2 * DAY) },
  b: { ref: fact(2), at: iso(NOW - DAY) },
  others: 0,
  rev: REV,
  ...over,
});
const found = (...conflicts: KnowledgeConflictFact[]): ConflictSnapshot => ({
  at: iso(NOW),
  conflicts,
  truncated: false,
});

const cleanups: Array<() => void> = [];
beforeEach(() => {
  // Each test registers what it reads; nothing is left registered for another file.
  _resetProducersForTest();
  _resetConflictProducersForTest();
  registerConflictProducers();
});
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  _resetProducersForTest();
  _resetConflictProducersForTest();
});

async function fixture(prefer?: (request: PreferRequest) => Promise<StartAnswer>) {
  const t = tempRoot();
  cleanups.push(t.cleanup);
  const dir = harnessDir(t.root, "bot");
  const hangarRoot = join(t.root, "hangar");
  mkdirSync(hangarRoot, { recursive: true });
  const clock = { now: NOW };
  const now = () => clock.now;
  const state = { snapshot: found(conflict()) };
  const deps = {
    decisions: createDecisions({
      hangarRoot,
      identity: { username: "sam", hostname: "laptop" },
      now,
    }),
    now,
    members: { hangarRoot, harness: { id: HRN, dir, groups: [] } },
    ...(prefer !== undefined ? { preferSource: prefer } : {}),
  } as ActDeps;
  const items = (opts: { state?: "open" | "all"; content?: boolean } = {}): AttentionItem[] =>
    assembleInbox(
      [
        foldHarness(dir, { ...testFacts(), knowledgeConflicts: () => state.snapshot }, clock.now, {
          harness: HRN,
          content: opts.content ?? false,
        }),
      ],
      clock.now,
      { state: opts.state ?? "open" },
    ).items as AttentionItem[];
  const members: Members = await withMembers(hangarRoot, { id: HRN, dir });
  const as = (principal: string): DecisionActor => ({ kind: "principal", principal });
  const choose = (choice: string, who = members.maintainer, cmd = mintId("cmd")) =>
    resolveItem(
      { dir, item: items()[0] as AttentionItem, actor: as(who), via: "home", choice },
      deps,
      cmd,
    );
  return { dir, hangarRoot, clock, state, deps, items, members, as, choose };
}

const reasonOf = (answer: ActAnswer): string =>
  answer.ok ? "ok" : `${answer.code}/${answer.reason}`;
const lines = (dir: string) =>
  readPage(attentionActionsLedger(dir), { limit: 50 })
    .items.map((each) => ({ ...each.record }))
    .reverse();

describe("the item", () => {
  test("names both sides and the commands that settle it, for a maintainer, in the digest", async () => {
    const f = await fixture();
    const [item, ...more] = f.items();
    expect(more).toEqual([]);
    expect(item).toMatchObject({
      kind: "source-conflict",
      band: "decide",
      title: { template: "source-conflict.knowledge", params: { store: "fact", others: 0 } },
      requiredClass: "maintainer",
      evidenceRev: REV,
      since: iso(NOW - 2 * DAY),
      evidence: [
        { kind: "knowledge", ref: fact(1), label: "first" },
        { kind: "knowledge", ref: fact(2), label: "second" },
      ],
    });
    const att = item?.ref.slice("home/attention/".length);
    expect(item?.choices).toEqual([
      {
        id: "prefer-a",
        needs: "maintainer",
        permission: "h.memory.write",
        cliTwin: `crewhaus inbox decide ${att} prefer-a`,
      },
      {
        id: "prefer-b",
        needs: "maintainer",
        permission: "h.memory.write",
        cliTwin: `crewhaus inbox decide ${att} prefer-b`,
      },
      { id: "keep-both", needs: "maintainer", cliTwin: `crewhaus inbox decide ${att} keep-both` },
      { id: "later", needs: "maintainer", cliTwin: `crewhaus inbox decide ${att} later` },
    ]);
    expect(producerOf("source-conflict")?.urgency?.({} as never)).toBe("digest");
    // With the content or without it, the list says the same: it never says what either says.
    expect(f.items({ content: true })).toEqual([item as AttentionItem]);
    expect(item).not.toHaveProperty("body");
  });

  test("two dated sources name the older and the newer day", () => {
    const source = (n: number) => `${HRN}/source/src_01kab0c9qzv8m4r7t2w5x6y${n}00`;
    const [made] = knowledgeConflictItems(
      found(
        conflict({
          kind: "source",
          a: { ref: source(1), at: iso(NOW - 9 * DAY), line: 3 },
          b: { ref: source(2), at: iso(NOW - DAY), line: 1 },
        }),
      ),
      {
        harness: HRN,
        dir: "/nowhere",
        now: NOW,
        content: false,
        freshness: { asOf: iso(NOW), mode: "projection" },
      },
    );
    expect(made?.item).toMatchObject({
      title: { template: "source-conflict.dated-sources" },
      whyNow: {
        template: "why.newer-source-disagrees",
        params: { older: iso(NOW - 9 * DAY).slice(0, 10), newer: iso(NOW - DAY).slice(0, 10) },
      },
      evidence: [{ kind: "source" }, { kind: "source" }],
    });
  });

  test("two articles are named to a reader of the content only: their refs hold their slugs", async () => {
    const f = await fixture(async () => ({ ok: true }));
    const article = (slug: string) => ({ ref: `${HRN}/knowledge/wiki~bot~-~${slug}`, version: 1 });
    f.state.snapshot = found(conflict({ kind: "wiki", a: article("hours"), b: article("visits") }));
    expect(f.items({ content: true })[0]?.evidence.map((each) => each.ref)).toEqual([
      article("hours").ref,
      article("visits").ref,
    ]);
    const [closed] = f.items();
    expect(JSON.stringify(closed)).not.toMatch(/hours|visits/);
    // Nobody chooses between two things they are not shown.
    expect(reasonOf(await f.choose("prefer-a"))).toBe("conflict/not_decidable");
  });

  test("one that names another harness's item is not listed", async () => {
    const f = await fixture();
    const other = fact(2).replace(HRN, "hrn_fedcba9876543210");
    f.state.snapshot = found(conflict({ b: { ref: other } }));
    expect(f.items()).toEqual([]);
  });
});

describe("choosing", () => {
  test("a side: the head's writer is told which, under the receipt, and the item is settled", async () => {
    const asked: PreferRequest[] = [];
    const effects = [{ kind: "knowledge", status: "done" as const }];
    const f = await fixture(async (request) => {
      asked.push(request);
      return { ok: true, effects };
    });
    const cmd = mintId("cmd");
    const answer = await f.choose("prefer-b", f.members.maintainer, cmd);
    expect(answer).toMatchObject({ ok: true, state: "resolved", effects });
    expect(asked).toEqual([
      {
        dir: f.dir,
        conflict: { rev: REV, a: fact(1), b: fact(2) },
        side: "b",
        by: f.members.maintainer,
        via: "home",
        cmd,
      },
    ]);
    expect(lines(f.dir)).toMatchObject([{ event: "resolved", choice: "prefer-b", cmd }]);
    expect(f.items()).toEqual([]);
  });

  test("a side the writer refuses leaves the item open and nothing recorded", async () => {
    const refusal: ActAnswer = { ok: false, code: "conflict", reason: "stale", message: "Moved." };
    const f = await fixture(async () => refusal);
    const before = treeState(f.dir);
    expect(await f.choose("prefer-a")).toEqual(refusal);
    expect(treeState(f.dir)).toEqual(before);
    expect(f.items()).toHaveLength(1);
  });

  test("a side where this head changes no store is refused with the command that does", async () => {
    const f = await fixture();
    const before = treeState(f.dir);
    const answer = await f.choose("prefer-a");
    expect(reasonOf(answer)).toBe("conflict/not_startable");
    expect(answer).toMatchObject({ verb: f.items()[0]?.choices[0]?.cliTwin as string });
    expect(treeState(f.dir)).toEqual(before);
  });

  test("an operator is refused every choice, and nobody sets it aside without choosing", async () => {
    const f = await fixture(async () => ({ ok: true }));
    const before = treeState(f.dir);
    for (const choice of ["prefer-a", "prefer-b", "keep-both", "later"]) {
      expect([choice, reasonOf(await f.choose(choice, f.members.operator))]).toEqual([
        choice,
        "forbidden/class",
      ]);
    }
    const request = {
      dir: f.dir,
      item: f.items()[0] as AttentionItem,
      actor: f.as(f.members.owner),
      via: "home" as const,
    };
    expect(reasonOf(await acknowledgeItem(request, f.deps))).toBe("conflict/decides");
    expect(reasonOf(await dismissItem({ ...request, reasonCode: "known" }, f.deps))).toBe(
      "conflict/decides",
    );
    expect(treeState(f.dir)).toEqual(before);
  });
});

describe("what was settled is not asked again", () => {
  test("both kept: not asked after another sweep, nor once a third came and went", async () => {
    const f = await fixture();
    expect(reasonOf(await f.choose("keep-both"))).toBe("ok");
    expect(f.items()).toEqual([]);
    // Another sweep over the same evidence.
    f.clock.now += 3_600_000;
    f.state.snapshot = { ...found(conflict()), at: iso(f.clock.now) };
    expect(f.items()).toEqual([]);
    // A third statement under the same subject is other evidence.
    f.state.snapshot = found(conflict({ others: 1, rev: OTHER_REV, b: { ref: fact(3) } }));
    expect(f.items().map((each) => each.evidenceRev)).toEqual([OTHER_REV]);
    // It is forgotten: what is left was settled.
    f.state.snapshot = found(conflict());
    expect(f.items()).toEqual([]);
    expect(f.items({ state: "all" }).map((each) => each.state)).toEqual(["resolved"]);
  });

  test("a person takes up again what they settled", async () => {
    const f = await fixture();
    await f.choose("keep-both");
    const [settled] = f.items({ state: "all" });
    const answer = await reopenItem(
      {
        dir: f.dir,
        item: settled as AttentionItem,
        actor: f.as(f.members.maintainer),
        via: "home",
      },
      f.deps,
    );
    expect(reasonOf(answer)).toBe("ok");
    expect(f.items()).toHaveLength(1);
  });

  test("later: gone for a week, then asked again", async () => {
    const f = await fixture();
    expect(await f.choose("later")).toMatchObject({ ok: true, state: "deferred" });
    expect(lines(f.dir)).toMatchObject([
      { choice: "later", until: iso(NOW + 7 * DAY), reasonCode: "awaiting-information" },
    ]);
    const shown = () => f.items().filter((each) => each.state !== "deferred").length;
    f.clock.now = NOW + 7 * DAY - 1;
    expect(shown()).toBe(0);
    f.clock.now = NOW + 7 * DAY + 1;
    expect(shown()).toBe(1);
  });
});

describe("the snapshot in Home's index", () => {
  test("round-trips, and is what both heads' facts read", async () => {
    const f = await fixture();
    expect(readConflictSnapshot(f.hangarRoot, HRN)).toBeUndefined();
    const kept = found(conflict({ a: { ref: fact(1), version: 2, at: iso(NOW), line: 4 } }));
    const written = writeIndexRecord(
      f.hangarRoot,
      conflictSnapshotRel(HRN),
      conflictSnapshotRecord(kept.at, kept),
    );
    expect(written.ok).toBe(true);
    expect(readConflictSnapshot(f.hangarRoot, HRN)).toEqual(kept);
    const facts = withAdvisorSnapshots(testFacts(), f.hangarRoot, () => HRN);
    expect(facts.knowledgeConflicts?.(f.dir)).toEqual(kept);
    expect(readConflictSnapshot(f.hangarRoot, "not an id")).toBeUndefined();
  });

  test("keeps closed fields only, drops a row that names nothing, and says when it was cut", () => {
    const row = { ...conflict(), about: "office-hours", text: "Opens at eight" };
    const dirty = { ...row, a: { ...row.a, title: "Hours", at: "yesterday", version: 0 } };
    const record = conflictSnapshotRecord(iso(NOW), {
      conflicts: [
        dirty,
        { ...row, rev: "x" },
        { ...row, kind: "guess" as never },
        { ...row, b: { ref: "not a ref" } },
      ],
      truncated: false,
    });
    expect(record.conflicts).toEqual([conflict({ a: { ref: fact(1) } })]);
    expect(parseConflictSnapshot(record)).toEqual({
      at: iso(NOW),
      conflicts: record.conflicts,
      truncated: false,
    });
    for (const body of [
      {},
      { ...record, v: 2 },
      { ...record, at: "now" },
      { ...record, conflicts: {} },
    ]) {
      expect(parseConflictSnapshot(body as never)).toBeUndefined();
    }
    const many = Array.from({ length: CONFLICT_ENTRIES_MAX + 1 }, () => conflict());
    const cut = conflictSnapshotRecord(iso(NOW), { conflicts: many, truncated: false });
    expect([cut.conflicts.length, cut.truncated]).toEqual([CONFLICT_ENTRIES_MAX, true]);
  });
});
