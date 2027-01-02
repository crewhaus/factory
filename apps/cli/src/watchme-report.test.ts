/**
 * §14 watchme-report row: turnNumber parity property, exact-vs-ordered
 * attribution, counterfactual hand-checks against computeCostMicros,
 * continuity direction handling, redaction (secret shapes built from parts at
 * runtime — factory push-protection blocks literal secret shapes), judge
 * window semantics (refusal consumes, transient failure does not, budget
 * stop), window/watermark idempotency, q:-prefixed shadow arms with rewards
 * in [0,1], emit-feedback gating, and the cross-harness --all merge.
 *
 * Tests run against REAL collaborators wherever resolvable: the real
 * watchme-store (via relative source imports — the `@crewhaus/watchme-store`
 * workspace link does not exist until the integrate phase runs bun install;
 * test files are excluded from `tsc -b`, so the relative import is safe), the
 * real routing-store scoreboard, and the real defaultGraderRegistry.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CapabilityTable, PricingTable } from "@crewhaus/cost-tracker";
import { computeCostMicros } from "@crewhaus/cost-tracker";
import { defaultGraderRegistry } from "@crewhaus/eval-runner";
import { openScoreboard } from "@crewhaus/routing-store";
import { joinQualityToArms } from "../../../packages/watchme-store/src/join";
import { openWatchmeStore } from "../../../packages/watchme-store/src/store";
import type { HarnessEntry } from "../../../packages/watchme-store/src/types";
import { deriveTurns, extractFeedbackRecords, isFeedbackRecord } from "./feedback";
import type { LoggedEvent } from "./feedback";
import { clusterIntents, orderedTurnsFromSessions, redactDigest } from "./intents";
import {
  REPORT_SECTION_TITLES,
  WATCHME_COMPACT_THRESHOLD,
  WATCHME_VERIFY_ARGV,
  attributeModels,
  buildCounterfactuals,
  judgmentsToFeedback,
  nodeReportFs,
  rollupContinuity,
  rollupProvability,
  runWatchmeAllReport,
  runWatchmeReport,
  sessionProvability,
} from "./watchme-report";
import type { WatchmeJudgePhase, WatchmeReportDeps, WatchmeReportOptions } from "./watchme-report";

// Secret-shaped strings are BUILT FROM PARTS at runtime — factory's push
// protection blocks real-shaped secret literals in test fixtures.
const SECRET = ["sk-", "ant-", "api03-", "wachtme", "0123456789abcdef"].join("");
const redactSecret = (s: string): string => s.split(SECRET).join("[REDACTED]");

const PRICING: PricingTable = {
  version: "watchme-test",
  providers: {
    anthropic: {
      "claude-big": { inputPer1M: 10, outputPer1M: 20 },
      "claude-small": { inputPer1M: 1, outputPer1M: 2 },
      "claude-judge": { inputPer1M: 1, outputPer1M: 1 },
    },
    openai: {
      "gpt-tiny": { inputPer1M: 0.5, outputPer1M: 1 },
    },
  },
};

const CAP = (tool_use: boolean) =>
  ({ caching: "explicit", tool_use, vision: true, thinking: false, web_search: false }) as const;

const CAPABILITIES: CapabilityTable = {
  version: "watchme-test",
  providers: {
    anthropic: {
      "claude-big": CAP(true),
      "claude-small": CAP(true),
      "claude-judge": CAP(true),
    },
    openai: {
      "gpt-tiny": CAP(false),
    },
  },
};

// -- fixture helpers --------------------------------------------------------

let sessionCounter = 0;
function freshSessionId(): string {
  sessionCounter += 1;
  return `sess_${sessionCounter.toString(16).padStart(16, "0")}`;
}

const jsonl = (events: ReadonlyArray<unknown>): string =>
  `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;

const ev = (kind: string, payload: unknown): { ts: number; kind: string; payload: unknown } => ({
  ts: 1_700_000_000_000,
  kind,
  payload,
});

function userMsg(text: string): unknown {
  return ev("user_message", { content: text });
}
function assistantMsg(text: string): unknown {
  return ev("assistant_message", { content: [{ type: "text", text }] });
}
function siblingResponse(
  sessionId: string,
  turnNumber: number,
  model: string,
  usage: { input: number; output: number; cacheRead?: number; cacheCreate?: number },
  durationMs = 1200,
): unknown {
  return {
    runId: "run_1",
    sessionId,
    turnNumber,
    traceId: "t".repeat(32),
    spanId: "s".repeat(16),
    timestamp: new Date(1_700_000_000_000).toISOString(),
    kind: "model_response",
    model,
    provider: "anthropic",
    stopReason: "end_turn",
    usage,
    durationMs,
  };
}

function feedbackLine(sessionId: string, turnNumber: number, thumbs: "up" | "down"): unknown {
  return ev("user_feedback", {
    schemaVersion: 1,
    id: `fb_${sessionId}_${turnNumber}`,
    sessionId,
    turnNumber,
    modality: "binary",
    rating: { thumbs },
    source: "cli",
    ts: new Date(1_700_000_000_500).toISOString(),
  });
}

type Harness = {
  crewhausDir: string;
  sessionsDir: string;
  store: ReturnType<typeof openWatchmeStore>;
};

// Every temp root a test makes, removed after it: the suite left one
// directory per harness in $TMPDIR on every run (review I40). `made` keeps
// them all for the last test's check that none outlived its test.
const made: string[] = [];
let live: string[] = [];
function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  made.push(root);
  live.push(root);
  return root;
}
afterEach(() => {
  for (const root of live) rmSync(root, { recursive: true, force: true });
  live = [];
});

function makeHarness(): Harness {
  const root = tempRoot("watchme-report-");
  const crewhausDir = join(root, ".crewhaus");
  const sessionsDir = join(crewhausDir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  return { crewhausDir, sessionsDir, store: openWatchmeStore(crewhausDir) };
}

function makeDeps(harness: Harness, overrides: Partial<WatchmeReportDeps> = {}): WatchmeReportDeps {
  return {
    fs: nodeReportFs(dirname(harness.crewhausDir)),
    touched: () => ({ sessions: new Set(), undetermined: false }),
    now: () => 1_700_000_100_000,
    store: harness.store,
    deriveTurns,
    clusterIntents,
    orderedTurnsFromSessions,
    redactDigest,
    redact: redactSecret,
    graderRegistry: () =>
      defaultGraderRegistry({ pluginRoot: join(harness.crewhausDir, "no-plugins") }),
    openScoreboard,
    pricing: PRICING,
    capabilities: CAPABILITIES,
    joinQualityToArms,
    ...overrides,
  };
}

function baseOpts(
  harness: Harness,
  extra: Partial<WatchmeReportOptions> = {},
): WatchmeReportOptions {
  return {
    crewhausDir: harness.crewhausDir,
    specName: "watchme-fixture",
    target: "cli",
    ...extra,
  };
}

/** Seed one 1-turn "exact" session: sibling model_response + model_route +
 *  tool_use/result; input/output/tool_result may carry the secret. */
function seedExactSession(
  harness: Harness,
  opts: { rateTurn1?: "up" | "down"; extraTurns?: number; withSecret?: boolean } = {},
): string {
  const id = freshSessionId();
  const secretPart = opts.withSecret === true ? ` token ${SECRET}` : "";
  const events: unknown[] = [
    userMsg(`How do I export my session data to CSV format?${secretPart}`),
    ev("tool_use", { id: "tu1", name: "Export", input: {} }),
    ev("tool_result", {
      toolUseId: "tu1",
      content: `export command writes session data to CSV files${secretPart}`,
      isError: false,
    }),
    assistantMsg(`The export command writes session data to CSV files.${secretPart}`),
    ev("model_route", {
      turnNumber: 1,
      routeKey: "hard",
      model: "claude-big",
      policy: "learned",
      reason: "test",
    }),
  ];
  const sibling: unknown[] = [
    siblingResponse(id, 1, "claude-big", { input: 1000, output: 200, cacheRead: 500 }),
  ];
  for (let i = 0; i < (opts.extraTurns ?? 0); i += 1) {
    const turn = 2 + i;
    events.push(userMsg(`Tell me more about export option number ${turn} please`));
    events.push(assistantMsg(`Export option ${turn} writes a separate file.`));
    sibling.push(siblingResponse(id, turn, "claude-big", { input: 100, output: 50 }));
  }
  if (opts.rateTurn1 !== undefined) events.push(feedbackLine(id, 1, opts.rateTurn1));
  writeFileSync(join(harness.sessionsDir, `${id}.jsonl`), jsonl(events));
  writeFileSync(join(harness.sessionsDir, `${id}.events.jsonl`), jsonl(sibling));
  return id;
}

/**
 * 0.6.0 §7.9 — one CASCADE turn: a graded draft on the `fast` profile arm,
 * then a forced escalation onto `strong`, so turn 1 carries TWO durable
 * `model_route` lines, each stamped with its stage.
 */
function seedCascadeSession(harness: Harness): string {
  const id = freshSessionId();
  const events: unknown[] = [
    userMsg("How do I export my session data to CSV format?"),
    assistantMsg("The export command writes session data to CSV files."),
    ev("model_route", {
      turnNumber: 1,
      routeKey: "hard",
      model: "wire-haiku",
      specModel: "claude-haiku-4-5",
      profile: "fast",
      stage: "draft",
      strategy: "cascade",
      policy: "learned",
      reason: "test",
    }),
    ev("model_route", {
      turnNumber: 1,
      routeKey: "hard",
      model: "wire-opus",
      specModel: "claude-opus-4-1",
      profile: "strong",
      stage: "escalate",
      strategy: "cascade",
      policy: "forced",
      reason: "escalated after a failing grade",
    }),
    feedbackLine(id, 1, "up"),
  ];
  writeFileSync(join(harness.sessionsDir, `${id}.jsonl`), jsonl(events));
  writeFileSync(
    join(harness.sessionsDir, `${id}.events.jsonl`),
    jsonl([siblingResponse(id, 1, "claude-opus-4-1", { input: 1000, output: 200 })]),
  );
  return id;
}

