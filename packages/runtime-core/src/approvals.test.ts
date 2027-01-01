/**
 * Loop contract 0.4 (Batch C) — runtime-core's three items:
 *
 *  - G11 pending-approval seam: a headless `ask` with `ask_mode: "pause"` and
 *    an `approvals` store PARKS the run (persist + `approval_requested` +
 *    `approval_pending` / exit 36); a later run re-resolves a granted call
 *    (one-shot) or denies a denied one; `ask_mode: "deny"` / no store keeps the
 *    pre-0.4 collapse-to-deny; and the interactive REPL path is untouched.
 *  - Item 4 identity: an `agentId` on the run's bus is stamped onto every
 *    trace envelope end-to-end through a real run.
 *  - Item 7 per-tool cost attribution: a priceable NON-streaming response's
 *    cost is split across its tool_use blocks onto each `tool_use` log record;
 *    absent when unpriceable or under streaming (split not computable).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type Anthropic from "@anthropic-ai/sdk";
import type { ProviderAdapter, ProviderRequest } from "@crewhaus/adapter-anthropic";
import { DEFAULT_PRICING, computeCostMicros, resolvePricing } from "@crewhaus/cost-tracker";
import { RunFailedError } from "@crewhaus/errors";
import {
  BUILTIN_DEFAULT_RULES,
  type JustificationJudge,
  appendSettingsRule,
  emptyRuleSet,
} from "@crewhaus/permission-engine";
import { createRunContext } from "@crewhaus/run-context";
import {
  type PendingApproval,
  type PendingApprovalStore,
  createPendingApprovalStore,
  generateApprovalId,
  hashApprovalInput,
} from "@crewhaus/session-store";
import { buildTool } from "@crewhaus/tool-builder";
import { type TraceEvent, TraceEventBus } from "@crewhaus/trace-event-bus";
import { z } from "zod";
import { loadOrCreateAgentIdentity, runChatLoop } from "./index";

const ADAPTER_FEATURES = {
  caching: "explicit",
  tool_use: true,
  vision: true,
  thinking: true,
  web_search: true,
} as const;

type ScriptBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "tool_use";
      readonly id: string;
      readonly name: string;
      readonly input: unknown;
    };

const text = (t: string): ScriptBlock => ({ type: "text", text: t });
const use = (id: string, name: string, input: unknown): ScriptBlock => ({
  type: "tool_use",
  id,
  name,
  input,
});

/** Scripted adapter: one content-block array per call, fixed usage. */
function scriptedAdapter(
  scripts: ReadonlyArray<ReadonlyArray<ScriptBlock>>,
  usage: { input: number; output: number } = { input: 10, output: 5 },
): { adapter: ProviderAdapter; calls: () => number } {
  let i = 0;
  const adapter: ProviderAdapter = {
    providerId: "anthropic",
    features: ADAPTER_FEATURES,
    estimateTokens: () => 0,
    stream: (_req: ProviderRequest) => {
      const content = scripts[Math.min(i, scripts.length - 1)] ?? [];
      const hasToolUse = content.some((b) => b.type === "tool_use");
      i++;
      return (async function* () {
        yield { kind: "message_start" } as const;
        for (let idx = 0; idx < content.length; idx++) {
          const block = content[idx];
          if (block === undefined) continue;
          if (block.type === "text") {
            yield {
              kind: "content_block_start",
              index: idx,
              block: { type: "text", text: "" },
            } as const;
            yield {
              kind: "content_block_delta",
              index: idx,
              delta: { type: "text_delta", text: block.text },
            } as const;
            yield { kind: "content_block_stop", index: idx } as const;
          } else {
            yield {
              kind: "content_block_start",
              index: idx,
              block: { type: "tool_use", id: block.id, name: block.name, input: {} },
            } as const;
            yield {
              kind: "content_block_delta",
              index: idx,
              delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input ?? {}) },
            } as const;
            yield { kind: "content_block_stop", index: idx } as const;
          }
        }
        yield {
          kind: "message_delta",
          stopReason: hasToolUse ? "tool_use" : "end_turn",
          usage,
        } as const;
        yield { kind: "message_stop" } as const;
      })();
    },
  };
  return { adapter, calls: () => i };
}

/** A non-read-only tool → "ask" in default permission mode. */
function dangerTool(onCall?: (input: unknown) => void) {
  return buildTool({
    name: "danger",
    description: "a tool that must be approved",
    inputSchema: z.object({ x: z.number() }).strict(),
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    execute: async (i) => {
      onCall?.(i);
      return `did ${i.x}`;
    },
  });
}

/** A read-only tool → auto-allowed; used for the cost-attribution runs. */
function echoTool() {
  return buildTool({
    name: "echo",
    description: "echo",
    inputSchema: z.object({ msg: z.string() }).strict(),
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    execute: async (i) => i.msg,
  });
}

type LoggedLine = { kind: string; payload?: Record<string, unknown> };

function readSessionLines(rootDir: string): LoggedLine[] {
  const out: LoggedLine[] = [];
  for (const file of readdirSync(rootDir).filter((f) => f.endsWith(".jsonl"))) {
    for (const line of readFileSync(join(rootDir, file), "utf-8").split("\n")) {
      if (line === "") continue;
      out.push(JSON.parse(line) as LoggedLine);
    }
  }
  return out;
}

let root: string;
let store: PendingApprovalStore;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "crewhaus-approvals-run-"));
  store = createPendingApprovalStore({ rootDir: join(root, "approvals") });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Single-turn run capturing the trace bus + session log + any throw. */
