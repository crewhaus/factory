import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import { EXAMPLES } from "../__test__/knowledge.examples.js";
import { COMMAND_KINDS, OPERATIONS, isPathParam, parseTwin, renderTwin } from "../index.js";
import { SCHEMAS } from "../schemas/index.js";
import { KNOWLEDGE_MODULE, KNOWLEDGE_USED, TRASH_STAMP_RE } from "./knowledge.js";
import type { OperationRow } from "./types.js";

const rows: readonly OperationRow[] = KNOWLEDGE_MODULE.operations;
const row = (id: string) => OPERATIONS.find((op) => op.id === id) as OperationRow;
const accepts = (id: string, body: unknown) =>
  (SCHEMAS[row(id).request] as z.ZodTypeAny).safeParse(body).success;
const FACT = "facts~support~-~mem_0123456789abcdef";

describe("the knowledge rows", () => {
  test("what each one needs", () => {
    expect(rows.map((op) => `${op.id} ${op.permission} ${op.receipt}`)).toEqual([
      "knowledge.summary h.read none",
      "knowledge.items.list h.read none",
      "knowledge.items.get h.read.content none",
      "knowledge.items.history h.read.content none",
      "knowledge.items.why h.read.content none",
      "knowledge.items.usage h.read none",
      "knowledge.thredz.status h.read none",
      "search.query home.read none",
      "knowledge.facts.correct h.memory.write harness",
      "knowledge.facts.forget h.memory.write harness",
      "knowledge.facts.mark h.memory.write harness",
      "knowledge.wiki.revise h.memory.write harness",
      "knowledge.wiki.archive h.memory.write harness",
      "knowledge.wiki.rollback h.memory.write harness",
      "knowledge.wiki.signals h.memory.write harness",
      "knowledge.thredz.trash h.memory.write harness",
      "knowledge.thredz.untrash h.memory.write harness",
      "knowledge.thredz.save h.memory.write harness",
      "knowledge.thredz.index home.settings.manage workspace",
      "knowledge.records.revise h.memory.write harness",
      "knowledge.working.plan h.memory.write none",
      "knowledge.working.clear h.memory.write harness",
      "knowledge.working.restore h.memory.write harness",
      "knowledge.lessons.retire h.feedback.write harness",
      "knowledge.evidence.keep h.memory.write harness",
      "knowledge.erase.plan h.retention.manage none",
      "knowledge.erase h.retention.manage harness",
      "knowledge.reindex h.job.run workspace",
    ]);
  });

  test("a query is sent in a body, never in an address", () => {
    const op = row("search.query");
    expect([op.method, op.path]).toEqual(["POST", "/api/v1/search"]);
    expect(op.noReceiptReason).toContain("addresses");
    expect(op.qualifiers).toEqual(["filtered", "content-fields"]);
  });

  test("a write that can reach Thredz asks a service for an idempotency key", () => {
    const external = KNOWLEDGE_MODULE.commandKinds.filter((kind) => kind.effect === "external");
    expect(external.map((kind) => kind.id)).toEqual([
      "knowledge.wiki.revise",
      "knowledge.wiki.archive",
      "knowledge.wiki.rollback",
      "knowledge.wiki.signals",
      "knowledge.thredz.trash",
      "knowledge.thredz.untrash",
      "knowledge.thredz.save",
      "knowledge.records.revise",
    ]);
    for (const kind of external) {
      expect(`${kind.id} ${row(kind.id).idempotency}`).toBe(`${kind.id} required-for-services`);
    }
  });

  test("a change that could be made twice is never marked safe to repeat", () => {
    const once = KNOWLEDGE_MODULE.commandKinds.filter((kind) => !kind.idempotent);
    expect(once.map((kind) => kind.id).sort()).toEqual([
      "knowledge.erase",
      "knowledge.facts.correct",
      "knowledge.records.revise",
      "knowledge.thredz.save",
      "knowledge.thredz.trash",
      "knowledge.thredz.untrash",
      "knowledge.wiki.revise",
      "knowledge.wiki.rollback",
      "knowledge.wiki.signals",
      "knowledge.working.clear",
      "knowledge.working.restore",
    ]);
  });

  test("text a person writes reaches a model at memory or mcp, and nothing else does", () => {
    const bound = rows.flatMap((op) =>
      Object.entries(op.modelBound ?? {}).map(
        ([field, decl]) => `${op.id}.${field} ${"origin" in decl ? decl.origin : "none"}`,
      ),
    );
    expect(bound).toEqual([
      "search.query.q none",
      "knowledge.facts.correct.text memory",
      "knowledge.facts.correct.tags memory",
      "knowledge.facts.correct.reason none",
      "knowledge.facts.forget.reason none",
      "knowledge.wiki.revise.title memory",
      "knowledge.wiki.revise.body memory",
      "knowledge.wiki.revise.tags memory",
      "knowledge.records.revise.fields mcp",
      "knowledge.lessons.retire.reason none",
      "knowledge.erase.confirmName none",
    ]);
  });

  test("each has a command that does the same thing, or says which one to use", () => {
    for (const op of rows) {
      if (op.cliTwin === null) expect(`${op.id} ${op.noTwinReason}`).toContain("`crewhaus ");
    }
    const params = {
      item: FACT,
      fact: "mem_0123456789abcdef",
      lesson: "l0123456789abcdef",
      stamp: "2026-11-07T10-20-30",
    };
    for (const op of rows) {
      if (op.cliTwin === null) continue;
      const rendered = renderTwin(op.cliTwin, params);
      if (!("argv" in rendered)) throw new Error(`${op.id}: ${JSON.stringify(rendered)}`);
      expect(parseTwin(op.cliTwin, rendered.argv)).not.toBeNull();
      expect(COMMAND_KINDS[op.id as keyof typeof COMMAND_KINDS]?.cliTwin ?? op.cliTwin).toEqual(
        op.cliTwin as never,
      );
    }
  });
});