/** Seed one 2-turn "ordered" session: durable mirrors only, no sibling. */
function seedOrderedSession(harness: Harness): string {
  const id = freshSessionId();
  const events: unknown[] = [
    userMsg("Summarize the quarterly revenue numbers for the board deck"),
    assistantMsg("Revenue grew nine percent quarter over quarter."),
    ev("cost_accrual", {
      provider: "anthropic",
      modelId: "claude-small",
      inputTokens: 400,
      outputTokens: 100,
      cachedReadTokens: 0,
      costUsdMicros: 600,
    }),
    ev("model_meta", { stopReason: "end_turn", model: "claude-small" }),
    userMsg("Now list the top three cost drivers from the revenue report"),
    assistantMsg("The top cost drivers are compute, storage, and support."),
    ev("cost_accrual", {
      provider: "anthropic",
      modelId: "claude-small",
      inputTokens: 600,
      outputTokens: 150,
      cachedReadTokens: 0,
      costUsdMicros: 900,
    }),
    ev("model_meta", { stopReason: "end_turn", model: "claude-small" }),
  ];
  writeFileSync(join(harness.sessionsDir, `${id}.jsonl`), jsonl(events));
  return id;
}

/** Seed one 2-turn "ordered" session with TWO models (claude-small then
 *  claude-big), durable mirrors only, no sibling and no `model_route` lines —
 *  so per-turn model attribution is impossible and modelForTurn must leave the
 *  turn UNATTRIBUTED (never the dominant model). */
function seedOrderedTwoModelSession(harness: Harness): string {
  const id = freshSessionId();
  const events: unknown[] = [
    userMsg("Draft the opening paragraph for the quarterly board update"),
    assistantMsg("Revenue grew nine percent quarter over quarter."),
    ev("cost_accrual", {
      provider: "anthropic",
      modelId: "claude-small",
      inputTokens: 400,
      outputTokens: 100,
      cachedReadTokens: 0,
      costUsdMicros: 600,
    }),
    ev("model_meta", { stopReason: "end_turn", model: "claude-small" }),
    userMsg("Now expand it into three detailed paragraphs for the appendix"),
    assistantMsg("The top cost drivers are compute, storage, and support."),
    ev("cost_accrual", {
      provider: "anthropic",
      modelId: "claude-big",
      inputTokens: 600,
      outputTokens: 150,
      cachedReadTokens: 0,
      costUsdMicros: 900,
    }),
    ev("model_meta", { stopReason: "end_turn", model: "claude-big" }),
  ];
  writeFileSync(join(harness.sessionsDir, `${id}.jsonl`), jsonl(events));
  return id;
}

/** Overwrite a session's `.jsonl` (+ exact sibling) with `turnCount` turns and
 *  a strictly-later mtime, simulating a live session that grew since its last
 *  digest. */
function growExactSession(harness: Harness, id: string, turnCount: number): void {
  const events: unknown[] = [];
  const sibling: unknown[] = [];
  for (let turn = 1; turn <= turnCount; turn += 1) {
    events.push(userMsg(`Question number ${turn} about exporting session data please`));
    events.push(assistantMsg(`Answer number ${turn} about the export flow.`));
    sibling.push(siblingResponse(id, turn, "claude-big", { input: 100, output: 50 }));
  }
  writeFileSync(join(harness.sessionsDir, `${id}.jsonl`), jsonl(events));
  writeFileSync(join(harness.sessionsDir, `${id}.events.jsonl`), jsonl(sibling));
  const future = Date.now() / 1000 + 120; // strictly after the prior digest
  utimesSync(join(harness.sessionsDir, `${id}.jsonl`), future, future);
}

// -- turnNumber PARITY property test ---------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("turnNumber parity (deriveTurns vs envelope)", () => {
  test("property: deriveTurns count === max sibling envelope turnNumber across seeded fixtures", () => {
    for (let seed = 1; seed <= 30; seed += 1) {
      const rand = mulberry32(seed);
      const sessionId = `sess_${seed.toString(16).padStart(16, "0")}`;
      const turnCount = 1 + Math.floor(rand() * 5);
      const events: Array<{ kind: string; payload: unknown }> = [];
      const sibling: unknown[] = [];
      for (let turn = 1; turn <= turnCount; turn += 1) {
        // Runtime-injected nudges are NOT turns.
        if (rand() < 0.4) {
          events.push({
            kind: "user_message",
            payload: { content: "continue", synthetic: true },
          });
        }
        events.push({ kind: "user_message", payload: { content: `question number ${turn}` } });
        if (rand() < 0.5) {
          // Tool round-trip: the tool_result ECHO user message is not a turn.
          events.push({
            kind: "assistant_message",
            payload: { content: [{ type: "tool_use", id: `t${turn}`, name: "Fetch" }] },
          });
          events.push({
            kind: "user_message",
            payload: { content: [{ type: "tool_result", tool_use_id: `t${turn}` }] },
          });
          sibling.push(siblingResponse(sessionId, turn, "claude-big", { input: 10, output: 5 }));
        }
        events.push({
          kind: "assistant_message",
          payload: { content: [{ type: "text", text: `answer ${turn}` }] },
        });
        sibling.push(siblingResponse(sessionId, turn, "claude-big", { input: 20, output: 10 }));
      }
      const derived = deriveTurns(events as ReadonlyArray<LoggedEvent>);
      const maxEnvelope = Math.max(...sibling.map((s) => (s as { turnNumber: number }).turnNumber));
      expect(derived.length).toBe(turnCount);
      expect(maxEnvelope).toBe(turnCount);
      expect(derived.length).toBe(maxEnvelope);
    }
  });
});

// -- attribution ------------------------------------------------------------

describe("attributeModels", () => {
  const sessionEvents: LoggedEvent[] = [
    {
      kind: "cost_accrual",
      payload: {
        provider: "anthropic",
        modelId: "claude-big",
        inputTokens: 1000,
        outputTokens: 200,
        cachedReadTokens: 500,
        costUsdMicros: 14500,
      },
    },
    { kind: "model_meta", payload: { stopReason: "end_turn", model: "claude-big" } },
  ];

  test("exact: sibling model_response envelopes drive per-turn attribution", () => {
    const sibling = [
      siblingResponse("sess_a", 1, "claude-big", { input: 1000, output: 200, cacheRead: 500 }),
      siblingResponse("sess_a", 2, "claude-big", { input: 100, output: 50 }),
    ] as ReadonlyArray<LoggedEvent>;
    const attribution = attributeModels([], sibling, PRICING);
    expect(attribution.joinConfidence).toBe("exact");
    expect(attribution.perTurnModel).toBeDefined();
    expect(attribution.perTurnModel?.get(1)).toBe("claude-big");
    expect(attribution.perTurnModel?.get(2)).toBe("claude-big");
    expect(attribution.models).toHaveLength(1);
    const model = attribution.models[0];
    expect(model?.turns).toBe(2);
    expect(model?.usage).toEqual({ in: 1100, out: 250, cacheRead: 500, cacheCreate: 0 });
    // Cost hand-check: repriced from the injected table via computeCostMicros.
    const row = PRICING.providers.anthropic?.["claude-big"];
    expect(model?.costUsdMicros).toBe(
      computeCostMicros(row as NonNullable<typeof row>, 1000, 200, 500, 0) +
        computeCostMicros(row as NonNullable<typeof row>, 100, 50, 0, 0),
    );
  });

  test("ordered: durable mirrors aggregate at SESSION level only — no per-turn map", () => {
    const attribution = attributeModels(sessionEvents, [], PRICING);
    expect(attribution.joinConfidence).toBe("ordered");
    expect(attribution.perTurnModel).toBeUndefined();
    expect(attribution.perTurnLatencyMs).toBeUndefined();
    expect(attribution.models).toHaveLength(1);
    expect(attribution.models[0]?.costUsdMicros).toBe(14500);
  });

  test("unpriced model is flagged, never priced as free", () => {
    const events: LoggedEvent[] = [
      {
        kind: "cost_accrual",
        payload: {
          provider: "anthropic",
          modelId: "claude-mystery",
          inputTokens: 10,
          outputTokens: 5,
          cachedReadTokens: 0,
          costUsdMicros: 0,
        },
      },
    ];
    const attribution = attributeModels(events, [], PRICING);
    expect(attribution.models[0]?.unpriced).toBe(true);
  });
});

// -- counterfactuals --------------------------------------------------------

describe("buildCounterfactuals", () => {
  const bigUsage = { in: 1000, out: 200, cacheRead: 500, cacheCreate: 0 };
  const currentBig = {
    wire: "claude-big",
    provider: "anthropic",
    turns: 2,
    usage: bigUsage,
    costUsdMicros: 14500,
  };

  test("projected cost + delta hand-check against computeCostMicros", () => {
    const rows = buildCounterfactuals({
      models: [currentBig],
      require: {},
      pricing: PRICING,
      capabilities: CAPABILITIES,
      arms: [],
      turnQuality: [],
    });
    const small = rows.find((r) => r.candidate === "claude-small");
    expect(small).toBeDefined();
    const smallRow = PRICING.providers.anthropic?.["claude-small"];
    const expected = computeCostMicros(smallRow as NonNullable<typeof smallRow>, 1000, 200, 500, 0);
    expect(small?.projectedCostUsdMicros).toBe(expected);
    expect(small?.deltaUsdMicros).toBe(14500 - expected);
    expect(small?.verify.argv).toEqual([...WATCHME_VERIFY_ARGV]);
  });

  test("capability filter: a candidate lacking an exercised capability is excluded", () => {
    const rows = buildCounterfactuals({
      models: [currentBig],
      require: { tool_use: true },
      pricing: PRICING,
      capabilities: CAPABILITIES,
      arms: [],
      turnQuality: [],
    });
    expect(rows.some((r) => r.candidate === "openai/gpt-tiny")).toBe(false);
    expect(rows.some((r) => r.candidate === "claude-small")).toBe(true);
  });

  test("cache-re-warm penalty present on cross-provider hops off a warm session", () => {
    const rows = buildCounterfactuals({
      models: [currentBig],
      require: {},
      pricing: PRICING,
      capabilities: CAPABILITIES,
      arms: [],
      turnQuality: [],
    });
    const cross = rows.find((r) => r.candidate === "openai/gpt-tiny");
    const same = rows.find((r) => r.candidate === "claude-small");
    expect(cross?.cacheRewarmPenaltyMicros).toBeGreaterThan(0);
    expect(cross?.effectiveTurnCostMicros).toBeGreaterThan(0);
    expect(same?.cacheRewarmPenaltyMicros).toBe(0);
  });

  test("unpriced current model: delta is UNKNOWN (undefined), never free", () => {
    const rows = buildCounterfactuals({
      models: [{ ...currentBig, costUsdMicros: undefined, unpriced: true } as never],
      require: {},
      pricing: PRICING,
      capabilities: CAPABILITIES,
      arms: [],
      turnQuality: [],
    });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.deltaUsdMicros).toBeUndefined();
  });

  test("evidence tiers: arms > watchme quality > unverified", () => {
    const rows = buildCounterfactuals({
      models: [currentBig],
      require: {},
      pricing: PRICING,
      capabilities: CAPABILITIES,
      arms: [
        {
          routeKey: "q:hard",
          model: "claude-small",
          n: 4,
          meanReward: 0.8,
          varReward: 0,
          meanLatencyMs: 0,
          meanCostUsd: 0,
          costCount: 0,
          meanQuality: 0,
          qualityCount: 0,
          ungraded: 0,
        },
      ],
      turnQuality: [{ model: "openai/gpt-tiny", score: 0.6 }],
    });
    expect(rows.find((r) => r.candidate === "claude-small")?.evidence).toEqual({
      tier: "arms",
      n: 4,
      mean: 0.8,
    });
    expect(rows.find((r) => r.candidate === "openai/gpt-tiny")?.evidence).toEqual({
      tier: "watchme",
      n: 1,
      mean: 0.6,
    });
  });
});