async function runSingleTurn(
  opts: Omit<Parameters<typeof runChatLoop>[0], "model" | "instructions"> & {
    model?: string;
    /** #400 — resume INTO an existing session, the way a channel daemon's
     *  `resumeApproval` and `crewhaus runs resume` both do. The approval gate
     *  keys a replay on the session, so a fresh one each turn would never
     *  exercise it. */
    _sessionId?: string;
  },
): Promise<{ events: TraceEvent[]; logged: LoggedLine[]; caught: unknown; result?: string }> {
  const sessionDir = mkdtempSync(join(root, "sess-"));
  const { _sessionId, ...loopOpts } = opts;
  const runContext = createRunContext(_sessionId !== undefined ? { sessionId: _sessionId } : {});
  const events: TraceEvent[] = [];
  runContext.eventBus.subscribe((ev) => events.push(ev));
  let caught: unknown;
  let result: string | undefined;
  try {
    result = await runChatLoop({
      model: opts.model ?? "test-model",
      instructions: "approvals test",
      runContext,
      sessionRootDir: sessionDir,
      singleTurn: true,
      seedMessages: [{ role: "user", content: "go" }],
      permissionMode: "default",
      ...loopOpts,
    });
  } catch (err) {
    caught = err;
  }
  return {
    events,
    logged: readSessionLines(sessionDir),
    caught,
    ...(result !== undefined ? { result } : {}),
  };
}

/**
 * The session a parked approval was asked in. A grant is spent only in the scope
 * it was asked in (a conversation here), so a resume re-enters that session, as
 * `crewhaus runs resume <session>` and a channel's next message do.
 */
async function parkedSession(approvalId: string): Promise<string> {
  const parked = (await store.list()).find((a) => a.id === approvalId);
  if (parked === undefined) throw new Error(`no parked approval ${approvalId}`);
  return parked.sessionId;
}

// ---------------------------------------------------------------------------
// G11 — headless parking / resume.
// ---------------------------------------------------------------------------

