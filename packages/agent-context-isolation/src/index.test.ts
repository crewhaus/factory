import { describe, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createAbortTree } from "@crewhaus/abort-controller";
import { DEFAULT_PRICING } from "@crewhaus/cost-tracker";
import { createSpendMeter } from "@crewhaus/cost-tracker/spend";
import { type EventLog, openEventLog } from "@crewhaus/event-log";
import { type RuleSet, emptyRuleSet } from "@crewhaus/permission-engine";
import {
  type PeopleRule,
  createRunContext,
  runWithScope,
  tagPeopleContent,
} from "@crewhaus/run-context";
import { createStore } from "@crewhaus/state-store";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import { Glob } from "bun";
import {
  type ParentRunHandle,
  type RuntimeBridge,
  type SubAgentDefinition,
  createIsolatedContext,
  foldSubAgentOverlay,
  projectParentHandle,
  subAgentDefinitionFromIr,
  subAgentProfileAllowlist,
} from "./index.js";

function newTempRoot(): string {
  return mkdtempSync(join(tmpdir(), "agent-context-isolation-"));
}

async function makeParent(rootDir: string): Promise<{
  parent: ParentRunHandle;
  parentLog: EventLog;
  cleanup: () => void;
}> {
  const ac = new AbortController();
  const runContext = createRunContext({ abortSignal: ac.signal });
  const eventLog = await openEventLog(runContext.sessionId, { rootDir });
  const rules: RuleSet = { ...emptyRuleSet };
  const parent: ParentRunHandle = {
    runContext,
    eventLog,
    permissionMode: "default",
    permissionRules: rules,
    tools: [] as ReadonlyArray<RegisteredTool>,
    model: "claude-haiku-4-5-20251001",
    maxTokens: 1024,
    sessionRootDir: rootDir,
  };
  return {
    parent,
    parentLog: eventLog,
    cleanup: () => ac.abort(),
  };
}