// -- continuity direction ---------------------------------------------------

describe("rollupContinuity", () => {
  const obsWith = (name: string, score: number) =>
    ({
      v: 1,
      sessionId: "sess_0000000000000001",
      specName: "s",
      target: "cli",
      ts: 0,
      turnCount: 1,
      joinConfidence: "ordered",
      models: [],
      toolStats: [],
      continuity: { [name]: { score, passed: true, higherIsBetter: true } },
      intentKeys: [],
    }) as never;

  test("lower-is-better metric breaches ABOVE its threshold", () => {
    const rows = rollupContinuity([obsWith("continuity.reAskRate", 0.5)]);
    const reAsk = rows.find((r) => r.name === "continuity.reAskRate");
    expect(reAsk?.higherIsBetter).toBe(false);
    expect(reAsk?.breach).toBe(true);
    const clean = rollupContinuity([obsWith("continuity.reAskRate", 0)]);
    expect(clean.find((r) => r.name === "continuity.reAskRate")?.breach).toBe(false);
  });

  test("higher-is-better metric breaches BELOW its threshold", () => {
    const rows = rollupContinuity([obsWith("continuity.reqRetention", 0.5)]);
    expect(rows.find((r) => r.name === "continuity.reqRetention")?.breach).toBe(true);
    const good = rollupContinuity([obsWith("continuity.reqRetention", 0.95)]);
    expect(good.find((r) => r.name === "continuity.reqRetention")?.breach).toBe(false);
  });

  test("no samples ⇒ no breach", () => {
    for (const row of rollupContinuity([])) expect(row.breach).toBe(false);
  });
});

// -- 0.8.0 §9.3 — the provability gate's verdicts ---------------------------

/** One `provability_graded` event-log line as runtime-core's gate writes it. */
function gradedLine(
  turnNumber: number,
  verdict: "pass" | "fail" | "unverified",
  extra: Record<string, unknown> = {},
): unknown {
  return ev("provability_graded", {
    level: "grounded",
    verdict,
    score: verdict === "pass" ? 1 : 0.5,
    threshold: 1,
    achieved: verdict === "pass" ? "grounded" : "cited",
    claims: verdict === "unverified" ? 0 : 2,
    met: verdict === "pass" ? 2 : verdict === "fail" ? 1 : 0,
    unmet: verdict === "fail" ? 1 : 0,
    assumptions: 0,
    retryIndex: 0,
    maxRetries: 1,
    turnNumber,
    bundleHash: `sha256:${turnNumber}`,
    ...extra,
  });
}

const asLogged = (lines: ReadonlyArray<unknown>): LoggedEvent[] => lines as LoggedEvent[];

describe("sessionProvability", () => {
  test("no provability_graded line: undefined (the heuristic stays in charge)", () => {
    expect(sessionProvability(asLogged([userMsg("hi"), assistantMsg("hello")]))).toBeUndefined();
  });

  test("each turn's STANDING pass is its last: a failed-then-passed retry ends passing", () => {
    const got = sessionProvability(
      asLogged([
        gradedLine(1, "fail"),
        gradedLine(1, "pass", { retryIndex: 1 }),
        gradedLine(2, "fail", { bundlePath: "/proofs/turn-2.json" }),
      ]),
    );
    expect(got?.digest).toEqual({
      level: "grounded",
      achieved: "cited",
      unmet: 1,
      turns: 2,
      failing: 1,
    });
    expect(got).toMatchObject({ claims: 4, met: 3, counted: 4 });
    expect(got?.failingBundlePaths).toEqual(["/proofs/turn-2.json"]);
  });

  test("unverified turns are gated turns but carry no claims, failure or rung — tallied apart", () => {
    const got = sessionProvability(asLogged([gradedLine(1, "pass"), gradedLine(2, "unverified")]));
    expect(got?.digest).toEqual({
      level: "grounded",
      achieved: "grounded",
      unmet: 0,
      turns: 2,
      failing: 0,
      unverified: 1,
    });
    expect(got?.verified).toBe(1);
    const only = sessionProvability(asLogged([gradedLine(1, "unverified")]));
    expect(only?.digest).toMatchObject({ achieved: "none", turns: 1, unverified: 1 });
    expect(only?.verified).toBe(0);
    // A session with no unverified turn carries no `unverified` key (additive).
    const clean = sessionProvability(asLogged([gradedLine(1, "pass")]));
    expect(clean?.digest).not.toHaveProperty("unverified");
  });

  test("assumptions leave the counted denominator; malformed lines are skipped", () => {
    const got = sessionProvability(
      asLogged([
        gradedLine(1, "pass", { claims: 3, met: 2, assumptions: 1 }),
        ev("provability_graded", { verdict: "pass" }),
        ev("provability_graded", { turnNumber: 5, level: "off", verdict: "pass" }),
      ]),
    );
    expect(got).toMatchObject({ claims: 3, met: 2, counted: 2 });
    expect(got?.digest.turns).toBe(1);
  });

  test("cited-floor turns keep their failure and rung but never enter the grounded counts (review I33)", () => {
    // Design §2, cited row: "a fabricated-but-well-formed reference passes
    // this rung" — a met claim at `cited` is not a grounded one.
    const got = sessionProvability(
      asLogged([
        gradedLine(1, "pass", { level: "cited", achieved: "cited" }),
        gradedLine(2, "fail", { level: "cited", achieved: "none", met: 1, unmet: 1 }),
        gradedLine(3, "pass"),
      ]),
    );
    expect(got?.digest).toEqual({
      level: "cited",
      achieved: "none",
      unmet: 1,
      turns: 3,
      failing: 1,
      citedFloor: 2,
    });
    expect(got).toMatchObject({ verified: 3, grounding: 1, claims: 2, met: 2, counted: 2 });
    const citedOnly = sessionProvability(
      asLogged([gradedLine(1, "pass", { level: "cited", achieved: "cited" })]),
    );
    expect(citedOnly).toMatchObject({ verified: 1, grounding: 0, claims: 0, met: 0 });
  });

  test("declared assumptions, accepted and refused, are tallied over the verified passes (review I61)", () => {
    const got = sessionProvability(
      asLogged([
        gradedLine(1, "pass", { claims: 2, met: 0, assumptions: 2 }),
        gradedLine(2, "fail", { claims: 1, met: 0, unmet: 1, assumptionsRefused: 1 }),
        gradedLine(3, "unverified", { assumptions: 5 }),
      ]),
    );
    expect(got?.digest).toMatchObject({ assumptions: 2, assumptionsRefused: 1, unverified: 1 });
    expect(got).toMatchObject({ claims: 3, met: 0, counted: 1 });
    // None declared: no key (additive).
    expect(sessionProvability(asLogged([gradedLine(1, "pass")]))?.digest).not.toHaveProperty(
      "assumptions",
    );
  });

  test("a proof's hypotheses are assumptions too — tallied, never claims (design §6.4, §10; review I35)", () => {
    // summarizeBundle carries the hypotheses accepted proofs rest on as
    // `hypotheses`, apart from the declared `assumptions`.
    const got = sessionProvability(
      asLogged([
        gradedLine(1, "pass", {
          level: "proven",
          achieved: "proven",
          claims: 1,
          met: 1,
          hypotheses: 2,
        }),
        gradedLine(2, "pass", { claims: 2, met: 1, assumptions: 1, hypotheses: 1 }),
        gradedLine(3, "unverified", { hypotheses: 4 }),
      ]),
    );
    expect(got?.digest).toMatchObject({ assumptions: 4, unverified: 1 });
    // Not claims: the counted claims leave out only the declared assumption.
    expect(got).toMatchObject({ claims: 3, met: 2, counted: 2 });
  });

  test("the floor is the most common one", () => {
    const got = sessionProvability(
      asLogged([
        gradedLine(1, "pass", { level: "cited", achieved: "cited" }),
        gradedLine(2, "pass", { level: "checked", achieved: "checked" }),
        gradedLine(3, "pass", { level: "checked", achieved: "checked" }),
      ]),
    );
    expect(got?.digest).toMatchObject({ level: "checked", achieved: "cited" });
  });
});

