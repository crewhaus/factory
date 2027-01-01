/**
 * Tests for the Remember + Recall tools. The underlying memory-store
 * is tested in @crewhaus/memory-store; here we focus on the tool
 * surface (schemas, execute outputs, flags).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryStore } from "@crewhaus/memory-store";
import { type ToolExecuteContext, reportsKnowledge } from "@crewhaus/tool-catalog";
import { createMemoryTools } from "./index";

let tmp: string;

/** The run context the runtime hands a call; only its session matters here. */
function createRunContext(o: { sessionId: string }): NonNullable<ToolExecuteContext["runContext"]> {
  return { sessionId: o.sessionId } as unknown as NonNullable<ToolExecuteContext["runContext"]>;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tool-memory-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("createMemoryTools — Remember", () => {
  test("returns a destructive tool named 'Remember'", () => {
    const { remember } = createMemoryTools({ specName: "s", rootDir: tmp });
    expect(remember.name).toBe("Remember");
    expect(remember.destructive).toBe(true);
    expect(remember.readOnly).toBe(false);
  });

  test("execute persists the memory and returns confirmation", async () => {
    const { remember, store } = createMemoryTools({ specName: "s", rootDir: tmp });
    const result = await remember.execute({
      text: "the user's birthday is March 15",
    });
    expect(result).toContain("remembered (mem_");
    expect(result).toContain("the user's birthday is March 15");
    expect(await store.size()).toBe(1);
  });

  test("execute renders tags as a suffix in the confirmation", async () => {
    const { remember } = createMemoryTools({ specName: "s", rootDir: tmp });
    const result = await remember.execute({
      text: "anniversary on June 1",
      tags: ["personal", "important"],
    });
    expect(result).toContain("[personal, important]");
  });

  test("records the session of the run that called it", async () => {
    const { remember, store } = createMemoryTools({ specName: "s", rootDir: tmp });
    const runContext = createRunContext({ sessionId: "sess_00000000000000ab" });
    await remember.execute({ text: "deploys go out on Fridays" }, { runContext });
    const [item] = await store.list();
    expect(item?.entry.provenance?.sessionId).toBe("sess_00000000000000ab");
    // Marked as the agent's own, apart from a fact auto-capture read out of the session.
    expect(item?.entry.provenance?.author).toEqual({ kind: "agent", via: "remember" });
  });

  test("reads the session through the runtime bridge when that is where the run context is", async () => {
    const { remember, store } = createMemoryTools({ specName: "s", rootDir: tmp });
    const runContext = createRunContext({ sessionId: "sess_00000000000000cd" });
    await remember.execute({ text: "the report is due Monday" }, { bridge: { runContext } });
    const [item] = await store.list();
    expect(item?.entry.provenance?.sessionId).toBe("sess_00000000000000cd");
  });

  test("never takes a session from the model's input", async () => {
    const { remember, store } = createMemoryTools({ specName: "s", rootDir: tmp });
    await remember.execute({
      text: "the user likes tea",
      sessionId: "sess_00000000000000ef",
      provenance: { sessionId: "sess_00000000000000ef" },
    } as unknown as { text: string });
    const [item] = await store.list();
    expect(item?.entry.provenance).toEqual({ author: { kind: "agent", via: "remember" } });
    expect(item?.entry.provenance?.sessionId).toBeUndefined();
  });

  test("a run session that is not a sess_ id is not written", async () => {
    const { remember, store } = createMemoryTools({ specName: "s", rootDir: tmp });
    const runContext = createRunContext({ sessionId: "sess_NOT-HEX-0000000" });
    await remember.execute({ text: "the user likes coffee" }, { runContext });
    const [item] = await store.list();
    expect(item?.entry.provenance).toEqual({ author: { kind: "agent", via: "remember" } });
    expect(item?.entry.provenance?.sessionId).toBeUndefined();
  });

  test("schema validates text presence (zod rejects empty)", () => {
    const { remember } = createMemoryTools({ specName: "s", rootDir: tmp });
    expect(() => remember.inputSchema.parse({ text: "" })).toThrow();
  });
});

describe("createMemoryTools — Recall", () => {
  test("returns a read-only tool named 'Recall'", () => {
    const { recall } = createMemoryTools({ specName: "s", rootDir: tmp });
    expect(recall.name).toBe("Recall");
    expect(recall.readOnly).toBe(true);
    expect(recall.destructive).toBe(false);
  });

  test("recall returns 'no memories' message when empty", async () => {
    const { recall } = createMemoryTools({ specName: "s", rootDir: tmp });
    const out = await recall.execute({ query: "anything" });
    expect(out).toContain("no memories matched");
    expect(out).toContain("store size: 0");
  });

  test("recall lists matches ordered by score", async () => {
    const { remember, recall } = createMemoryTools({ specName: "s", rootDir: tmp });
    await remember.execute({ text: "the user prefers TypeScript" });
    await remember.execute({ text: "we discussed Python yesterday" });
    await remember.execute({ text: "TypeScript is the user's daily driver" });
    const out = await recall.execute({ query: "TypeScript" });
    expect(out).toContain("memory match(es)");
    expect(out).toContain("TypeScript");
    expect(out).not.toContain("Python");
  });

  test("k parameter caps the listed matches", async () => {
    const { remember, recall } = createMemoryTools({ specName: "s", rootDir: tmp });
    for (let i = 0; i < 5; i++) {
      await remember.execute({ text: `note ${i} about coffee` });
    }
    const out = await recall.execute({ query: "coffee", k: 2 });
    expect((out.match(/•/g) ?? []).length).toBe(2);
  });

  test("each result names its id, and the call reports one ref per result", async () => {
    const { remember, recall } = createMemoryTools({ specName: "notes-bot", rootDir: tmp });
    const a = await remember.execute({ text: "the user prefers TypeScript" });
    const b = await remember.execute({ text: "TypeScript is the user's daily driver" });
    const ids = [a, b].map((r) => /\((mem_[0-9a-f]{16})\)/.exec(r as string)?.[1]);
    const reported: unknown[] = [];
    const out = (await recall.execute(
      { query: "TypeScript" },
      { recordReads: (refs) => reported.push(...refs) },
    )) as string;
    for (const id of ids) expect(out).toContain(`  • (${id} · `);
    expect(reported).toHaveLength(2);
    expect(reported).toEqual(
      expect.arrayContaining(
        ids.map((id) => ({ store: "fact", backend: "local", spec: "notes-bot", localId: id })),
      ),
    );
  });

  test("Recall alone reports reads to the runtime", () => {
    const { remember, recall, forget } = createMemoryTools({ specName: "s", rootDir: tmp });
    expect([remember, recall, forget].map(reportsKnowledge)).toEqual([false, true, false]);
  });

  test("no result, no report", async () => {
    const { recall } = createMemoryTools({ specName: "s", rootDir: tmp });
    const reported: unknown[] = [];
    await recall.execute({ query: "anything" }, { recordReads: (refs) => reported.push(...refs) });
    expect(reported).toEqual([]);
  });

  test("recall schema validates k bounds", () => {
    const { recall } = createMemoryTools({ specName: "s", rootDir: tmp });
    expect(() => recall.inputSchema.parse({ query: "q", k: 0 })).toThrow();
    expect(() => recall.inputSchema.parse({ query: "q", k: 51 })).toThrow();
    expect(() => recall.inputSchema.parse({ query: "q", k: 5 })).not.toThrow();
  });
});

describe("createMemoryTools — Remember ttlDays (v2)", () => {
  test("ttlDays sets an expiry and is echoed in the confirmation", async () => {
    const { remember, store } = createMemoryTools({ specName: "s", rootDir: tmp });
    const out = await remember.execute({ text: "conference badge pickup code 4411", ttlDays: 7 });
    expect(out).toContain("expires ");
    const [item] = await store.list();
    expect(item?.entry.expiresAt).toBeGreaterThan(Date.now());
  });

  test("ttlDays schema bounds", () => {
    const { remember } = createMemoryTools({ specName: "s", rootDir: tmp });
    expect(() => remember.inputSchema.parse({ text: "t", ttlDays: 0 })).toThrow();
    expect(() => remember.inputSchema.parse({ text: "t", ttlDays: 4000 })).toThrow();
    expect(() => remember.inputSchema.parse({ text: "t", ttlDays: 30 })).not.toThrow();
  });
});

describe("createMemoryTools — MemoryForget (v2)", () => {
  test("is destructive AND justification-gated", () => {
    const { forget } = createMemoryTools({ specName: "s", rootDir: tmp });
    expect(forget.name).toBe("MemoryForget");
    expect(forget.destructive).toBe(true);
    expect(forget.requireJustification).toBe(true);
    expect(forget.readOnly).toBe(false);
  });

  test("names the conversation it forgot in, and says so when the run can't tell", async () => {
    const { remember, forget, store } = createMemoryTools({ specName: "s", rootDir: tmp });
    const session = "sess_00000000000000a1";
    for (const ctx of [
      { runContext: { sessionId: session } },
      { bridge: { runContext: { sessionId: session } } },
      undefined,
    ]) {
      const said = String(await remember.execute({ text: "a fact" }));
      const id = /mem_[0-9a-f]{16}/.exec(said)?.[0] as string;
      await forget.execute({ id, reason: "stale" }, ctx as never);
    }
    const lines = readFileSync(store.path(), "utf8").trim().split("\n");
    const forgotten = lines.map((line) => JSON.parse(line)).filter((line) => line.tombstone);
    expect(forgotten.map((line) => [line.reason, line.session])).toEqual([
      ["stale", session],
      ["stale", session],
      ["stale", "sess_unnamed"],
    ]);
  });

  test("forgets by exact id and echoes the reason", async () => {
    const { remember, forget, store } = createMemoryTools({ specName: "s", rootDir: tmp });
    const confirmation = await remember.execute({ text: "the office wifi password is rotating" });
    const id = /\((mem_[0-9a-f]{16})\)/.exec(confirmation)?.[1] as string;
    const out = await forget.execute({ id, reason: "password rotated" });
    expect(out).toContain("forgot 1 memory(ies) — password rotated:");
    expect(out).toContain(id);
    expect(await store.size()).toBe(0);
  });

  test("forgets every match of a query", async () => {
    const { remember, forget, store } = createMemoryTools({ specName: "s", rootDir: tmp });
    await remember.execute({ text: "coffee order: flat white" });
    await remember.execute({ text: "coffee budget is $40" });
    await remember.execute({ text: "tea drawer is stocked" });
    const out = await forget.execute({ query: "coffee" });
    expect(out).toContain("forgot 2 memory(ies)");
    expect(await store.size()).toBe(1);
  });

  test("requires exactly one of id/query", async () => {
    const { forget } = createMemoryTools({ specName: "s", rootDir: tmp });
    expect(await forget.execute({})).toContain("exactly one of");
    expect(await forget.execute({ id: "mem_0123456789abcdef", query: "also a query" })).toContain(
      "exactly one of",
    );
  });

  test("reports when nothing matched", async () => {
    const { forget } = createMemoryTools({ specName: "s", rootDir: tmp });
    const out = await forget.execute({ id: "mem_ffffffffffffffff" });
    expect(out).toContain("nothing to forget");
  });

  test("id schema rejects non-mem ids", () => {
    const { forget } = createMemoryTools({ specName: "s", rootDir: tmp });
    expect(() => forget.inputSchema.parse({ id: "not-an-id" })).toThrow();
    expect(() => forget.inputSchema.parse({ id: "mem_0123456789abcdef" })).not.toThrow();
  });
});

// 0.7.1 (C040): an embedder outside the process receives the query and the
// stored memories on every recall, so Recall says it reaches the network.
describe("createMemoryTools — Recall's flags follow the store's embedder", () => {
  function recordingEmbedder(provider?: string) {
    const sent: string[] = [];
    return {
      sent,
      ...(provider !== undefined ? { provider } : {}),
      async embed(texts: ReadonlyArray<string>): Promise<number[][]> {
        sent.push(...texts);
        return texts.map(() => [1, 0]);
      },
    };
  }

  test("an embedder that leaves the process: external + network, still readOnly, and it is called", async () => {
    const embedder = recordingEmbedder("openai");
    const store = createMemoryStore({ specName: "s", rootDir: tmp, embedder });
    const { remember, recall, forget } = createMemoryTools({ specName: "s", store });
    expect([recall.scope, recall.ioCapability, recall.readOnly]).toEqual([
      "external",
      "network",
      true,
    ]);
    expect(recall.description).toContain("sent to the configured embedding provider");
    // The writers never call it, so they stay internal.
    expect([remember.scope, forget.scope]).toEqual(["internal", "internal"]);
    await remember.execute({ text: "the private fact" });
    expect(embedder.sent).toEqual([]);
    await recall.execute({ query: "fact" });
    expect(embedder.sent).toContain("fact");
  });

  test("an embedder that does not say what it is counts as one that leaves the process", () => {
    const store = createMemoryStore({ specName: "s", rootDir: tmp, embedder: recordingEmbedder() });
    expect(createMemoryTools({ specName: "s", store }).recall.scope).toBe("external");
  });

  test("the in-process mock embedder, and no embedder, keep Recall internal", () => {
    const mock = createMemoryStore({
      specName: "s",
      rootDir: tmp,
      embedder: recordingEmbedder("mock"),
    });
    for (const tools of [
      createMemoryTools({ specName: "s", store: mock }),
      createMemoryTools({ specName: "s", rootDir: tmp }),
    ]) {
      expect([tools.recall.scope, tools.recall.ioCapability]).toEqual(["internal", undefined]);
      expect(tools.recall.description).toContain("ranked by BM25 relevance score");
    }
  });
});