describe("createIsolatedContext", () => {
  test("a child's sinks are bound by the profile notes its parent was given, before and after it starts", async () => {
    const root = newTempRoot();
    try {
      const { parent } = await makeParent(root);
      tagPeopleContent(parent.runContext, ["vegan"]);
      const child = await createIsolatedContext(parent, {
        name: "test-child",
        instructions: "child instructions",
        tools: [],
      });
      expect(child.runContext.peopleLineage?.get("vegan")).toBe("people");
      tagPeopleContent(parent.runContext, ["allergic to tree nuts"]);
      expect(child.runContext.peopleLineage?.get("allergic to tree nuts")).toBe("people");
      await child.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("mints a fresh runId and sessionId distinct from parent", async () => {
    const root = newTempRoot();
    try {
      const { parent } = await makeParent(root);
      const child = await createIsolatedContext(parent, {
        name: "test-child",
        instructions: "child instructions",
        tools: [],
      });
      expect(child.runContext.runId).not.toBe(parent.runContext.runId);
      expect(child.runContext.sessionId).not.toBe(parent.runContext.sessionId);
      expect(child.sessionId).toBe(child.runContext.sessionId);
      expect(child.sessionId).toMatch(/^sess_[0-9a-f]{16}$/);
      expect(child.toolResultDir).toBe(`.crewhaus/tool-results/${child.runContext.runId}`);
      // v0.3.0 §7.1 / Track 10 — the child's identity is stamped at mint
      // time so child-attributed writes (plan_update, wiki_write, audit
      // entries) record which sub-agent acted.
      expect(child.runContext.agentIdentity).toEqual({ subAgentId: "test-child" });
      expect(parent.runContext.agentIdentity).toBeUndefined();
      await child.close();
      await parent.eventLog.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the child's bus is rooted under the span the caller names, else the parent's current span", async () => {
    const root = newTempRoot();
    try {
      const { parent } = await makeParent(root);
      const subAgentSpan = parent.runContext.eventBus.envelope().spanId;
      const named = await createIsolatedContext(parent, {
        name: "named",
        instructions: "i",
        tools: [],
        parentSpanId: subAgentSpan,
      });
      expect(named.runContext.eventBus.rootParentSpanId).toBe(subAgentSpan);
      expect(named.runContext.eventBus.traceId).toBe(parent.runContext.eventBus.traceId);
      const unnamed = await createIsolatedContext(parent, {
        name: "unnamed",
        instructions: "i",
        tools: [],
      });
      expect(unnamed.runContext.eventBus.rootParentSpanId).toBe(
        parent.runContext.eventBus.currentSpanId,
      );
      await named.close();
      await unnamed.close();
      await parent.eventLog.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("aborting the parent cascades to the child's abortTree", async () => {
    const root = newTempRoot();
    try {
      const ac = new AbortController();
      const runContext = createRunContext({ abortSignal: ac.signal });
      const eventLog = await openEventLog(runContext.sessionId, { rootDir: root });
      const parent: ParentRunHandle = {
        runContext,
        eventLog,
        permissionMode: "default",
        permissionRules: { ...emptyRuleSet },
        tools: [],
        model: "test-model",
        maxTokens: 1024,
        sessionRootDir: root,
      };
      const child = await createIsolatedContext(parent, {
        name: "abort-child",
        instructions: "irrelevant",
        tools: [],
      });
      expect(child.abortTree.signal.aborted).toBe(false);
      ac.abort(new Error("parent shutdown"));
      // Allow the listener microtask to run.
      await Promise.resolve();
      expect(child.abortTree.signal.aborted).toBe(true);
      await child.close();
      await eventLog.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the stop of the call that started it reaches the child, and so does the end of the parent's run", async () => {
    const root = newTempRoot();
    try {
      for (const stopped of ["call", "run"] as const) {
        const run = createAbortTree();
        const runContext = createRunContext({ abortSignal: run.signal });
        const eventLog = await openEventLog(runContext.sessionId, { rootDir: root });
        const call = run.child();
        const child = await createIsolatedContext(
          {
            runContext,
            abortSignal: call.signal,
            eventLog,
            permissionMode: "default",
            permissionRules: { ...emptyRuleSet },
            tools: [],
            model: "test-model",
            maxTokens: 1024,
            sessionRootDir: root,
          },
          { name: "stopped-child", instructions: "irrelevant", tools: [] },
        );
        expect(child.runContext.abortSignal.aborted).toBe(false);
        (stopped === "call" ? call : run).abort(new Error("stop"));
        expect([stopped, child.runContext.abortSignal.aborted]).toEqual([stopped, true]);
        expect(run.signal.aborted).toBe(stopped === "run");
        await child.close();
        await eventLog.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("aborting the child does NOT abort the parent", async () => {
    const root = newTempRoot();
    try {
      const { parent, parentLog } = await makeParent(root);
      const child = await createIsolatedContext(parent, {
        name: "rev-abort",
        instructions: "irrelevant",
        tools: [],
      });
      child.abortTree.abort(new Error("child cancelled"));
      await Promise.resolve();
      expect(child.abortTree.signal.aborted).toBe(true);
      expect(parent.runContext.abortSignal.aborted).toBe(false);
      await child.close();
      await parentLog.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("child state-store is independent from any parent state", async () => {
    const root = newTempRoot();
    try {
      const { parent, parentLog } = await makeParent(root);
      const childA = await createIsolatedContext(parent, {
        name: "isolation-a",
        instructions: "x",
        tools: [],
      });
      const childB = await createIsolatedContext(parent, {
        name: "isolation-b",
        instructions: "x",
        tools: [],
      });
      childA.state.set({ a: 1 });
      childB.state.set({ b: 2 });
      expect(childA.state.get()).toEqual({ a: 1 });
      expect(childB.state.get()).toEqual({ b: 2 });
      // No cross-talk.
      expect(childB.state.get()["a"]).toBeUndefined();
      expect(childA.state.get()["b"]).toBeUndefined();
      await childA.close();
      await childB.close();
      await parentLog.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("child's event log writes to a different file than the parent's", async () => {
    const root = newTempRoot();
    try {
      const { parent, parentLog } = await makeParent(root);
      const child = await createIsolatedContext(parent, {
        name: "logs",
        instructions: "x",
        tools: [],
      });

      await child.eventLog.append({
        kind: "user_message",
        payload: { content: "child says hi" },
      });
      await parent.eventLog.append({
        kind: "user_message",
        payload: { content: "parent says hi" },
      });

      // Each log only contains its own message.
      const childEvents: unknown[] = [];
      for await (const ev of child.eventLog.read()) childEvents.push(ev);
      const parentEvents: unknown[] = [];
      for await (const ev of parent.eventLog.read()) parentEvents.push(ev);

      expect(childEvents).toHaveLength(1);
      expect(parentEvents).toHaveLength(1);
      expect(JSON.stringify(childEvents[0])).toContain("child says hi");
      expect(JSON.stringify(parentEvents[0])).toContain("parent says hi");

      await child.close();
      await parentLog.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a failed openEventLog does not leak an abort listener on the parent signal", async () => {
    const root = newTempRoot();
    try {
      const ac = new AbortController();
      const runContext = createRunContext({ abortSignal: ac.signal });
      // Point sessionRootDir at a path *under* a regular file so the
      // openEventLog mkdirSync throws ENOTDIR — exercising the error path
      // without any network/clock dependence.
      const filePath = join(root, "not-a-dir");
      writeFileSync(filePath, "x");
      const badRoot = join(filePath, "nested");
      const parent: ParentRunHandle = {
        runContext,
        // A stub log so we never reach a real openEventLog for the parent.
        eventLog: {
          append: async () => {},
          read: () => (async function* () {})(),
          close: async () => {},
        } as EventLog,
        permissionMode: "default",
        permissionRules: { ...emptyRuleSet },
        tools: [],
        model: "test-model",
        maxTokens: 1024,
        sessionRootDir: badRoot,
      };

      const before = getEventListeners(ac.signal, "abort").length;
      await expect(
        createIsolatedContext(parent, {
          name: "leaky",
          instructions: "x",
          tools: [],
        }),
      ).rejects.toThrow();
      // The abortTree created before openEventLog must have been torn down,
      // dropping its listener back off the parent signal.
      const after = getEventListeners(ac.signal, "abort").length;
      expect(after).toBe(before);

      // And the parent itself is untouched — child teardown never cascades up.
      expect(ac.signal.aborted).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("child inherits parent.sessionRootDir when opts.sessionRootDir is omitted", async () => {
    const root = newTempRoot();
    try {
      const { parent, parentLog } = await makeParent(root);
      const child = await createIsolatedContext(parent, {
        name: "inherit-root",
        instructions: "x",
        tools: [],
      });
      // Append an event so the child's file actually materializes.
      await child.eventLog.append({
        kind: "user_message",
        payload: { content: "ping" },
      });
      // Confirm path resolution by re-opening the same id with the same root.
      const reopened = await openEventLog(child.sessionId, { rootDir: root });
      const events: unknown[] = [];
      for await (const ev of reopened.read()) events.push(ev);
      expect(events).toHaveLength(1);
      await reopened.close();
      await child.close();
      await parentLog.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 0.6.0 PR 11 — the ONE bridge → handle projection, the profile allowlist and
// the IR → runtime definition mapping (plan §7.7, §10.2).
// ---------------------------------------------------------------------------

describe("a sub-agent of a conversation that used profile notes", () => {
  type Child = Parameters<PeopleRule["childStarts"]>[0];
  const ruleWith = (childStarts: PeopleRule["childStarts"]): PeopleRule => ({
    touched: () => true,
    externalTool: () => "refuse",
    childStarts,
  });
  const opts = { name: "helper", instructions: "i", tools: [] };

  test("is recorded, by its conversation, its run and the run that starts it, before anything of it is on disk", async () => {
    const root = newTempRoot();
    try {
      const { parent, parentLog } = await makeParent(root);
      const before = readdirSync(root);
      const seen: { child: Child; files: string[] }[] = [];
      const child = await runWithScope(
        {
          peopleRule: ruleWith(async (started) => {
            await Promise.resolve();
            seen.push({ child: started, files: readdirSync(root) });
            return true;
          }),
        },
        () => createIsolatedContext(parent, opts),
      );
      expect(seen).toEqual([
        {
          child: {
            session: child.sessionId,
            run: child.runContext.runId,
            parent: parent.runContext.runId,
          },
          files: before,
        },
      ]);
      await child.eventLog.append({ kind: "user_message", payload: { content: "x" } });
      expect(readdirSync(root)).toContain(`${child.sessionId}.jsonl`);
      await child.close();
      await parentLog.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("that can't be recorded is not started: a plain sentence, no file and no listener left", async () => {
    const root = newTempRoot();
    try {
      const { parent, parentLog } = await makeParent(root);
      const signal = parent.runContext.abortSignal;
      if (signal === undefined) throw new Error("the parent has no signal");
      const before = [readdirSync(root), getEventListeners(signal, "abort").length];
      for (const childStarts of [
        async () => false,
        async () => {
          throw new Error("disk full");
        },
      ]) {
        const started = runWithScope({ peopleRule: ruleWith(childStarts) }, () =>
          createIsolatedContext(parent, opts),
        );
        await expect(started).rejects.toThrow(
          "The sub-agent was not started: this conversation uses private profile notes, and the sub-agent could not be recorded as part of it.",
        );
        expect([readdirSync(root), getEventListeners(signal, "abort").length]).toEqual(before);
      }
      await parentLog.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("is handed no people field: neither the bridge nor the handle has one", async () => {
    const root = newTempRoot();
    try {
      const { parent, parentLog } = await makeParent(root);
      const none: "people" extends keyof ParentRunHandle | keyof RuntimeBridge ? never : true =
        true;
      expect(none).toBe(true);
      const bridge = { ...parent, hooks: [], people: { project: async () => [] } };
      expect("people" in projectParentHandle(bridge as unknown as RuntimeBridge)).toBe(false);
      await parentLog.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("projectParentHandle (0.6.0 §10.2)", () => {
  test("copies every ParentRunHandle field — routing included — and none of the tool-only bridge fields", async () => {
    const root = newTempRoot();
    try {
      const { parent, parentLog } = await makeParent(root);
      const routing = {
        served: {
          model: "claude-haiku-4-5",
          wireModelId: "claude-haiku-4-5",
          profile: "fast",
          armId: "fast",
          fromPool: true,
        },
        budgetUsdMicros: 500_000,
      } as const;
      const approvals = {
        store: { persist: async () => {}, get: async () => null, resolve: async () => null },
      };
      const bridge: RuntimeBridge = {
        ...parent,
        abortSignal: new AbortController().signal,
        routing,
        memory: { autoRecall: true },
        skills: [],
        failureTaxonomy: [],
        continuity: { loadPlan: async () => null },
        provability: { level: "grounded", skill: "cite with [n]" },
        askMode: "pause",
        approvals: approvals as unknown as NonNullable<ParentRunHandle["approvals"]>,
        sandboxAvailable: true,
        hooks: [],
        subAgents: new Map(),
        spawnSubAgent: async () => {
          throw new Error("unused");
        },
        runState: createStore({}),
        parentSpanId: "0123456789abcdef",
        recordSpanClosed: async () => {},
        spend: createSpendMeter({ capMicros: 1_000, pricing: DEFAULT_PRICING }),
        pricing: DEFAULT_PRICING,
      };
      const handle = projectParentHandle(bridge);
      expect(handle.abortSignal).toBe(bridge.abortSignal);
      // The parent's spend meter and pricing reach the child as the same objects.
      expect(handle.spend).toBe(bridge.spend);
      expect(handle.pricing).toBe(DEFAULT_PRICING);
      expect(handle.routing).toBe(routing);
      expect(handle.model).toBe(parent.model);
      expect(handle.maxTokens).toBe(parent.maxTokens);
      expect(handle.memory).toBe(bridge.memory);
      expect(handle.skills).toBe(bridge.skills);
      expect(handle.failureTaxonomy).toBe(bridge.failureTaxonomy);
      expect(handle.continuity).toBe(bridge.continuity);
      // 0.8.0 §8 — the read-only provability seam reaches the child.
      expect(handle.provability).toBe(bridge.provability);
      expect(handle.askMode).toBe("pause");
      expect(handle.approvals).toBe(bridge.approvals);
      // 0.7.1 — a child runs against the parent's sandbox backend.
      expect(handle.sandboxAvailable).toBe(true);
      expect(handle.sessionRootDir).toBe(root);
      // The tool call's span and the span writer reach the spawner.
      expect(handle.parentSpanId).toBe("0123456789abcdef");
      expect(handle.recordSpanClosed).toBe(bridge.recordSpanClosed);
      for (const toolOnly of ["hooks", "subAgents", "spawnSubAgent", "crewMailbox", "runState"]) {
        expect(toolOnly in handle).toBe(false);
      }
      await parentLog.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a minimal bridge projects the minimal handle: optional fields are ABSENT, not undefined (the hand copy's key set)", async () => {
    const root = newTempRoot();
    try {
      const { parent, parentLog } = await makeParent(root);
      const handle = projectParentHandle({ ...parent, hooks: [] });
      expect(Object.keys(handle).sort()).toEqual(
        [
          "eventLog",
          "maxTokens",
          "model",
          "permissionMode",
          "permissionRules",
          "runContext",
          "sessionRootDir",
          "tools",
        ].sort(),
      );
      await parentLog.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("subAgentProfileAllowlist (0.6.0 §7.7 / §10.1)", () => {
  const base: SubAgentDefinition = { name: "h", description: "d", instructions: "i" };
  test("an allowlist yields exactly its profile names", () => {
    expect(
      subAgentProfileAllowlist(
        {
          ...base,
          model: "m",
          allowedProfiles: [
            { profile: "fast", model: "a" },
            { profile: "strong", model: "b" },
          ],
        },
        "parent",
      ),
    ).toEqual(["fast", "strong"]);
  });
  test("without one, the child's own identity: its profile name and model string", () => {
    expect(subAgentProfileAllowlist({ ...base, model: "m", modelProfile: "fast" }, "p")).toEqual([
      "fast",
      "m",
    ]);
    expect(subAgentProfileAllowlist({ ...base, model: "m" }, "p")).toEqual(["m"]);
  });
  test("with no model of its own, only the parent's model (what the child runs on)", () => {
    expect(subAgentProfileAllowlist(base, "parent-model")).toEqual(["parent-model"]);
  });
});

describe("subAgentDefinitionFromIr (0.6.0 §7.7)", () => {
  test("maps today's seven fields exactly as the interpreter did and copies every 0.6.0 key only when present", () => {
    const legacy = subAgentDefinitionFromIr({
      name: "s",
      description: "d",
      instructions: "i",
      tools: ["read"],
      permissions: "scoped",
      inheritBypass: false,
    });
    expect(legacy).toEqual({
      name: "s",
      description: "d",
      instructions: "i",
      tools: ["read"],
      permissions: "scoped",
      inherit_bypass: false,
    });
    const pool = { candidates: [{ model: "a", tags: ["cheap"] }], policy: "static" as const };
    const full = subAgentDefinitionFromIr({
      name: "s",
      description: "d",
      instructions: "i",
      tools: [],
      model: "m",
      permissions: { allow: ["Read"], deny: [] },
      inheritBypass: true,
      modelProfile: "fast",
      overlay: "You are the fast lane.",
      thinking: { effort: "low" },
      maxTokens: 10,
      temperature: 0.1,
      modelFallbacks: ["f"],
      circuitBreaker: { failureThreshold: 2 },
      modelTiers: { fast: "a", default: "b" },
      modelPool: pool,
      budgetShare: 0.5,
      inheritRouting: true,
      allowedProfiles: [{ profile: "fast", model: "a" }],
      federation: { url: "https://peer.example" },
    });
    expect(full).toEqual({
      name: "s",
      description: "d",
      instructions: "i",
      tools: [],
      model: "m",
      permissions: { allow: ["Read"], deny: [] },
      inherit_bypass: true,
      modelProfile: "fast",
      overlay: "You are the fast lane.",
      thinking: { effort: "low" },
      maxTokens: 10,
      temperature: 0.1,
      modelFallbacks: ["f"],
      circuitBreaker: { failureThreshold: 2 },
      modelTiers: { fast: "a", default: "b" },
      modelPool: pool,
      budgetShare: 0.5,
      inheritRouting: true,
      allowedProfiles: [{ profile: "fast", model: "a" }],
    });
    expect(full.modelPool).toBe(pool);
  });

  test("is the ONLY IR → runtime sub-agent mapping in the tree (no hand copy may drop a 0.6.0 key again)", () => {
    // PR 11's review found a fourth hand copy in eval-runner that silently
    // dropped every 0.6.0 key, so `crewhaus eval` measured a different agent
    // than `crewhaus run` shipped. Any object literal spelling the legacy
    // `inherit_bypass: d.inheritBypass` line outside this module is that copy
    // reappearing. (The emitter renderer interpolates `${d.inheritBypass}` and
    // is not matched: it is a string template, not a runtime definition.)
    const root = join(import.meta.dir, "..", "..", "..");
    const copy = /inherit_bypass:\s*(?:d|def|sa)\.inheritBypass\b/;
    const hits: string[] = [];
    for (const rel of new Glob("{packages,apps}/*/src/**/*.ts").scanSync({ cwd: root })) {
      if (rel.endsWith(".test.ts") || rel.includes("/dist/") || rel.includes("node_modules")) {
        continue;
      }
      if (copy.test(readFileSync(join(root, rel), "utf-8"))) hits.push(rel);
    }
    expect(hits.map((h) => relative(root, join(root, h)))).toEqual([
      "packages/agent-context-isolation/src/index.ts",
    ]);
  });
});

describe("foldSubAgentOverlay (0.6.0 §4.2 / §7.7)", () => {
  test("overlay first, blank-line separated; undefined leaves the instructions untouched", () => {
    expect(foldSubAgentOverlay("help", "Be quick.")).toBe("Be quick.\n\nhelp");
    expect(foldSubAgentOverlay("help", undefined)).toBe("help");
  });
});