describe("rollupProvability", () => {
  const obs = (provability?: Record<string, unknown>) =>
    ({
      v: 1,
      sessionId: "sess_0000000000000001",
      specName: "s",
      target: "cli",
      ts: 0,
      turnCount: 1,
      joinConfidence: "ordered",
      models: [],
      toolStats: [],
      intentKeys: [],
      ...(provability !== undefined ? { factuality: { claims: 1, grounded: 1, provability } } : {}),
    }) as never;

  test("sums the gated sessions and tallies floors and weakest rungs; none ⇒ undefined", () => {
    expect(rollupProvability([obs()])).toBeUndefined();
    expect(
      rollupProvability([
        obs({ level: "grounded", achieved: "cited", unmet: 2, turns: 3, failing: 1 }),
        obs({ level: "grounded", achieved: "grounded", unmet: 0, turns: 2, failing: 0 }),
        obs(),
      ]),
    ).toEqual({
      sessions: 2,
      exactSessions: 2,
      turns: 5,
      failing: 1,
      unverified: 0,
      citedFloor: 0,
      unmet: 2,
      assumptions: 0,
      assumptionsRefused: 0,
      levels: { grounded: 2 },
      weakestAchieved: { cited: 1, grounded: 1 },
    });
  });

  test("sums the unverified turns", () => {
    expect(
      rollupProvability([
        obs({ level: "grounded", achieved: "none", unmet: 0, turns: 3, failing: 0, unverified: 3 }),
        obs({
          level: "grounded",
          achieved: "cited",
          unmet: 1,
          turns: 2,
          failing: 1,
          unverified: 1,
        }),
      ]),
    ).toMatchObject({ sessions: 2, turns: 5, failing: 1, unverified: 4 });
  });

  test("a session with no grounding turn is gated but not exact; cited and assumption counts sum (reviews I33/I61)", () => {
    expect(
      rollupProvability([
        obs({ level: "cited", achieved: "cited", unmet: 0, turns: 2, failing: 0, citedFloor: 2 }),
        obs({ level: "grounded", achieved: "none", unmet: 0, turns: 1, failing: 0, unverified: 1 }),
        obs({
          level: "grounded",
          achieved: "grounded",
          unmet: 1,
          turns: 3,
          failing: 1,
          citedFloor: 1,
          assumptions: 2,
          assumptionsRefused: 1,
        }),
      ]),
    ).toMatchObject({
      sessions: 3,
      exactSessions: 1,
      citedFloor: 3,
      unverified: 1,
      assumptions: 2,
      assumptionsRefused: 1,
    });
  });
});

// -- full report ------------------------------------------------------------