describe("G11 — pending-approval parking (headless ask, ask_mode: pause)", () => {
  test("parks the run: persists a PendingApproval, emits approval_requested, halts approval_pending", async () => {
    const executed: unknown[] = [];
    const { adapter } = scriptedAdapter([[use("tu_1", "danger", { x: 1 })], [text("done")]]);
    const { events, logged, caught } = await runSingleTurn({
      _adapter: adapter,
      tools: [dangerTool((i) => executed.push(i))],
      approvals: { store },
    });

    // Classified terminal park.
    expect(caught).toBeInstanceOf(RunFailedError);
    if (!(caught instanceof RunFailedError)) return;
    expect(caught.report.class).toBe("approval_pending");
    expect(caught.report.exitCode).toBe(36);

    // approval_requested carries the persisted id + surface.
    const requested = events.filter((e) => e.kind === "approval_requested");
    expect(requested.length).toBe(1);
    if (requested[0]?.kind !== "approval_requested") throw new Error("unreachable");
    expect(requested[0].toolName).toBe("danger");
    expect(requested[0].surface).toBe("single-turn");
    const approvalId = requested[0].approvalId;
    expect(approvalId).toMatch(/^appr_[0-9a-f]{16}$/);

    // The PendingApproval is persisted (pending, keyed by input hash).
    const pending = await store.get("danger", hashApprovalInput("danger", { x: 1 }));
    expect(pending?.id).toBe(approvalId);
    expect(pending?.decision).toBeUndefined();

    // The tool never ran, and a run_failed is on both the bus and the log.
    expect(executed).toEqual([]);
    expect(events.filter((e) => e.kind === "run_failed").length).toBe(1);
    expect(
      logged.filter((l) => l.kind === "run_failed" && l.payload?.["class"] === "approval_pending")
        .length,
    ).toBe(1);
  });

  test("resume after a grant executes the tool once (one-shot) and consumes the grant", async () => {
    // Phase 1 — park.
    const first = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "danger", { x: 7 })], [text("done")]]).adapter,
      tools: [dangerTool()],
      approvals: { store },
    });
    const requested = first.events.find((e) => e.kind === "approval_requested");
    if (requested?.kind !== "approval_requested") throw new Error("expected a park");

    // Out-of-band grant (the CLI/Slack verb path).
    await store.resolve(requested.approvalId, "grant", "tester");

    // Phase 2 — a fresh run in the same conversation re-issues the same call
    // and finds the grant.
    const executed: unknown[] = [];
    const second = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "danger", { x: 7 })], [text("done")]]).adapter,
      tools: [dangerTool((i) => executed.push(i))],
      approvals: { store },
      _sessionId: await parkedSession(requested.approvalId),
    });
    expect(second.caught).toBeUndefined();
    expect(second.result).toBe("done");
    expect(executed).toEqual([{ x: 7 }]);
    // Resolution eventing: an approved askOutcome, and NO re-park.
    expect(
      second.events.some((e) => e.kind === "permission_decision" && e.askOutcome === "approved"),
    ).toBe(true);
    expect(second.events.some((e) => e.kind === "approval_requested")).toBe(false);

    // One-shot: the grant is consumed, so the key no longer resolves.
    expect(await store.get("danger", hashApprovalInput("danger", { x: 7 }))).toBeNull();
  });

  test("a spent grant re-parks an identical later call (one-shot)", async () => {
    const park = async (_sessionId?: string) =>
      runSingleTurn({
        _adapter: scriptedAdapter([[use("tu_1", "danger", { x: 3 })], [text("done")]]).adapter,
        tools: [dangerTool()],
        approvals: { store },
        ...(_sessionId !== undefined ? { _sessionId } : {}),
      });
    const first = await park();
    const req = first.events.find((e) => e.kind === "approval_requested");
    if (req?.kind !== "approval_requested") throw new Error("expected a park");
    await store.resolve(req.approvalId, "grant", "tester");
    const sessionId = await parkedSession(req.approvalId);
    // Consume the grant.
    const second = await park(sessionId);
    expect(second.caught).toBeUndefined();
    // A THIRD identical call in the same conversation must re-park (grant spent).
    const third = await park(sessionId);
    expect(third.caught).toBeInstanceOf(RunFailedError);
    expect(third.events.some((e) => e.kind === "approval_requested")).toBe(true);
  });

  test("a grant is consumed by a regenerated call whose injected justification was re-worded (#386)", async () => {
    // A justification-gated variant of the danger tool. Its own schema does
    // NOT declare the field (and is .strict(), so an unstripped field would
    // fail validation) — the runtime injects it into the advertised schema,
    // and the model re-words it on every regeneration. The approval hash
    // must therefore key on the OPERATIVE input, or a granted approval could
    // never be consumed and the run would re-park forever.
    const gatedDanger = (onCall?: (input: unknown) => void) =>
      buildTool({
        name: "danger",
        description: "a justification-gated tool that must be approved",
        inputSchema: z.object({ x: z.number() }).strict(),
        requireJustification: true,
        execute: async (i) => {
          onCall?.(i);
          return `did ${i.x}`;
        },
      });
    const judge: JustificationJudge = async () => ({
      allow: true,
      reason: "consistent with the session goal",
      judgeModel: "test-judge",
    });

    // Phase 1 — park.
    const first = await runSingleTurn({
      _adapter: scriptedAdapter([
        [use("tu_1", "danger", { x: 9, justification: "initial wording tied to the goal" })],
        [text("done")],
      ]).adapter,
      tools: [gatedDanger()],
      approvals: { store },
      justificationJudge: judge,
    });
    const req = first.events.find((e) => e.kind === "approval_requested");
    if (req?.kind !== "approval_requested") throw new Error("expected a park");
    // Keyed on the OPERATIVE input (justification excluded)…
    const parked = await store.get("danger", hashApprovalInput("danger", { x: 9 }));
    expect(parked?.id).toBe(req.approvalId);
    // …while the persisted record still shows the approving operator the
    // full model input, justification included.
    expect((parked?.input as Record<string, unknown> | undefined)?.["justification"]).toBe(
      "initial wording tied to the goal",
    );

    await store.resolve(req.approvalId, "grant", "tester");

    // Phase 2 — the rerun regenerates the call: identical operative args,
    // re-worded justification. The grant must be found and consumed.
    const executed: unknown[] = [];
    const second = await runSingleTurn({
      _adapter: scriptedAdapter([
        [use("tu_1", "danger", { x: 9, justification: "a re-worded reason, same intent" })],
        [text("done")],
      ]).adapter,
      tools: [gatedDanger((i) => executed.push(i))],
      approvals: { store },
      justificationJudge: judge,
      _sessionId: await parkedSession(req.approvalId),
    });
    expect(second.caught).toBeUndefined();
    expect(second.result).toBe("done");
    // The .strict() schema proves the injected field was stripped en route.
    expect(executed).toEqual([{ x: 9 }]);
    expect(second.events.some((e) => e.kind === "approval_requested")).toBe(false);
    // One-shot: consumed.
    expect(await store.get("danger", hashApprovalInput("danger", { x: 9 }))).toBeNull();
  });

  test("a call under a grant that a stop meets at its gate does not run, says only that, and leaves the grant unspent", async () => {
    const approved = { x: 11 };
    const gated = (onCall?: (input: unknown) => void) =>
      buildTool({
        name: "danger",
        description: "a justification-gated tool that must be approved",
        inputSchema: z.object({ x: z.number() }).strict(),
        requireJustification: true,
        execute: async (i) => {
          onCall?.(i);
          return `did ${i.x}`;
        },
      });
    const calls = (x: number) =>
      scriptedAdapter([[use("tu_1", "danger", { x, justification: "why" })], [text("done")]])
        .adapter;
    const allows: JustificationJudge = async () => ({ allow: true, reason: "ok", judgeModel: "j" });
    const first = await runSingleTurn({
      _adapter: calls(approved.x),
      tools: [gated()],
      approvals: { store },
      justificationJudge: allows,
    });
    const asked = first.events.find((e) => e.kind === "approval_requested");
    if (asked?.kind !== "approval_requested") throw new Error("expected a park");
    await store.resolve(asked.approvalId, "grant", "tester");
    const sessionId = await parkedSession(asked.approvalId);

    // The model words the call anew, so the approved input would run in its place. The run
    // ends while the call waits for its judge.
    const executed: unknown[] = [];
    const ending = new AbortController();
    const sessionRootDir = mkdtempSync(join(root, "stopped-"));
    await runChatLoop({
      model: "test-model",
      instructions: "approvals test",
      runContext: createRunContext({ sessionId, abortSignal: ending.signal }),
      sessionRootDir,
      singleTurn: true,
      seedMessages: [{ role: "user", content: "go" }],
      permissionMode: "default",
      _adapter: calls(12),
      tools: [gated((i) => executed.push(i))],
      approvals: { store },
      justificationJudge: async (...asks) => {
        ending.abort();
        return allows(...asks);
      },
    }).catch(() => {});
    expect(executed).toEqual([]);
    const results = readSessionLines(sessionRootDir).filter((l) => l.kind === "tool_result");
    expect(results.map((l) => l.payload?.["content"])).toEqual(["not run: the turn was stopped"]);

    // The grant is still there for the next run.
    const next = await runSingleTurn({
      _adapter: calls(approved.x),
      tools: [gated((i) => executed.push(i))],
      approvals: { store },
      justificationJudge: allows,
      _sessionId: sessionId,
    });
    expect(next.result).toBe("done");
    expect(executed).toEqual([approved]);
  });

  test.each([
    ["is spent", "not run: the turn was stopped (its approval is already used)"],
    ["is refused", "not run: the turn was stopped"],
  ])(
    "a call that a stop meets while its approval %s does not run, and is not asked for again",
    async (how, said) => {
      const executed: unknown[] = [];
      const calls = () => scriptedAdapter([[use("tu_1", "danger", { x: 12 })], [text("done")]]);
      const tools = [dangerTool((i) => executed.push(i))];
      const first = await runSingleTurn({
        _adapter: calls().adapter,
        tools,
        approvals: { store },
      });
      const asked = first.events.find((e) => e.kind === "approval_requested");
      if (asked?.kind !== "approval_requested") throw new Error("expected a park");
      await store.resolve(asked.approvalId, "grant", "tester");
      const sessionId = await parkedSession(asked.approvalId);

      const ending = new AbortController();
      const sessionRootDir = mkdtempSync(join(root, "stopped-"));
      const events: TraceEvent[] = [];
      const runContext = createRunContext({ sessionId, abortSignal: ending.signal });
      runContext.eventBus.subscribe((ev) => void events.push(ev));
      const stopping: PendingApprovalStore = {
        ...store,
        consume: async (...asks) => {
          const record = await store.get("danger", hashApprovalInput("danger", { x: 12 }));
          const answer =
            how === "is spent" || record === null
              ? await store.consume(...asks)
              : ({ outcome: "refused", reason: "expired", record } as const);
          ending.abort();
          return answer;
        },
      };
      await runChatLoop({
        model: "test-model",
        instructions: "approvals test",
        runContext,
        sessionRootDir,
        singleTurn: true,
        seedMessages: [{ role: "user", content: "go" }],
        permissionMode: "default",
        _adapter: calls().adapter,
        tools,
        approvals: { store: stopping },
      });
      expect(ending.signal.aborted).toBe(true);
      expect(executed).toEqual([]);
      const results = readSessionLines(sessionRootDir).filter((l) => l.kind === "tool_result");
      expect(results.map((l) => l.payload)).toMatchObject([{ content: said, isError: true }]);
      expect(events.filter((e) => e.kind === "approval_requested")).toEqual([]);
    },
  );

  test("resume after a deny denies the tool with a note (no park, run continues)", async () => {
    const first = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "danger", { x: 9 })], [text("done")]]).adapter,
      tools: [dangerTool()],
      approvals: { store },
    });
    const req = first.events.find((e) => e.kind === "approval_requested");
    if (req?.kind !== "approval_requested") throw new Error("expected a park");
    await store.resolve(req.approvalId, "deny", "cli");

    const executed: unknown[] = [];
    const second = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "danger", { x: 9 })], [text("done")]]).adapter,
      tools: [dangerTool((i) => executed.push(i))],
      approvals: { store },
      _sessionId: await parkedSession(req.approvalId),
    });
    expect(second.caught).toBeUndefined();
    expect(second.result).toBe("done");
    // Denied: the tool never ran and the model saw an is_error tool_result.
    expect(executed).toEqual([]);
    expect(
      second.events.some((e) => e.kind === "permission_decision" && e.askOutcome === "denied"),
    ).toBe(true);
    expect(second.events.some((e) => e.kind === "approval_requested")).toBe(false);
    const toolResults = second.logged.filter((l) => l.kind === "tool_result");
    expect(toolResults.some((l) => l.payload?.["isError"] === true)).toBe(true);
  });

  test("notify fires once at park with the pending record", async () => {
    const notified: string[] = [];
    const res = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "danger", { x: 1 })], [text("done")]]).adapter,
      tools: [dangerTool()],
      approvals: {
        store,
        notify: async (p) => {
          notified.push(p.id);
        },
      },
    });
    const req = res.events.find((e) => e.kind === "approval_requested");
    if (req?.kind !== "approval_requested") throw new Error("expected a park");
    expect(notified).toEqual([req.approvalId]);
  });

  test("ask_mode: deny collapses to a deny even with an approvals store (no park)", async () => {
    const executed: unknown[] = [];
    const res = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "danger", { x: 1 })], [text("done")]]).adapter,
      tools: [dangerTool((i) => executed.push(i))],
      approvals: { store },
      askMode: "deny",
    });
    expect(res.caught).toBeUndefined();
    expect(res.result).toBe("done");
    expect(executed).toEqual([]);
    expect(res.events.some((e) => e.kind === "approval_requested")).toBe(false);
    expect(await store.get("danger", hashApprovalInput("danger", { x: 1 }))).toBeNull();
  });

  test("no approvals store: a headless ask collapses to the pre-0.4 deny", async () => {
    const executed: unknown[] = [];
    const res = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "danger", { x: 1 })], [text("done")]]).adapter,
      tools: [dangerTool((i) => executed.push(i))],
    });
    expect(res.caught).toBeUndefined();
    expect(res.result).toBe("done");
    expect(executed).toEqual([]);
    expect(res.events.some((e) => e.kind === "approval_requested")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// G11 — REPL path unchanged.
// ---------------------------------------------------------------------------

describe("G11 — REPL path is unchanged by the approvals seam", () => {
  test("an interactive ask still prompts on stdin (never parks) even with an approvals store", async () => {
    const executed: unknown[] = [];
    const { adapter } = scriptedAdapter([[use("tu_1", "danger", { x: 1 })], [text("done")]]);
    const sessionDir = mkdtempSync(join(root, "repl-"));
    const runContext = createRunContext();
    const events: TraceEvent[] = [];
    runContext.eventBus.subscribe((ev) => events.push(ev));
    const input = new PassThrough();
    input.write("go\n"); // the user turn
    input.write("n\n"); // the approval prompt → deny
    input.end();

    const result = await runChatLoop({
      model: "test-model",
      instructions: "repl approvals test",
      _adapter: adapter,
      runContext,
      sessionRootDir: sessionDir,
      input,
      tools: [dangerTool((i) => executed.push(i))],
      permissionMode: "default",
      approvals: { store },
    });

    expect(result).toBe(""); // REPL returns "" at EOF
    // The REPL prompted (askApproval) and the user denied — NOT a park.
    expect(executed).toEqual([]);
    expect(events.some((e) => e.kind === "approval_requested")).toBe(false);
    expect(events.some((e) => e.kind === "run_failed")).toBe(false);
    expect(events.some((e) => e.kind === "permission_decision" && e.askOutcome === "denied")).toBe(
      true,
    );
    // Nothing was persisted to the approvals store.
    expect(await store.get("danger", hashApprovalInput("danger", { x: 1 }))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Item 4 — agent identity stamping.
// ---------------------------------------------------------------------------

describe("Item 4 — agentId is stamped onto every trace envelope", () => {
  test("a run whose bus carries the generated agentId stamps it on all events", async () => {
    const idDir = mkdtempSync(join(root, "identity-"));
    const { agentId } = loadOrCreateAgentIdentity(idDir);
    const runId = "run_stamp01";
    const sessionId = "sess_00000000000000ab";
    const bus = new TraceEventBus({ runId, sessionId, agentId });
    const events: TraceEvent[] = [];
    bus.subscribe((ev) => events.push(ev));
    const runContext = createRunContext({ runId, sessionId, eventBus: bus });
    const sessionDir = mkdtempSync(join(root, "stamp-"));
    const { adapter } = scriptedAdapter([[use("tu_1", "echo", { msg: "hi" })], [text("done")]]);

    await runChatLoop({
      model: "test-model",
      instructions: "identity test",
      runContext,
      sessionRootDir: sessionDir,
      singleTurn: true,
      seedMessages: [{ role: "user", content: "go" }],
      permissionMode: "bypass",
      _adapter: adapter,
      tools: [echoTool()],
    });

    expect(events.length).toBeGreaterThan(0);
    for (const ev of events) {
      expect(ev.agentId).toBe(agentId);
    }
    // A representative spread of kinds all carry it.
    const kinds = new Set(events.map((e) => e.kind));
    expect(kinds.has("tool_call_start")).toBe(true);
    expect(kinds.has("model_response")).toBe(true);
  });

  test("without an agentId, envelopes omit the field (pre-0.4 behaviour)", async () => {
    const { events } = await runSingleTurn({
      _adapter: scriptedAdapter([[text("hi")]]).adapter,
      permissionMode: "bypass",
    });
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.agentId === undefined)).toBe(true);
  });

  test("the opts.agentId option path (no runContext) builds a bus with the identity and runs clean", async () => {
    const sessionDir = mkdtempSync(join(root, "opt-"));
    const result = await runChatLoop({
      model: "test-model",
      instructions: "identity option test",
      agentId: "deadbeefcafef00d",
      sessionRootDir: sessionDir,
      singleTurn: true,
      seedMessages: [{ role: "user", content: "go" }],
      permissionMode: "bypass",
      _adapter: scriptedAdapter([[text("done")]]).adapter,
    });
    expect(result).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// Item 7 — per-tool cost attribution.
// ---------------------------------------------------------------------------

function expectedMicros(model: string, u: { input: number; output: number }): number {
  const row = resolvePricing(DEFAULT_PRICING, "anthropic", model);
  if (row === undefined) throw new Error(`no pricing for ${model}`);
  return computeCostMicros(row, u.input, u.output, 0, 0);
}

describe("Item 7 — per-tool cost attribution on tool_use records", () => {
  test("a priceable non-streaming response splits its cost across the tool_use it emitted", async () => {
    const usage = { input: 1000, output: 500 };
    const { logged } = await runSingleTurn({
      model: "claude-opus-4-8",
      _adapter: scriptedAdapter([[use("tu_1", "echo", { msg: "a" })], [text("done")]], usage)
        .adapter,
      tools: [echoTool()],
      permissionMode: "bypass",
    });
    const toolUse = logged.find((l) => l.kind === "tool_use");
    expect(toolUse?.payload?.["attributedCostUsdMicros"]).toBe(
      expectedMicros("claude-opus-4-8", usage),
    );
    expect(toolUse?.payload?.["attributedCostUsdMicros"] as number).toBeGreaterThan(0);
  });

  test("splits evenly across multiple tool_use blocks in one response", async () => {
    const usage = { input: 1000, output: 500 };
    const { logged } = await runSingleTurn({
      model: "claude-opus-4-8",
      _adapter: scriptedAdapter(
        [[use("tu_1", "echo", { msg: "a" }), use("tu_2", "echo", { msg: "b" })], [text("done")]],
        usage,
      ).adapter,
      tools: [echoTool()],
      permissionMode: "bypass",
    });
    const uses = logged.filter((l) => l.kind === "tool_use");
    expect(uses.length).toBe(2);
    const per = Math.round(expectedMicros("claude-opus-4-8", usage) / 2);
    for (const u of uses) expect(u.payload?.["attributedCostUsdMicros"]).toBe(per);
  });

  test("no attribution when the model is not on the pricing table", async () => {
    const { logged } = await runSingleTurn({
      model: "totally-unpriced-model",
      _adapter: scriptedAdapter([[use("tu_1", "echo", { msg: "a" })], [text("done")]]).adapter,
      tools: [echoTool()],
      permissionMode: "bypass",
    });
    const toolUse = logged.find((l) => l.kind === "tool_use");
    expect(toolUse).toBeDefined();
    expect(toolUse?.payload?.["attributedCostUsdMicros"]).toBeUndefined();
  });

  test("no attribution under streaming (the split is not computable at dispatch)", async () => {
    const { logged } = await runSingleTurn({
      model: "claude-opus-4-8",
      _adapter: scriptedAdapter([[use("tu_1", "echo", { msg: "a" })], [text("done")]]).adapter,
      tools: [echoTool()],
      permissionMode: "bypass",
      streaming: true,
    });
    const toolUse = logged.find((l) => l.kind === "tool_use");
    expect(toolUse).toBeDefined();
    expect(toolUse?.payload?.["attributedCostUsdMicros"]).toBeUndefined();
  });
});

/**
 * G11 retention — a run's boot housekeeping sweeps the approvals log beside
 * its sessions, exactly as it already sweeps expired sessions.
 *
 * Nothing else prunes this file unattended: only `list()` compacts it, and
 * `list()`'s only production callers are the human-invoked `crewhaus
 * approvals` verbs. Every record embeds the raw tool input of a call some
 * policy deemed sensitive enough to require a human, so an unswept log is
 * both unbounded and a stale-secret store that `crewhaus retention purge`
 * cannot reach.
 */
describe("G11 — boot-time approvals retention", () => {
  test("a run sweeps expired approvals from its own session root", async () => {
    const sessionDir = mkdtempSync(join(root, "sweep-"));
    const bootStore = createPendingApprovalStore({ rootDir: sessionDir });
    const stale: PendingApproval = {
      id: generateApprovalId(),
      toolName: "bash",
      inputHash: hashApprovalInput("bash", { cmd: "curl -H 'Authorization: Bearer sk-live'" }),
      input: { cmd: "curl -H 'Authorization: Bearer sk-live'" },
      runId: "run_00000000",
      sessionId: "sess_00000000000000ff",
      surface: "single-turn",
      createdAt: new Date(Date.now() - 90 * 86_400_000).toISOString(),
    };
    await bootStore.persist(stale);
    expect(await bootStore.get(stale.toolName, stale.inputHash)).toBeNull(); // TTL hides it…
    expect(readFileSync(join(sessionDir, "approvals.jsonl"), "utf-8")).toContain(stale.id); // …but disk still has it

    // Any run rooted here sweeps it at boot.
    await runChatLoop({
      model: "test-model",
      instructions: "x",
      runContext: createRunContext(),
      sessionRootDir: sessionDir,
      singleTurn: true,
      seedMessages: [{ role: "user", content: "go" }],
      _adapter: scriptedAdapter([[text("done")]]).adapter,
    });

    expect(readFileSync(join(sessionDir, "approvals.jsonl"), "utf-8")).not.toContain(stale.id);
  });

  test("a run against a root with no approvals log does not fail", async () => {
    const sessionDir = mkdtempSync(join(root, "nolog-"));
    const out = await runChatLoop({
      model: "test-model",
      instructions: "x",
      runContext: createRunContext(),
      sessionRootDir: sessionDir,
      singleTurn: true,
      seedMessages: [{ role: "user", content: "go" }],
      _adapter: scriptedAdapter([[text("fine")]]).adapter,
    });
    expect(out).toBe("fine");
  });
});

// ---------------------------------------------------------------------------
// #383 — standing (always) grants + settings-source rules.
// ---------------------------------------------------------------------------

describe("#383 — standing grants and .crewhaus/settings.json rules", () => {
  test("an always grant is consumed one-shot like any grant — the RULE carries the standing allow", async () => {
    // Phase 1 — park.
    const first = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "danger", { x: 4 })], [text("done")]]).adapter,
      tools: [dangerTool()],
      approvals: { store },
    });
    const req = first.events.find((e) => e.kind === "approval_requested");
    if (req?.kind !== "approval_requested") throw new Error("expected a park");

    // Out-of-band STANDING grant (`crewhaus approvals grant <id> --always`).
    // The surface would ALSO write the settings rule; here we deliberately
    // omit it to pin the record's own semantics.
    await store.resolve(req.approvalId, "grant", "max", { always: true });

    // Phase 2 — the re-driven run executes pre-approved…
    const executed: unknown[] = [];
    const second = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "danger", { x: 4 })], [text("done")]]).adapter,
      tools: [dangerTool((i) => executed.push(i))],
      approvals: { store },
      _sessionId: await parkedSession(req.approvalId),
    });
    expect(second.caught).toBeUndefined();
    expect(executed).toEqual([{ x: 4 }]);

    // …and the record is consumed exactly like a plain grant (uniform
    // one-shot: deleting the settings rule fully revokes a standing allow —
    // no unconsumed record lingers to pre-approve the parked input). The
    // consumed record keeps `always` for display/audit provenance.
    expect(await store.get("danger", hashApprovalInput("danger", { x: 4 }))).toBeNull();
    const consumed = (await store.list()).find((a) => a.id === req.approvalId);
    expect(consumed?.consumedAt).toBeDefined();
    expect(consumed?.always).toBe(true);
  });

  test("a harness standing allow must NOT re-widen a narrowed child loop (settingsDir: null)", async () => {
    // The harness file carries a standing allow for the tool…
    appendSettingsRule(root, { type: "alwaysAllow", pattern: "danger" });
    // …but this loop receives a replace-mode-style CHILD RuleSet whose yaml
    // explicitly denies it (the shape resolveChildPermissions produces for
    // `permissions: { allow: [...], deny: ["danger"] }`).
    const executed: unknown[] = [];
    const { caught, result } = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "danger", { x: 1 })], [text("done")]]).adapter,
      tools: [dangerTool((i) => executed.push(i))],
      permissionRules: {
        ...emptyRuleSet,
        yaml: [{ type: "alwaysDeny", pattern: "danger", source: "yaml" }],
      },
      // The sub-agent spawner passes null: the child's narrowed rules are
      // authoritative; the disk merge would let settings outrank the deny.
      settingsDir: null,
    });
    expect(caught).toBeUndefined();
    expect(result).toBe("done");
    expect(executed).toEqual([]);
  });

  test("settings.json rules merge into the settings layer via settingsDir", async () => {
    // The standing allow an approval surface would have persisted.
    appendSettingsRule(root, { type: "alwaysAllow", pattern: "danger" });

    const executed: unknown[] = [];
    const { events, caught, result } = await runSingleTurn({
      _adapter: scriptedAdapter([
        // Two calls with DIFFERENT inputs — the class-level rule covers both,
        // which is exactly what a one-shot (toolName, inputHash) grant cannot do.
        [use("tu_1", "danger", { x: 1 }), use("tu_2", "danger", { x: 2 })],
        [text("done")],
      ]).adapter,
      tools: [dangerTool((i) => executed.push(i))],
      approvals: { store },
      settingsDir: root,
    });

    expect(caught).toBeUndefined();
    expect(result).toBe("done");
    expect(executed).toEqual([{ x: 1 }, { x: 2 }]);
    // Decided by the RULES layer: allow decisions, no ask, no park, store untouched.
    expect(
      events.filter((e) => e.kind === "permission_decision" && e.decision === "allow").length,
    ).toBe(2);
    expect(events.some((e) => e.kind === "approval_requested")).toBe(false);
    expect(await store.list()).toEqual([]);
  });

  test("caller-supplied settings rules are deduped against the disk load", async () => {
    appendSettingsRule(root, { type: "alwaysAllow", pattern: "danger" });
    const executed: unknown[] = [];
    const { caught } = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "danger", { x: 1 })], [text("done")]]).adapter,
      tools: [dangerTool((i) => executed.push(i))],
      permissionRules: {
        ...emptyRuleSet,
        settings: [{ type: "alwaysAllow", pattern: "danger", source: "settings" }],
        builtin: BUILTIN_DEFAULT_RULES,
      },
      settingsDir: root,
    });
    expect(caught).toBeUndefined();
    expect(executed).toEqual([{ x: 1 }]);
  });

  test("a malformed settings.json fails the run closed", async () => {
    mkdirSync(join(root, ".crewhaus"), { recursive: true });
    writeFileSync(join(root, ".crewhaus", "settings.json"), "{not json");
    const { caught } = await runSingleTurn({
      _adapter: scriptedAdapter([[text("fine")]]).adapter,
      settingsDir: root,
    });
    expect(caught).toBeInstanceOf(Error);
    expect(String((caught as Error).message)).toContain("settings");
  });

  test("bookkeeping tools (Skill/continuity family) run headless with NO rules configured", async () => {
    // A non-read-only tool named like the continuity family would ask in
    // default mode — the builtin bookkeeping allow (#383) pre-decides it, so
    // an unruled headless daemon no longer parks on its own bookkeeping.
    const executed: unknown[] = [];
    const focusWrite = buildTool({
      name: "FocusWrite",
      description: "continuity bookkeeping stand-in",
      inputSchema: z.object({ note: z.string() }).strict(),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      execute: async (i) => {
        executed.push(i);
        return "ok";
      },
    });
    const { events, caught, result } = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "FocusWrite", { note: "a" })], [text("done")]])
        .adapter,
      tools: [focusWrite],
      approvals: { store },
    });
    expect(caught).toBeUndefined();
    expect(result).toBe("done");
    expect(executed).toEqual([{ note: "a" }]);
    expect(events.some((e) => e.kind === "approval_requested")).toBe(false);
    // MemoryClear stays gated: not in the builtin allows.
    expect(
      BUILTIN_DEFAULT_RULES.some((r) => r.pattern === "MemoryClear" && r.type === "alwaysAllow"),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// #400 — the resumed call is not the parked call.
// ---------------------------------------------------------------------------

describe("#400 — a one-shot grant satisfies a REGENERATED call", () => {
  /** A gated tool whose input the model can legitimately re-word. */
  const notifyTool = (onCall?: (input: unknown) => void) =>
    buildTool({
      name: "notify",
      description: "message a peer",
      inputSchema: z.object({ to: z.string(), body: z.string() }).strict(),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      execute: async (i) => {
        onCall?.(i);
        return `sent to ${i.to}`;
      },
    });

  /** Park a call, grant it, and hand back the parked ids. */
  async function parkAndGrant(
    input: Record<string, unknown>,
  ): Promise<{ approvalId: string; sessionId: string }> {
    const first = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "notify", input)], [text("done")]]).adapter,
      tools: [notifyTool()],
      approvals: { store },
    });
    const req = first.events.find((e) => e.kind === "approval_requested");
    if (req?.kind !== "approval_requested") throw new Error("expected a park");
    const parked = await store.get("notify", hashApprovalInput("notify", input));
    if (parked === null) throw new Error("expected a persisted record");
    await store.resolve(req.approvalId, "grant", "tester");
    return { approvalId: req.approvalId, sessionId: parked.sessionId };
  }

  test("the APPROVED input is what runs, not the model's new wording", async () => {
    // THE REGRESSION PIN. Pre-#400 this parks again under a fresh id and the
    // tool never runs: the re-worded `body` moves the hash, `get` misses.
    const approved = { to: "archivist", body: "please file the Q3 notes" };
    const { sessionId } = await parkAndGrant(approved);

    const executed: unknown[] = [];
    const second = await runSingleTurn({
      _adapter: scriptedAdapter([
        [use("tu_1", "notify", { to: "archivist", body: "kindly file the third-quarter notes" })],
        [text("done")],
      ]).adapter,
      tools: [notifyTool((i) => executed.push(i))],
      approvals: { store },
      _sessionId: sessionId,
    });

    expect(second.caught).toBeUndefined();
    expect(second.events.some((e) => e.kind === "approval_requested")).toBe(false);
    // The operator authorized a SPECIFIC action; that action is what ran.
    expect(executed).toEqual([approved]);
  });

  test("the model is TOLD the approved input ran, so it does not re-issue", async () => {
    const { approvalId, sessionId } = await parkAndGrant({ to: "peer", body: "first wording" });
    const second = await runSingleTurn({
      _adapter: scriptedAdapter([
        [use("tu_1", "notify", { to: "peer", body: "second wording" })],
        [text("done")],
      ]).adapter,
      tools: [notifyTool()],
      approvals: { store },
      _sessionId: sessionId,
    });
    // The assistant message still shows what the model asked for, so without
    // the note it would reason about an action that never happened.
    const results = second.logged
      .filter((l) => l.kind === "tool_result")
      .map((l) => JSON.stringify(l))
      .join("\n");
    expect(results).toContain("the APPROVED input was executed");
    expect(results).toContain(approvalId);
  });

  test("the grant is CONSUMED — a replay is one shot, not a licence", async () => {
    const { sessionId } = await parkAndGrant({ to: "peer", body: "one" });
    const executed: unknown[] = [];
    await runSingleTurn({
      _adapter: scriptedAdapter([
        [use("tu_1", "notify", { to: "peer", body: "two" })],
        [text("done")],
      ]).adapter,
      tools: [notifyTool((i) => executed.push(i))],
      approvals: { store },
      _sessionId: sessionId,
    });
    expect(executed).toHaveLength(1);

    // A third wording must PARK: the grant is spent.
    const third = await runSingleTurn({
      _adapter: scriptedAdapter([
        [use("tu_1", "notify", { to: "peer", body: "three" })],
        [text("done")],
      ]).adapter,
      tools: [notifyTool((i) => executed.push(i))],
      approvals: { store },
      _sessionId: sessionId,
    });
    expect(third.caught).toBeInstanceOf(RunFailedError);
    expect(executed).toHaveLength(1);
  });

  test("an IDENTICAL re-issue still takes the untouched exact-hash path", async () => {
    // The normal path must not change: same input, same hash, plain consume —
    // no replay, and therefore no note in the result.
    const same = { to: "peer", body: "identical" };
    const { sessionId } = await parkAndGrant(same);
    const executed: unknown[] = [];
    const second = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "notify", same)], [text("done")]]).adapter,
      tools: [notifyTool((i) => executed.push(i))],
      approvals: { store },
      _sessionId: sessionId,
    });
    expect(executed).toEqual([same]);
    const results = second.logged
      .filter((l) => l.kind === "tool_result")
      .map((l) => JSON.stringify(l))
      .join("\n");
    expect(results).not.toContain("the APPROVED input was executed");
  });

  test("a grant never crosses into ANOTHER session", async () => {
    await parkAndGrant({ to: "peer", body: "session A wording" });
    const executed: unknown[] = [];
    // No `resume` → a fresh session. The grant must not reach it.
    const other = await runSingleTurn({
      _adapter: scriptedAdapter([
        [use("tu_1", "notify", { to: "peer", body: "session B wording" })],
        [text("done")],
      ]).adapter,
      tools: [notifyTool((i) => executed.push(i))],
      approvals: { store },
    });
    expect(other.caught).toBeInstanceOf(RunFailedError);
    expect(executed).toEqual([]);
  });
});

