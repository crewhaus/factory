/**
 * The composition-root wiring matrix (design §10, PR 10): fragment →
 * stores → tools → seams for every feature combination, plus scope/tenant
 * passthrough, the reserved thredz backend, default-skill merge precedence,
 * and the provenance-stamping capture path.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_TITLE_CHARS, UNNAMED_SESSION, writersOf } from "@crewhaus/continuity-store";
import type { HandoffInput, RunChatLoopOptions } from "@crewhaus/runtime-core";
import { buildTenant } from "@crewhaus/tenancy";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import {
  type ContinuitySeam,
  DREAM_BOOT_CATCHUP_NOTE,
  type MemorySeam,
  MemoryServiceError,
  type MemoryWiringFragment,
  type WireMemoryDeps,
  createDreamJanitorStep,
  foldWikiRecall,
  guidePlanToStore,
  memoryFragmentFromIr,
  runDreamBootCatchUp,
  wireContinuity,
  wireDream,
  wireMemory,
  wireWiki,
} from "./index";

const SESSION_ID = "sess_0123456789abcdef";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "memory-service-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function collectingCatalog(): { registered: RegisteredTool[]; register(t: RegisteredTool): void } {
  const registered: RegisteredTool[] = [];
  return {
    registered,
    register(t: RegisteredTool) {
      registered.push(t);
    },
  };
}

function deps(overrides: Partial<WireMemoryDeps> = {}) {
  const catalog = collectingCatalog();
  const logs: string[] = [];
  const base: WireMemoryDeps = {
    catalog,
    cwd: tmp,
    homeDir: join(tmp, "home"), // isolate from the real ~/.crewhaus
    log: (line) => {
      logs.push(line);
    },
    ...overrides,
  };
  return { deps: base, catalog, logs };
}

function names(tools: readonly RegisteredTool[]): string[] {
  return tools.map((t) => t.name);
}

/** Write a minimal session event log the capture path can read. */
function writeSessionLog(dir: string, sessionId: string): void {
  const events = [
    { kind: "user_message", payload: { content: "What is the CSV delimiter for EU locales?" } },
    { kind: "tool_result", payload: { toolUseId: "tu_proof_1", isError: false } },
    { kind: "tool_result", payload: { toolUseId: "tu_bad", isError: true } },
    {
      kind: "assistant_message",
      payload: { content: "EU locales conventionally use semicolon-delimited CSV." },
    },
  ];
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${sessionId}.jsonl`),
    `${events.map((e) => JSON.stringify(e)).join("\n")}\n`,
  );
}

const MEMORY_TOOLS = ["Remember", "Recall", "MemoryForget"];
const CONTINUITY_TOOLS = [
  "FocusRead",
  "FocusWrite",
  "PlanRead",
  "PlanUpdate",
  "PlanComplete",
  "GoalWrite",
  "GoalUpdate",
  "GoalList",
  "MemoryClear",
];
const WIKI_TOOLS = [
  "wiki_recall",
  "wiki_semantic_search",
  "wiki_search",
  "wiki_get",
  "wiki_write",
  "wiki_list",
  "wiki_related",
  "wiki_set_signals",
  "wiki_stats",
  "log_knowledge_gap",
];

describe("wireMemory — the matrix", () => {
  test("none: an empty fragment wires nothing", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory({ specName: "matrix-none" }, d);
    expect(catalog.registered).toEqual([]);
    expect(wired.tools).toEqual([]);
    expect(wired.stores).toEqual({});
    expect(Object.keys(wired.options)).toEqual([]);
    // Nothing on disk either — absence stays absent.
    expect(existsSync(join(tmp, ".crewhaus"))).toBe(false);
  });

  test("memory: {enabled: false} wires nothing (the legacy gate)", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory(
      { specName: "matrix-off", memory: { enabled: false, autoRecall: true } },
      d,
    );
    expect(catalog.registered).toEqual([]);
    expect(Object.keys(wired.options)).toEqual([]);
    expect(wired.stores.memory).toBeUndefined();
  });

  test("memory only: Remember/Recall/MemoryForget with the pinned flags + the memory seam", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory(
      { specName: "matrix-mem", memory: { autoRecall: true, recallK: 3, autoCapture: true } },
      d,
    );
    expect(names(catalog.registered)).toEqual(MEMORY_TOOLS);
    expect(names(wired.tools)).toEqual(MEMORY_TOOLS);
    const byName = new Map(wired.tools.map((t) => [t.name, t]));
    expect(byName.get("Remember")?.destructive).toBe(true);
    expect(byName.get("Recall")?.readOnly).toBe(true);
    expect(byName.get("MemoryForget")?.destructive).toBe(true);
    expect(byName.get("MemoryForget")?.requireJustification).toBe(true);

    expect(wired.stores.memory).toBeDefined();
    expect(wired.options.memory?.autoRecall).toBe(true);
    expect(wired.options.memory?.recallK).toBe(3);
    expect(wired.options.memory?.autoCapture).toBe(true);
    expect(wired.options.continuity).toBeUndefined();
    expect(wired.options.skills).toBeUndefined();
    expect(wired.options.slashCommands).toBeUndefined();
  });

  test("a bare memory block yields an empty seam object (parity with both legacy paths)", async () => {
    const { deps: d } = deps();
    const wired = await wireMemory({ specName: "matrix-bare", memory: {} }, d);
    expect(wired.options.memory).toEqual({});
  });

  test("+continuity: the nine plan tools, the continuity seam, skills and commands", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory(
      { specName: "matrix-cont", memory: {}, continuity: { enabled: true } },
      d,
    );
    expect(names(catalog.registered)).toEqual([...MEMORY_TOOLS, ...CONTINUITY_TOOLS]);
    expect(wired.stores.continuity).toBeDefined();
    expect(wired.options.continuity?.ledger).toBe(true);
    expect(wired.options.continuity?.onHandoff).toBeDefined();
    // Skills: the builtin continuity skill reaches the seam.
    expect(wired.options.skills?.map((s) => s.name)).toContain("continuity");
    // Commands: continuity set + /forget (memory is on); no /dream, /study,
    // /reflect, /exam until their engines land (PR 14/17).
    const commandNames = [...(wired.options.slashCommands?.keys() ?? [])].sort();
    expect(commandNames).toEqual(
      ["plan", "focus", "next", "handoff", "clear-plan", "clear-focus", "forget"].sort(),
    );
  });

  test("continuity without memory: no /forget (MemoryForget is not registered)", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory({ specName: "matrix-cont-only", continuity: {} }, d);
    expect(names(catalog.registered)).toEqual(CONTINUITY_TOOLS);
    expect(wired.options.memory).toBeUndefined();
    const commandNames = [...(wired.options.slashCommands?.keys() ?? [])];
    expect(commandNames).not.toContain("forget");
    expect(commandNames).toContain("plan");
  });

  test("continuity plan:false keeps only the focus pair + MemoryClear", async () => {
    const { deps: d, catalog } = deps();
    await wireMemory({ specName: "matrix-nofplan", continuity: { plan: false } }, d);
    expect(names(catalog.registered)).toEqual(["FocusRead", "FocusWrite", "MemoryClear"]);
  });

  test("+wiki: the ten thredz-vocabulary tools", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory(
      { specName: "matrix-wiki", memory: { wiki: { enabled: true } } },
      d,
    );
    expect(names(catalog.registered)).toEqual([...MEMORY_TOOLS, ...WIKI_TOOLS]);
    expect(wired.stores.wiki).toBeDefined();
  });

  test("all: memory + continuity + wiki, in registration order", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory(
      {
        specName: "matrix-all",
        memory: { autoRecall: true, wiki: { enabled: true } },
        continuity: {},
      },
      d,
    );
    expect(names(catalog.registered)).toEqual([
      ...MEMORY_TOOLS,
      ...CONTINUITY_TOOLS,
      ...WIKI_TOOLS,
    ]);
    expect(wired.stores.memory).toBeDefined();
    expect(wired.stores.continuity).toBeDefined();
    expect(wired.stores.wiki).toBeDefined();
    expect(Object.keys(wired.options).sort()).toEqual(
      ["continuity", "memory", "skills", "slashCommands"].sort(),
    );
  });
});

// Batch E item 8 (G77) — session-summary recall folded as a third ranker.
describe("wireMemory — sessionRecall (G77)", () => {
  /** Seed one durable session-summary record into `<tmp>/.crewhaus/sessions-index`. */
  function writeSessionSummary(
    sessionId: string,
    over: { outcome?: string; keyFacts?: string[] } = {},
  ): void {
    const indexDir = join(tmp, ".crewhaus", "sessions-index");
    mkdirSync(indexDir, { recursive: true });
    const record = {
      schemaVersion: 1,
      sessionId,
      turnCount: 1,
      toolsUsed: [],
      ratings: { positive: 0, negative: 0 },
      outcome: over.outcome ?? "",
      keyFacts: over.keyFacts ?? [],
      hadError: false,
      summarizedAt: "2026-07-15T09:00:00.000Z",
    };
    writeFileSync(join(indexDir, `${sessionId}.json`), `${JSON.stringify(record)}\n`);
  }

  test("folds prior-session lines into the recall bundle beside fact lines", async () => {
    const { deps: d, logs } = deps();
    writeSessionSummary("sess-csv", {
      outcome: "shipped the CSV export feature",
      keyFacts: ["export wired to the download button"],
    });
    const wired = await wireMemory(
      { specName: "sr-fold", memory: { autoRecall: true, sessionRecall: true } },
      d,
    );
    await wired.stores.memory?.remember("the deploy password lives in vault");
    const lines = (await wired.options.memory?.recall?.("csv export deploy vault", 5)) ?? [];
    // Fact line AND the session pointer line both present.
    expect(lines.some((l) => l.includes("deploy password"))).toBe(true);
    expect(lines.some((l) => l.startsWith("[session:sess-csv"))).toBe(true);
    expect(logs.some((l) => l.includes("sessionRecall on"))).toBe(true);
  });

  test("no sessionRecall → no session lines in the bundle", async () => {
    const { deps: d } = deps();
    writeSessionSummary("sess-csv", { outcome: "shipped the CSV export feature" });
    const wired = await wireMemory({ specName: "sr-off", memory: { autoRecall: true } }, d);
    const lines = (await wired.options.memory?.recall?.("csv export", 5)) ?? [];
    expect(lines.some((l) => l.startsWith("[session:"))).toBe(false);
  });

  test("sessionRecall alone turns auto-recall ON (no fact autoRecall needed)", async () => {
    const { deps: d } = deps();
    writeSessionSummary("sess-auth", { outcome: "fixed the OAuth refresh loop" });
    // memory present but autoRecall unset → G46 would default it on, so pin the
    // standalone behavior with autoRecall explicitly false + sessionRecall on.
    const wired = await wireMemory(
      { specName: "sr-solo", memory: { autoRecall: false, sessionRecall: true } },
      d,
    );
    expect(wired.options.memory?.autoRecall).toBe(true);
    const lines = (await wired.options.memory?.recall?.("oauth refresh", 5)) ?? [];
    expect(lines.some((l) => l.startsWith("[session:sess-auth"))).toBe(true);
  });

  test("which conversations used private profile notes is asked of the sessions folder in use", async () => {
    const moved = join(tmp, "elsewhere");
    const session = "sess_00000000000000d1";
    writeSessionSummary(session, { outcome: "shipped the CSV export feature" });
    // Its own log is the only record of the use.
    mkdirSync(join(tmp, ".crewhaus", "run", "control", "people"), { recursive: true });
    mkdirSync(moved);
    const payload = { grant: "pgr_01jx0000000000000000000000", rev: 1 };
    const line = { kind: "people_projected", payload, ts: 1 };
    writeFileSync(join(moved, `${session}.jsonl`), `${JSON.stringify(line)}\n`);
    const recalled = async (more: { sessionRootDir?: string }) => {
      const wired = await wireMemory(
        { specName: "sr-moved", memory: { sessionRecall: true } },
        { ...deps().deps, ...more },
      );
      const lines = (await wired.options.memory?.recall?.("csv export", 5)) ?? [];
      return lines.some((l) => l.startsWith(`[session:${session}`));
    };
    expect([await recalled({}), await recalled({ sessionRootDir: moved })]).toEqual([true, false]);
  });

  test("sessionRecall with an empty index recalls only the fact lines", async () => {
    const { deps: d } = deps();
    const wired = await wireMemory(
      { specName: "sr-empty", memory: { autoRecall: true, sessionRecall: true } },
      d,
    );
    await wired.stores.memory?.remember("a plain fact about deploys");
    const lines = (await wired.options.memory?.recall?.("deploys", 5)) ?? [];
    expect(lines).toEqual(["a plain fact about deploys"]);
  });
});

describe("wireMemory — seams behavior", () => {
  test("recall seam round-trips facts from the store", async () => {
    const { deps: d } = deps();
    const wired = await wireMemory(
      { specName: "seam-recall", memory: { autoRecall: true, recallK: 5 } },
      d,
    );
    await wired.stores.memory?.remember("the deploy password hint is stored in vault");
    const lines = await wired.options.memory?.recall?.("deploy vault", 5);
    expect(lines).toEqual(["the deploy password hint is stored in vault"]);
  });

  test("onCapture stamps provenance {sessionId, evidence} from the session log (§2.4)", async () => {
    const { deps: d } = deps();
    writeSessionLog(join(tmp, ".crewhaus", "sessions"), SESSION_ID);
    const wired = await wireMemory({ specName: "seam-capture", memory: { autoCapture: true } }, d);
    await wired.options.memory?.onCapture?.(1, SESSION_ID);
    const items = await wired.stores.memory?.list();
    expect(items?.length).toBe(1);
    const entry = items?.[0]?.entry;
    expect(entry?.text).toBe("EU locales conventionally use semicolon-delimited CSV.");
    expect(entry?.tags).toEqual(["auto-capture", SESSION_ID]);
    expect(entry?.provenance?.sessionId).toBe(SESSION_ID);
    // Only the SUCCESSFUL tool result is evidence — tu_bad (isError) is not.
    expect(entry?.provenance?.evidence).toEqual(["tu_proof_1"]);
  });

  test("onCapture honours the threshold and ttlMs", async () => {
    const { deps: d } = deps();
    writeSessionLog(join(tmp, ".crewhaus", "sessions"), SESSION_ID);
    const wired = await wireMemory(
      {
        specName: "seam-ttl",
        memory: { autoCapture: true, autoCaptureThreshold: 3, ttlMs: 60_000 },
      },
      d,
    );
    await wired.options.memory?.onCapture?.(2, SESSION_ID); // below threshold
    expect(await wired.stores.memory?.size()).toBe(0);
    await wired.options.memory?.onCapture?.(3, SESSION_ID);
    const items = await wired.stores.memory?.list();
    expect(items?.length).toBe(1);
    expect(items?.[0]?.entry.expiresAt).toBeDefined();
  });

  test("onCapture walks sub_agent_start brackets into child session logs (§7.1, PR 13 ∪ PR 10)", async () => {
    // The composition-root pin for the pr13 reconciliation: BOTH wireMemory
    // consumers (interpreter + compiled bundles) ride this one capture path,
    // so the child walk must live HERE, not at a per-caller call site. The
    // memory-store tests already pin the helper; this pins the wiring.
    const { deps: d } = deps();
    const sessionsDir = join(tmp, ".crewhaus", "sessions");
    const CHILD_SESSION_ID = "sess_child0123456789";
    mkdirSync(sessionsDir, { recursive: true });
    // Parent log: one durable turn + the spawner's sub_agent_start bracket.
    const parentEvents = [
      { kind: "user_message", payload: { content: "Survey the EU CSV conventions." } },
      {
        kind: "sub_agent_start",
        payload: { name: "researcher", childSessionId: CHILD_SESSION_ID },
      },
      { kind: "sub_agent_end", payload: { name: "researcher" } },
      { kind: "assistant_message", payload: { content: "Survey done; findings captured." } },
    ];
    writeFileSync(
      join(sessionsDir, `${SESSION_ID}.jsonl`),
      `${parentEvents.map((e) => JSON.stringify(e)).join("\n")}\n`,
    );
    // Scripted child session: its own proof-linked durable turn.
    const childEvents = [
      { kind: "user_message", payload: { content: "Which delimiter do EU locales use?" } },
      { kind: "tool_result", payload: { toolUseId: "tu_child_proof", isError: false } },
      {
        kind: "assistant_message",
        payload: { content: "German and French locales default to semicolon-delimited CSV." },
      },
    ];
    writeFileSync(
      join(sessionsDir, `${CHILD_SESSION_ID}.jsonl`),
      `${childEvents.map((e) => JSON.stringify(e)).join("\n")}\n`,
    );

    const wired = await wireMemory(
      { specName: "seam-capture-children", memory: { autoCapture: true } },
      d,
    );
    await wired.options.memory?.onCapture?.(1, SESSION_ID);

    const items = (await wired.stores.memory?.list()) ?? [];
    const parentFact = items.find((i) => i.entry.text === "Survey done; findings captured.");
    const childFact = items.find(
      (i) => i.entry.text === "German and French locales default to semicolon-delimited CSV.",
    );
    expect(parentFact).toBeDefined();
    expect(parentFact?.entry.provenance?.sessionId).toBe(SESSION_ID);
    // The child fact carries the CHILD's sessionId provenance (proof/evidence
    // resolution must walk the child's log) + the subagent:<name> tag.
    expect(childFact).toBeDefined();
    expect(childFact?.entry.provenance?.sessionId).toBe(CHILD_SESSION_ID);
    expect(childFact?.entry.provenance?.evidence).toEqual(["tu_child_proof"]);
    expect(childFact?.entry.tags).toEqual(["auto-capture", SESSION_ID, "subagent:researcher"]);
  });

  test("a conversation that used a person's profile captures nothing, and a child that used one nothing from then on", async () => {
    const { deps: d } = deps();
    const sessionsDir = join(tmp, ".crewhaus", "sessions");
    const CHILD = "sess_child0123456789";
    const TWIN = "sess_twin0123456789a";
    mkdirSync(sessionsDir, { recursive: true });
    const projected = { kind: "people_projected", payload: { grant: "pgr_x", rev: 1 } };
    const durable = (text: string) => [
      { kind: "user_message", payload: { content: `Tell me about ${text}.` } },
      { kind: "assistant_message", payload: { content: `${text} is confirmed for every region.` } },
    ];
    const log = (id: string, events: readonly unknown[]): void =>
      writeFileSync(
        join(sessionsDir, `${id}.jsonl`),
        `${events.map((e) => JSON.stringify(e)).join("\n")}\n`,
      );
    // A touched parent.
    log(SESSION_ID, [projected, ...durable("Parent")]);
    // An untouched parent whose child uses a profile part way through.
    log(TWIN, [
      ...durable("Twin"),
      { kind: "sub_agent_start", payload: { name: "helper", childSessionId: CHILD } },
      { kind: "sub_agent_end", payload: { name: "helper" } },
    ]);
    log(CHILD, [...durable("Before"), projected, ...durable("After")]);
    const wired = await wireMemory(
      { specName: "seam-capture-people", memory: { autoCapture: true } },
      d,
    );
    await wired.options.memory?.onCapture?.(2, SESSION_ID);
    expect((await wired.stores.memory?.list()) ?? []).toEqual([]);
    await wired.options.memory?.onCapture?.(2, TWIN);
    const texts = ((await wired.stores.memory?.list()) ?? []).map((i) => i.entry.text);
    expect(texts.some((t) => t.startsWith("Twin"))).toBe(true);
    expect(texts.some((t) => t.startsWith("Before"))).toBe(true);
    expect(texts.some((t) => t.startsWith("After"))).toBe(false);
  });

  test("continuity seam: loadPlan renders focus + active plan + goals; handoff writes handoff.md", async () => {
    const { deps: d } = deps();
    const wired = await wireMemory({ specName: "seam-cont", continuity: {} }, d);
    const store = wired.stores.continuity;
    if (store === undefined) throw new Error("continuity store expected");
    expect(await wired.options.continuity?.loadPlan()).toBeNull();

    await store.writeFocus("ship the CSV export");
    await store.createPlan({ title: "CSV export", steps: ["write parser", "add tests"] });
    await store.writeGoal({ title: "export adoption", target: 10, current: 2 });
    const tail = await wired.options.continuity?.loadPlan();
    expect(tail).toContain("focus: ship the CSV export");
    expect(tail).toContain("plan-0001 — CSV export");
    expect(tail).toContain("1. [open] write parser");
    expect(tail).toContain("goal-0001 [open] export adoption (2/10)");
    // onPlanDirty re-renders the same content from the store.
    expect(await wired.options.continuity?.onPlanDirty?.()).toBe(tail as string);

    await wired.options.continuity?.onHandoff?.({
      plan: tail ?? null,
      ledger: [],
      sessionId: SESSION_ID,
      stopReason: "complete",
    });
    const handoffPath = join(tmp, ".crewhaus", "state", "seam-cont", "handoff.md");
    expect(existsSync(handoffPath)).toBe(true);
    expect(readFileSync(handoffPath, "utf8")).toContain(SESSION_ID);
  }, 20_000);

  test("continuity ledger/handoff flags thread through (§2.1)", async () => {
    const { deps: d } = deps();
    const wired = await wireMemory(
      { specName: "seam-flags", continuity: { ledger: false, handoff: false } },
      d,
    );
    expect(wired.options.continuity?.ledger).toBe(false);
    expect(wired.options.continuity?.onHandoff).toBeUndefined();
  });

  test("wiki gaps land in the plan store as [gap] goals when continuity is on (§3.2)", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory(
      { specName: "seam-gap", memory: { wiki: {} }, continuity: {} },
      d,
    );
    const logGap = catalog.registered.find((t) => t.name === "log_knowledge_gap");
    const result = await logGap?.execute({ topic: "EU CSV quirks", priority: "high" });
    expect(String(result)).toContain("goal-0001");
    const goals = await wired.stores.continuity?.listGoals();
    expect(goals?.map((g) => g.title)).toEqual(["[gap] EU CSV quirks"]);
    // The goals are noted as written by the conversation that logged the gap.
    const dir = wired.stores.continuity?.dir() ?? "";
    expect(writersOf(dir, "goals")).toEqual([UNNAMED_SESSION]);
    const from = { runContext: { sessionId: "sess_00000000000000a1" } };
    for (const ctx of [from, { bridge: from }]) {
      await wired.stores.continuity?.clear("goals");
      await logGap?.execute({ topic: "Dates" }, ctx as never);
      expect(writersOf(dir, "goals")).toEqual(["sess_00000000000000a1"]);
    }
  });

  test("a failed exam's gaps are noted as written by the conversation that sat it", async () => {
    const { deps: d, catalog } = deps({
      examRunner: async () => ({
        total: 1,
        passed: 0,
        failed: 1,
        passRate: 0,
        outcomes: [{ sampleId: "s1", input: "How long?", passed: false }],
      }),
    });
    const exam = { dataset: "/d.jsonl", graders: "/g.yaml" };
    const wired = await wireMemory(
      { specName: "seam-exam", continuity: {}, learning: { domain: "coffee", exam } },
      d,
    );
    const tool = catalog.registered.find((t) => t.name === "run_exam");
    const bridge = { runContext: { sessionId: "sess_00000000000000a1" } };
    await tool?.execute({}, { bridge } as never);
    const dir = wired.stores.continuity?.dir() ?? "";
    expect(writersOf(dir, "goals")).toEqual(["sess_00000000000000a1"]);
  });

  test("a gap topic past the store's title cap is clipped, not refused — the gap still lands (design/0.8.0 §6.3)", async () => {
    // The store refuses a title over MAX_TITLE_CHARS and log_knowledge_gap's
    // topic schema has no max, so before the clip this call threw and logged
    // no gap at all.
    const { deps: d, catalog } = deps();
    const wired = await wireMemory(
      { specName: "seam-gap-long", memory: { wiki: {} }, continuity: {} },
      d,
    );
    const logGap = catalog.registered.find((t) => t.name === "log_knowledge_gap");
    const topic = `How the EU VAT reverse-charge rules interact with ${"cross-border digital services ".repeat(18)}`;
    expect(topic.length).toBeGreaterThan(MAX_TITLE_CHARS);
    const result = String(await logGap?.execute({ topic, priority: "high" }));
    expect(result).toContain("goal-0001");
    expect(result).toContain("(the goal title keeps a shortened topic)");
    const goals = await wired.stores.continuity?.listGoals();
    expect(goals?.length).toBe(1);
    const title = goals?.[0]?.title ?? "";
    expect(title.length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
    expect(title.startsWith("[gap] How the EU VAT reverse-charge rules interact with")).toBe(true);
    expect(title.endsWith("…")).toBe(true);
  });

  test("a gap topic that fits keeps its whole text and says nothing about shortening", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory(
      { specName: "seam-gap-fits", memory: { wiki: {} }, continuity: {} },
      d,
    );
    const logGap = catalog.registered.find((t) => t.name === "log_knowledge_gap");
    // Exactly the room the title has after "[gap] ": the longest topic kept whole.
    const topic = "t".repeat(MAX_TITLE_CHARS - "[gap] ".length);
    const result = String(await logGap?.execute({ topic }));
    expect(result).not.toContain("shortened");
    const goals = await wired.stores.continuity?.listGoals();
    expect(goals?.map((g) => g.title)).toEqual([`[gap] ${topic}`]);
  });

  test("wiki gaps fall back to the wiki itself without continuity", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory({ specName: "seam-gap-solo", memory: { wiki: {} } }, d);
    const logGap = catalog.registered.find((t) => t.name === "log_knowledge_gap");
    const result = await logGap?.execute({ topic: "EU CSV quirks" });
    expect(String(result)).toContain("gap-eu-csv-quirks");
    expect(await wired.stores.wiki?.get("gap-eu-csv-quirks")).not.toBeNull();
  });

  test("wiki embedder factory string enables hybrid recall + semantic search", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory(
      { specName: "seam-embed", memory: { wiki: { embedder: "mock/deterministic" } } },
      d,
    );
    expect(wired.stores.wiki?.semanticSearch).toBeDefined();
    // The same embedder upgrades the FACT store to hybrid recall (§3.4):
    // hybrid RRF scores are reciprocal-rank sums, far below BM25's scale.
    await wired.stores.memory?.remember("semicolons delimit EU csv files");
    const results = await wired.stores.memory?.recall("semicolons", 1);
    expect(results?.length).toBe(1);
    expect((results?.[0]?.score ?? 1) < 0.2).toBe(true);
    const semantic = catalog.registered.find((t) => t.name === "wiki_semantic_search");
    const out = await semantic?.execute({ query: "delimiters" });
    expect(String(out)).not.toContain("no embedder configured");
  });

  test("wiki requireSources gates wiki_write deterministically (§3.3)", async () => {
    const { deps: d, catalog } = deps();
    await wireMemory({ specName: "seam-sources", memory: { wiki: { requireSources: true } } }, d);
    const write = catalog.registered.find((t) => t.name === "wiki_write");
    const rejected = await write?.execute({ slug: "a", title: "A", body: "no citations here" });
    expect(String(rejected)).toContain("## Sources");
  });
});

describe("wireMemory — scope, tenancy, backend (§2.7, §4)", () => {
  test("continuity scope session nests the store under sessions/<id>", async () => {
    const { deps: d } = deps({ sessionScope: SESSION_ID });
    const wired = await wireMemory({ specName: "scope-sess", continuity: { scope: "session" } }, d);
    expect(wired.stores.continuity?.dir()).toBe(
      join(tmp, ".crewhaus", "state", "scope-sess", "sessions", SESSION_ID),
    );
  });

  test("scope session without deps.sessionScope fails fast", async () => {
    const { deps: d } = deps();
    await expect(
      wireMemory({ specName: "scope-missing", continuity: { scope: "session" } }, d),
    ).rejects.toThrow(MemoryServiceError);
  });

  test("tenant re-roots every store under the tenant directory", async () => {
    const tenant = buildTenant("acme", { tenantsRoot: join(tmp, "tenants") });
    const tenantRoot = join(tmp, "tenants", "acme");
    const { deps: d } = deps({ tenant });
    const wired = await wireMemory(
      {
        specName: "tenant-spec",
        memory: { wiki: {} },
        continuity: {},
      },
      d,
    );
    expect(wired.stores.continuity?.dir()).toBe(join(tenantRoot, "state", "tenant-spec"));
    expect(wired.stores.wiki?.path()).toBe(join(tenantRoot, "wiki", "tenant-spec"));
    expect(wired.stores.memory?.path()).toBe(join(tenantRoot, "memories", "tenant-spec.jsonl"));
    // Writes land inside the fence.
    await wired.stores.memory?.remember("tenant-fenced fact");
    expect(existsSync(join(tenantRoot, "memories", "tenant-spec.jsonl"))).toBe(true);
  });

  test('backend "thredz" without a live connection degrades to the local backend with a warning (§4.4)', async () => {
    const { deps: d, logs } = deps();
    const wired = await wireMemory({ specName: "thredz-spec", memory: { backend: "thredz" } }, d);
    // Never a crash: facts wired locally, one degrade line printed.
    expect(wired.stores.memory).toBeDefined();
    expect(logs.join("")).toContain("[thredz] unavailable — memory degraded to the local backend");
  });

  test('backend "file" is the implemented default', async () => {
    const { deps: d } = deps();
    const wired = await wireMemory({ specName: "file-spec", memory: { backend: "file" } }, d);
    expect(wired.stores.memory).toBeDefined();
  });

  test("a missing specName fails fast", async () => {
    const { deps: d } = deps();
    await expect(wireMemory({ specName: "" }, d)).rejects.toThrow(MemoryServiceError);
  });
});

describe("wireMemory — default-skills merge precedence (§2.6)", () => {
  test("a project skill with the builtin's name overrides it in the seam", async () => {
    const skillDir = join(tmp, ".crewhaus", "skills", "continuity");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: continuity\ndescription: project override of the builtin\n---\nProject body wins.\n",
    );
    const { deps: d } = deps();
    const wired = await wireMemory({ specName: "skill-override", continuity: {} }, d);
    const continuity = wired.options.skills?.filter((s) => s.name === "continuity");
    expect(continuity?.length).toBe(1);
    expect(continuity?.[0]?.description).toBe("project override of the builtin");
    expect(continuity?.[0]?.filePath).toBe(join(skillDir, "SKILL.md"));
  });

  // 0.8.0 §11 — a skill another composition root brings (the provability
  // gate's) rides the fabric's skill surface when the fabric owns it, at the
  // same lowest precedence as the shipped defaults.
  const GATE_SKILL = {
    name: "provability",
    description: "how the proof gate reads an answer",
    filePath: "/builtin/provability/SKILL.md",
    body: "Cite every claim.\n",
  };

  test("deps.builtinSkills join the fabric's skills when it owns the surface", async () => {
    const { deps: d } = deps({ builtinSkills: [GATE_SKILL] });
    const wired = await wireMemory({ specName: "gate-skill", continuity: {} }, d);
    const skills = wired.options.skills ?? [];
    expect(skills.map((s) => s.name).sort()).toEqual(["continuity", "provability"]);
    expect(skills.find((s) => s.name === "provability")?.description).toBe(GATE_SKILL.description);
  });

  test("without deps.builtinSkills the surface is exactly the fabric's own", async () => {
    const { deps: d } = deps();
    const wired = await wireMemory({ specName: "no-gate-skill", continuity: {} }, d);
    expect(wired.options.skills?.map((s) => s.name)).toEqual(["continuity"]);
  });

  test("a fabric that does not own the skill surface ignores deps.builtinSkills", async () => {
    // Memory alone: the caller discovers its own skills (and passes the gate's
    // there), so wireMemory returns no skills key to clobber them with.
    const { deps: d } = deps({ builtinSkills: [GATE_SKILL] });
    const wired = await wireMemory({ specName: "memory-only", memory: {} }, d);
    expect(wired.options.skills).toBeUndefined();
  });

  test("a project skill with the brought skill's name overrides it", async () => {
    const skillDir = join(tmp, ".crewhaus", "skills", "provability");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: provability\ndescription: our citation house rules\n---\nOurs.\n",
    );
    const { deps: d } = deps({ builtinSkills: [GATE_SKILL] });
    const wired = await wireMemory({ specName: "gate-skill-override", continuity: {} }, d);
    const gate = wired.options.skills?.filter((s) => s.name === "provability");
    expect(gate?.map((s) => s.description)).toEqual(["our citation house rules"]);
  });

  test("a project command with a builtin's name overrides it; extras pass through", async () => {
    const cmdDir = join(tmp, ".crewhaus", "commands");
    mkdirSync(cmdDir, { recursive: true });
    writeFileSync(join(cmdDir, "plan.md"), "Project plan command body.\n");
    writeFileSync(join(cmdDir, "deploy.md"), "A user command unrelated to memory.\n");
    const { deps: d } = deps();
    const wired = await wireMemory({ specName: "cmd-override", continuity: {} }, d);
    const commands = wired.options.slashCommands;
    expect(commands?.get("plan")?.body).toContain("Project plan command body.");
    // Non-builtin user commands are never filtered by the feature gate.
    expect(commands?.has("deploy")).toBe(true);
    // Builtin commands whose engines are not wired stay excluded even
    // though they exist in the builtin dir.
    expect(commands?.has("dream")).toBe(false);
    expect(commands?.has("study")).toBe(false);
  });
});

describe("granular entry points", () => {
  test("wireContinuity alone returns store + tools + seam and null when absent", async () => {
    const { deps: d } = deps();
    expect(wireContinuity({ specName: "gran-none" }, d)).toBeNull();
    expect(wireContinuity({ specName: "gran-off", continuity: { enabled: false } }, d)).toBeNull();
    const wired = wireContinuity({ specName: "gran-cont", continuity: {} }, d);
    expect(names(wired?.tools ?? [])).toEqual(CONTINUITY_TOOLS);
    expect(wired?.continuity.ledger).toBe(true);
  });

  test("wireWiki alone returns store + tools and null when absent/disabled", async () => {
    const { deps: d } = deps();
    expect(wireWiki({ specName: "gran-nowiki", memory: {} }, d)).toBeNull();
    expect(
      wireWiki({ specName: "gran-wikioff", memory: { wiki: { enabled: false } } }, d),
    ).toBeNull();
    expect(
      wireWiki({ specName: "gran-memoff", memory: { enabled: false, wiki: {} } }, d),
    ).toBeNull();
    const wired = wireWiki({ specName: "gran-wiki", memory: { wiki: {} } }, d);
    expect(names(wired?.tools ?? [])).toEqual(WIKI_TOOLS);
  });
});

describe("0.6.0 §7.4 — a guide plan lands in the continuity plan store (PR 9d)", () => {
  test("guidePlanToStore: first line is the title, later lines (markers stripped) are steps", () => {
    expect(guidePlanToStore("Ship the feature\n1. read the spec\n- implement\n* test\n\n")).toEqual(
      {
        title: "Ship the feature",
        steps: ["read the spec", "implement", "test"],
      },
    );
    expect(guidePlanToStore("   ")).toEqual({ title: "Guide plan", steps: [] });
  });

  test("wireContinuity exposes savePlan (plans on) that creates and activates the plan; plan: false wires none", async () => {
    const { deps: d } = deps();
    const wired = wireContinuity({ specName: "gran-guide", continuity: {} }, d);
    expect(wired?.continuity.savePlan).toBeDefined();
    await wired?.continuity.savePlan?.("Guide plan\n1. a\n2. b");
    const active = await wired?.store.getActivePlan();
    expect(active?.title).toBe("Guide plan");
    expect(active?.steps.map((s) => s.text)).toEqual(["a", "b"]);
    const tail = await wired?.continuity.loadPlan();
    expect(tail).toContain("Guide plan");
    // The plan and the focus that points at it are noted as the run's, by its conversation
    // when it is named.
    const wrote = () => writersOf(wired?.store.dir() ?? "", "plan-0001");
    expect(wrote()).toEqual([UNNAMED_SESSION]);
    await wired?.continuity.savePlan?.("Second plan", { sessionId: "sess_00000000000000a1" });
    expect(writersOf(wired?.store.dir() ?? "", "plan-0002")).toEqual(["sess_00000000000000a1"]);
    expect(writersOf(wired?.store.dir() ?? "", "focus")).toEqual([
      "sess_00000000000000a1",
      UNNAMED_SESSION,
    ]);
    const noPlan = wireContinuity({ specName: "gran-noplan", continuity: { plan: false } }, d);
    expect(noPlan?.continuity.savePlan).toBeUndefined();
  });
});

describe("fragment construction — memoryFragmentFromIr", () => {
  test("carries only declared fields, exactly as renderMemory read the IR", () => {
    expect(memoryFragmentFromIr({ name: "spec-a" })).toEqual({ specName: "spec-a" });
    expect(memoryFragmentFromIr({ name: "spec-b", memory: {} })).toEqual({
      specName: "spec-b",
      memory: {},
    });
    expect(
      memoryFragmentFromIr({
        name: "spec-c",
        memory: { enabled: true, autoRecall: true, recallK: 4, autoCapture: true },
      }),
    ).toEqual({
      specName: "spec-c",
      memory: { enabled: true, autoRecall: true, recallK: 4, autoCapture: true },
    });
  });

  test("the fragment is JSON-serializable and round-trips", () => {
    const fragment = memoryFragmentFromIr({
      name: "spec-d",
      memory: { autoRecall: true, autoCaptureThreshold: 2 },
    });
    expect(JSON.parse(JSON.stringify(fragment))).toEqual(fragment);
  });
});

describe("structured recall items beside the lines", () => {
  test("fact store: the lines equal the items' texts, each item naming its entry and score", async () => {
    const { deps: d } = deps();
    const wired = await wireMemory({ specName: "items-fact", memory: { autoRecall: true } }, d);
    await wired.stores.memory?.remember("the deploy password lives in vault");
    await wired.stores.memory?.remember("the deploy window is on Fridays");
    const seam = wired.options.memory;
    const lines = (await seam?.recall?.("deploy", 5)) ?? [];
    const items = (await seam?.recallItems?.("deploy", 5)) ?? [];
    expect(lines.length).toBe(2);
    expect(items.map((i) => i.text)).toEqual(lines);
    const hits = (await wired.stores.memory?.recall("deploy", 5)) ?? [];
    // The spec names the store, as Recall's own report does.
    expect(items.map((i) => i.ref)).toEqual(
      hits.map((h) => ({
        store: "fact",
        backend: "local",
        spec: "items-fact",
        localId: h.entry.id,
      })),
    );
    expect(items.map((i) => i.score)).toEqual(hits.map((h) => h.score));
  });

  test("local wiki fold: wiki items name the article's slug and version after the fact items", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory(
      {
        specName: "items-wiki",
        memory: { autoRecall: true, wiki: { enabled: true, autoRecall: true, recallK: 2 } },
      },
      d,
    );
    await wired.stores.memory?.remember("csv files use commas in the US");
    const wikiWrite = catalog.registered.find((t) => t.name === "wiki_write");
    for (const body of ["EU locales use semicolons.", "EU locales use semicolon-delimited CSV."]) {
      await wikiWrite?.execute({ slug: "csv-delimiters", title: "CSV delimiters", body });
    }
    const seam = wired.options.memory;
    const lines = (await seam?.recall?.("csv delimiters", 5)) ?? [];
    const items = (await seam?.recallItems?.("csv delimiters", 5)) ?? [];
    expect(items.map((i) => i.text)).toEqual(lines);
    const wikiHit = (await wired.stores.wiki?.recall("csv delimiters", 2))?.[0];
    expect(wikiHit).toBeDefined();
    expect(items.map((i) => i.ref?.store)).toEqual(["fact", "wiki"]);
    expect(items[1]?.ref).toEqual({
      store: "wiki",
      backend: "local",
      spec: "items-wiki",
      localId: "csv-delimiters",
      version: wikiHit?.ref.version as number,
    });
    expect(wikiHit?.ref.version).toBe(2);
  });

  test("foldWikiRecall combines items the way it combines lines, with no ref for a seam that has only lines", async () => {
    const calls: string[] = [];
    const base: MemorySeam = {
      recall: async () => {
        calls.push("base");
        return ["base line"];
      },
    };
    const wiki = {
      recall: async () => {
        calls.push("wiki-lines");
        return ["[wiki:a] A — x"];
      },
      recallItems: async () => {
        calls.push("wiki-items");
        return [
          {
            text: "[wiki:a] A — x",
            ref: { store: "wiki", backend: "local", localId: "a" },
          } as const,
        ];
      },
    };
    const folded = foldWikiRecall(base, wiki, 3);
    const lines = (await folded?.recall?.("q", 2)) ?? [];
    const items = (await folded?.recallItems?.("q", 2)) ?? [];
    expect(lines).toEqual(["base line", "[wiki:a] A — x"]);
    expect(items).toEqual([
      { text: "base line", ref: null },
      { text: "[wiki:a] A — x", ref: { store: "wiki", backend: "local", localId: "a" } },
    ]);
    // Each fold queries each ranker once per call, through the structured seam.
    expect(calls).toEqual(["base", "wiki-items", "base", "wiki-items"]);
  });

  test("session recall: an index record whose id is a session id is a session ref; another is none", async () => {
    const { deps: d } = deps();
    const indexDir = join(tmp, ".crewhaus", "sessions-index");
    mkdirSync(indexDir, { recursive: true });
    for (const sessionId of ["sess_0123456789abcdef", "sess-legacy"]) {
      writeFileSync(
        join(indexDir, `${sessionId}.json`),
        `${JSON.stringify({
          schemaVersion: 1,
          sessionId,
          turnCount: 1,
          toolsUsed: [],
          ratings: { positive: 0, negative: 0 },
          outcome: `shipped the csv export (${sessionId})`,
          keyFacts: [],
          hadError: false,
          summarizedAt: "2026-07-15T09:00:00.000Z",
        })}\n`,
      );
    }
    const wired = await wireMemory(
      { specName: "items-sessions", memory: { autoRecall: false, sessionRecall: true } },
      d,
    );
    const seam = wired.options.memory;
    const lines = (await seam?.recall?.("csv export", 5)) ?? [];
    const items = (await seam?.recallItems?.("csv export", 5)) ?? [];
    expect(items.map((i) => i.text)).toEqual(lines);
    expect(lines).toHaveLength(2);
    const byText = (id: string) => items.find((i) => i.text.includes(`(${id})`))?.ref;
    expect(byText("sess_0123456789abcdef")).toEqual({
      store: "session",
      backend: "local",
      localId: "sess_0123456789abcdef",
    });
    expect(byText("sess-legacy")).toBeNull();
  });
});

describe("runtime-core assignability pin", () => {
  test("wired.options spreads into RunChatLoopOptions (compile-time pin)", async () => {
    const { deps: d } = deps();
    const wired = await wireMemory(
      { specName: "pin-spec", memory: { autoRecall: true }, continuity: {} },
      d,
    );
    // The load-bearing assertion is the ASSIGNMENT typechecking: the seam
    // types this package exports must stay assignable to runtime-core's.
    const opts: RunChatLoopOptions = {
      model: "claude-sonnet-4-6",
      instructions: "pin",
      ...wired.options,
    };
    const memorySeam: RunChatLoopOptions["memory"] = wired.options.memory as MemorySeam;
    // The structured recall seam is runtime-core's option, item for item.
    const recallItems: NonNullable<RunChatLoopOptions["memory"]>["recallItems"] =
      wired.options.memory?.recallItems;
    expect(recallItems).toBeDefined();
    const continuitySeam: RunChatLoopOptions["continuity"] = wired.options
      .continuity as ContinuitySeam;
    const handoffInput: HandoffInput = {
      plan: null,
      ledger: [],
      sessionId: SESSION_ID,
      stopReason: "complete",
    };
    await wired.options.continuity?.onHandoff?.(handoffInput);
    expect(opts.memory).toBe(memorySeam);
    expect(opts.continuity).toBe(continuitySeam);
  });
});

describe("event seam", () => {
  test("plan and wiki mutations flow through one injected appendEvent", async () => {
    const events: Array<{ kind: string }> = [];
    const { deps: d, catalog } = deps({
      appendEvent: (e) => {
        events.push({ kind: e.kind });
      },
    });
    await wireMemory({ specName: "events", memory: { wiki: {} }, continuity: {} }, d);
    const planUpdate = catalog.registered.find((t) => t.name === "PlanUpdate");
    await planUpdate?.execute({ action: "create", title: "Event plan" });
    const wikiWrite = catalog.registered.find((t) => t.name === "wiki_write");
    await wikiWrite?.execute({ slug: "e", title: "E", body: "body" });
    expect(events.map((e) => e.kind)).toEqual(["plan_update", "wiki_write"]);
  });
});

describe("status lines (interpreter parity)", () => {
  test("deps.log receives the wired lines; absent log stays silent", async () => {
    const lines: string[] = [];
    const { deps: d } = deps({ log: (l) => lines.push(l) });
    await wireMemory(
      { specName: "log-spec", memory: { autoRecall: true, wiki: {} }, continuity: {} },
      d,
    );
    expect(lines.some((l) => l.includes("[memory] Remember/Recall/MemoryForget wired"))).toBe(true);
    expect(lines.some((l) => l.includes("[memory] continuity on"))).toBe(true);
    expect(lines.some((l) => l.includes("[memory] wiki on"))).toBe(true);
  });
});

describe("PR 11 — fragment extensions (backend/ttlMs/wiki + continuity)", () => {
  test("memoryFragmentFromIr carries the §9 memory extensions field-by-field", () => {
    expect(
      memoryFragmentFromIr({
        name: "spec-e",
        memory: {
          backend: "file",
          ttlMs: 7_776_000_000,
          autoRecall: true,
          wiki: {
            enabled: true,
            recallK: 6,
            embedder: "mock/deterministic",
            autoRecall: true,
            requireSources: true,
          },
        },
      }),
    ).toEqual({
      specName: "spec-e",
      memory: {
        backend: "file",
        ttlMs: 7_776_000_000,
        autoRecall: true,
        wiki: {
          enabled: true,
          recallK: 6,
          embedder: "mock/deterministic",
          autoRecall: true,
          requireSources: true,
        },
      },
    });
  });

  test("memoryFragmentFromIr carries the resolved IrContinuity (presence = enabled)", () => {
    expect(
      memoryFragmentFromIr({
        name: "spec-f",
        continuity: {
          plan: true,
          proof: "ladder",
          ledger: true,
          handoff: true,
          scope: "spec",
          focusMaxChars: 2048,
        },
      }),
    ).toEqual({
      specName: "spec-f",
      continuity: {
        plan: true,
        proof: "ladder",
        ledger: true,
        handoff: true,
        scope: "spec",
        focusMaxChars: 2048,
      },
    });
    expect(memoryFragmentFromIr({ name: "spec-g" })).toEqual({ specName: "spec-g" });
  });
});

describe("PR 11 — wiki auto-recall fusion (§3.4/§9)", () => {
  test("wiki.autoRecall fuses top-recallK wiki hits into the memory seam", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory(
      {
        specName: "wiki-fuse",
        memory: { autoRecall: true, wiki: { enabled: true, autoRecall: true, recallK: 2 } },
      },
      d,
    );
    const wikiWrite = catalog.registered.find((t) => t.name === "wiki_write");
    await wikiWrite?.execute({
      slug: "csv-delimiters",
      title: "CSV delimiter conventions",
      body: "EU locales conventionally use semicolon-delimited CSV.",
    });
    const seam = wired.options.memory;
    expect(seam?.autoRecall).toBe(true);
    const lines = await seam?.recall?.("csv delimiter conventions", 5);
    expect(lines?.some((l) => l.startsWith("[wiki:csv-delimiters]"))).toBe(true);
    expect(lines?.some((l) => l.includes("semicolon-delimited"))).toBe(true);
  });

  test("wiki.autoRecall turns the seam on even when the fact store's is off", async () => {
    const { deps: d } = deps();
    const wired = await wireMemory(
      { specName: "wiki-only-recall", memory: { wiki: { enabled: true, autoRecall: true } } },
      d,
    );
    expect(wired.options.memory?.autoRecall).toBe(true);
    expect(wired.options.memory?.recall).toBeDefined();
  });

  test("without wiki.autoRecall the seam is untouched (fact recall only)", async () => {
    const { deps: d } = deps();
    const wired = await wireMemory(
      { specName: "wiki-no-fuse", memory: { autoRecall: true, wiki: { enabled: true } } },
      d,
    );
    const lines = await wired.options.memory?.recall?.("anything", 3);
    expect(lines?.every((l) => !l.startsWith("[wiki:"))).toBe(true);
  });
});

describe("continuity.proof reaches tool-plan's proofMode (design/0.8.0 §6.3)", () => {
  function tool(registered: readonly RegisteredTool[], name: string): RegisteredTool {
    const found = registered.find((t) => t.name === name);
    if (found === undefined) throw new Error(`${name} not registered`);
    return found;
  }

  test("no mode prints a boot note — the pre-0.8.0 degrade note is gone", async () => {
    for (const proof of ["require", "off", "ladder", undefined] as const) {
      const lines: string[] = [];
      const { deps: d } = deps({ log: (l) => lines.push(l) });
      await wireMemory(
        {
          specName: `proof-${proof ?? "absent"}`,
          continuity: proof !== undefined ? { proof } : {},
        },
        d,
      );
      expect(lines.some((l) => l.includes("carried but not enforced"))).toBe(false);
      expect(lines.some((l) => l.includes("continuity.proof"))).toBe(false);
    }
  });

  test("each mode reaches the registered tools (their descriptions are the mode's)", async () => {
    const descriptionFor = async (proof: "ladder" | "require" | "off" | undefined) => {
      const { deps: d, catalog } = deps();
      await wireMemory(
        { specName: `desc-${proof ?? "absent"}`, continuity: proof !== undefined ? { proof } : {} },
        d,
      );
      return tool(catalog.registered, "PlanComplete").description;
    };
    const ladder = await descriptionFor("ladder");
    expect(await descriptionFor(undefined)).toBe(ladder);
    expect(ladder).toContain("machine-checked");
    expect(await descriptionFor("require")).toContain("ONLY way a step completes");
    expect(await descriptionFor("off")).toContain("RECORDED as unverified refs");
  });

  test("off: PlanComplete proves with no event log; the tail and handoff say proven (unverified)", async () => {
    const { deps: d, catalog } = deps({ sessionScope: SESSION_ID });
    const wired = await wireMemory({ specName: "proof-off", continuity: { proof: "off" } }, d);
    await tool(catalog.registered, "PlanUpdate").execute({
      action: "create",
      title: "release",
      steps: ["deploy", "announce"],
    });
    expect(
      await tool(catalog.registered, "PlanComplete").execute({
        step: 1,
        evidence: [{ toolUseId: "tu_ghost" }],
      }),
    ).toContain("proven (unverified)");

    const tail = await wired.options.continuity?.loadPlan();
    expect(tail).toContain("1. [proven (unverified)] deploy");
    expect(tail).toContain("2. [open] announce");

    await wired.options.continuity?.onHandoff?.({
      plan: tail ?? null,
      ledger: [],
      sessionId: SESSION_ID,
      stopReason: "complete",
    });
    const handoff = readFileSync(
      join(tmp, ".crewhaus", "state", "proof-off", "handoff.md"),
      "utf8",
    );
    expect(handoff).toContain("plan-0001 — release (1/2 steps proven, 1 unverified)");
    expect(handoff).toContain(
      `1. [proven (unverified)] deploy — cited, not verified: tu_ghost (${SESSION_ID})`,
    );
    // Nothing pinned: there is no transcript to keep alive.
    expect(existsSync(join(tmp, ".crewhaus", "retention.json"))).toBe(false);
  }, 20_000);

  test("require: a goal cannot reach its target unproven; claimed stays free", async () => {
    const { deps: d, catalog } = deps();
    const wired = await wireMemory(
      { specName: "proof-require", continuity: { proof: "require" } },
      d,
    );
    await expect(
      tool(catalog.registered, "GoalWrite").execute({ title: "adoption", target: 10, current: 10 }),
    ).rejects.toThrow("cannot start at its target");
    await tool(catalog.registered, "GoalWrite").execute({ title: "adoption", target: 10 });
    await expect(
      tool(catalog.registered, "GoalUpdate").execute({ goalId: "goal-0001", current: 10 }),
    ).rejects.toThrow("goal-0001 is open, not proven");

    await tool(catalog.registered, "PlanUpdate").execute({
      action: "create",
      title: "p",
      steps: ["a"],
    });
    expect(
      await tool(catalog.registered, "PlanUpdate").execute({
        action: "set_step_status",
        step: 1,
        status: "claimed",
      }),
    ).toContain("plan-0001 is not complete: step 1 is claimed, not proven");
    expect((await wired.stores.continuity?.getPlan("plan-0001"))?.steps[0]?.status).toBe("claimed");
  }, 20_000);

  test("ladder (explicit or absent): an unresolvable toolUseId is still rejected", async () => {
    for (const proof of ["ladder", undefined] as const) {
      const { deps: d, catalog } = deps({ sessionScope: SESSION_ID });
      await wireMemory(
        {
          specName: `proof-l-${proof ?? "absent"}`,
          continuity: proof !== undefined ? { proof } : {},
        },
        d,
      );
      await tool(catalog.registered, "PlanUpdate").execute({
        action: "create",
        title: "p",
        steps: ["a"],
      });
      await expect(
        tool(catalog.registered, "PlanComplete").execute({
          step: 1,
          evidence: [{ toolUseId: "tu_ghost" }],
        }),
      ).rejects.toThrow("no verified evidence for tu_ghost");
    }
  }, 20_000);

  test("spec → IR → fragment → tools: memoryFragmentFromIr carries the mode end to end", async () => {
    const fragment = memoryFragmentFromIr({
      name: "proof-ir",
      continuity: {
        plan: true,
        proof: "off",
        ledger: true,
        handoff: true,
        scope: "spec",
      },
    });
    expect(fragment.continuity?.proof).toBe("off");
    const { deps: d, catalog } = deps();
    await wireMemory(fragment, d);
    expect(tool(catalog.registered, "PlanComplete").description).toContain("RECORDED");
  });

  test("require: what the tools still call unproven stays open in the tail and handoff.md", async () => {
    // Session 1 under `off` proves two steps and a goal by assertion; session
    // 2 reopens the same store under `require`, where the tools say all of it
    // still needs a verified proof (design/0.8.0 §6.3).
    const offWiring = deps({ sessionScope: SESSION_ID });
    const off = await wireMemory(
      { specName: "proof-switch", continuity: { proof: "off" } },
      offWiring.deps,
    );
    const offTool = (name: string) => tool(offWiring.catalog.registered, name);
    await offTool("PlanUpdate").execute({
      action: "create",
      title: "release",
      steps: ["build", "deploy", "announce"],
    });
    await offTool("PlanUpdate").execute({ action: "set_active", planId: "plan-0001" });
    await offTool("PlanComplete").execute({ step: 1, evidence: [{ toolUseId: "tu_a" }] });
    await offTool("PlanComplete").execute({ step: 2, evidence: [{ toolUseId: "tu_b" }] });
    await offTool("GoalWrite").execute({ title: "ship it" });
    await offTool("GoalUpdate").execute({
      goalId: "goal-0001",
      status: "proven",
      evidence: [{ toolUseId: "tu_c" }],
    });
    // Under off the asserted goal is done: the tail leaves it out.
    expect(await off.options.continuity?.loadPlan()).not.toContain("goal-0001");

    const { deps: d, catalog } = deps({ sessionScope: SESSION_ID });
    const req = await wireMemory({ specName: "proof-switch", continuity: { proof: "require" } }, d);
    await tool(catalog.registered, "PlanUpdate").execute({
      action: "set_step_status",
      step: 3,
      status: "claimed",
    });
    expect(await tool(catalog.registered, "GoalList").execute({})).toBe(
      "- goal-0001 [proven (unverified)] ship it",
    );

    const tail = await req.options.continuity?.loadPlan();
    expect(tail).toContain("goals:\n- goal-0001 [proven (unverified)] ship it");
    expect(await req.options.continuity?.onPlanDirty?.()).toBe(tail);

    await req.options.continuity?.onHandoff?.({
      plan: tail ?? null,
      ledger: [],
      sessionId: SESSION_ID,
      stopReason: "complete",
    });
    const handoff = readFileSync(
      join(tmp, ".crewhaus", "state", "proof-switch", "handoff.md"),
      "utf8",
    );
    expect(handoff).toContain("plan-0001 — release (0/3 steps proven, 2 unverified)");
    expect(handoff).toContain("## Goals\n\n- goal-0001 [proven (unverified)] ship it\n");
    expect(handoff).toContain(
      "## Next actions\n\n" +
        "1. Prove: build (plan-0001 step 1 is proven (unverified), not proven under continuity.proof: require)\n" +
        "2. Prove: deploy (plan-0001 step 2 is proven (unverified), not proven under continuity.proof: require)\n" +
        "3. Verify or redo: announce (plan-0001 step 3 is claimed but unproven)\n",
    );

    // The dream's handoff refresh renders under the same mode, so it does
    // not rewrite handoff.md back to the ladder's reading.
    rmSync(join(tmp, ".crewhaus", "state", "proof-switch", "handoff.md"));
    expect(
      await runDreamBootCatchUp(
        {
          specName: "proof-switch",
          memory: { dream: { everyMs: 86_400_000 } },
          continuity: { proof: "require" },
        },
        { cwd: tmp },
      ),
    ).toBe(DREAM_BOOT_CATCHUP_NOTE);
    const refreshed = readFileSync(
      join(tmp, ".crewhaus", "state", "proof-switch", "handoff.md"),
      "utf8",
    );
    expect(refreshed).toContain("## Goals\n\n- goal-0001 [proven (unverified)] ship it\n");
    expect(refreshed).toContain("1. Prove: build (plan-0001 step 1 is proven (unverified)");
  }, 20_000);

  test("a hand-built fragment with a mode that does not exist fails loudly", async () => {
    const { deps: d } = deps();
    await expect(
      wireMemory(
        {
          specName: "proof-typo",
          continuity: { proof: "strict" as unknown as "require" },
        },
        d,
      ),
    ).rejects.toThrow('proofMode "strict" is not one of ladder | require | off');
  });
});

describe("PR 11 — deps.sessionRootDir override (§7.2 eval isolation)", () => {
  test("the capture path reads transcripts from the overridden session root", async () => {
    const sessionRoot = join(tmp, "custom-sessions");
    writeSessionLog(sessionRoot, SESSION_ID);
    const { deps: d } = deps({ sessionRootDir: sessionRoot });
    const wired = await wireMemory(
      { specName: "session-root-override", memory: { autoCapture: true } },
      d,
    );
    await wired.options.memory?.onCapture?.(3, SESSION_ID);
    const factsPath = join(tmp, ".crewhaus", "memories", "session-root-override.jsonl");
    expect(existsSync(factsPath)).toBe(true);
    expect(readFileSync(factsPath, "utf-8")).toContain("semicolon-delimited");
  });
});

// Fragment shape sanity: the type is what PR 11's IR lowering targets.
const _fragmentShape: MemoryWiringFragment = {
  specName: "shape",
  memory: {
    enabled: true,
    backend: "file",
    ttlMs: 1000,
    autoCapture: true,
    autoCaptureThreshold: 2,
    autoRecall: true,
    recallK: 5,
    wiki: { enabled: true, embedder: "mock/deterministic", requireSources: true },
  },
  continuity: {
    enabled: true,
    plan: true,
    ledger: true,
    handoff: true,
    scope: "spec",
    focusMaxChars: 4096,
  },
};
void _fragmentShape;

// ---------------------------------------------------------------------------
// PR 14 — dream (design §6)
// ---------------------------------------------------------------------------

describe("PR 14 — dream fragment threading", () => {
  test("memoryFragmentFromIr carries the dream block (declared fields only)", () => {
    const fragment = memoryFragmentFromIr({
      name: "dreamer",
      memory: {
        autoRecall: true,
        dream: { everyMs: 86_400_000, mode: "full", budgetUsd: 0.5 },
      },
    });
    expect(fragment.memory?.dream).toEqual({
      everyMs: 86_400_000,
      mode: "full",
      budgetUsd: 0.5,
    });
    // JSON-serializable — emitters stringify it into bundles.
    expect(JSON.parse(JSON.stringify(fragment))).toEqual(fragment);
    const without = memoryFragmentFromIr({ name: "plain", memory: { autoRecall: true } });
    expect(without.memory !== undefined && "dream" in without.memory).toBe(false);
  });
});

describe("PR 14 — /dream + dream skill join the gated set when configured", () => {
  const DREAM_FRAGMENT: MemoryWiringFragment = {
    specName: "dreamer",
    memory: { dream: { everyMs: 86_400_000, mode: "full", budgetUsd: 0.5 } },
    continuity: {},
  };

  test("dream configured → /dream command and dream skill are wired", async () => {
    const { deps: d } = deps();
    const wired = await wireMemory(DREAM_FRAGMENT, d);
    expect(wired.options.slashCommands?.has("dream")).toBe(true);
    expect(wired.options.skills?.some((s) => s.name === "dream")).toBe(true);
    // The learning-loop set stays out (PR 17).
    expect(wired.options.slashCommands?.has("study")).toBe(false);
    expect(wired.options.skills?.some((s) => s.name === "learning-loop")).toBe(false);
  });

  test("no dream block → /dream and the dream skill stay excluded", async () => {
    const { deps: d } = deps();
    const wired = await wireMemory({ specName: "plain", memory: {}, continuity: {} }, d);
    expect(wired.options.slashCommands?.has("dream")).toBe(false);
    expect(wired.options.skills?.some((s) => s.name === "dream")).toBe(false);
  });
});

describe("PR 14 — wireDream / runDreamBootCatchUp / createDreamJanitorStep", () => {
  const NOW = new Date("2026-07-13T19:04:12.000Z");
  const DAY = 86_400_000;
  const DREAM_FRAGMENT: MemoryWiringFragment = {
    specName: "dreamer",
    memory: { dream: { everyMs: DAY } },
    continuity: {},
  };

  test("wireDream constructs an engine rooted under <cwd>/.crewhaus; null without dream", () => {
    const wired = wireDream(DREAM_FRAGMENT, { cwd: tmp, now: () => NOW });
    expect(wired).not.toBeNull();
    expect(wired?.engine.stateDir()).toBe(join(tmp, ".crewhaus", "dream", "dreamer"));
    expect(wired?.engine.config).toEqual({ everyMs: DAY, mode: "full", budgetUsd: 0 });
    expect(wireDream({ specName: "plain", memory: {} }, { cwd: tmp })).toBeNull();
    expect(
      wireDream(
        { specName: "off", memory: { enabled: false, dream: { everyMs: DAY } } },
        { cwd: tmp },
      ),
    ).toBeNull();
  });

  test("boot catch-up: overdue → phase 1 + the exact §6.3 note; then quiet", async () => {
    const first = await runDreamBootCatchUp(DREAM_FRAGMENT, { cwd: tmp, now: () => NOW });
    expect(first).toBe(DREAM_BOOT_CATCHUP_NOTE);
    expect(first).toBe(
      "[dream] overdue — deterministic pass done; run 'crewhaus dream' for full consolidation",
    );
    // State was written; the same boot within the cadence is silent.
    const second = await runDreamBootCatchUp(DREAM_FRAGMENT, { cwd: tmp, now: () => NOW });
    expect(second).toBeNull();
    // No dream block → always null.
    expect(await runDreamBootCatchUp({ specName: "plain" }, { cwd: tmp })).toBeNull();
  });

  test("boot catch-up NEVER runs the model phase (§6.3: zero unattended spend)", async () => {
    let modelCalls = 0;
    const note = await runDreamBootCatchUp(
      {
        specName: "dreamer",
        memory: { dream: { everyMs: DAY, mode: "full", budgetUsd: 5 } },
      },
      {
        cwd: tmp,
        now: () => NOW,
        modelPhase: {
          model: "claude-haiku-4-5",
          run: async () => {
            modelCalls += 1;
            return {};
          },
        },
      },
    );
    expect(note).toBe(DREAM_BOOT_CATCHUP_NOTE);
    expect(modelCalls).toBe(0);
  });

  test("janitor step: due-checked, runs once, then skips; null without dream", async () => {
    const step = createDreamJanitorStep(DREAM_FRAGMENT, { cwd: tmp, now: () => NOW, env: {} });
    expect(step).not.toBeNull();
    expect(step?.name).toBe("dream_consolidation");
    const first = await step?.run();
    expect(first?.status).toBe("ok");
    const second = await step?.run();
    expect(second?.status).toBe("skipped");
    expect(createDreamJanitorStep({ specName: "plain" }, { cwd: tmp, env: {} })).toBeNull();
  });

  test("janitor step (managed): enumerates tenants per run, deterministic only", async () => {
    const tenantsRoot = join(tmp, "tenants");
    mkdirSync(join(tenantsRoot, "acme", "sessions"), { recursive: true });
    mkdirSync(join(tenantsRoot, "globex", "sessions"), { recursive: true });
    let modelCalls = 0;
    const step = createDreamJanitorStep(
      { specName: "dreamer", memory: { dream: { everyMs: DAY, mode: "full", budgetUsd: 5 } } },
      {
        cwd: tmp,
        tenantsRootDir: tenantsRoot,
        env: {},
        now: () => NOW,
        modelPhase: {
          model: "claude-haiku-4-5",
          run: async () => {
            modelCalls += 1;
            return {};
          },
        },
      },
    );
    const outcome = await step?.run();
    expect(outcome?.status).toBe("ok");
    expect(outcome?.detail).toContain("2/2 tenant(s)");
    // The model phase never runs from a multi-tenant janitor.
    expect(modelCalls).toBe(0);
    // Per-tenant state landed under each tenant root.
    expect(existsSync(join(tenantsRoot, "acme", "dream", "dreamer", "state.json"))).toBe(true);
    expect(existsSync(join(tenantsRoot, "globex", "dream", "dreamer", "state.json"))).toBe(true);
    // Second tick: nothing due.
    const second = await step?.run();
    expect(second?.status).toBe("skipped");
  });

  test("CREWHAUS_DREAM=0 disables the composed step", async () => {
    const step = createDreamJanitorStep(DREAM_FRAGMENT, {
      cwd: tmp,
      env: { CREWHAUS_DREAM: "0" },
      now: () => NOW,
    });
    const outcome = await step?.run();
    expect(outcome?.status).toBe("skipped");
    expect(outcome?.detail).toBe("CREWHAUS_DREAM=0");
  });
});