describe("runWatchmeReport", () => {
  test("0.8.0 §9.3 — a gated session's factuality is the gate's exact verdict; ungated keeps the heuristic", async () => {
    const harness = makeHarness();
    const gatedId = freshSessionId();
    const bundlePath = join(harness.crewhausDir, "proofs", "fx", gatedId, "turn-1.json");
    mkdirSync(join(harness.crewhausDir, "proofs", "fx", gatedId), { recursive: true });
    writeFileSync(
      bundlePath,
      JSON.stringify({
        version: 1,
        verdict: "fail",
        claims: [
          { index: 0, text: "Refunds take 14 days.", status: "met", bindings: [] },
          { index: 1, text: `The fee is waived for ${SECRET}.`, status: "unmet", bindings: [] },
        ],
      }),
    );
    writeFileSync(
      join(harness.sessionsDir, `${gatedId}.jsonl`),
      jsonl([
        userMsg("What is the refund window and the fee?"),
        assistantMsg("Refunds take 14 days [1]. The fee is waived [2]."),
        gradedLine(1, "fail", { retryIndex: 0 }),
        gradedLine(1, "fail", { retryIndex: 1, bundlePath }),
      ]),
    );
    seedExactSession(harness); // ungated: the heuristic roll-up
    const result = await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    expect(result.outcome).toBe("written");
    const observations = harness.store.readObservations();
    const gated = observations.find((o) => o.sessionId === gatedId);
    expect(gated?.factuality).toEqual({
      claims: 2,
      grounded: 1,
      faithfulness: 0.5,
      provability: { level: "grounded", achieved: "cited", unmet: 1, turns: 1, failing: 1 },
    });
    const ungated = observations.find((o) => o.sessionId !== gatedId);
    expect(ungated?.factuality?.provability).toBeUndefined();
    expect(ungated?.factuality?.claims).toBeGreaterThan(0);

    const report = result.report;
    if (report === undefined) throw new Error("unreachable");
    expect(report.factuality.provability).toEqual({
      sessions: 1,
      exactSessions: 1,
      turns: 1,
      failing: 1,
      unverified: 0,
      citedFloor: 0,
      unmet: 1,
      assumptions: 0,
      assumptionsRefused: 0,
      levels: { grounded: 1 },
      weakestAchieved: { cited: 1 },
    });
    // The unmet claim from the persisted bundle is the example — redacted.
    expect(report.factuality.exampleUngrounded).toContain("The fee is waived for [REDACTED].");
    const md = readFileSync(join(result.outDir as string, "report.md"), "utf8");
    expect(md).toContain("- Provability gate (exact, per turn");
    expect(md).toContain("replaces the heuristic for 1 of 1 gated session(s)");
    expect(md).toContain("1 still failing after retries");
    expect(md).toContain("0 assumption(s)");
    expect(md).not.toContain(SECRET);
  });

  test("a conversation that used a person's profile is never observed; its untouched twin is", async () => {
    const harness = makeHarness();
    const touched = freshSessionId();
    const plain = freshSessionId();
    const traced = freshSessionId();
    const turn = [userMsg("What is the refund window?"), assistantMsg("Refunds take 14 days.")];
    writeFileSync(
      join(harness.sessionsDir, `${touched}.jsonl`),
      jsonl([ev("people_projected", { grant: "pgr_x", rev: 1 }), ...turn]),
    );
    writeFileSync(join(harness.sessionsDir, `${plain}.jsonl`), jsonl(turn));
    // The trace beside a log may be all that says it.
    writeFileSync(join(harness.sessionsDir, `${traced}.jsonl`), jsonl(turn));
    const carried = {
      kind: "people_context",
      slot: "asker",
      grant: "pgr_x",
      rev: 1,
      items: 1,
      withheld: 0,
    };
    writeFileSync(join(harness.sessionsDir, `${traced}.events.jsonl`), jsonl([carried]));
    const result = await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    expect(result.outcome).toBe("written");
    const seen = harness.store.readObservations().map((o) => o.sessionId);
    expect(seen).toContain(plain);
    expect(seen).not.toContain(touched);
    expect(seen).not.toContain(traced);
  });

  test("a conversation whose trace can't be read whole is observed only where no profile was used", async () => {
    for (const held of [false, true]) {
      const harness = makeHarness();
      const id = freshSessionId();
      const turn = [userMsg("What is the refund window?"), assistantMsg("Refunds take 14 days.")];
      writeFileSync(join(harness.sessionsDir, `${id}.jsonl`), jsonl(turn));
      writeFileSync(join(harness.sessionsDir, `${id}.events.jsonl`), '{"ts":');
      if (held)
        mkdirSync(join(harness.crewhausDir, "run", "control", "people"), { recursive: true });
      await runWatchmeReport(baseOpts(harness), makeDeps(harness));
      const seen = harness.store.readObservations().map((o) => o.sessionId);
      expect([held, seen]).toEqual([held, held ? [] : [id]]);
    }
  });

  /** A harness whose conversations and ratings each say `word`, and a judge that counts. */
  function judged(words: readonly string[]) {
    const harness = makeHarness();
    const ids = words.map(() => freshSessionId());
    const feedback = join(harness.crewhausDir, "feedback");
    mkdirSync(feedback, { recursive: true });
    for (const [n, word] of words.entries()) {
      const id = ids[n] as string;
      const turn = [userMsg(`What is the ${word} window?`), assistantMsg(`${word} takes 14 days.`)];
      // The first turn is rated below, so the second is the judge's.
      writeFileSync(join(harness.sessionsDir, `${id}.jsonl`), jsonl([...turn, ...turn]));
      const rating = {
        schemaVersion: 1,
        id: `fb_${n}`,
        sessionId: id,
        turnNumber: 1,
        ts: "2026-11-20T00:00:00.000Z",
        source: "web",
        modality: "binary",
        rating: { thumbs: "up" },
        comment: word,
      };
      writeFileSync(join(feedback, `${n}.jsonl`), jsonl([rating]));
    }
    const asked: string[] = [];
    const over: Partial<WatchmeReportDeps> = {
      judgePhase: {
        model: "claude-judge",
        judgeTurn: async ({ sessionId }) => {
          asked.push(sessionId);
          return { score: 1, rationale: "fine", spentUsd: 0 };
        },
      },
    };
    const opts = baseOpts(harness, {
      judge: { model: "claude-judge", sampleRate: 1, budgetUsd: 1 },
    });
    return { harness, ids, asked, over, opts };
  }

  test("a conversation the harness's records name, and one it started, are never observed or judged", async () => {
    const words = ["refund", "holiday", "delivery"];
    const { harness, ids, asked, over, opts } = judged(words);
    const [parent, child, plain] = ids as [string, string, string];
    let read = 0;
    const deps = makeDeps(harness, {
      ...over,
      touched: () => {
        read += 1;
        return { sessions: new Set([parent, child]), undetermined: false };
      },
    });
    const result = await runWatchmeReport(opts, deps);
    expect(read).toBe(1);
    expect(harness.store.readObservations().map((o) => o.sessionId)).toEqual([plain]);
    expect([...new Set(asked)]).toEqual([plain]);
    expect(Object.keys(harness.store.state().observed ?? {})).toEqual([plain]);
    expect(result.report?.quality.ratings).toBe(1);
    const written = result.files.map((file) => readFileSync(file, "utf8")).join("\n");
    expect(written).toContain("delivery");
    for (const word of ["refund", "holiday"]) expect(written).not.toContain(word);
    // Nor when it is the one asked for.
    await runWatchmeReport({ ...opts, sessionId: child }, deps);
    expect(harness.store.readObservations().map((o) => o.sessionId)).toEqual([plain]);
  });

  test("when which ones used a profile can't be told none is observed, and it says why", async () => {
    const { harness, ids, asked, over, opts } = judged(["refund"]);
    const before = harness.store.state();
    const warned: string[] = [];
    const deps = makeDeps(harness, {
      ...over,
      touched: () => ({ sessions: new Set(), undetermined: true }),
      warn: (message) => warned.push(message),
    });
    const result = await runWatchmeReport(opts, deps);
    expect([harness.store.readObservations(), asked]).toEqual([[], []]);
    expect(warned.filter((line) => line.includes("could not be read whole"))).toHaveLength(1);
    expect(result.report?.quality.ratings ?? 0).toBe(0);
    const after = harness.store.state();
    expect([after.watermark, after.observed]).toEqual([before.watermark, before.observed]);
    // The window was not used up: once it can be told, the same one is judged.
    await runWatchmeReport(opts, makeDeps(harness, over));
    expect([...new Set(asked)]).toEqual(ids);
  });

  test("only the harness's own logs are read", async () => {
    const { harness, ids } = judged(["refund", "holiday", "delivery"]);
    const elsewhere = join(harness.crewhausDir, "..", "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    const canary = ["CANARY", "elsewhere", "3391"].join("-");
    const [, second, third] = ids as [string, string, string];
    const planted = jsonl([userMsg(canary), assistantMsg(canary)]);
    writeFileSync(join(elsewhere, "log.jsonl"), planted);
    const log = (id: string) => join(harness.sessionsDir, `${id}.jsonl`);
    for (const id of [second, third]) rmSync(log(id));
    symlinkSync(join(elsewhere, "log.jsonl"), log(second));
    mkdirSync(log(third));
    const feedback = join(harness.crewhausDir, "feedback", "0.jsonl");
    writeFileSync(join(elsewhere, "ui.jsonl"), readFileSync(feedback));
    rmSync(feedback);
    symlinkSync(join(elsewhere, "ui.jsonl"), feedback);
    const warned: string[] = [];
    const deps = makeDeps(harness, { warn: (message) => warned.push(message) });
    const result = await runWatchmeReport(baseOpts(harness), deps);
    expect(harness.store.readObservations().map((o) => o.sessionId)).toEqual([ids[0] as string]);
    expect(warned).toContain("watchme: left out 3 file(s) that could not be read");
    expect(result.files.map((file) => readFileSync(file, "utf8")).join("")).not.toContain(canary);
  });

  test("a gated session whose every turn stood UNVERIFIED is never read as 100% faithful (review W3-C2)", async () => {
    const harness = makeHarness();
    const id = freshSessionId();
    writeFileSync(
      join(harness.sessionsDir, `${id}.jsonl`),
      jsonl([
        userMsg("What is the refund window?"),
        assistantMsg("Refunds take 14 days [1]."),
        gradedLine(1, "unverified"),
      ]),
    );
    const result = await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    expect(result.outcome).toBe("written");
    const obs = harness.store.readObservations().find((o) => o.sessionId === id);
    const f = obs?.factuality;
    // The digest says what happened…
    expect(f?.provability).toEqual({
      level: "grounded",
      achieved: "none",
      unmet: 0,
      turns: 1,
      failing: 0,
      unverified: 1,
    });
    // …and nothing claims the gate found the answer faithful.
    expect(f?.vacuous).not.toBe(true);
    expect(f?.faithfulness).not.toBe(1);
    const report = result.report;
    if (report === undefined) throw new Error("unreachable");
    expect(report.factuality.meanFaithfulness).not.toBe(1);
    expect(report.factuality.vacuousSessions).toBe(0);
    expect(report.factuality.provability).toMatchObject({ unverified: 1, failing: 0 });
    const md = readFileSync(join(result.outDir as string, "report.md"), "utf8");
    expect(md).toContain("1 turn(s) UNVERIFIED");
  });

  test("a mixed session: the verified turns are the verdict, the unverified ones are tallied", async () => {
    const harness = makeHarness();
    const id = freshSessionId();
    writeFileSync(
      join(harness.sessionsDir, `${id}.jsonl`),
      jsonl([
        userMsg("What is the refund window?"),
        assistantMsg("Refunds take 14 days [1]."),
        gradedLine(1, "pass"),
        gradedLine(2, "unverified"),
      ]),
    );
    const result = await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    const obs = harness.store.readObservations().find((o) => o.sessionId === id);
    expect(obs?.factuality).toEqual({
      claims: 2,
      grounded: 2,
      faithfulness: 1,
      provability: {
        level: "grounded",
        achieved: "grounded",
        unmet: 0,
        turns: 2,
        failing: 0,
        unverified: 1,
      },
    });
    expect(result.report?.factuality.provability).toMatchObject({ turns: 2, unverified: 1 });
  });

  test("a session gated at CITED keeps the heuristic: the lowest rung never reads as grounded (review I33)", async () => {
    // One answer citing two URLs, nothing fetched. At `cited` the gate meets
    // both claims (well-formed references) — design §2: that establishes
    // nothing about what the sources say.
    const transcript = [
      userMsg("What is the refund window and the restocking fee?"),
      assistantMsg(
        "Refunds take 14 days [1]. The restocking fee is 15 percent [2].\n\n[1]: https://acme.example/refunds\n[2]: https://acme.example/fees",
      ),
    ];
    const harness = makeHarness();
    const ungatedId = freshSessionId();
    writeFileSync(join(harness.sessionsDir, `${ungatedId}.jsonl`), jsonl(transcript));
    const citedId = freshSessionId();
    writeFileSync(
      join(harness.sessionsDir, `${citedId}.jsonl`),
      jsonl([
        ...transcript,
        gradedLine(1, "pass", { level: "cited", achieved: "cited", claims: 2, met: 2 }),
      ]),
    );
    const result = await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    expect(result.outcome).toBe("written");
    const observations = harness.store.readObservations();
    const ungated = observations.find((o) => o.sessionId === ungatedId)?.factuality;
    const cited = observations.find((o) => o.sessionId === citedId)?.factuality;
    // The heuristic finds the unfetched answer poorly grounded …
    expect(ungated?.claims).toBe(4);
    expect(ungated?.faithfulness).toBeLessThan(0.5);
    // … and turning the cited gate on must not make the same answer look
    // grounded: before the fix this was {claims: 2, grounded: 2, faithfulness: 1}.
    const { provability, ...heuristic } = cited ?? { claims: -1, grounded: -1 };
    expect(heuristic).toEqual(ungated ?? {});
    expect(provability).toEqual({
      level: "cited",
      achieved: "cited",
      unmet: 0,
      turns: 1,
      failing: 0,
      citedFloor: 1,
    });
    const report = result.report;
    if (report === undefined) throw new Error("unreachable");
    expect(report.factuality.meanFaithfulness).toBe(ungated?.faithfulness as number);
    expect(report.factuality.provability).toMatchObject({
      sessions: 1,
      exactSessions: 0,
      citedFloor: 1,
    });
    const md = readFileSync(join(result.outDir as string, "report.md"), "utf8");
    expect(md).toContain("replaces the heuristic for 0 of 1 gated session(s)");
    expect(md).toContain("1 turn(s) at the cited floor");
    expect(md).not.toContain("2/2 claim(s) grounded");
  });

  test("a session mixing floors counts only its grounded-or-higher turns as grounded (review I33)", async () => {
    const harness = makeHarness();
    const id = freshSessionId();
    writeFileSync(
      join(harness.sessionsDir, `${id}.jsonl`),
      jsonl([
        userMsg("What is the refund window?"),
        assistantMsg("Refunds take 14 days [1]."),
        gradedLine(1, "pass", { level: "cited", achieved: "cited", claims: 3, met: 3 }),
        gradedLine(2, "pass"),
      ]),
    );
    await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    const obs = harness.store.readObservations().find((o) => o.sessionId === id);
    expect(obs?.factuality).toMatchObject({ claims: 2, grounded: 2, faithfulness: 1 });
    expect(obs?.factuality?.provability).toMatchObject({ turns: 2, citedFloor: 1 });
  });

  test("a gated session whose every claim is a declared assumption is a vacuous pass, never 100% faithful (review I61)", async () => {
    const harness = makeHarness();
    const id = freshSessionId();
    writeFileSync(
      join(harness.sessionsDir, `${id}.jsonl`),
      jsonl([
        userMsg("Was the order placed after the sale?"),
        assistantMsg(
          "The order was placed after the sale [A1]. It ships next week [A2].\n\n[A1]: assume: the order date\n[A2]: assume: the shipping date",
        ),
        // verify.ts: counted === 0 → "every claim is an assumption", score 1, pass.
        gradedLine(1, "pass", { claims: 2, met: 0, unmet: 0, assumptions: 2 }),
      ]),
    );
    const result = await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    const f = harness.store.readObservations().find((o) => o.sessionId === id)?.factuality;
    expect(f).toEqual({
      claims: 2,
      grounded: 0,
      vacuous: true,
      provability: {
        level: "grounded",
        achieved: "grounded",
        unmet: 0,
        turns: 1,
        failing: 0,
        assumptions: 2,
      },
    });
    const report = result.report;
    if (report === undefined) throw new Error("unreachable");
    expect(report.factuality.vacuousSessions).toBe(1);
    expect(report.factuality.meanFaithfulness).toBeUndefined();
    expect(report.factuality.provability).toMatchObject({ assumptions: 2, assumptionsRefused: 0 });
    const md = readFileSync(join(result.outDir as string, "report.md"), "utf8");
    expect(md).toContain("faithfulness n/a");
    expect(md).toContain("1 vacuous pass(es)");
    expect(md).toContain("2 assumption(s)");
  });

  test("refused assumptions are shown beside the accepted ones (review I61)", async () => {
    const harness = makeHarness();
    const id = freshSessionId();
    writeFileSync(
      join(harness.sessionsDir, `${id}.jsonl`),
      jsonl([
        userMsg("Was the order placed after the sale?"),
        assistantMsg("The order was placed after the sale [A1].\n\n[A1]: assume: the order date"),
        gradedLine(1, "fail", { claims: 1, met: 0, unmet: 1, assumptionsRefused: 1 }),
      ]),
    );
    const result = await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    const f = harness.store.readObservations().find((o) => o.sessionId === id)?.factuality;
    expect(f).toMatchObject({ claims: 1, grounded: 0, faithfulness: 0 });
    expect(f?.vacuous).toBeUndefined();
    expect(f?.provability).toMatchObject({ assumptionsRefused: 1 });
    const md = readFileSync(join(result.outDir as string, "report.md"), "utf8");
    expect(md).toContain("0 assumption(s) (+1 refused)");
  });

  test("a proven turn whose proof rests on hypotheses reads as resting on assumptions (design §6.4, §10; review I35)", async () => {
    const harness = makeHarness();
    const id = freshSessionId();
    writeFileSync(
      join(harness.sessionsDir, `${id}.jsonl`),
      jsonl([
        userMsg("Does the discount apply to the order?"),
        assistantMsg("It applies [1].\n\n[1]: proof:prf_0001"),
        // The footer reads `1/1 claim · 0 sources · 2 assumptions` for this pass.
        gradedLine(1, "pass", {
          level: "proven",
          achieved: "proven",
          claims: 1,
          met: 1,
          hypotheses: 2,
        }),
      ]),
    );
    const result = await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    const f = harness.store.readObservations().find((o) => o.sessionId === id)?.factuality;
    // The hypotheses are not claims: the one claim is met, faithfully.
    expect(f).toMatchObject({ claims: 1, grounded: 1, faithfulness: 1 });
    expect(f?.vacuous).toBeUndefined();
    expect(f?.provability).toMatchObject({ level: "proven", achieved: "proven", assumptions: 2 });
    const report = result.report;
    if (report === undefined) throw new Error("unreachable");
    expect(report.factuality.provability).toMatchObject({ assumptions: 2, assumptionsRefused: 0 });
    const md = readFileSync(join(result.outDir as string, "report.md"), "utf8");
    expect(md).toContain("2 assumption(s)");
  });

  test("an ungated window renders no provability line and no report key", async () => {
    const harness = makeHarness();
    seedExactSession(harness);
    const result = await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    expect(result.report?.factuality.provability).toBeUndefined();
    const md = readFileSync(join(result.outDir as string, "report.md"), "utf8");
    expect(md).not.toContain("Provability gate");
  });

  test("no sessions at all → no-sessions outcome", async () => {
    const harness = makeHarness();
    const result = await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    expect(result.outcome).toBe("no-sessions");
  });

  test("lock contention → locked outcome, nothing written", async () => {
    const harness = makeHarness();
    seedExactSession(harness);
    const release = harness.store.acquireLock();
    expect(release).toBeDefined();
    const result = await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    expect(result.outcome).toBe("locked");
    expect(harness.store.readObservations()).toHaveLength(0);
    release?.();
  });

  test("raw observations at/above the threshold are compacted after the report", async () => {
    const harness = makeHarness();
    for (let i = 0; i < WATCHME_COMPACT_THRESHOLD; i += 1) {
      harness.store.appendObservation({
        v: 1,
        sessionId: freshSessionId(),
        specName: "watchme-fixture",
        target: "cli",
        ts: i,
        turnCount: 1,
        joinConfidence: "ordered",
        models: [],
        toolStats: [],
        intentKeys: [],
      });
    }
    const result = await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    expect(result.outcome).toBe("written");
    expect(harness.store.readObservations()).toHaveLength(0);
    const aggregates = harness.store.readAggregates();
    expect(aggregates).toHaveLength(1);
    expect(aggregates[0]?.n).toBe(WATCHME_COMPACT_THRESHOLD);
  });

  test("full offline report: five sections, artifacts, joinConfidence split, watermark idempotency", async () => {
    const harness = makeHarness();
    seedExactSession(harness, { rateTurn1: "up" });
    seedOrderedSession(harness);
    const deps = makeDeps(harness);
    const result = await runWatchmeReport(baseOpts(harness), deps);
    expect(result.outcome).toBe("written");
    const report = result.report;
    expect(report).toBeDefined();
    if (report === undefined) throw new Error("unreachable");
    expect(report.window.sessionsAnalyzed).toBe(2);
    expect(report.window.exactSessions).toBe(1);
    expect(report.window.orderedSessions).toBe(1);
    expect(report.quality.ratings).toBe(1);
    expect(report.quality.feedback).toEqual({ up: 1, down: 0 });
    expect(report.continuity).toHaveLength(5);
    expect(report.models.length).toBeGreaterThanOrEqual(2);
    expect(report.counterfactuals.length).toBeGreaterThan(0);

    // All four artifacts on disk; report.md has the five sections in order.
    const outDir = result.outDir as string;
    for (const name of [
      "report.json",
      "report.md",
      "suggestions.json",
      "fewshot-candidates.json",
    ]) {
      expect(existsSync(join(outDir, name))).toBe(true);
    }
    const md = readFileSync(join(outDir, "report.md"), "utf8");
    let cursor = -1;
    for (const title of REPORT_SECTION_TITLES) {
      const at = md.indexOf(`## ${title}`);
      expect(at).toBeGreaterThan(cursor);
      cursor = at;
    }
    const suggestions = JSON.parse(readFileSync(join(outDir, "suggestions.json"), "utf8")) as {
      generatedAt: string;
      sessionIds: string[];
      suggestions: unknown[];
    };
    expect(suggestions.sessionIds).toHaveLength(2);
    expect(Array.isArray(suggestions.suggestions)).toBe(true);
    const fewshot = JSON.parse(readFileSync(join(outDir, "fewshot-candidates.json"), "utf8")) as {
      examples: unknown[];
      stats: { qualified: number };
    };
    expect(fewshot.stats.qualified).toBe(1); // the up-rated turn

    // Observations persisted + watermark advanced.
    expect(harness.store.readObservations()).toHaveLength(2);
    expect(harness.store.state().watermark.lastMtimeMs).toBeGreaterThan(0);

    // Idempotent rerun: nothing re-analyzed, nothing re-appended.
    const again = await runWatchmeReport(baseOpts(harness), deps);
    expect(again.outcome).toBe("written");
    expect(again.report?.window.sessionsAnalyzed).toBe(0);
    expect(harness.store.readObservations()).toHaveLength(2);
  });

  test("a grown session is re-analyzed via the durable cursor; the aggregate reflects the new turnCount, not double-counted", async () => {
    const harness = makeHarness();
    const id = seedExactSession(harness); // 1 turn
    const deps = makeDeps(harness);

    const first = await runWatchmeReport(baseOpts(harness), deps);
    expect(first.report?.window.sessionsAnalyzed).toBe(1);
    expect(harness.store.readObservations()).toHaveLength(1);
    expect(harness.store.readObservations()[0]?.turnCount).toBe(1);
    expect(harness.store.state().observed?.[id]?.turnCount).toBe(1);

    // The session grows to 5 turns (file rewritten, mtime advanced).
    growExactSession(harness, id, 5);
    const second = await runWatchmeReport(baseOpts(harness), deps);
    expect(second.report?.window.sessionsAnalyzed).toBe(1); // re-analyzed
    // Last-writer-wins: ONE observation, reflecting 5 turns (not two lines).
    const obs = harness.store.readObservations();
    expect(obs).toHaveLength(1);
    expect(obs[0]?.turnCount).toBe(5);
    expect(harness.store.state().observed?.[id]?.turnCount).toBe(5);

    // Compact folds the deduped raw line once, then an unchanged re-run does
    // nothing (the durable cursor survives compaction).
    harness.store.compact();
    expect(harness.store.readAggregates()[0]?.n).toBe(1);
    const third = await runWatchmeReport(baseOpts(harness), deps);
    expect(third.report?.window.sessionsAnalyzed).toBe(0);
    expect(harness.store.readAggregates()[0]?.n).toBe(1); // still one distinct session
  });

  test("REDACTION: runtime-built secret never survives into any persisted artifact", async () => {
    const harness = makeHarness();
    seedExactSession(harness, { rateTurn1: "up", extraTurns: 1, withSecret: true });
    const judgePhase: WatchmeJudgePhase = {
      model: "claude-judge",
      judgeTurn: async () => ({
        score: 0.9,
        rationale: `good answer but leaked ${SECRET} in the reply`,
        spentUsd: 0.01,
      }),
    };
    const deps = makeDeps(harness, { judgePhase });
    const result = await runWatchmeReport(
      baseOpts(harness, {
        judge: { model: "claude-judge", sampleRate: 1, budgetUsd: 1 },
        emitFeedback: true,
      }),
      deps,
    );
    expect(result.outcome).toBe("written");
    expect(harness.store.readJudgments().length).toBeGreaterThan(0);

    const artifacts = [
      join(harness.crewhausDir, "watchme", "observations.jsonl"),
      join(harness.crewhausDir, "watchme", "judgments.jsonl"),
      join(harness.crewhausDir, "feedback", "watchme.jsonl"),
      ...(result.files as string[]),
    ];
    for (const path of artifacts) {
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, "utf8")).not.toContain(SECRET);
    }
    // The redactor demonstrably fired somewhere (intents/fewshot carry the marker).
    const allText = artifacts.map((p) => readFileSync(p, "utf8")).join("");
    expect(allText).toContain("[REDACTED]");
  });
});

