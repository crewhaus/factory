/**
 * The adapters over fixtures written by the real writers: requests that ask the same
 * thing fold into one item; a refusal makes a re-ask recommend refusing again; a question
 * is its own kind; a harness whose sessions folder lies outside it is unreachable and
 * nothing of it is read; `dec_` requests, review entries and Advisor findings become
 * items of their kinds.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { type AttentionItem, isId, mintId, parseRef } from "@crewhaus/control-contract";
import { append, casAppend, decisionsLedger, segmentRel } from "@crewhaus/control-records";
import { enqueueReviewEntries, entriesFromQuarantine } from "@crewhaus/feedback-distill";
import type { AdvisorItem } from "@crewhaus/harness-advice/advisor";
import {
  DAY,
  HOUR,
  MIN,
  NOW,
  decide,
  harnessDir,
  iso,
  park,
  proposal,
  review,
  tempRoot,
  testFacts,
  treeState,
} from "./__test__/fleet";
import { assembleInbox, foldHarness, foldModel, harnessAttention } from "./fold";
import { idOfItem } from "./overlays";
import type { DecisionFact, ItemContext } from "./types";

const HRN = "hrn_0123456789abcdef";
const OTHER = "hrn_fedcba9876543210";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});
function root(): string {
  const t = tempRoot();
  cleanups.push(t.cleanup);
  return t.root;
}

const inboxOf = (dir: string, opts: { content?: boolean; state?: "open" | "all" } = {}) =>
  assembleInbox(
    [
      foldHarness(dir, testFacts(), NOW, {
        harness: HRN,
        content: opts.content ?? false,
        requestShown: () => true,
      }),
    ],
    NOW,
    { state: opts.state ?? "open" },
  );

describe("tool approvals and questions", () => {
  test("two pending requests with one ask, in two sessions, are one item with two waiting runs", async () => {
    const dir = harnessDir(root(), "asks");
    const a = await park(dir, { askDigest: "d1", sessionId: `sess_${"1".repeat(16)}` });
    const b = await park(dir, { askDigest: "d1", sessionId: `sess_${"2".repeat(16)}` });
    const c = await park(dir, { askDigest: "d2" });
    const items = inboxOf(dir).items.filter((i) => i.kind === "permission");
    expect(items).toHaveLength(2);
    const folded = items.find((i) => i.evidence.length === 2);
    expect(folded?.evidence.map((e) => e.ref).sort()).toEqual(
      [`${HRN}/decision/${a}`, `${HRN}/decision/${b}`].sort(),
    );
    expect(folded?.affected.count).toBe(2);
    // Every choice has its command, and one verdict decides every request it folds.
    expect(folded?.choices.map((choice) => choice.cliTwin)).toEqual([
      `crewhaus inbox decide ${idOfItem(folded as AttentionItem)} grant`,
      `crewhaus inbox decide ${idOfItem(folded as AttentionItem)} deny`,
    ]);
    const single = items.find((i) => i.evidence.length === 1) as AttentionItem;
    expect(single.evidence[0]?.ref).toBe(`${HRN}/decision/${c}`);
    expect(single.choices.map((choice) => [choice.id, choice.needs, choice.cliTwin])).toEqual([
      ["grant", "operator", `crewhaus inbox decide ${idOfItem(single)} grant`],
      ["deny", "operator", `crewhaus inbox decide ${idOfItem(single)} deny`],
      ["grant-always", "owner", `crewhaus inbox decide ${idOfItem(single)} grant-always`],
      ["grant-propose", "operator", `crewhaus inbox decide ${idOfItem(single)} grant-propose`],
    ]);
  });

  test("a question offers no verdict: it is answered, never allowed or refused", async () => {
    const dir = harnessDir(root(), "question");
    await park(dir, { kind: "input" });
    const [item] = inboxOf(dir).items;
    expect(item?.kind).toBe("question");
    expect(item?.choices).toEqual([]);
  });

  test("a request without an ask is its own item, and every id it gets parses", async () => {
    const dir = harnessDir(root(), "plain");
    await park(dir);
    await park(dir);
    const items = inboxOf(dir).items;
    expect(items).toHaveLength(2);
    for (const item of items) {
      const parsed = parseRef(item.ref);
      expect("error" in parsed).toBe(false);
      expect(isId("att", (parsed as { id: string }).id)).toBe(true);
      expect(item.title).toEqual({ template: "permission.ask", params: { tool: "Bash" } });
    }
  });

  test("an ask refused within 30 days recommends refusing again, and says so", async () => {
    const dir = harnessDir(root(), "refused");
    const first = await park(dir, { askDigest: "d9", at: NOW - 2 * DAY });
    await decide(dir, first, "deny", NOW - 2 * DAY + MIN);
    await park(dir, { askDigest: "d9", at: NOW - MIN });
    const [item] = inboxOf(dir).items;
    expect(item?.recommendation).toEqual({
      choiceId: "deny",
      reason: { template: "recommend.refused-before", params: {} },
    });
    expect(item?.whyNow.template).toBe("why.asked-again");
    expect(item?.asks?.count).toBe(2);
    expect(typeof item?.asks?.refusedAt).toBe("string");
  });

  test("an owner-class ask never carries a recommendation", async () => {
    const dir = harnessDir(root(), "owner");
    const first = await park(dir, { askDigest: "d8", at: NOW - DAY, requiredClass: "owner" });
    await decide(dir, first, "deny", NOW - DAY + MIN);
    await park(dir, { askDigest: "d8", at: NOW - MIN, requiredClass: "owner" });
    const [item] = inboxOf(dir).items;
    expect(item?.requiredClass).toBe("owner");
    expect(item?.recommendation).toBeUndefined();
  });

  test("a question is a question; its words reach only a content reader", async () => {
    const dir = harnessDir(root(), "question");
    await park(dir, {
      kind: "input",
      input: { question: "which branch?" },
      tool: "RequestGuidance",
    });
    const withheld = inboxOf(dir).items[0];
    expect(withheld?.kind).toBe("question");
    expect(withheld?.body).toBeUndefined();
    expect(withheld?.bodyWithheld).toBe(true);
    const shown = inboxOf(dir, { content: true }).items[0];
    expect(shown?.body).toEqual({ input: { question: "which branch?" } });
    expect(shown?.bodyWithheld).toBeUndefined();
  });

  test("a request withheld from its reader is listed without its body, says why, and is allowed once or refused", async () => {
    const dir = harnessDir(root(), "people");
    const marked = await park(dir, { sensitivity: "people" });
    const plain = await park(dir, {});
    const [one, two] = [await park(dir, { askDigest: "d1" }), await park(dir, { askDigest: "d1" })];
    const read = (content: boolean, requestShown?: ItemContext["requestShown"]) => {
      const { items } = harnessAttention(
        foldModel(dir, testFacts()).model,
        {
          harness: HRN,
          dir,
          now: NOW,
          content,
          freshness: { asOf: iso(NOW), mode: "direct-fold" },
          ...(requestShown !== undefined ? { requestShown } : {}),
        },
        { facts: testFacts() },
      );
      return (id: string) => {
        const { item } = items.find(({ item }) =>
          item.evidence.some((e) => e.ref.endsWith(id)),
        ) as { item: AttentionItem };
        const ids = item.choices.map((choice) => choice.id).join();
        return ["body" in item, item.bodyWithheld, item.hidden, item.sensitivity, ids];
      };
    };
    const [all, once] = ["grant,deny,grant-always,grant-propose", "grant,deny"];
    // With no check given, each counts as private; only a marked one has the planner's mark.
    for (const content of [true, false]) {
      const unasked = read(content);
      expect(unasked(marked)).toEqual([false, true, ["people"], "people", once]);
      expect(unasked(plain)).toEqual([false, true, ["people"], undefined, once]);
    }
    // One request withheld withholds the whole folded body.
    const asked: unknown[] = [];
    const checked = read(true, (request) => {
      asked.push(request.id);
      return request.id !== two && request.id !== plain;
    });
    expect(new Set(asked)).toEqual(new Set([marked, plain, one, two]));
    expect(checked(one)).toEqual([false, true, ["people"], undefined, once]);
    expect(checked(plain)).toEqual([false, true, ["people"], undefined, once]);
    // Released, its body is served, and it is still allowed once only.
    expect(checked(marked)).toEqual([true, undefined, undefined, "people", once]);
    // Without the content the same is asked: a private one is never allowed from now on.
    const closed = read(false, (request) => request.id === plain);
    expect(closed(marked)).toEqual([false, true, ["people"], "people", once]);
    expect(closed(one)).toEqual([false, true, ["people"], undefined, once]);
    expect(closed(plain)).toEqual([false, true, undefined, undefined, all]);
  });

  test("a decided request leaves the open list and is listed, resolved, with state=all", async () => {
    const dir = harnessDir(root(), "decided");
    const id = await park(dir, { at: NOW - HOUR });
    await decide(dir, id, "grant", NOW - 30 * MIN);
    expect(inboxOf(dir).items).toEqual([]);
    const [item] = inboxOf(dir, { state: "all" }).items;
    expect(item?.state).toBe("resolved");
    expect(item?.resolution).toMatchObject({ how: "decided", via: "cli" });
    expect(item?.choices).toEqual([]);
  });

  test("a session root outside the harness is unreachable, and nothing of it is read", async () => {
    const r = root();
    const dir = harnessDir(r, "moved");
    const outside = join(r, "elsewhere");
    mkdirSync(outside, { recursive: true });
    const other = harnessDir(r, "other");
    await park(other);
    // The harness's sessions folder is a link out of it, holding a request.
    rmSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
    symlinkSync(join(other, ".crewhaus", "sessions"), join(dir, ".crewhaus", "sessions"));
    const before = treeState(r);
    const h = foldHarness(dir, testFacts(), NOW, { harness: HRN, content: true });
    expect(h.unreachable).toBe(true);
    expect(h.items.filter((d) => d.item.kind === "permission")).toEqual([]);
    const inbox = assembleInbox([h, foldHarness(other, testFacts(), NOW, { harness: OTHER })], NOW);
    expect(inbox.unreachable).toEqual([HRN]);
    expect(inbox.items.map((i) => i.harness)).toEqual([OTHER]);
    expect(treeState(r)).toEqual(before);
  });

  test("a deadline is only a real one: the agreement's, else the request's time to live", async () => {
    const dir = harnessDir(root(), "deadline");
    await park(dir, { at: NOW - HOUR });
    const [item] = inboxOf(dir).items;
    expect(item?.deadline).toEqual({ at: iso(NOW - HOUR + 30 * DAY), source: "ttl" });
  });
});

describe("decisions, review entries and Advisor findings", () => {
  test("a standing-rule request is the owner's to decide, with the command that does it", () => {
    const dir = harnessDir(root(), "requests");
    const id = proposal(dir);
    const [item] = inboxOf(dir).items;
    expect(item?.kind).toBe("standing-rule-proposal");
    expect(item?.requiredClass).toBe("owner");
    expect(item?.source).toEqual({ kind: "decision", id });
    expect(item?.choices.map((c) => c.cliTwin)).toEqual([
      `crewhaus inbox decide ${idOfItem(item as AttentionItem)} grant`,
      `crewhaus inbox decide ${idOfItem(item as AttentionItem)} deny`,
    ]);
  });

  test("settings someone asked the owner for are opened to be granted, and refused here", () => {
    const dir = harnessDir(root(), "agreement");
    const digest = `sha256:${"a".repeat(64)}`;
    const row = {
      id: mintId("dec", { now: NOW - HOUR }),
      kind: "agreement-approval",
      createdAt: iso(NOW - HOUR),
      expiresAt: iso(NOW + DAY),
      requiredClass: "owner",
      subject: { crs: mintId("crs"), specRev: digest, rows: ["publish"], rowsDigest: digest },
      bindingDigest: digest,
      proposedBy: mintId("prn"),
      state: "pending",
    };
    append(decisionsLedger(dir), row);
    const [item] = inboxOf(dir).items as [AttentionItem];
    expect(item.choices).toEqual([
      {
        id: "review",
        needs: "owner",
        cliTwin: null,
        nullReason: `Run \`crewhaus approvals show ${row.id}\` in the harness's folder.`,
      },
      { id: "deny", needs: "owner", cliTwin: `crewhaus inbox decide ${idOfItem(item)} deny` },
    ]);
    // A grant whose settings are not written yet stays here until they are.
    const granted = { ...row, state: "granted", decision: "grant", decidedAt: iso(NOW) };
    append(decisionsLedger(dir), granted);
    const [waiting] = inboxOf(dir).items as [AttentionItem];
    expect([waiting.state, waiting.choices.map((c) => c.id)]).toEqual(["open", ["review"]]);
    append(decisionsLedger(dir), { ...granted, state: "consumed", consumedAt: iso(NOW) });
    expect(inboxOf(dir).items).toEqual([]);
  });

  // Root writes a file whatever its mode says.
  test.skipIf(process.getuid?.() === 0)(
    "a decision that is made is not waited on, also while its line is missing",
    async () => {
      const dir = harnessDir(root(), "claimed");
      const ledger = decisionsLedger(dir);
      const id = mintId("dec", { now: NOW - HOUR });
      const row = {
        kind: "merge",
        actionClass: "ship",
        createdAt: iso(NOW - HOUR),
        expiresAt: iso(NOW + DAY),
        requiredClass: "maintainer",
        subject: { ref: `${HRN}/work/${mintId("wi")}`, revision: `sha256:${"a".repeat(64)}` },
        proposedBy: "sys:executor",
        state: "pending",
      };
      await casAppend(ledger, id, null, row);
      const saved = foldModel(dir, testFacts()).model;
      expect(inboxOf(dir).items).toHaveLength(1);
      const file = join(dir, segmentRel(ledger.records, 1));
      chmodSync(file, 0o400);
      const denied = { ...row, state: "denied", decision: "deny", decidedAt: iso(NOW) };
      const cas = await casAppend(ledger, id, "pending", denied);
      chmodSync(file, 0o600);
      expect(cas).toMatchObject({ ok: false, claimed: true });
      expect(inboxOf(dir).items).toEqual([]);
      expect(inboxOf(dir, { state: "all" }).items.map((item) => item.state)).toEqual(["resolved"]);
      // A model saved before the decision was made, and one saved without its generation.
      const { gen: _gen, ...old } = saved.decisions[id] as DecisionFact;
      for (const fact of [saved.decisions[id] as DecisionFact, old]) {
        const model = { ...saved, decisions: { [id]: fact } };
        const freshness = { asOf: iso(NOW), mode: "projection" } as const;
        const ctx = { harness: HRN, dir, now: NOW, content: false, freshness };
        const read = harnessAttention(model, ctx, { facts: testFacts() });
        expect(assembleInbox([read], NOW).items).toEqual([]);
      }
    },
  );

  test("a protected environment's quorum is a maintainer's, and waits for its move once approved", () => {
    const dir = harnessDir(root(), "quorum");
    const subject = {
      spec: "support-bot",
      environment: "prod",
      version: "v2",
      specHash: `sha256:${"ab".repeat(32)}`,
    };
    const row = (over: Record<string, unknown>) => ({
      id: mintId("dec", { now: NOW - HOUR }),
      kind: "deploy-quorum",
      createdAt: iso(NOW - HOUR),
      expiresAt: iso(NOW + DAY),
      requiredClass: "maintainer",
      subject,
      state: "pending",
      ...over,
    });
    const pending = row({});
    const approved = row({ subject: { ...subject, version: "v3" } });
    const used = row({ subject: { ...subject, version: "v4" } });
    const build = row({ subject: { ...subject, version: mintId("dep") } });
    for (const r of [pending, approved, used, build]) append(decisionsLedger(dir), r);
    const granted = (r: Record<string, unknown>) => ({ ...r, state: "granted", decision: "grant" });
    for (const r of [approved, used, build]) append(decisionsLedger(dir), granted(r));
    append(decisionsLedger(dir), { ...granted(used), state: "consumed", consumedAt: iso(NOW) });
    const items = inboxOf(dir).items;
    expect(items.map((i) => i.kind)).toEqual([
      "deploy-approval",
      "deploy-approval",
      "deploy-approval",
    ]);
    const of = (version: string) => items.find((i) => i.title.params["version"] === version);
    expect(of("v2")?.title.template).toBe("deploy-approval.pending");
    expect(of("v2")?.requiredClass).toBe("maintainer");
    expect(of("v2")?.choices.map((c) => c.id)).toEqual(["approve", "deny"]);
    expect(of("v3")?.title.template).toBe("deploy-approval.ready");
    expect(of("v3")?.choices).toEqual([
      {
        id: "promote",
        needs: "maintainer",
        permission: "h.deploy",
        cliTwin: "crewhaus spec pin support-bot prod v3",
      },
    ]);
    expect(of(build.subject.version)?.choices[0]?.cliTwin).toBe(
      `crewhaus deploy activate ${build.subject.version} --environment prod`,
    );
    // Once the move used it, it is settled.
    expect(of("v4")).toBeUndefined();
    expect(inboxOf(dir, { state: "all" }).items).toHaveLength(4);
    // An approval that ran out waits for nothing.
    const late = assembleInbox(
      [foldHarness(dir, testFacts(), NOW + 2 * DAY, { harness: HRN })],
      NOW + 2 * DAY,
    );
    expect(late.items).toEqual([]);
  });

  test("a delegation request opens its consequences, through the preview command, and may be refused", () => {
    const dir = harnessDir(root(), "delegate");
    proposal(dir, { delegate: "merge" });
    const [item] = inboxOf(dir).items;
    expect(item?.title).toEqual({
      template: "delegation-proposal.pending",
      params: { delegationAction: "merge" },
    });
    expect(item?.choices.map((c) => [c.id, c.cliTwin])).toEqual([
      ["review", `crewhaus delegations preview merge --harness ${HRN}`],
      ["deny", `crewhaus inbox decide ${idOfItem(item as AttentionItem)} deny`],
    ]);
  });

  test("an open review entry is a review item; its excerpt reaches only a content reader", () => {
    const dir = harnessDir(root(), "review");
    const id = review(dir);
    const [item] = inboxOf(dir).items;
    expect(item?.kind).toBe("review");
    expect(item?.source).toEqual({ kind: "review", id });
    expect(item?.body).toBeUndefined();
    expect(inboxOf(dir, { content: true }).items[0]?.body).toEqual({
      excerpt: "the sample asked about refunds",
    });
  });

  test("an entry that quotes a conversation kept from the reader has no excerpt, and says so", () => {
    const dir = harnessDir(root(), "review-kept");
    const [kept, shown] = [`sess_${"1".repeat(16)}`, `sess_${"2".repeat(16)}`] as const;
    const mined = (id: string, sessionId?: string) => ({
      id,
      input: `mined ${id}`,
      ...(sessionId !== undefined ? { metadata: { sessionId } } : {}),
    });
    enqueueReviewEntries(
      dir,
      entriesFromQuarantine([mined("s3", kept), mined("s4", shown), mined("s5")], {
        dataset: "cases",
        ts: iso(NOW - MIN),
      }),
    );
    enqueueReviewEntries(
      dir,
      [kept, shown, "not a session"].map((sessionId, i) => ({
        schemaVersion: 1,
        id: `rev_rater_disagreement_${i}`,
        kind: "rater_disagreement",
        sourceRef: { sessionId, turn: 1 },
        ts: iso(NOW - MIN),
        status: "open",
        context: `quoted ${i}`,
      })),
    );
    const asked: (string | undefined)[] = [];
    const read = (content: boolean) => {
      const { model } = foldModel(dir, testFacts());
      const ctx = {
        harness: HRN,
        dir,
        now: NOW,
        content,
        freshness: { asOf: iso(NOW), mode: "direct-fold" as const },
        sessionShown: (session: string | undefined) => {
          asked.push(session);
          return session === shown;
        },
      };
      const { items } = assembleInbox([harnessAttention(model, ctx, { facts: testFacts() })], NOW);
      return Object.fromEntries(
        items.map((item) => [item.source.id.slice(-1), [item.body, item.bodyWithheld]]),
      );
    };
    expect(read(true)).toEqual({
      0: [undefined, true],
      1: [{ excerpt: "quoted 1" }, undefined],
      2: [{ excerpt: "quoted 2" }, undefined],
      3: [undefined, true],
      4: [{ excerpt: "mined s4" }, undefined],
      // A mined case quotes a conversation whether or not it says which.
      5: [undefined, true],
    });
    expect(asked).toEqual([kept, shown, undefined, kept, shown]);
    const withheld = [undefined, true];
    expect(Object.values(read(false))).toEqual(Array.from({ length: 6 }, () => withheld));
    expect(asked).toHaveLength(5);
  });

  test("Advisor findings map by their id's family; pending approvals are left out", () => {
    const dir = harnessDir(root(), "advised");
    const finding = (id: string, severity: AdvisorItem["severity"] = "warn"): AdvisorItem => ({
      id,
      severity,
      title: "t",
      detail: "d",
      explain: "e",
      guidance: "g",
      screen: "overview",
      source: "s",
      action: null,
      status: "open",
    });
    const snapshot = {
      at: iso(NOW - MIN),
      items: [
        finding("eval-below-baseline"),
        finding("budget-near-9-total"),
        finding("incident-2026-11-01-guard"),
        finding("spec-unreadable", "critical"),
        finding("evals-none", "suggestion"),
        finding("approvals-pending-appr_0123456789abcdef"),
      ],
    };
    const facts = testFacts({}, new Map([[dir, snapshot]]));
    const inbox = assembleInbox([foldHarness(dir, facts, NOW, { harness: HRN })], NOW);
    expect(inbox.advisorUnchecked).toEqual([]);
    expect(inbox.items.map((i) => [i.kind, i.title.template]).sort()).toEqual(
      [
        ["budget", "advisor.budget-near"],
        ["quality-regression", "advisor.quality-regressed"],
        ["security", "advisor.incident-open"],
        ["setup", "advisor.evals-none"],
        ["spec", "advisor.spec-unreadable"],
      ].sort(),
    );
    const budget = inbox.items.find((i) => i.kind === "budget");
    expect(budget?.title.params).toEqual({ percent: 90, period: "total" });
  });

  test("an Advisor finding's choice names its job or its screen, from closed lists only", () => {
    const dir = harnessDir(root(), "advised-choices");
    const base = {
      severity: "warn" as const,
      title: "t",
      detail: "d",
      explain: "e",
      guidance: "g",
      source: "s",
      status: "open" as const,
    };
    const job = (jobKind: string) => ({ kind: "job", label: "x", cliTwin: null, jobKind });
    const link = { kind: "link", label: "x", cliTwin: null, jobKind: null };
    const snapshot = {
      at: iso(NOW - MIN),
      items: [
        { ...base, id: "eval-below-baseline", screen: "evals", action: job("optimize") },
        { ...base, id: "spec-issue-1", screen: "spec", action: job("rm -rf") },
        { ...base, id: "incident-1", screen: "security", action: link },
        { ...base, id: "budget-absent", screen: "nowhere", action: link },
      ] as unknown as AdvisorItem[],
    };
    const facts = testFacts({}, new Map([[dir, snapshot]]));
    const items = assembleInbox([foldHarness(dir, facts, NOW, { harness: HRN })], NOW).items;
    const choiceOf = (kind: string) => items.find((i) => i.kind === kind)?.choices[0];
    expect(choiceOf("quality-regression")).toMatchObject({ id: "act", job: "optimize" });
    expect(choiceOf("quality-regression")?.place).toBeUndefined();
    expect(choiceOf("spec")?.id).toBe("act");
    expect(choiceOf("spec")?.job).toBeUndefined();
    expect(choiceOf("security")).toMatchObject({ id: "open", place: "security" });
    expect(choiceOf("budget")?.id).toBe("open");
    expect(choiceOf("budget")?.place).toBeUndefined();
    expect(JSON.stringify(items)).not.toContain("rm -rf");
    expect(JSON.stringify(items.map((i) => i.choices))).not.toContain("nowhere");
  });

  test("without a snapshot, the harness is named as not checked yet", () => {
    const dir = harnessDir(root(), "unchecked");
    expect(inboxOf(dir).advisorUnchecked).toEqual([HRN]);
  });
});