describe("what a request may hold", () => {
  test("{item} is one segment, an item id", () => {
    expect(isPathParam("item", [FACT])).toBe(true);
    expect(isPathParam("item", [`${FACT}@2`])).toBe(true);
    for (const bad of [["mem_0123456789abcdef"], ["..", FACT], [FACT, "x"], [""], ["facts~a"]]) {
      expect(isPathParam("item", bad)).toBe(false);
    }
  });

  test("a write names what it read, and never more than its own fields", () => {
    expect(accepts("knowledge.wiki.revise", { body: "x", expectVersion: 1 })).toBe(true);
    expect(accepts("knowledge.wiki.revise", { body: "x" })).toBe(false);
    expect(accepts("knowledge.wiki.revise", { body: "x", expectVersion: 1, slug: "y" })).toBe(
      false,
    );
    expect(accepts("knowledge.wiki.signals", { expectVersion: 1 })).toBe(false);
    expect(accepts("knowledge.facts.correct", { text: "x" })).toBe(false);
    expect(accepts("knowledge.facts.mark", { category: "person" })).toBe(true);
    expect(accepts("knowledge.facts.mark", { category: null })).toBe(true);
    expect(accepts("knowledge.facts.mark", { category: "other" })).toBe(false);
    expect(accepts("knowledge.records.revise", { fields: {}, expectUpdatedAt: "2026-11-07" })).toBe(
      false,
    );
    expect(accepts("knowledge.working.clear", { scope: "all" })).toBe(false);
    expect(accepts("knowledge.erase", { items: [FACT], digest: "ab".repeat(32) })).toBe(false);
  });

  test("a search has bounds", () => {
    expect(accepts("search.query", { q: "x" })).toBe(true);
    for (const bad of [
      { q: "" },
      { q: "x".repeat(513) },
      { q: "x", limit: 101 },
      { q: "x", kinds: ["secrets"] },
      { q: "x", kinds: [] },
      { q: "x", harness: "../a" },
    ]) {
      expect(accepts("search.query", bad)).toBe(false);
    }
  });

  test("a list by its use takes these words and no other", () => {
    expect([...KNOWLEDGE_USED]).toEqual(["most", "idle", "older"]);
    for (const used of KNOWLEDGE_USED) {
      expect([used, accepts("knowledge.items.list", { used })]).toEqual([used, true]);
    }
    for (const bad of ["", "least", "Most", "most,idle", 1]) {
      expect([bad, accepts("knowledge.items.list", { used: bad })]).toEqual([bad, false]);
    }
  });

  test("a trash stamp is the name its snapshot has", () => {
    for (const ok of ["2026-07-13T19-04-12", "2026-07-13T19-04-12-2"]) {
      expect(TRASH_STAMP_RE.test(ok)).toBe(true);
    }
    for (const bad of ["..", "2026-07-13", "2026-07-13T19-04-12/../x", ""]) {
      expect(TRASH_STAMP_RE.test(bad)).toBe(false);
    }
  });
});

describe("what an answer about use holds", () => {
  const usage = EXAMPLES.knowledgeItemUsage;
  const answers = (body: unknown) =>
    (SCHEMAS["knowledgeItemUsage"] as z.ZodTypeAny).safeParse(body).success;

  test("each use, the runs at an earlier version and the decisions, or none of them", () => {
    expect(answers(usage)).toBe(true);
    const { uses, older, decisions, truncated, ...plain } = usage;
    expect([uses.length, older.length, decisions.length, truncated]).toEqual([1, 1, 1, true]);
    expect(answers(plain)).toBe(true);
    for (const bad of [
      { uses: [{ ...uses[0], via: "hearsay" }] },
      { uses: [{ ...uses[0], status: "fine" }] },
      { uses: [{ ...uses[0], run: undefined }] },
      { older: [4] },
      { decisions: [{ decision: "appr_1" }] },
      { truncated: "yes" },
    ]) {
      expect([JSON.stringify(bad), answers({ ...usage, ...bad })]).toEqual([
        JSON.stringify(bad),
        false,
      ]);
    }
  });

  test("an item says how many runs saw an earlier version, as a count", () => {
    const item = (older: unknown) =>
      (SCHEMAS["knowledgeItem"] as z.ZodTypeAny).safeParse({
        ...EXAMPLES.knowledgeItem,
        usage: { runs: 2, recorded: true, older },
      }).success;
    expect([item(1), item(undefined), item(-1), item("1")]).toEqual([true, true, false, false]);
  });
});