// -- judge window semantics -------------------------------------------------

describe("phase-2 judge windows", () => {
  test("unpriced judge model: refusal consumes the window, phase never called", async () => {
    const harness = makeHarness();
    const id = seedExactSession(harness);
    let calls = 0;
    const judgePhase: WatchmeJudgePhase = {
      model: "claude-unpriced-mystery",
      judgeTurn: async () => {
        calls += 1;
        return { score: 1, rationale: "x", spentUsd: 0 };
      },
    };
    const deps = makeDeps(harness, { judgePhase });
    const opts = baseOpts(harness, {
      sessionId: id,
      judge: { model: "claude-unpriced-mystery", sampleRate: 1, budgetUsd: 1 },
    });
    const result = await runWatchmeReport(opts, deps);
    expect(result.report?.judge?.outcome).toBe("refused");
    expect(calls).toBe(0);
    const windows = harness.store.state().windows;
    expect(Object.values(windows)).toContain("model_refused_unpriced");

    // The consumed window blocks any later pass — even with a priced model.
    const retry = await runWatchmeReport(
      { ...opts, judge: { model: "claude-judge", sampleRate: 1, budgetUsd: 1 } },
      makeDeps(harness, { judgePhase }),
    );
    expect(retry.report?.judge?.outcome).toBe("window-consumed");
    expect(calls).toBe(0);
  });

  test("transient failure does NOT consume the window; the retry judges", async () => {
    const harness = makeHarness();
    const id = seedExactSession(harness);
    let calls = 0;
    const judgePhase: WatchmeJudgePhase = {
      model: "claude-judge",
      judgeTurn: async () => {
        calls += 1;
        if (calls === 1) throw new Error("connection reset");
        return { score: 0.8, rationale: "solid", spentUsd: 0.01 };
      },
    };
    const deps = makeDeps(harness, { judgePhase });
    const opts = baseOpts(harness, {
      sessionId: id,
      judge: { model: "claude-judge", sampleRate: 1, budgetUsd: 1 },
    });
    const first = await runWatchmeReport(opts, deps);
    expect(first.report?.judge?.outcome).toBe("failed");
    expect(Object.values(harness.store.state().windows)).toContain("model_failed");

    const second = await runWatchmeReport(opts, deps);
    expect(second.report?.judge?.outcome).toBe("ok");
    expect(calls).toBe(2);
    expect(harness.store.readJudgments()).toHaveLength(1);
    expect(Object.values(harness.store.state().windows)).toContain("ok");

    const third = await runWatchmeReport(opts, deps);
    expect(third.report?.judge?.outcome).toBe("window-consumed");
    expect(calls).toBe(2);
  });

  test("budget stop: spend crossing the cap halts sampling; evidence from the judge's own JSONL", async () => {
    const harness = makeHarness();
    const id = seedExactSession(harness, { extraTurns: 2 }); // 3 judgeable turns
    const judgeSessionId = freshSessionId();
    // Judge sessions live in the ISOLATED judge-sessions root (FIX 1), never
    // the harness sessions dir — that is where the driver scans for evidence.
    const judgeSessionsDir = join(harness.crewhausDir, "watchme", "judge-sessions");
    mkdirSync(judgeSessionsDir, { recursive: true });
    writeFileSync(
      join(judgeSessionsDir, `${judgeSessionId}.jsonl`),
      jsonl([
        ev("model_meta", { stopReason: "end_turn", model: "claude-judge" }),
        ev("model_meta", { stopReason: "end_turn", model: "claude-judge" }),
        ev("cost_accrual", {
          provider: "anthropic",
          modelId: "claude-judge",
          inputTokens: 100,
          outputTokens: 10,
          cachedReadTokens: 0,
          costUsdMicros: 1_200_000,
        }),
      ]),
    );
    let calls = 0;
    const judgePhase: WatchmeJudgePhase = {
      model: "claude-judge",
      judgeTurn: async () => {
        calls += 1;
        return { score: 0.7, rationale: "fine", spentUsd: 0.6 };
      },
      sessionId: () => judgeSessionId,
    };
    const deps = makeDeps(harness, { judgePhase });
    const result = await runWatchmeReport(
      baseOpts(harness, {
        sessionId: id,
        judge: { model: "claude-judge", sampleRate: 1, budgetUsd: 1 },
      }),
      deps,
    );
    const judge = result.report?.judge;
    expect(judge?.outcome).toBe("ok");
    expect(judge?.sampled).toBe(3);
    expect(calls).toBe(2); // 0.6 → 1.2 ≥ 1.0 stops before the third
    expect(judge?.judged).toBe(2);
    expect(judge?.spentUsd).toBeCloseTo(1.2, 10);
    expect(judge?.evidence).toEqual({
      sessionId: judgeSessionId,
      modelCalls: 2,
      costUsdMicros: 1_200_000,
    });
  });

  test("A3 abstention: an abstained turn is never persisted as a judgment — routed to human review instead", async () => {
    const harness = makeHarness();
    const id = seedExactSession(harness, { extraTurns: 1 }); // 2 judgeable turns
    const judgePhase: WatchmeJudgePhase = {
      model: "claude-judge",
      judgeTurn: async (input) =>
        input.turnNumber === 1
          ? {
              score: 0.5,
              rationale: "output truncated — cannot score honestly",
              spentUsd: 0.01,
              abstained: true,
              confidence: 0.1,
            }
          : { score: 0.9, rationale: "solid", spentUsd: 0.01 },
    };
    const deps = makeDeps(harness, { judgePhase });
    const result = await runWatchmeReport(
      baseOpts(harness, {
        sessionId: id,
        judge: { model: "claude-judge", sampleRate: 1, budgetUsd: 1 },
      }),
      deps,
    );
    const judge = result.report?.judge;
    expect(judge?.outcome).toBe("ok");
    expect(judge?.sampled).toBe(2);
    // Only the scored turn became an authoritative judgment.
    expect(judge?.judged).toBe(1);
    expect(judge?.abstained).toBe(1);
    expect(judge?.abstainedTurns).toEqual([`${id}#1`]);
    // The abstention's spend still counts against the budget.
    expect(judge?.spentUsd).toBeCloseTo(0.02, 10);
    const judgments = harness.store.readJudgments();
    expect(judgments).toHaveLength(1);
    expect(judgments[0]?.turnNumber).toBe(2);
    // report.md routes the abstained turn to the `crewhaus rate` follow-up.
    const md = readFileSync(join(result.outDir as string, "report.md"), "utf8");
    expect(md).toContain("Judge abstained on 1 turn(s)");
    expect(md).toContain("crewhaus rate");
    expect(md).toContain(`${id}#1`);
  });
  test("a transient failure leaves the window's sessions eligible — a PLAIN retry re-enumerates AND re-judges (no --session)", async () => {
    const harness = makeHarness();
    const id = seedExactSession(harness);
    let calls = 0;
    const judgePhase: WatchmeJudgePhase = {
      model: "claude-judge",
      judgeTurn: async () => {
        calls += 1;
        if (calls === 1) throw new Error("connection reset");
        return { score: 0.8, rationale: "solid", spentUsd: 0.01 };
      },
    };
    const deps = makeDeps(harness, { judgePhase });
    // No --session: enumeration is watermark/cursor-driven.
    const opts = baseOpts(harness, {
      judge: { model: "claude-judge", sampleRate: 1, budgetUsd: 1 },
    });

    const first = await runWatchmeReport(opts, deps);
    expect(first.report?.judge?.outcome).toBe("failed");
    expect(Object.values(harness.store.state().windows)).toContain("model_failed");
    // The cursor was NOT advanced for this window's sessions.
    expect(harness.store.state().observed?.[id]).toBeUndefined();
    expect(harness.store.state().watermark.lastMtimeMs).toBe(0);

    // A plain retry re-enumerates the same session and re-judges it.
    const second = await runWatchmeReport(opts, deps);
    expect(second.report?.window.sessionsAnalyzed).toBe(1);
    expect(second.report?.judge?.outcome).toBe("ok");
    expect(calls).toBe(2);
    expect(harness.store.readJudgments()).toHaveLength(1);
    // Now the window succeeded → the cursor is committed.
    expect(harness.store.state().observed?.[id]?.turnCount).toBe(1);
  });

  test("already-judged turns are skipped on a later window — no duplicate judgment, no double-spend", async () => {
    const harness = makeHarness();
    const id = seedExactSession(harness);
    let calls = 0;
    const judgePhase: WatchmeJudgePhase = {
      model: "claude-judge",
      judgeTurn: async () => {
        calls += 1;
        return { score: 0.8, rationale: "ok", spentUsd: 0.02 };
      },
    };
    const judge = { model: "claude-judge", sampleRate: 1, budgetUsd: 1 };
    // Pass 1 (window A) judges turn 1.
    const deps1 = makeDeps(harness, { judgePhase, now: () => 1_700_000_100_000 });
    const first = await runWatchmeReport(baseOpts(harness, { sessionId: id, judge }), deps1);
    expect(first.report?.judge?.judged).toBe(1);
    expect(harness.store.readJudgments()).toHaveLength(1);

    // Pass 2 in a LATER window (so window idempotency does not short-circuit)
    // still re-analyzes the session (--session), but the already-judged turn is
    // skipped: nothing sampled, nothing judged, nothing spent.
    const deps2 = makeDeps(harness, {
      judgePhase,
      now: () => 1_700_000_100_000 + 7 * 60 * 60 * 1000,
    });
    const second = await runWatchmeReport(baseOpts(harness, { sessionId: id, judge }), deps2);
    expect(second.report?.judge?.outcome).toBe("ok");
    expect(second.report?.judge?.sampled).toBe(0);
    expect(second.report?.judge?.judged).toBe(0);
    expect(second.report?.judge?.spentUsd).toBe(0);
    expect(harness.store.readJudgments()).toHaveLength(1); // still exactly one
    expect(calls).toBe(1); // judged only once, budget spent once
  });

  test("ordered-confidence session: a per-turn judgment is NOT attributed to the dominant model", async () => {
    const harness = makeHarness();
    const id = seedOrderedTwoModelSession(harness);
    const judgePhase: WatchmeJudgePhase = {
      model: "claude-judge",
      judgeTurn: async () => ({ score: 0.7, rationale: "reasonable", spentUsd: 0.01 }),
    };
    const deps = makeDeps(harness, { judgePhase });
    const result = await runWatchmeReport(
      baseOpts(harness, {
        sessionId: id,
        judge: { model: "claude-judge", sampleRate: 1, budgetUsd: 1 },
      }),
      deps,
    );
    expect(result.report?.window.orderedSessions).toBe(1);
    const judgments = harness.store.readJudgments();
    expect(judgments.length).toBeGreaterThan(0);
    for (const j of judgments) {
      // Unattributed sentinel — never the ordered session's dominant model.
      expect(j.model).toBe("unknown");
      expect(j.model).not.toBe("claude-big");
      expect(j.model).not.toBe("claude-small");
    }
  });
});