describe("0.7.1 — an approval parked under an MCP tool's old name survives the rename", () => {
  // 0.7.0 registered an MCP tool as `srv__echo`; 0.7.1 registers it as
  // `mcp__srv__echo`. An approval parked on 0.7.0 is keyed on the old name,
  // and the operator may grant it after upgrading.
  const mcpTool = (name: string, onCall?: (input: unknown) => void) =>
    buildTool({
      name,
      description: "an MCP tool",
      inputSchema: z.object({ text: z.string() }).strict(),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      execute: async (i) => {
        onCall?.(i);
        return `echo:${i.text}`;
      },
    });

  async function parkAsOldName(input: { text: string }) {
    const first = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "srv__echo", input)], [text("done")]]).adapter,
      tools: [mcpTool("srv__echo")],
      approvals: { store },
    });
    const req = first.events.find((e) => e.kind === "approval_requested");
    if (req?.kind !== "approval_requested") throw new Error("expected a park");
    const parked = await store.get("srv__echo", hashApprovalInput("srv__echo", input));
    if (parked === null) throw new Error("expected a persisted record");
    return { approvalId: req.approvalId, sessionId: parked.sessionId };
  }

  test("a grant made after the upgrade runs the renamed call once, and is spent", async () => {
    const { approvalId, sessionId } = await parkAsOldName({ text: "hi" });
    await store.resolve(approvalId, "grant", "tester");

    const executed: unknown[] = [];
    const resumed = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "mcp__srv__echo", { text: "hi" })], [text("done")]])
        .adapter,
      tools: [mcpTool("mcp__srv__echo", (i) => executed.push(i))],
      approvals: { store },
      _sessionId: sessionId,
    });
    expect(resumed.caught).toBeUndefined();
    expect(executed).toEqual([{ text: "hi" }]);
    expect(resumed.events.some((e) => e.kind === "approval_requested")).toBe(false);
    const all = await store.list();
    expect(all.find((a) => a.id === approvalId)?.consumedAt).toBeDefined();
    expect(all).toHaveLength(1);
  });

  test("a regenerated call finds the old-name grant too, and runs what was approved", async () => {
    const { approvalId, sessionId } = await parkAsOldName({ text: "approved words" });
    await store.resolve(approvalId, "grant", "tester");

    const executed: unknown[] = [];
    const resumed = await runSingleTurn({
      _adapter: scriptedAdapter([
        [use("tu_1", "mcp__srv__echo", { text: "regenerated words" })],
        [text("done")],
      ]).adapter,
      tools: [mcpTool("mcp__srv__echo", (i) => executed.push(i))],
      approvals: { store },
      _sessionId: sessionId,
    });
    expect(resumed.caught).toBeUndefined();
    expect(executed).toEqual([{ text: "approved words" }]);
  });

  test("still pending, the old-name record is re-used rather than a second one parked", async () => {
    const { approvalId, sessionId } = await parkAsOldName({ text: "hi" });
    const again = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "mcp__srv__echo", { text: "hi" })], [text("done")]])
        .adapter,
      tools: [mcpTool("mcp__srv__echo")],
      approvals: { store },
      _sessionId: sessionId,
    });
    expect(again.caught).toBeInstanceOf(RunFailedError);
    const req = again.events.find((e) => e.kind === "approval_requested");
    expect(req?.kind === "approval_requested" ? req.approvalId : undefined).toBe(approvalId);
    expect(await store.list()).toHaveLength(1);
  });

  test("the old name never reaches a tool that is not an MCP tool", async () => {
    // A grant for `srv__echo` is not a grant for a builtin that happens to be
    // called `echo`, nor for another server's tool.
    const { approvalId, sessionId } = await parkAsOldName({ text: "hi" });
    await store.resolve(approvalId, "grant", "tester");
    const other = await runSingleTurn({
      _adapter: scriptedAdapter([[use("tu_1", "mcp__other__echo", { text: "hi" })], [text("done")]])
        .adapter,
      tools: [mcpTool("mcp__other__echo")],
      approvals: { store },
      _sessionId: sessionId,
    });
    expect(other.caught).toBeInstanceOf(RunFailedError);
  });
});