// -- §8 feed-routing --------------------------------------------------------

describe("--feed-routing", () => {
  test("records ONLY q:-prefixed shadow arms with rewards in [0,1]; dedupes on rerun", async () => {
    const harness = makeHarness();
    const id = seedExactSession(harness, { rateTurn1: "up" });
    const deps = makeDeps(harness);
    const opts = baseOpts(harness, { sessionId: id, feedRouting: true });
    const first = await runWatchmeReport(opts, deps);
    expect(first.report?.feedRouting?.recorded).toBe(1);

    const armsPath = join(harness.crewhausDir, "routing", "arms.jsonl");
    expect(existsSync(armsPath)).toBe(true);
    const lines = readFileSync(armsPath, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as { k: string; m: string; r: number });
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line.k.startsWith("q:")).toBe(true);
      expect(line.r).toBeGreaterThanOrEqual(0);
      expect(line.r).toBeLessThanOrEqual(1);
    }
    expect(lines[0]?.k).toBe("q:hard");
    expect(lines[0]?.m).toBe("claude-big");

    // Rerun: the (session, turn) join key is folded into state — no re-record.
    const second = await runWatchmeReport(opts, deps);
    expect(second.report?.feedRouting?.recorded).toBe(0);
    expect(second.report?.feedRouting?.deduped).toBe(1);
    const after = readFileSync(armsPath, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "");
    expect(after).toHaveLength(lines.length);
  });

  test("durable sourcing: --feed-routing after a plain report records arms for sessions past the watermark; dedupes on rerun", async () => {
    const harness = makeHarness();
    const id = seedExactSession(harness); // carries model_route turn 1
    // A durable judgment supplies the quality signal (survives the watermark,
    // unlike an inline rating that is only read when the session is parsed).
    harness.store.appendJudgment({
      v: 1,
      sessionId: id,
      turnNumber: 1,
      model: "claude-big",
      judgeModel: "claude-judge",
      score: 0.9,
      rationale: "grounded",
      ts: 1_700_000_050_000,
    });
    const deps = makeDeps(harness);

    // Plain report advances the watermark past the session; records no arms.
    const plain = await runWatchmeReport(baseOpts(harness), deps);
    expect(plain.report?.feedRouting).toBeUndefined();
    expect(existsSync(join(harness.crewhausDir, "routing", "arms.jsonl"))).toBe(false);

    // --feed-routing with NO new sessions: durable route recovery kicks in.
    const feed = await runWatchmeReport(baseOpts(harness, { feedRouting: true }), deps);
    expect(feed.report?.window.sessionsAnalyzed).toBe(0); // nothing re-analyzed
    expect(feed.report?.feedRouting?.recorded).toBe(1);
    const armsPath = join(harness.crewhausDir, "routing", "arms.jsonl");
    const lines = readFileSync(armsPath, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as { k: string; m: string; r: number });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.k).toBe("q:hard");
    expect(lines[0]?.m).toBe("claude-big");
    expect(lines[0]?.r).toBeGreaterThanOrEqual(0);
    expect(lines[0]?.r).toBeLessThanOrEqual(1);

    // A second --feed-routing run: the key is durably fed → no re-record.
    const again = await runWatchmeReport(baseOpts(harness, { feedRouting: true }), deps);
    expect(again.report?.feedRouting?.recorded).toBe(0);
    expect(again.report?.feedRouting?.deduped).toBe(1);
    expect(
      readFileSync(armsPath, "utf8")
        .split("\n")
        .filter((l) => l.trim() !== ""),
    ).toHaveLength(1);
  });

  test("0.6.0 §7.9 — a HYBRID turn joins PER STAGE: one row per model_route line, keyed on the route's profile arm", async () => {
    const harness = makeHarness();
    const id = seedCascadeSession(harness);
    const deps = makeDeps(harness);
    const opts = baseOpts(harness, { sessionId: id, feedRouting: true });
    const first = await runWatchmeReport(opts, deps);
    // The turn made TWO routed decisions (draft, then escalation): the turn's
    // one delayed quality folds onto BOTH, not just the drafting arm.
    expect(first.report?.feedRouting?.recorded).toBe(2);

    const lines = readFileSync(join(harness.crewhausDir, "routing", "arms.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    // The ARM is the route line's `profile` (§7.9), so a profiled roster's
    // arms are reachable from the offline join — and each row names its stage.
    expect(lines.map((l) => [l["k"], l["m"], l["st"]])).toEqual([
      ["q:hard", "fast", "draft"],
      ["q:hard", "strong", "escalate"],
    ]);
    // Per-turn latency and cost are TURN totals — not per-stage measurements —
    // so only the turn's FIRST stage carries them; the rest record the quality
    // alone rather than double-counting a number nobody measured per stage.
    expect(lines[0]?.["l"]).toBe(1200);
    // …and the later stage carries NO `l` at all. Writing `0` would score the
    // escalation rung as infinitely fast (`latRef / (latRef + 0)` = 1) — a
    // free perfect latency term landing on whichever arm served the extra
    // iterations, which is the pathology §6.3 item 1 exists to prevent.
    expect(lines[1]).not.toHaveProperty("l");
    expect(lines[1]).not.toHaveProperty("c");
    // With neither latency nor cost the escalation row's reward is its
    // judged quality alone — no term it did not earn.
    expect(lines[1]?.["r"]).toBeCloseTo(lines[1]?.["q"] as number, 12);

    // Rerun: both per-stage keys are durably fed → nothing re-records.
    const second = await runWatchmeReport(opts, deps);
    expect(second.report?.feedRouting?.recorded).toBe(0);
    expect(second.report?.feedRouting?.deduped).toBe(2);
  });

  test("an UNSTAGED turn keeps its bare `sessionId#turnNumber` watermark, so a pre-0.6.0 fed key still dedupes", async () => {
    const harness = makeHarness();
    const id = seedExactSession(harness, { rateTurn1: "up" });
    // Pre-seed the watermark exactly as an older CLI wrote it.
    harness.store.setState({ fedRoutingKeys: [`${id}#1`] });
    const result = await runWatchmeReport(
      baseOpts(harness, { sessionId: id, feedRouting: true }),
      makeDeps(harness),
    );
    expect(result.report?.feedRouting?.recorded).toBe(0);
    expect(result.report?.feedRouting?.deduped).toBe(1);
    expect(existsSync(join(harness.crewhausDir, "routing", "arms.jsonl"))).toBe(false);
  });

  test("without --feed-routing no arms are written", async () => {
    const harness = makeHarness();
    seedExactSession(harness, { rateTurn1: "up" });
    await runWatchmeReport(baseOpts(harness), makeDeps(harness));
    expect(existsSync(join(harness.crewhausDir, "routing", "arms.jsonl"))).toBe(false);
  });
});

// -- §9 emit-feedback -------------------------------------------------------

describe("--emit-feedback", () => {
  test("absent by default; with the flag, bare records with source watchme land in feedback/watchme.jsonl", async () => {
    const harness = makeHarness();
    const id = seedExactSession(harness);
    harness.store.appendJudgment({
      v: 1,
      sessionId: id,
      turnNumber: 1,
      model: "claude-big",
      judgeModel: "claude-judge",
      score: 0.85,
      rationale: "grounded and concise",
      ts: 1_700_000_050_000,
    });
    const path = join(harness.crewhausDir, "feedback", "watchme.jsonl");
    const deps = makeDeps(harness);

    await runWatchmeReport(baseOpts(harness, { sessionId: id }), deps);
    expect(existsSync(path)).toBe(false);

    const result = await runWatchmeReport(
      baseOpts(harness, { sessionId: id, emitFeedback: true }),
      deps,
    );
    expect(result.report?.emitFeedback?.written).toBe(1);
    const parsed = readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as unknown);
    const records = extractFeedbackRecords(parsed);
    expect(records).toHaveLength(1);
    expect(isFeedbackRecord(records[0])).toBe(true);
    expect(records[0]?.source).toBe("watchme");
    expect(records[0]?.sessionId).toBe(id);
    expect(records[0]?.rating.scale).toEqual({ value: 0.85, min: 0, max: 1 });
  });

  test("judgmentsToFeedback is idempotent by (session, turn) id", () => {
    const judgment = {
      v: 1 as const,
      sessionId: "sess_00000000000000ff",
      turnNumber: 2,
      model: "claude-big",
      judgeModel: "claude-judge",
      score: 1.7, // out of range — clamped
      rationale: "r",
      ts: 1,
    };
    const records = judgmentsToFeedback([judgment, { ...judgment, score: 0.5, ts: 2 }], (s) => s);
    expect(records).toHaveLength(1);
    expect(records[0]?.rating.scale?.value).toBe(0.5); // later ts wins
  });
});

// -- --all cross-harness ----------------------------------------------------

describe("runWatchmeAllReport", () => {
  test("merges live harnesses with tags, warns on a dead registry entry, weights peers by confidence", async () => {
    const a = makeHarness();
    const b = makeHarness();
    const entry = (h: Harness, name: string): HarnessEntry => ({
      dir: h.crewhausDir,
      specName: name,
      target: "cli",
      registeredAt: 1,
      lastSeen: 2,
    });
    const observation = (h: Harness, specName: string, intent: string): void => {
      h.store.appendObservation({
        v: 1,
        sessionId: freshSessionId(),
        specName,
        target: "cli",
        ts: 1,
        turnCount: 2,
        joinConfidence: "exact",
        models: [
          {
            wire: "claude-big",
            provider: "anthropic",
            turns: 2,
            usage: { in: 100, out: 20, cacheRead: 0, cacheCreate: 0 },
            costUsdMicros: 1400,
          },
        ],
        toolStats: [],
        quality: { ratings: 1, meanRating: 0.9, judged: 0 },
        intentKeys: [intent],
      });
    };
    observation(a, "alpha", "export data");
    observation(b, "beta", "summarize revenue");
    const dead: HarnessEntry = {
      dir: join(a.crewhausDir, "gone-away"),
      specName: "ghost",
      target: "cli",
      registeredAt: 1,
      lastSeen: 2,
    };

    const outDir = tempRoot("watchme-all-");
    const { report, files } = await runWatchmeAllReport(
      { harnesses: [entry(a, "alpha"), entry(b, "beta"), dead], outDir },
      {
        fs: nodeReportFs(outDir),
        now: () => 1_700_000_100_000,
        redact: redactSecret,
        readHarness: (e) =>
          e.specName === "ghost"
            ? undefined
            : {
                entry: e,
                observations: openWatchmeStore(e.dir).readObservations(),
                aggregates: openWatchmeStore(e.dir).readAggregates(),
                judgments: [],
              },
        recallSharedFindings: async () => [
          {
            agentName: "peer-low",
            slug: "watchme-intents",
            title: "t1",
            excerpt: "e1",
            confidence: 0.3,
          },
          {
            agentName: "peer-high",
            slug: "watchme-model-fit",
            title: "t2",
            excerpt: "e2",
            confidence: 0.9,
          },
        ],
      },
    );

    expect(report.harnesses).toHaveLength(2);
    expect(report.harnesses.map((h) => h.specName).sort()).toEqual(["alpha", "beta"]);
    expect(report.combined.sessions).toBe(2);
    expect(report.warnings.some((w) => w.includes("gone-away"))).toBe(true);
    // Confidence-weighted ordering: high-confidence peer first.
    expect(report.peers[0]?.agentName).toBe("peer-high");
    expect(files).toHaveLength(2);
    const md = readFileSync(join(outDir, "report.md"), "utf8");
    expect(md).toContain("alpha");
    expect(md).toContain("beta");
    expect(md).toContain("[peer-high]");
  });
});

// Last in the file, so every test above has run (in order) and been cleaned up.
describe("temp roots", () => {
  test("no temp root a test made outlives it (review I40)", () => {
    expect(made.filter((root) => existsSync(root))).toEqual([]);
  });
});
