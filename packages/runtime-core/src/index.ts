import { dirname as pathDirname, join as pathJoin, resolve as resolvePath } from "node:path";
import * as readline from "node:readline/promises";
import type Anthropic from "@anthropic-ai/sdk";
import { type AbortTree, createAbortTree } from "@crewhaus/abort-controller";
import {
  EFFORT_THINKING_BUDGET_TOKENS,
  type ProviderAdapter,
  type ProviderFeatures,
  type ProviderId,
  type ProviderRequest,
  type ReasoningEffort,
  collectFinalMessage,
  consumeStream,
} from "@crewhaus/adapter-anthropic";
import type {
  CrewMailbox,
  ParentServedArm,
  RuntimeBridge,
  SpawnSubAgentFn,
  SubAgentDefinition,
} from "@crewhaus/agent-context-isolation";
import { classifyBoundary, setDefaultBoundaryLlmClassifier } from "@crewhaus/boundary-classifier";
import { type WrappedAdapter, wrap as wrapWithCircuitBreaker } from "@crewhaus/circuit-breaker";
import { autoCompact, planCompaction } from "@crewhaus/compaction-autocompact";
import {
  type Item as CuratorItem,
  DEFAULT_DEDUPE_THRESHOLD,
  type EmbedderFn,
  curate as curateItems,
} from "@crewhaus/compaction-curator";
import { snip } from "@crewhaus/compaction-snip";
import {
  type CostTracker,
  DEFAULT_CAPABILITIES,
  DEFAULT_PRICING,
  type DeclaredPricing,
  type PricingTable,
  computeCostMicros,
  createCostTracker,
  mergeDeclaredPricing,
  providerToolLimit,
  resolveCapabilities,
  resolvePricing,
  sumRoleCost,
} from "@crewhaus/cost-tracker";
import type { SpendMeter, SpendScope } from "@crewhaus/cost-tracker/spend";
import {
  type EgressMatcher,
  type EgressVerdict,
  MIN_MATCH_LENGTH,
  type SinkScope,
  classifyEgress,
  summarizeEgress,
} from "@crewhaus/egress-classifier";
import {
  ConfigError,
  EXIT_CODES,
  type FailureReport,
  RunFailedError,
  RuntimeError,
  isRunFailedError,
} from "@crewhaus/errors";
import {
  type ContextBlockKind,
  DEFAULT_ROOT_DIR,
  type EventKind,
  type EventLog,
  openEventLog,
} from "@crewhaus/event-log";
import {
  type HookDef,
  type HookEvent,
  aggregateDecisions,
  isGatingHookEvent,
  runHooks,
} from "@crewhaus/hooks-engine";
import {
  type Advertisement,
  type ModelProfile,
  type ModelThinking,
  type RequestParams,
  type RouteRule,
  type RouteSignals,
  buildAdvertisement,
  buildRequestParams,
  deriveSignalRecord,
  loadPriors,
  parseModelDirective,
  planFingerprint,
  priorsFingerprint,
  seededScoreLookup,
  stripDirectiveToken,
  toolConfigFor,
} from "@crewhaus/model-plan";
import {
  type FailoverChain,
  type PolicyDecision,
  type PolicyDecisionPolicy,
  type PolicyRouter,
  type PoolCandidate,
  type PoolCandidateServed,
  type PoolFloorConfig,
  type PoolPolicy,
  type ResolvedTier,
  type ScoreLookup,
  type TierRouter,
  createFailoverChain,
  createPolicyRouter,
  createTierRouter,
  parseModelString,
  poolCandidateArmId,
  resolveModel,
  unscopedRouteKey,
} from "@crewhaus/model-router";
import {
  BUILTIN_DEFAULT_RULES,
  type DecisionPolicyLiteral,
  type EvaluateOptions,
  type JustificationJudge,
  type PermissionMode,
  type PermissionRule,
  type RuleSet,
  type ToolCallContext,
  emptyRuleSet,
  escapeDisplayControls,
  evaluateJustification,
  evaluateWithReason,
  loadSettingsRules,
  ruleBasedJustificationJudge,
} from "@crewhaus/permission-engine";
import { manage as manageCacheMarkers } from "@crewhaus/prompt-cache-manager";
import {
  buildRedactionNotice,
  classifyText,
  llmClassifierEnabled,
} from "@crewhaus/prompt-injection-detector";
import {
  type ProofBundle,
  type ProvabilityLevel,
  type UnmetReason,
  claimReasons,
  isProvabilityLevel,
  summarizeBundle,
  unverifiedBundle,
} from "@crewhaus/provability";
import { type BucketConfig, type RateLimiter, createRateLimiter } from "@crewhaus/rate-limiter";
import {
  BUILTIN_FAILURE_CLASSES,
  type NamedFailureClass,
  type RecoveryState,
  advanceState,
  initialRecoveryState,
  recover,
} from "@crewhaus/recovery-engine";
import {
  type RewardConfig,
  type RouteObservation,
  SHADOW_LANE_PRIMARY_ARM,
  SHADOW_LANE_SHADOW_ARM,
  type Scoreboard,
  computeReward,
  freezeScoreboard,
  openScoreboard,
  readRouteFreeze,
  readRoutingPriorsRaw,
  routingPriorsPath,
  shadowLaneQuality,
  shadowRouteKey,
} from "@crewhaus/routing-store";
import {
  DATA_LINEAGE_CAP,
  type PeopleRule,
  type RunContext,
  createRunContext,
  currentPeopleRule,
  mintRunId,
  peopleStamp,
  tagContent,
} from "@crewhaus/run-context";
import {
  type ApprovalPlace,
  type ApprovalToPersist,
  type FilePendingApprovalStore,
  type PendingApproval,
  type PendingApprovalStore,
  type SessionStore,
  type SupersededApproval,
  createSessionStore,
  evictExpiredApprovals,
  generateApprovalId,
  hashApprovalInput,
  mergeSessionModels,
  recordInScope,
  resolveSessionPin,
} from "@crewhaus/session-store";
import { type SkillRef, formatSkillsForPrompt } from "@crewhaus/skills-registry";
import { type SlashCommand, expand as expandSlash } from "@crewhaus/slash-commands";
import { type Store, createStore } from "@crewhaus/state-store";
import { executeStreaming } from "@crewhaus/streaming-tool-executor";
import { narrowRuleSet } from "@crewhaus/sub-agent-permission-inheritance";
import { currentTenantContext } from "@crewhaus/tenancy";
import { TokenBudget, estimateTokens } from "@crewhaus/token-budget";
import type { RegisteredTool, ToolExecuteModel } from "@crewhaus/tool-catalog";
import {
  hasModelChosenDestination,
  hasSelfCheckedOpening,
  legacyMcpToolName,
  reportsKnowledge,
  stripJustificationField,
  withJustificationField,
  withoutSelfCheckedOpenings,
} from "@crewhaus/tool-catalog";
import { LOOP_TOOL_NAMES, resolveToolConfigEnv } from "@crewhaus/tool-categories";
import { executeTool, operativeValuesFor, preparePermissionSubject } from "@crewhaus/tool-executor";
import { type LoopDetection, detectLoop } from "@crewhaus/tool-loop-detection";
import { partitionToolCalls } from "@crewhaus/tool-orchestrator";
import { storeAndPreview } from "@crewhaus/tool-result-store";
import { homeHeldBy } from "@crewhaus/tool-safety/fs";
import {
  AUXILIARY_MODEL_ROLES,
  type CostAccrualEvent,
  type ModelRole,
  type ModelUsage,
  TraceEventBus,
  type Unsubscribe,
} from "@crewhaus/trace-event-bus";
import {
  type ToolUseBlock as TsmToolUseBlock,
  type TurnState,
  initialState,
  transition,
} from "@crewhaus/turn-state-machine";
import { zodToJsonSchema } from "zod-to-json-schema";
import { admitLoop } from "./admission";
import {
  type ApprovalQuestion,
  type ApprovalRequest,
  approvalQuestion,
  approves,
  fieldsNotTaken,
} from "./approval-question";
import {
  type StreamRenderer,
  createCliMarkdownRenderer,
  isCliMarkdownEnabled,
} from "./cli-markdown";
import {
  type SpendOutcome,
  bindingFor,
  consumeHeld,
  deniedByPhrase,
  reboundToParkingRun,
  refusedPhrase,
  withdrawOnCancel,
} from "./decision-binding";
import { dueFallbackApplied, fallbackDenial, stampsAtPark, writtenArgsOf } from "./decision-policy";
import { createMemoryEventLog, createMemorySessionStore } from "./ephemeral";
import { type ExitRatingFeedback, FEEDBACK_EVENT_KIND, runExitRating } from "./exit-rating";
import { type JsonSchemaLike, flattenUnionToObject } from "./flatten-union";
import { createFooterLineGuard, neutralizeFooterLines } from "./forged-footer";
import { admitJudgeFeedback } from "./grader-feedback";
import { attachIncidentCollector } from "./incident-collector";
import { contextForSeed, refuseBlockedSeed, seedVerdict } from "./input-origin";
import {
  type ContinuityTailRead,
  type ContinuityTailRef,
  createKnowledgeUsage,
  readContinuityTail,
  tailRegions,
} from "./knowledge-usage";
import { type AdvertisedToolSummary, LIST_TOOLS_NAME, buildListToolsTool } from "./list-tools";
import { createSpanUnionTracker, modelLatencyMs } from "./model-latency";
import {
  type AlertSink,
  type AttachedAdvisorPersistence,
  type AttachedMcpStatsPersistence,
  type RoutingPersistedKind,
  attachAdvisorPersistence,
  attachDefaultSubscribers,
  attachMcpStatsPersistence,
  attachRoutingPersistence,
  attachWatchmeCapture,
} from "./observability";
import { ANYWHERE_PLACE, placeRecordingCanonicalizer, textReadingOptions } from "./path-canonical";
import {
  PEOPLE_PROGRAM_REFUSED,
  PEOPLE_TOOL_REFUSED,
  PROGRAM_REFUSAL_REASON,
  type PeopleGuardPlaces,
  mayNeedPeopleGuard,
  peopleGuardCovers,
  peopleGuardFor,
  peopleGuardOf,
  recordCarriedOn,
  startsProgramHere,
  underPeopleGuard,
} from "./people-guard";
import { type PeopleSeam, createPeopleTurns } from "./people-seam";
import {
  type PreRouteArm,
  type PreRouteClassifierVerdict,
  type PreRouteForced,
  describeHintEvidence,
  isSyntheticMessage,
  latestHumanUserMessage,
  markSynthetic,
  messageText,
  preRoute,
  stripDirectiveFromMessage,
} from "./pre-route";
import { loadProjectMemory } from "./project-memory";
import {
  hasRunRows,
  ledgerRoot,
  onCancelledRun,
  openRunRows,
  recordRunPark,
  resumeScopeOf,
  runFactsOf,
  runMarkPlaceOf,
  runSubjectRef,
  withRunRows,
} from "./run-ledger";
import {
  type LedgerAnchor,
  type RecallLineOutcome,
  type RecalledItem,
  type RecalledRef,
  SEED_SOURCE_LABEL,
  type SeedSource,
  contextDigestKey,
  createManifestRecorder,
  createRecordEvent,
  ledgerAnchor,
  ledgerEntryText,
  ledgerHeader,
  markReplayedSource,
  noteLoopReply,
  recordRunStamp,
  recordsRun,
  seedSourceFrom,
  seedSourcesOf,
} from "./run-records";
import { redactSplitInjections } from "./split-injections";
export {
  CONTEXT_FINGERPRINT_LABEL,
  INTAKE_PAUSE_IGNORED_ENV,
  RUN_STAMPS_ENV,
  type RecalledItem,
  type RecalledRef,
  type SeedSource,
  runStampsEnabled,
} from "./run-records";
import {
  type ChildSpan,
  type HookAt,
  type ToolSpan,
  actionDigests,
  createSpanRecorder,
  isAbortError,
  stampLines,
} from "./run-spans";
import type { SloMitigationSink, SloTargets } from "./slo-monitor";
import {
  type StreamReport,
  attachSpendMeter,
  estimateRequestMicros,
  failedCallSpend,
  notingUsage,
  reserveModelCall,
  settleModelCall,
} from "./spend-wiring";
export { openPeriodSpendMeter, spendMeterOf } from "./spend-wiring";
import { type CliOutput, createCliOutput, isSpinnerEnabled } from "./spinner";
import {
  credentialFileRoots,
  credentialFloorScope,
  relocatingFieldLeftOut,
  runSpecDirScope,
  runSpecFileScope,
  runtimeRecordRoots,
  runtimeStateRoots,
  stateDirectoriesOf,
  storeFileRoots,
} from "./state-roots";
export { runSpecDirScope, runSpecFileScope, runtimeStateRoots } from "./state-roots";
import {
  type ServingModel,
  type ToolLimitVerdict,
  checkServingToolLimits,
  unreportedToolLimitLines,
} from "./tool-limit";

/**
 * Slice-scope runtime: a multi-turn streaming chat loop with prompt
 * caching, tool execution, pre-turn context compaction, recovery taxonomy,
 * permission gating, cooperative cancellation, and a partitioned/streaming
 * tool layer. Maps to catalog R1 runtime-orchestrator + R1 recovery-engine
 * + R8 permission-engine + R1 abort-controller + R3 tool-orchestrator /
 * tool-loop-detection / tool-result-store / streaming-tool-executor, plus
 * R2 model-adapter (Anthropic only).
 *
 * Auth resolution: ANTHROPIC_AUTH_TOKEN (Claude Pro/Max OAuth) takes
 * precedence over ANTHROPIC_API_KEY (pay-per-token API key). OAuth tokens
 * are detected by the `sk-ant-oat` prefix and given the beta + identity
 * headers required to route through subscription billing.
 *
 * Tool support: when `tools` is provided, the loop forwards the tool
 * definitions (Zod → JSON Schema) to the model, runs each tool through
 * the permission engine, then executes via @crewhaus/tool-executor before
 * re-calling the model. The state machine reaches Done(no_tools) when the
 * assistant returns no further tool_use blocks for a turn.
 *
 * Tool layer enrichment (Section 8): tool execution is partitioned via
 * `@crewhaus/tool-orchestrator` so concurrency-safe read-only calls run
 * via `Promise.all` while destructive calls run serially. After each
 * batch, `@crewhaus/tool-loop-detection` scans the per-run history; on a
 * hit, a synthetic warning user message is appended (deduped per
 * signature) so the model can self-correct. Every tool result flows
 * through `@crewhaus/tool-result-store` — outputs over 10 KB are
 * persisted to `.crewhaus/tool-results/<runId>/<toolUseId>.txt` (or
 * `<toolUseId>.<n>.txt` when an id-less provider's synthesised id repeats)
 * and the model sees a preview pointing at the full file. Behind a
 * `streaming: true` option, the loop swaps to
 * `@crewhaus/streaming-tool-executor`, which dispatches tools mid-stream
 * via the SDK's `contentBlock` event.
 *
 * Compaction: at the start of each user turn, estimate the conversation's
 * token count against `contextLimit` (default 200_000). When usage crosses
 * `compactionThreshold` (default 0.85), apply the cheap snip first, then
 * fall back to autocompact if still over. Reactive compaction is also
 * triggered in-turn when the recovery engine returns a `compact` action.
 *
 * Recovery: every model call is wrapped in try/catch. Errors flow through
 * the `recovery-engine` taxonomy: prompt_too_long → reactive compact;
 * max_output_tokens → continue; overloaded/5xx → exponential-backoff
 * retry; invalid_request → tombstone. Budgets enforced per turn.
 *
 * Permissions: every tool_use is evaluated by `permission-engine`. In
 * default and auto modes, an `ask` decision prompts the user via stdin in
 * REPL mode (single-turn mode treats `ask` as deny — non-interactive).
 *
 * Cancellation: the `runContext.abortSignal` becomes the root of an abort
 * tree; each turn gets a child, each tool call gets a grandchild. First
 * SIGINT cancels the current turn; second SIGINT exits the process.
 *
 * Persistence (Section 10): every `runChatLoop` invocation either creates
 * a new session via `@crewhaus/session-store` or resumes an existing one
 * (`opts.resume`); the session's `.json` metadata file lives at
 * `.crewhaus/sessions/<id>.json` alongside an append-only `.jsonl`
 * transcript opened via `@crewhaus/event-log`. Every user input,
 * assistant turn, tool_use, tool_result, recovery error, and compaction
 * is appended as one JSON line. On `--resume`, the runtime walks the
 * `.jsonl` and replays `user_message` + `assistant_message` events into
 * the message history before the loop starts. A per-run
 * `@crewhaus/state-store` is also instantiated as a coordination surface
 * for hooks/skills/tools (consumed by Section 11+). Eviction: any
 * session whose `.json` mtime is older than 30 days is purged on the
 * next `sessionStore.list()` (called once at the top of every
 * `runChatLoop`).
 */

const DEFAULT_CONTEXT_LIMIT = 200_000;
// Hard per-turn cap on model→tool cycles. Generous enough that no realistic
// agentic turn reaches it, low enough to stop a runaway/injected tool loop
// before it burns a provider quota.
const DEFAULT_MAX_TOOL_ITERATIONS = 500;
// Upper bound on how many concurrency-safe tool calls in one turn run at
// once. Bounds parallel sub-agent (`Task`) fan-out so a wide dispatch
// can't open unbounded model connections and trip a provider rate limit;
// also caps parallel reads, whose per-call cost is negligible. Configurable
// via `runChatLoop({ maxConcurrentTools })`.
const DEFAULT_MAX_CONCURRENT_TOOLS = 4;
const DEFAULT_COMPACTION_THRESHOLD = 0.85;
const DEFAULT_SNIP_KEEP_HEAD = 4;
const DEFAULT_SNIP_KEEP_TAIL = 20;

// Convert a registered tool to the Anthropic `input_schema` shape. Anthropic
// requires a JSON-Schema OBJECT at the top level: it rejects a `type`-less
// schema (`input_schema.type: Field required`) AND a top-level `anyOf`/`oneOf`/
// `allOf` (`input_schema does not support oneOf, allOf, or anyOf at the top
// level`). zod-to-json-schema renders a union / discriminatedUnion as exactly
// that top-level `anyOf` — e.g. tool-plan's `PlanUpdate` (an action-discriminated
// union) and tool-evm — so we FLATTEN a top-level union of object branches into
// one object schema (see `flattenUnionToObject`). A schema that is already a
// clean object passes through by reference untouched.
function toAnthropicInputSchema(t: RegisteredTool): Anthropic.Tool.InputSchema {
  const converted = (t.jsonSchema ??
    zodToJsonSchema(t.inputSchema, { $refStrategy: "none" })) as JsonSchemaLike;
  const union = converted.anyOf ?? converted.oneOf ?? converted.allOf;
  // Already a clean top-level object schema (incl. an empty `z.object({})`).
  if (converted.type === "object" && union === undefined) {
    return converted as Anthropic.Tool.InputSchema;
  }
  if (Array.isArray(union)) {
    return flattenUnionToObject(
      union as JsonSchemaLike[],
      converted.properties,
    ) as Anthropic.Tool.InputSchema;
  }
  // Degenerate (no object type, no union): coerce to an empty object schema.
  return { type: "object", properties: converted.properties ?? {} } as Anthropic.Tool.InputSchema;
}

// Pillar 3 intent gate (#386) — the advertised (model-facing) schema for one
// registered tool. For `requireJustification` tools the gate reads
// `input["justification"]`, but models conform tightly to advertised schemas
// and never invent undeclared fields — so unless the contract is IN the
// schema, every gated call is denied `justification too brief (0 chars)` and
// the gate degrades into a hard-off switch (verified live: 12/12 wiki_write
// calls schema-exact with the field absent even after spec instructions
// taught it). `withJustificationField` injects a required, described
// `justification` string property unless the tool's own schema already
// declares one; `justificationInjected` tells the execute path whether to
// strip the field back out before the input reaches the tool (remote MCP
// servers validate against THEIR schema, which may set
// `additionalProperties: false`). Augmentation runs on the COERCED object
// schema (after `toAnthropicInputSchema`), so MCP verbatim schemas, flattened
// unions, and degenerate schemas are all covered, and it copies rather than
// mutates — `t.jsonSchema` may pass through `toAnthropicInputSchema` by
// reference and is hashed elsewhere for schema-drift detection.
function toAdvertisedTool(t: RegisteredTool): {
  readonly inputSchema: Anthropic.Tool.InputSchema;
  readonly justificationInjected: boolean;
} {
  const base = toAnthropicInputSchema(t);
  if (t.requireJustification !== true) return { inputSchema: base, justificationInjected: false };
  const { schema, injected } = withJustificationField(base as Record<string, unknown>);
  return {
    inputSchema: schema as Anthropic.Tool.InputSchema,
    justificationInjected: injected,
  };
}

// ---------------------------------------------------------------------------
// v0.3.0 Goal 1 — the continuity seam (§2.3 requirements ledger, §2.5 mutable
// tail region). All injected closures: runtime-core stays store-free; the
// composition root (memory-service, PR 10) constructs them over the
// continuity store and target emitters thread them (PR 11).
// ---------------------------------------------------------------------------

/**
 * Hard cap (chars) on the RENDERED mutable tail — the `<current_plan>` +
 * `<requirements_ledger>` blocks appended after the cache-marked frozen
 * prefix on every model call. The spec's `continuity.focusMaxChars` lowers
 * onto this in PR 11; until then the default applies. Enforced in
 * `renderContinuityTail`: the ledger has priority (it is the
 * motivating-failure fix), truncating oldest-first with a marker; the plan
 * yields whatever budget remains.
 */
export const DEFAULT_CONTINUITY_TAIL_MAX_CHARS = 4096;

/**
 * Cap (chars, ~16KB) on the in-run requirements ledger's total entry text.
 * Oldest entries are evicted first and the rendered block gains a
 * `[ledger truncated]` marker — user messages are small, so hitting this
 * means hundreds of evicted requirements.
 */
export const CONTINUITY_LEDGER_MAX_CHARS = 16 * 1024;

/**
 * Key in the per-run `runState` state-store that plan-mutating tools
 * (PlanUpdate/FocusWrite, PR 7) set to `true` after a write. The loop
 * re-reads it before each model call and re-renders the `<current_plan>`
 * tail block via `continuity.onPlanDirty` when set — the state-store's
 * first consumer.
 */
export const PLAN_DIRTY_STATE_KEY = "plan.dirty";

/**
 * 0.6.0 (design §6.2) — the default `budget.judge_share`: the fraction of
 * `budget.usd` the auxiliary roles (`AUXILIARY_MODEL_ROLES` from
 * `@crewhaus/trace-event-bus`) may spend before the runtime raises the
 * `judge_share_exhausted` signal. Applied when the spec's `budget` block
 * omits `judge_share`.
 */
export const DEFAULT_JUDGE_SHARE = 0.3;

/**
 * 0.6.0 (design §6.2, §7.12) — the budget meters whose `judge_share` notice
 * has already printed. Keyed on the METER rather than the loop so a
 * caller-supplied run-spanning meter (the workflow bundle's `__budgetMeter`,
 * shared by every step's `runChatLoop` call) prints the notice once per RUN,
 * while a per-loop meter is one entry that dies with its loop. A WeakSet, so
 * nothing recorded here outlives the meter it describes.
 */
const judgeShareNoticedMeters = new WeakSet<CostTracker>();

/** Role attribution on an evicted-content record (§2.3): `"user"` for user
 *  text, `"assistant"` for assistant text, `"tool"` for tool_result content
 *  (which the API carries inside user-role messages). */
export type ContextEvictedRole = "user" | "assistant" | "tool";

/** One verbatim evicted-content record — the `context_evicted` event payload
 *  and the requirements-ledger entry shape. */
export type ContinuityLedgerEntry = {
  readonly role: ContextEvictedRole;
  readonly text: string;
  readonly turnNumber?: number;
  /** Where a user entry came from; absent is the run's own user. */
  readonly source?: SeedSource;
};

/**
 * §2.5 — the deterministic teardown handoff payload. Built with ZERO model
 * calls from state the run already holds: the last rendered plan snapshot,
 * the in-run ledger entries verbatim, the session id, and why the run
 * stopped (the same reason the `stop` hook receives).
 */
export type HandoffInput = {
  /** Last `<current_plan>` content from `loadPlan`/`onPlanDirty`; null when
   *  the plan store is empty or the seam never produced one. */
  readonly plan: string | null;
  /** The in-run requirements ledger, oldest-first, verbatim. */
  readonly ledger: ReadonlyArray<ContinuityLedgerEntry>;
  readonly sessionId: string;
  readonly stopReason: "complete" | "exit" | "abort";
};

/** compaction-snip's marker message — filtered out of eviction records (it
 *  is runtime scaffolding, not conversation content). */
const SNIP_MARKER_RE = /^\[Context compacted: \d+ messages removed\]$/;

/**
 * §2.3 — decompose one message that compaction is about to drop into
 * verbatim `context_evicted` records. Text-bearing content only: user/
 * assistant text becomes one entry per message (blocks joined with `\n` so
 * the record IS the message, not fragments), each `tool_result`'s text
 * becomes a `"tool"` entry. `tool_use` inputs are skipped — they already
 * persist verbatim as `tool_use` event-log lines. The snip marker is
 * dropped. Exported for tests.
 */
export function extractEvictedEntries(message: Anthropic.MessageParam): ContinuityLedgerEntry[] {
  const textRole: ContextEvictedRole = message.role === "user" ? "user" : "assistant";
  if (typeof message.content === "string") {
    if (message.content.length === 0 || SNIP_MARKER_RE.test(message.content)) return [];
    return [{ role: textRole, text: message.content }];
  }
  const entries: ContinuityLedgerEntry[] = [];
  const texts: string[] = [];
  for (const block of message.content) {
    const b = block as { type?: string; text?: unknown; content?: unknown };
    if (b.type === "text" && typeof b.text === "string" && b.text.length > 0) {
      texts.push(b.text);
    } else if (b.type === "tool_result") {
      const c = b.content;
      const text =
        typeof c === "string"
          ? c
          : Array.isArray(c)
            ? c
                .map((inner) => {
                  const i = inner as { type?: string; text?: unknown };
                  return i.type === "text" && typeof i.text === "string" ? i.text : "";
                })
                .filter((t) => t.length > 0)
                .join("\n")
            : "";
      if (text.length > 0) entries.push({ role: "tool", text });
    }
  }
  if (texts.length > 0) {
    const joined = texts.join("\n");
    if (!SNIP_MARKER_RE.test(joined)) entries.push({ role: textRole, text: joined });
  }
  return entries;
}

const LEDGER_TRUNCATED_MARKER = "[ledger truncated]";
const PLAN_TRUNCATED_MARKER = "[plan truncated to fit the tail cap]";

/**
 * §2.5 — render the mutable tail region: the `<current_plan>` block and the
 * `<requirements_ledger>` block, hard-capped at `maxChars` (default
 * {@link DEFAULT_CONTINUITY_TAIL_MAX_CHARS}). Pure and deterministic;
 * exported for tests.
 *
 * Cap enforcement, in priority order:
 *  1. The ledger block drops its OLDEST entries first (they are the
 *     time-ordered content) until it fits, gaining the
 *     `[ledger truncated]` marker — the newest requirements always survive.
 *  2. The plan gets whatever budget remains; an over-budget plan keeps its
 *     HEAD (focus/next-steps render first in plan documents) and gains a
 *     trailing truncation marker. A remainder too small for any plan
 *     content drops the plan block entirely — the ledger is the
 *     motivating-failure fix and always wins.
 *
 * Closing delimiters inside plan/ledger content are neutralized so
 * embedded `</current_plan>` / `</requirements_ledger>` text cannot
 * terminate its wrapper block early (same defense as `<recalled_memory>`).
 */
export function renderContinuityTail(input: {
  readonly plan: string | null;
  readonly ledger: ReadonlyArray<ContinuityLedgerEntry>;
  readonly ledgerTruncated?: boolean;
  readonly maxChars?: number;
}): string[] {
  const maxChars = input.maxChars ?? DEFAULT_CONTINUITY_TAIL_MAX_CHARS;

  const renderLedger = (
    entries: ReadonlyArray<ContinuityLedgerEntry>,
    truncated: boolean,
  ): string => {
    const lines = entries.map((e) => {
      const label = SEED_SOURCE_LABEL[e.source ?? "user"];
      const attribution =
        e.turnNumber !== undefined ? `(${label}, turn ${e.turnNumber})` : `(${label})`;
      const text = escapeBoundaryDelimiter(ledgerEntryText(e), "requirements_ledger");
      return `- ${attribution} ${text}`;
    });
    const body = [...(truncated ? [LEDGER_TRUNCATED_MARKER] : []), ...lines].join("\n");
    return `<requirements_ledger>\n${ledgerHeader(entries)}\n${body}\n</requirements_ledger>`;
  };

  // 1. Ledger block, oldest-first eviction until it fits the cap alone.
  let ledgerBlock: string | undefined;
  if (input.ledger.length > 0) {
    let entries = [...input.ledger];
    let truncated = input.ledgerTruncated === true;
    ledgerBlock = renderLedger(entries, truncated);
    while (ledgerBlock.length > maxChars && entries.length > 1) {
      entries = entries.slice(1);
      truncated = true;
      ledgerBlock = renderLedger(entries, truncated);
    }
    if (ledgerBlock.length > maxChars) {
      // A single entry alone exceeds the cap — keep its NEWEST chars.
      const last = entries[0] as ContinuityLedgerEntry;
      const clipped = last.text.slice(Math.max(0, last.text.length - maxChars));
      ledgerBlock = renderLedger([{ ...last, text: clipped }], true).slice(0, maxChars);
    }
  }

  // 2. Plan block within the remaining budget.
  let planBlock: string | undefined;
  const planText = input.plan;
  if (planText !== null && planText.trim().length > 0) {
    const remaining = maxChars - (ledgerBlock !== undefined ? ledgerBlock.length : 0);
    const escaped = escapeBoundaryDelimiter(planText, "current_plan");
    const wrap = (body: string): string => `<current_plan>\n${body}\n</current_plan>`;
    const overhead = wrap("").length + PLAN_TRUNCATED_MARKER.length + 1;
    if (remaining > overhead) {
      const full = wrap(escaped);
      planBlock =
        full.length <= remaining
          ? full
          : wrap(`${escaped.slice(0, remaining - overhead)}\n${PLAN_TRUNCATED_MARKER}`);
    }
  }

  const blocks: string[] = [];
  if (planBlock !== undefined) blocks.push(planBlock);
  if (ledgerBlock !== undefined) blocks.push(ledgerBlock);
  return blocks;
}

/**
 * Run `items` through `fn` with at most `limit` in flight at once,
 * preserving input order in the returned results. A pool of `limit`
 * workers pull from a shared cursor, so a slow item never blocks a fast
 * one behind it (unlike fixed-size `Promise.all` chunks). `limit <= 0`
 * is clamped to 1; a limit larger than the batch just runs everything.
 * Exported for unit testing of the concurrency bound.
 */
export async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const bound = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const i = cursor;
      cursor += 1;
      if (i >= items.length) return;
      results[i] = await fn(items[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: bound }, () => worker()));
  return results;
}

// Section 17 — `resolveAuth` / `createAnthropicClient` / `ResolvedAuth` /
// `OAUTH_BETAS` / `CLAUDE_CODE_HEADERS` / `CLAUDE_CODE_SYSTEM_PREFIX`
// moved into `@crewhaus/adapter-anthropic`. Re-exported here so legacy
// importers (eval-judge fallback, downstream tests) keep compiling.
export {
  CLAUDE_CODE_HEADERS,
  CLAUDE_CODE_SYSTEM_PREFIX,
  OAUTH_BETAS,
  createAnthropicClient,
  resolveAuth,
} from "@crewhaus/adapter-anthropic";
export type { ResolvedAuth } from "@crewhaus/adapter-anthropic";

// G12 — the platform-neutral loop core lives in `@crewhaus/worker-runtime`
// (imports no `node:*`); runtime-core CONSUMES it, re-exports its contract as
// the single source of truth, and supplies the NODE `WorkerPlatform` impl
// (`./worker-platform`). `runChatLoop`'s own node-coupled services
// (event-log, session-store, compaction, recovery, audit sinks) wrap this
// shared core; the three cf-worker emitters call `runWorkerLoop` directly
// with a stateless platform. These re-exports are purely additive — every
// existing `runChatLoop` / `RunChatLoopOptions` consumer is unchanged.
export { createInMemoryKV, createNodeWorkerPlatform } from "./worker-platform";
export {
  type AdmittedJudgeFeedback,
  admitJudgeFeedback,
  withoutJudgeRationale,
} from "./grader-feedback";
export {
  createEdgeAnthropicAdapter,
  classifyEdgeTool,
  EDGE_SAFE_TOOLS,
  HOST_ONLY_TOOLS,
  isEdgeSafeTool,
  partitionEdgeTools,
  runWorkerLoop,
} from "@crewhaus/worker-runtime";
export type {
  EdgeToolPartition,
  EdgeToolVerdict,
  KVLike,
  RunWorkerLoopOptions,
  TraceSink as WorkerTraceSink,
  WorkerLimits,
  WorkerLoopResult,
  WorkerPlatform,
  WorkerStopReason,
  WorkerThinking,
  WorkerTraceEvent,
} from "@crewhaus/worker-runtime";

// Ops item 36 — boot-time self-heal janitor for daemon shapes. Lives in its
// own module (`./janitor`) but is re-exported here because emitted bundles
// only import the package root.
export { createJanitor } from "./janitor";
export {
  GATE_RESOLVE_SINK_ID,
  type LineageScreenOptions,
  lineageEgressScreen,
} from "./lineage-screen";
export { JANITOR_BUILTIN_STEPS } from "./janitor";
export type {
  CreateJanitorOptions,
  Janitor,
  JanitorBuiltinStepName,
  JanitorReservationStore,
  JanitorRunResult,
  JanitorStep,
  JanitorStepName,
  JanitorStepOutcome,
  JanitorStepResult,
  JanitorStepStatus,
} from "./janitor";

// The people seam a harness passes as `RunChatLoopOptions.people`, the one for a
// harness with no grant in force, and what a tool refused in such a conversation
// answers.
export {
  type PeopleItem,
  type PeopleLimits,
  type PeopleProjection,
  type PeopleSeam,
  type SealedAuditText,
  fenceOnlyPeopleSeam,
} from "./people-seam";
export { PEOPLE_PROGRAM_REFUSED, PEOPLE_TOOL_REFUSED } from "./people-guard";

// Loop contract 0.4 (Batch C, item 4) — agent identity generation. Lives in
// its own module (`./identity`) but is re-exported here because emitted
// bundles and the CLI only import the package root. The CLI calls
// `loadOrCreateAgentIdentity()` at boot and threads the resulting `agentId`
// into `RunChatLoopOptions.agentId` (and onto any bus it constructs itself).
export {
  AGENT_IDENTITY_SCHEMA_VERSION,
  DEFAULT_IDENTITY_DIR,
  IDENTITY_FILENAME,
  agentFingerprint,
  loadOrCreateAgentIdentity,
} from "./identity";

// 0.6.0 §7.2 / §7.11 — the preRoute decision phase (pure) and the synthetic-
// message marker it relies on. Re-exported so `route explain`'s offline replay
// and tests can reproduce a decision from the persisted line alone.
export {
  describeHintEvidence,
  isSyntheticMessage,
  latestHumanUserMessage,
  markSynthetic,
  messageHasImages,
  messageText,
  preRoute,
  stripDirectiveFromMessage,
} from "./pre-route";
export type {
  PreRouteArm,
  PreRouteClassifierVerdict,
  PreRouteContext,
  PreRouteForced,
  PreRouteResult,
} from "./pre-route";
export type { AgentIdentityFile } from "./identity";

// Loop contract 0.4 (Batch C, G11) — the pending-approval persistence seam is
// owned by `@crewhaus/session-store`; re-exported here so the CLI/codegen can
// build the store + input hash it passes as `RunChatLoopOptions.approvals`
// without depending on session-store directly.
export {
  type ApprovalDecision,
  type ApprovalPlace,
  type PendingApproval,
  type PendingApprovalStore,
  type PendingApprovalStoreOptions,
  type SupersededApproval,
  createPendingApprovalStore,
  evictExpiredApprovals,
  generateApprovalId,
  hashApprovalInput,
} from "@crewhaus/session-store";
// 0.9.0 (#507, #513) — the class a parked call needs, from the tool's own facts.
export { requiredClassFor } from "./decision-binding";
export {
  classOfTool,
  dueFallbackApplied,
  parkStamps,
  requiredClassOf,
  stampsAtPark,
} from "./decision-policy";

/**
 * How long after an operator's DECISION a grant may still satisfy a call the
 * model has re-worded. Generous enough for a resume (which follows the grant
 * within seconds on every surface), short enough that an unspent grant cannot
 * be replayed onto an unrelated turn an hour later.
 */
export const REPLAYABLE_GRANT_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * #400 — find the grant an operator made for a call this run has since
 * REGENERATED differently.
 *
 * Only ever consulted after the exact-hash lookup misses, so the normal path
 * (a byte-identical re-issue) is untouched. Every condition below is load-
 * bearing; together they are what keeps a replay from becoming a standing
 * allow:
 *
 *   - `sessionId` — a grant never leaks into another conversation.
 *   - `resumeScope` (0.9.0, when given) — the grant was asked in this scope
 *     (`recordInScope`): a batch job's re-delivery or a lane's next tick may
 *     replay it, a call in any other scope may not. A record parked before
 *     grants were bound still needs its own session.
 *   - `toolName` — a grant for one tool never authorizes another.
 *   - `decision === "grant"` and no `consumedAt` — one-shot means one shot.
 *   - `runId !== <this run>` — the grant must come from a PRIOR run, i.e.
 *     this really is a resume. Without it a run could park, be granted, and
 *     then spend that grant on a *second, different* call inside the same
 *     run — turning one approval into a tool-wide licence for the turn.
 *   - `input !== undefined` — the record must actually carry what was
 *     approved. `PendingApproval.input` is optional and unvalidated, so a
 *     record written by an older or foreign writer has nothing to replay; the
 *     honest answer there is to park, not to guess.
 *
 * Newest-first, so when several grants are outstanding the most recent
 * decision wins — the same "latest decision" posture the store's own `get`
 * takes.
 *
 * `list` is optional on the injected store: a caller that supplies a minimal
 * `{persist,get,resolve}` store simply never replays and keeps the pre-#400
 * behaviour, rather than failing.
 */
export async function findReplayableGrant(
  store: Pick<PendingApprovalStore, "persist" | "get" | "resolve"> &
    Partial<Pick<PendingApprovalStore, "list">>,
  where: {
    readonly toolName: string;
    readonly sessionId: string;
    readonly runId: string;
    /** The scope the call is made in; given, only a grant bound to it is replayed. */
    readonly resumeScope?: string;
    /** Epoch ms; the freshness window is measured from the DECISION. */
    readonly now?: number;
    /** Override the window (tests). */
    readonly maxAgeMs?: number;
  },
): Promise<PendingApproval | undefined> {
  if (typeof store.list !== "function") return undefined;
  let all: readonly PendingApproval[];
  try {
    all = await store.list();
  } catch {
    // A read that fails must not fail the tool call: park as before.
    return undefined;
  }
  const now = where.now ?? Date.now();
  const maxAgeMs = where.maxAgeMs ?? REPLAYABLE_GRANT_MAX_AGE_MS;
  // 0.7.1 — a grant made before MCP tools were renamed names the tool by its
  // old `<server>__<tool>` spelling; it is the same tool.
  const legacyToolName = legacyMcpToolName(where.toolName);
  const matches = all.filter((a) => {
    if (a.toolName !== where.toolName && a.toolName !== legacyToolName) return false;
    if (where.resumeScope === undefined || a.binding === undefined) {
      if (a.sessionId !== where.sessionId) return false;
    }
    if (where.resumeScope !== undefined && !recordInScope(a, where.resumeScope)) return false;
    if (a.decision !== "grant") return false;
    if (a.consumedAt !== undefined) return false;
    if (a.runId === where.runId) return false;
    if (a.input === undefined) return false;
    // FRESHNESS, measured from the DECISION — not from the park.
    //
    // Without it a grant that was never spent sits in a long-lived session
    // forever and is replayed onto an unrelated later turn: the operator
    // asked for X an hour ago, approved it, the resume happened not to call
    // the tool, and now an unrelated request runs X. Bounding from
    // `decidedAt` is what makes the window track the approve→resume gap
    // (seconds: the Slack button resumes immediately, and a CLI grant is
    // followed by `runs resume`) rather than the park→approve gap, which is
    // human-paced and may be hours.
    //
    // A grant older than this is not discarded — it stays a valid record for
    // the EXACT-hash path, which is unbounded. Only the fuzzy replay is
    // time-boxed.
    const decidedAt = a.decidedAt !== undefined ? Date.parse(a.decidedAt) : Number.NaN;
    if (!Number.isFinite(decidedAt)) return false;
    return now - decidedAt <= maxAgeMs;
  });
  // `list()` is newest-first by contract, but sort defensively rather than
  // trust the ordering of a store a caller injected.
  return [...matches].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
}

/**
 * 0.7.1 — the gate's record of where a call lands: every path it read for
 * the call and where each one landed, and whether each lands where it reads
 * on its face (`placeRecordingCanonicalizer`).
 */
export type CallPlaces = {
  readonly places: () => ReadonlyArray<ApprovalPlace>;
  readonly allAsWritten: () => boolean;
};

/** Does the call name a path that may lie anywhere, so that an approval has no place to be bound to? */
function landsAnywhere(call: Pick<CallPlaces, "places">): boolean {
  return call.places().some(({ at }) => at.some((place) => place.startsWith(ANYWHERE_PLACE)));
}

/**
 * 0.7.1 — does the decision on `record` cover a call that now lands at
 * `call`?
 *
 * An operator approves a call where it acts. The record is keyed on the
 * input, and the same input can be made to act somewhere else: retarget a
 * symlinked directory between park and resume — any allowed call in the
 * resumed turn can — and a grant for `pub/link/x.md` would write wherever
 * the link now points, a place the operator never saw and one an
 * `alwaysAsk` rule may name. So the record carries the places the gate
 * found when it parked, and decides the call only while it lands there.
 *
 * A record written before approvals were bound (no `places`: 0.7.0, or an
 * earlier 0.7.1 build) showed its approver only the input as written, so
 * the one place it can be said to cover is the one that input names on its
 * face. It decides the call when every path lands exactly there — no
 * symlink followed, nothing elsewhere — and otherwise the call is asked
 * again: never run somewhere the approver could not have seen. A record
 * whose `places` is not the shape written here (a foreign or hand-edited
 * line) covers nothing, and no record covers a path that has no place
 * ({@link landsAnywhere}).
 *
 * Binding is about where a call RUNS, so the gate asks this of a grant or a
 * park it would re-use; a deny refuses the call wherever it lands.
 */
export function landsWhereApproved(
  record: Pick<PendingApproval, "places">,
  call: CallPlaces,
): boolean {
  const recorded: unknown = record.places;
  if (recorded === undefined) return call.allAsWritten();
  if (!Array.isArray(recorded) || landsAnywhere(call)) return false;
  const fresh = call.places();
  if (recorded.length !== fresh.length) return false;
  return fresh.every((now, i) => {
    const then: unknown = recorded[i];
    if (typeof then !== "object" || then === null) return false;
    const { path: thenPath, at: thenAt } = then as { path?: unknown; at?: unknown };
    return (
      thenPath === now.path &&
      Array.isArray(thenAt) &&
      thenAt.length === now.at.length &&
      now.at.every((place, j) => thenAt[j] === place)
    );
  });
}

/**
 * 0.7.1 — the newest record for this call that was made where it now lands:
 * same tool and input (`keys`), not yet spent, and covering its places. The
 * store's `get` hands back only the newest record for the input; when that
 * one was made for another place, an older one may still be this place's —
 * a grant the operator made before a link moved away and back, or a park
 * already waiting. `list` is optional on an injected store; without it (or
 * when it fails) there is nothing more to find, and the call parks. Only a
 * record asked in `resumeScope` counts (`recordInScope`).
 */
async function findApprovalForPlace(
  store: Pick<PendingApprovalStore, "persist" | "get" | "resolve"> &
    Partial<Pick<PendingApprovalStore, "list">>,
  keys: ReadonlyArray<readonly [toolName: string, inputHash: string]>,
  call: CallPlaces,
  resumeScope: string,
): Promise<PendingApproval | null> {
  if (typeof store.list !== "function") return null;
  let all: readonly PendingApproval[];
  try {
    all = await store.list();
  } catch {
    return null;
  }
  // Newest-touched first, as `get` chooses.
  const touched = (a: PendingApproval): number => {
    const at = Date.parse(a.decidedAt ?? a.createdAt);
    return Number.isFinite(at) ? at : 0;
  };
  const matches = all.filter(
    (a) =>
      keys.some(([toolName, inputHash]) => a.toolName === toolName && a.inputHash === inputHash) &&
      a.consumedAt === undefined &&
      recordInScope(a, resumeScope) &&
      landsWhereApproved(a, call),
  );
  return [...matches].sort((a, b) => touched(b) - touched(a))[0] ?? null;
}

/** Why a tool call, or the provability gate's own request, was refused: `./people-guard`. */
const PEOPLE_REFUSAL_REASON =
  "egress: the conversation used private profile notes that may not leave through this tool";

/** What the model is told when the egress check blocks a call. */
const EGRESS_DENIED_RESULT =
  "[egress denied] outbound payload contains content tagged from a non-user origin under a strict-policy sink. " +
  "Inspect the prior tool/sub-agent results that fed this call's input; the egress classifier's `dataLineage` records which boundary site introduced the flagged substring.";

/** What a park asked in place of `record` keeps of it, for the card. */
function supersededBy(record: PendingApproval): SupersededApproval {
  return {
    id: record.id,
    ...(record.decision !== undefined ? { decision: record.decision } : {}),
    ...(Array.isArray(record.places) ? { places: record.places } : {}),
  };
}

/** Where a call lands, for an operator reading why it was asked again. */
function describePlaces(places: ReadonlyArray<ApprovalPlace> | undefined): string {
  if (places === undefined) return "the input as written";
  if (!Array.isArray(places)) return "an unreadable record";
  if (places.length === 0) return "no path";
  return places
    .map((p) => `${p.path} -> ${Array.isArray(p.at) ? p.at.join(" and ") : "?"}`)
    .join("; ");
}

// Ops item 31 — alert watchdog seams re-exported so the CLI/codegen can build
// the durable + off-box alert sink (audit append + settings.json alert hook /
// webhook) it passes as `RunChatLoopOptions.alertSink`.
export {
  type AlertBreachPayload,
  type AlertSink,
  type AttachDefaultSubscribersOptions,
  attachDefaultSubscribers,
} from "./observability";

// Ops item 37 — SLO monitor seams re-exported so the CLI/codegen can build the
// injected mitigation ladder (audit / pause-intake / rollback) it passes as
// `RunChatLoopOptions.sloSink`, and the doctor probe can share the breach types.
export {
  type AttachedSloMonitor,
  type AttachSloMonitorOptions,
  type SloBreach,
  type SloMitigationEvent,
  type SloMitigationRung,
  type SloMitigationSink,
  type SloTargets,
  type SloWindowMetrics,
  DEFAULT_SLO_WINDOW_MS,
  MIN_SLO_SAMPLES,
  SloWindow,
  attachSloMonitor,
  detectSloBreaches,
} from "./slo-monitor";

// Ops item 32 — incident collector seams re-exported so the CLI can share the
// raw-capture shape + trigger classifier with `incident collect`.
export {
  type AttachIncidentCollectorOptions,
  type IncidentCapture,
  type IncidentTriggerKind,
  attachIncidentCollector,
  classifyIncidentTrigger,
} from "./incident-collector";

// Item 1 — the exit rating prompt now lives in the runtime (so a COMPILED
// bundle gets it too, not just `crewhaus run`). Re-exported so the CLI can
// document the same opt-out env and share the record shape.
export {
  type ExitRatingChoice,
  type ExitRatingDecision,
  type ExitRatingFeedback,
  type ExitRatingRecord,
  EXIT_RATING_PROMPT,
  EXIT_RATING_TIMEOUT_MS,
  NO_EXIT_RATING_ENV,
  buildExitRatingRecord,
  parseExitRatingKey,
  runExitRating,
  shouldPromptExitRating,
} from "./exit-rating";

/**
 * Reconcile a message history by dropping "orphan" `tool_use` blocks — a
 * `tool_use` with no answering `tool_result` anywhere later in the
 * conversation. The Claude Messages API requires every `tool_use` to be
 * followed by a matching `tool_result`; an orphan makes every subsequent
 * request 400 with `tool_use` ids "found without `tool_result` blocks
 * immediately after". Orphans are born when the model is cut off mid-`tool_use`
 * by `stop_reason: "max_tokens"`: the partial call is never executed (so a
 * result is never logged) and its input is truncated / `__parse_error`
 * garbage, so the only safe reconciliation is to drop it and let the model
 * re-issue the call. An assistant message left empty after stripping is
 * removed entirely.
 *
 * Idempotent and a no-op on healthy histories. Applied on `--resume` replay
 * (so a session bricked by a pre-fix runtime self-heals) and by the
 * `tombstone` recovery action (a universal backstop for any path that still
 * commits an orphan).
 */
export function sanitizeOrphanToolUses(messages: ReadonlyArray<Anthropic.MessageParam>): {
  messages: Anthropic.MessageParam[];
  removed: number;
} {
  const answered = new Set<string>();
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content) {
      const b = block as { type?: string; tool_use_id?: unknown };
      if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
        answered.add(b.tool_use_id);
      }
    }
  }
  let removed = 0;
  const out: Anthropic.MessageParam[] = [];
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) {
      out.push(m);
      continue;
    }
    const kept = m.content.filter((block) => {
      const b = block as { type?: string; id?: unknown };
      if (b.type === "tool_use" && typeof b.id === "string" && !answered.has(b.id)) {
        removed += 1;
        return false;
      }
      return true;
    });
    if (kept.length === 0) continue;
    out.push(kept.length === m.content.length ? m : { ...m, content: kept });
  }
  return { messages: out, removed };
}

/**
 * A line the runtime wrote to a session log: `appendEvent`'s version and an
 * object payload. The readers that rebuild a run count only these, so anything
 * else in the file changes nothing about the replay.
 */
function isRuntimeLogLine(ev: { readonly version?: unknown; readonly payload?: unknown }): boolean {
  return ev.version === 1 && typeof ev.payload === "object" && ev.payload !== null;
}

/**
 * Walk an `EventLog` and reconstruct the SDK message history. Only
 * `user_message` and `assistant_message` events contribute — `tool_use`
 * and `tool_result` events are audit-only because the same data already
 * lives inside the assistant/user message content arrays. `error` and
 * `compaction` events are observability-only and skipped.
 *
 * Exported so consumers (the `--resume` path in `apps/cli`, the T4
 * replay test, and any future inspector) can reproduce the same history
 * the runtime would build.
 */
export async function replayMessageHistory(log: EventLog): Promise<Anthropic.MessageParam[]> {
  const messages: Anthropic.MessageParam[] = [];
  // Crew sessions and sub-agent spawners share one append-only log.
  // Events emitted between a2a_turn_start / a2a_turn_end (Section 22)
  // or sub_agent_start / sub_agent_end (Section 13) are nested
  // transcripts that should NOT bleed into the outer role's history —
  // their `user_message` and `assistant_message` events would otherwise
  // sit between the parent's tool_use and its tool_result, breaking
  // Claude API's adjacency requirement. Track nesting depth and only
  // surface user/assistant events at depth 0.
  let depth = 0;
  for await (const ev of log.read()) {
    if (!isRuntimeLogLine(ev)) continue;
    if (ev.kind === "a2a_turn_start" || ev.kind === "sub_agent_start") {
      depth += 1;
      continue;
    }
    if (ev.kind === "a2a_turn_end" || ev.kind === "sub_agent_end") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;
    if (ev.kind === "user_message") {
      const p = ev.payload as {
        content: Anthropic.MessageParam["content"];
        synthetic?: boolean;
        directive?: boolean;
        source?: unknown;
      };
      // 0.6.0 §7.2.1 — honour the logged `synthetic: true` flag on replay so
      // a resumed transcript's runtime-injected user messages stay marked
      // (the rules and the classifier read only HUMAN text).
      let replayed: Anthropic.MessageParam = { role: "user", content: p.content };
      if (p.directive === true) {
        // §7.2.1 — the persisted line keeps the `/model …` token; the REQUEST
        // copy never carries it, on the first turn or on any resumed one. A
        // directive-only input ran no turn (the acknowledgement was the reply,
        // no assistant message follows), so replaying it would leave two
        // adjacent user messages — it is dropped from the request copy.
        const rest = stripDirectiveToken(messageText(replayed));
        const hasOtherBlocks =
          typeof replayed.content !== "string" &&
          replayed.content.some((block) => block.type !== "text");
        if (rest.length === 0 && !hasOtherBlocks) continue;
        replayed = stripDirectiveFromMessage(replayed, rest);
      }
      // A message another source wrote keeps that source (`./run-records`).
      markReplayedSource(replayed, seedSourceFrom(p.source));
      messages.push(p.synthetic === true ? markSynthetic(replayed) : replayed);
    } else if (ev.kind === "assistant_message") {
      const p = ev.payload as { content: Anthropic.MessageParam["content"] };
      messages.push({ role: "assistant", content: p.content });
    }
  }
  // A session persisted by a pre-fix runtime can carry a dangling `tool_use`
  // the model was cut off mid-emitting (`stop_reason: "max_tokens"`) with no
  // following `tool_result`; replaying it verbatim would 400 the first resumed
  // request. Drop such orphans so `--resume` self-heals. No-op on healthy logs.
  return sanitizeOrphanToolUses(messages).messages;
}

/**
 * The egress check reads a run's lineage, and a run resumed from its log should
 * read the same lineage it had. Each tool result is tagged at `tool`, including
 * one from a tool that sets `classifyOutput: false`, so a verbatim copy of it
 * meets the egress check as a tool result does within one run. Oldest first, so
 * the lineage cap keeps the newest, and only the newest `DATA_LINEAGE_CAP`
 * results, since a long session replays its whole history; a result gives at
 * least one piece unless it is too short to match. What the caller tagged
 * before the run, such as the message that started it, is newer than anything
 * replayed and stays newest.
 */
function tagReplayedToolResults(
  runContext: RunContext,
  messages: ReadonlyArray<Anthropic.MessageParam>,
): void {
  const replayed: string[] = [];
  for (const message of messages) {
    if (message.role !== "user" || typeof message.content === "string") continue;
    for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      const content = block.content;
      const text =
        typeof content === "string"
          ? content
          : (content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n");
      if (text.length > 0) replayed.push(text);
    }
  }
  const held = [...(runContext.dataLineage ?? [])];
  for (const text of replayed.slice(-DATA_LINEAGE_CAP)) tagContent(runContext, text, "tool");
  const lineage = runContext.dataLineage;
  if (lineage === undefined) return;
  for (const [piece, origin] of held) {
    lineage.delete(piece);
    lineage.set(piece, origin);
  }
  while (lineage.size > DATA_LINEAGE_CAP) {
    const oldest = lineage.keys().next().value;
    if (oldest === undefined) break;
    lineage.delete(oldest);
  }
}

/**
 * 0.8.0 (design/0.8.0-provability-release.md §5.3) — how many turns a
 * replayed transcript (`replayMessageHistory`) already holds: its user
 * messages that opened one, the ones `runContext.turnNumber` counted when
 * they ran. A runtime-injected message (a retry nudge, a cascade correction,
 * a continue prompt — still marked synthetic after the replay) opens none,
 * nor does the carrier of a batch of tool results; a directive-only input
 * never reaches the replay (it ran no turn). Nested transcripts (a peer's, a
 * sub-agent's) are already outside it.
 */
function openedTurnCount(messages: ReadonlyArray<Anthropic.MessageParam>): number {
  let opened = 0;
  for (const message of messages) {
    if (message.role !== "user" || isSyntheticMessage(message)) continue;
    const content = message.content;
    if (
      typeof content !== "string" &&
      content.length > 0 &&
      content.every((block) => block.type === "tool_result")
    ) {
      continue;
    }
    opened += 1;
  }
  return opened;
}

/**
 * Pillar 3 (FR-004) intent gate — the durable audit sink the justification
 * gate appends to. Structurally a subset of `@crewhaus/audit-log`'s
 * `AuditLog` (its `append({ kind, payload })`), declared here as a minimal
 * interface so runtime-core does NOT take a dependency on (or a cycle with)
 * `@crewhaus/audit-log`. The CLI/codegen passes a real `openAuditLog(...)`
 * instance; tests pass an in-memory or tmp-dir-backed one. When omitted (the
 * default for every existing caller), the gate writes nothing durable and the
 * trace-bus `permission_decision` event remains the only surface — i.e. zero
 * behaviour change unless a caller opts in.
 *
 * The `kind` the gate appends is exactly `"permission_justification_evaluated"`,
 * the AuditKind `@crewhaus/audit-log` reserves for this signal; the payload is
 * the documented verbatim shape `{ toolName, justification, verdict, reason,
 * judgeModel, confidence? }` (the justification IS the audit artifact — stored
 * verbatim, never redacted).
 *
 * 0.8.0 (design/0.8.0-provability-release.md §5.3) — the provability gate
 * appends to the same hash-chained log: one `provability_evaluated` record
 * per verification pass, carrying the bundle SUMMARY (`{ level, verdict,
 * score, …, bundleHash, turnNumber, sessionId }`), never the bundle. Both
 * kinds are AuditKinds `@crewhaus/audit-log` accepts, so a real `AuditLog`
 * satisfies the widened union unchanged.
 */
export type JustificationAuditSink = {
  append(input: {
    readonly kind: "permission_justification_evaluated" | "provability_evaluated";
    readonly payload: unknown;
  }): Promise<unknown>;
};

/**
 * Pillar 3 sink-side fabric — the durable audit sink the egress classifier
 * appends to. Structurally the same subset of `@crewhaus/audit-log`'s
 * `AuditLog` as {@link JustificationAuditSink} (its `append({ kind, payload })`),
 * declared as a minimal interface so runtime-core takes no dependency on (or
 * cycle with) `@crewhaus/audit-log`.
 *
 * BACKGROUND (AUTOMATION-OPPORTUNITIES.md item 20): the `egress_decision`
 * AuditKind was declared but had NO writer — egress verdicts existed ONLY as
 * ephemeral trace-bus `permission_decision` events (outcome: `egress-*`), so
 * nothing could triage egress history offline. This seam closes that: when a
 * caller wires it, every NON-PASS egress verdict (warn OR block) appends one
 * durable `egress_decision` record so `crewhaus egress review` can mine it.
 * The RAW outbound payload is never stored — only the lineage summary the
 * digest documents (`{ sinkId, sinkScope, verdict, originsFound, matchCount }`),
 * exactly as `@crewhaus/audit-log`'s AuditKind header specifies. Pass verdicts
 * are NOT written (they are the overwhelming common case and carry no triage
 * signal). Omitting the sink is zero behaviour change for existing callers.
 */
export type EgressAuditSink = {
  append(input: {
    readonly kind: "egress_decision";
    readonly payload: unknown;
  }): Promise<unknown>;
};

/**
 * Loop contract 0.4 (G02) — the observable output of ONE completed
 * user→assistant turn, handed to the injected in-loop evaluator. A "turn"
 * here is the whole tool inner-loop until the state machine reaches Done —
 * the evaluator NEVER sees tool-only intermediate iterations.
 */
export type EvaluationTurn = {
  /**
   * Concatenated text of the terminal assistant message (`""` when the
   * turn produced no text blocks). This is exactly the string a
   * `singleTurn` run returns to its caller.
   */
  readonly finalText: string;
  /**
   * The full conversation history as of turn completion (read-only view —
   * evaluators must not mutate it; the runtime owns the array).
   */
  readonly messages: ReadonlyArray<Anthropic.MessageParam>;
  /**
   * 0.6.0 §6.2 — membership test for the runtime-INJECTED messages inside
   * `messages` (retry nudges, cascade corrections, continue/tombstone
   * prompts, the resumed-toolset marker). The marker lives in a
   * module-private WeakSet, so nothing on the message object itself carries
   * it and a grader in another package cannot recover it. A `target:
   * "transcript"` judge MUST skip them: on attempt 2+ the retry nudge quotes
   * the judge's own previous rationale, and grading that as a user
   * instruction is the measurement-integrity hazard §7.2.1 exists to prevent.
   */
  readonly isSynthetic?: (message: Anthropic.MessageParam) => boolean;
  /**
   * Aggregate token usage across every MAIN-turn model call this attempt
   * made (all tool iterations included; compaction/judge side-calls are
   * not main-turn calls and are excluded). On an evaluation-triggered
   * retry the re-run attempt gets a fresh accumulator, so each `evaluate`
   * invocation sees the usage of exactly the attempt it is grading.
   */
  readonly usage: ModelUsage;
  /**
   * 0.6.0 (design §6.2) — the RUN's trace bus. The injected grader hands it
   * to its judge (`judge({ …, bus })`) so the judge's model calls publish
   * `model_request` / `model_response` with `role: "judge"` on the same bus
   * the run's cost meter subscribes to — that is what makes judge spend
   * priced, visible in `cost-summary`, and counted toward `budget.usd`
   * (bounded by `budget.judge_share`). Deterministic graders ignore it.
   */
  readonly bus: TraceEventBus;
  /**
   * The run's spend meter, when it is budgeted: the judge reserves its call's
   * worst case on it and settles on its usage, as the run's own calls do.
   */
  readonly spend?: SpendMeter;
  /**
   * The turn's abort signal: a judge call waiting for room on `spend` stops
   * waiting when it aborts (the run's stop, its deadline, the turn's timeout).
   */
  readonly signal?: AbortSignal;
  /** 0.6.0 §7.3 — the WIRE model id that produced `finalText` (this attempt's
   *  last main-turn response), when known. */
  readonly servedModel?: string;
  /** 0.6.0 §7.3 — the `models:` profile of the serving pool candidate, when any. */
  readonly profile?: string;
  /** 0.6.0 §7.3 — the cascade stage this attempt is (`"draft"` / `"escalate"`);
   *  absent outside a cascade. */
  readonly stage?: string;
};

/**
 * Which budget refused a judge call, as an error carries it
 * (`@crewhaus/eval-judge`'s `JudgeBudgetError.budgetRefused`, matched by
 * shape so this package does not depend on the judge's).
 */
export type JudgeBudgetRefusal = {
  readonly scope: SpendScope;
  /** The period's cap is reached only with reservations whose holders never finished. */
  readonly held?: true;
  /** The cap is reached counting the call still in progress this one runs inside. */
  readonly inFlight?: true;
};

/** The budget refusal `err` carries, when it is a judge call the spend meter refused. */
export function judgeBudgetRefusal(err: unknown): JudgeBudgetRefusal | undefined {
  if (err === null || typeof err !== "object") return undefined;
  const refused = (err as { budgetRefused?: unknown }).budgetRefused;
  if (refused === null || typeof refused !== "object") return undefined;
  const r = refused as { scope?: unknown; held?: unknown; inFlight?: unknown };
  if (r.scope !== "run" && r.scope !== "share" && r.scope !== "period") return undefined;
  return {
    scope: r.scope,
    ...(r.held === true ? { held: true as const } : {}),
    ...(r.inFlight === true ? { inFlight: true as const } : {}),
  };
}

/** The injected grader's verdict for one graded attempt. */
export type EvaluationResult = {
  /** Score in [0,1]; compared against `threshold` (>= passes). A non-finite
   *  score is treated as 0 (fail) defensively. */
  readonly score: number;
  /** Grader explanation; appended to the retry nudge when `onFail: "retry"`. */
  readonly rationale?: string;
  /**
   * 0.6.0 (design §6.2, §8.1) — the judge that produced the score, when the
   * grader is model-backed: the WIRE model id and the call's priced spend
   * (absent when the model has no pricing row). Stamped verbatim onto the
   * `eval_graded` event as `judgeModel` / `judgeCostUsdMicros`. Deterministic
   * graders leave it undefined.
   */
  readonly judge?: {
    readonly model: string;
    readonly costUsdMicros?: number;
  };
  /**
   * 0.6.0 §7.3 — draft-verify: the correction a strong verifier (`{ok, edits}`,
   * `@crewhaus/eval-judge`'s `verifyDraft`) wants folded into the answer. On a
   * failing verdict it REPLACES the default rationale nudge as the synthetic
   * user message appended before the re-run (`retry`) or the escalation
   * (`escalate` without `clean_prompt`). It is never written into the draft
   * assistant message — a draft carrying `tool_use` blocks would orphan its
   * `tool_result` pairs (the `isCuratableMessage` constraint) — and under
   * `clean_prompt` it is not needed: the strong rung re-answers the original
   * prompt from the pre-draft snapshot.
   */
  readonly correction?: string;
};

/**
 * 0.6.0 §4.2 — the request parameters a `models:` profile pins on an
 * AUXILIARY model slot (judge / compaction / degrade / security / watchme /
 * grounding), lowered by the compiler as `IrModelParams`. Structurally the
 * profile half of `@crewhaus/model-plan`'s `buildRequestParams`, so a
 * profile's `max_tokens` / `thinking` / `temperature` mean the same thing on
 * an auxiliary slot as on a serving one. Absent everywhere → byte-identical
 * to a pre-0.6.0 run.
 */
export type AuxRequestParams = {
  readonly thinking?: ModelThinking;
  readonly maxTokens?: number;
  readonly temperature?: number;
};

/**
 * 0.8.0 (design/0.8.0-provability-release.md §5.1) — what the injected
 * provability verifier receives: the same completed-turn view the in-loop
 * judge gets, plus where the turn sits (for the session-scoped evidence index
 * and the bundle's file name) and which gate-triggered retry this is.
 */
export type ProvabilityTurn = EvaluationTurn & {
  readonly turnNumber: number;
  readonly retryIndex: number;
  /** The run's session id, when it has one (evidence is read from its log). */
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
  /**
   * 0.8.0 (design §6.2) — whether auxiliary spend has reached
   * `budget.judge_share`, read live: past the share the paraphrase-waiver
   * judge is skipped, not guessed. Absent (an unbudgeted run) ⇒ never.
   */
  readonly judgeShareExhausted?: () => boolean;
  /**
   * 0.8.0 (design §6.1, §10) — the run's durable egress sink, when one is
   * wired: a `sources.resolve: head` request is an egress, and the verifier
   * records each one it decides as an `egress_decision` (sink
   * `provability.resolve`).
   */
  readonly egressAuditSink?: EgressAuditSink;
  /**
   * 0.8.0 (design §6.1, §10; AGENTS.md Pillar 3) — the sink-side check an
   * egress the VERIFIER makes goes through before it is sent: `payload` (a
   * cited URL, path and query included) is classified against the run's
   * data lineage like a tool call to a destination the model chose
   * (`external-dynamic`, the run's egress matcher), and the screen
   * publishes the `permission_decision` trace event. On `block` the
   * verifier sends nothing. The runtime always supplies it; a hand-wired
   * verifier without it has no lineage to screen with.
   */
  readonly screenEgress?: (payload: string, sinkId: string) => Promise<GateEgressScreen>;
};

/** 0.8.0 — what {@link ProvabilityTurn.screenEgress} decided about one outbound payload. */
export type GateEgressScreen = {
  readonly verdict: "pass" | "warn" | "block";
  /** Always `external-dynamic`: the destination is one the model wrote. */
  readonly sinkScope: "external-configured" | "external-dynamic";
  /** Origins of tagged content found in the payload (empty when none). */
  readonly originsFound: ReadonlyArray<string>;
  readonly matchCount: number;
};

/**
 * 0.8.0 (design §5.1) — the provability gate seam (spec `provability:` on
 * cli/channel/managed). After a turn COMPLETES, and BEFORE the `evaluation:`
 * gate (if any) grades it — provability first, it is free and deterministic;
 * the judge may spend — the injected `verify` checks every claim in the final
 * text against the declared floor and returns a `ProofBundle`. Every attempt
 * the turn produces is verified, an evaluation retry's and an escalation's
 * included, and the judge grades only an answer the gate accepted or ran out
 * of retries on. One `provability_graded` trace event + event-log line is
 * published per pass. On `verdict: "fail"`:
 *
 *  - `onFail: "retry"` — the runtime appends a synthetic corrective user
 *    message composed from the bundle (the unmet claims, the evidence each
 *    cited, the reason — never fetched content) and re-runs the turn, up to
 *    `maxRetries` times (re-runs the judge asks for are not counted here:
 *    each gate keeps its own cap).
 *  - `onFail: "halt"` — classified terminal stop: `run_failed` (class
 *    `"provability"`, exit {@link EXIT_CODES.provability}).
 *  - `onFail: "note"` — the failing event is the whole story; the answer stands.
 *  - `onFail: "escalate"` — re-run the turn on the pool's escalation rung
 *    (`escalateTo`, else the strongest candidate), then grade it like any
 *    answer; it counts against `maxRetries` AND the turn's `max_escalations`
 *    (shared with the evaluation cascade). Without a pool, note semantics
 *    with one warning.
 *
 * Bundles are filed per SESSION turn: a resumed run (every channel message
 * after a thread's first, a managed `runs.continue`, `--resume`) numbers its
 * turns after the ones the session already ran.
 *
 * A verifier that THROWS is grading-infrastructure failure, not a verdict:
 * logged, fail-open (the answer stands), and the bundle records
 * `verdict: "unverified"` so no surface prints a ✓. Runtime-core never builds
 * the verifier itself (`@crewhaus/evaluation-service` does), so it gains no
 * dependency beyond the bundle TYPE. Absent → zero behaviour change.
 */
export type RunProvability = {
  readonly level: ProvabilityLevel;
  readonly onFail: "retry" | "halt" | "note" | "escalate";
  /** Hard cap on gate-triggered re-runs (>= 0; resolved default 1). */
  readonly maxRetries: number;
  readonly threshold: number;
  /** Under `onFail: "escalate"`: the roster arm to re-run on (resolved like `RunEvaluation.escalateTo`). */
  readonly escalateTo?: string;
  /** How the bundle shows beside the answer (`render`): a one-line footer, the JSON, or nothing. */
  readonly render: "footer" | "none" | "json";
  /**
   * Where the rendered bundle goes: `"stream"` writes it to the run's output
   * after the answer (cli); `"reply"` appends it to the text the run returns
   * (a channel bot sends that text); `"none"` renders it nowhere — the caller
   * carries the bundle itself (`onBundle`: the managed gateway's `proof`
   * field, an eval bridge's artifact), so the returned text is the answer
   * alone, the text a program consumes and a token meter counts. Default
   * `"stream"`. Where there is no returned text to carry it — the REPL, and
   * a `halt` — a `"reply"` footer is written to the output instead. It never
   * enters the transcript either way.
   *
   * Where the reader reads the turn as it streams (the REPL, `"stream"`),
   * every attempt is on screen before it is graded, so the gate answers for
   * all of it: a rejected attempt gets its ✗ footer before the turn is
   * re-run, and a final message that states nothing has the turn's whole
   * printed text graded in its place (a claim made before a tool call, an
   * earlier attempt it points back at). A `halt` there stops the run under
   * the ✗ of an answer that has already printed — the classified stop and
   * exit code are what refuse it.
   */
  readonly footerTarget?: "stream" | "reply" | "none";
  /**
   * Does the reader read this turn as it streams, whatever `footerTarget`
   * says? `crewhaus run --prompt` prints every attempt to stdout as it is
   * written and the footer rides the returned result (`"reply"`): there the
   * turn streams too, so a rejected attempt is marked ✗ under it and a
   * claimless final message has the turn's printed text graded. Absent ⇒
   * read off `footerTarget` and the loop's mode (the REPL, or `"stream"`).
   */
  readonly streamed?: boolean;
  /**
   * The verifier. `turn.finalText` is the text graded: the terminal
   * assistant message's, or — where the turn streams to its reader and that
   * message states nothing — everything the turn printed (see
   * `footerTarget`).
   */
  readonly verify: (turn: ProvabilityTurn) => Promise<ProofBundle>;
  /** Render the bundle for `render` (footer line / JSON). Absent ⇒ nothing is rendered. */
  readonly renderBundle?: (bundle: ProofBundle, bundlePath?: string) => string | undefined;
  /** Compose the retry nudge from a failing bundle. */
  readonly nudge: (bundle: ProofBundle) => string;
  /**
   * How a persisted bundle's path is shown on the run's LIVE surfaces — the
   * `provability_graded` trace event (which `runs.subscribe` streams to a
   * gateway client) and a `halt`'s failure detail — the footer's rule
   * (design §5.3, §8): relative to the tenant's root inside a tenant scope,
   * else the workspace. The durable event-log line keeps the path as
   * persisted. Absent ⇒ shown as persisted.
   */
  readonly displayPath?: (bundlePath: string) => string;
  /** Persist the bundle; returns where it landed. Failures are logged, never fatal. */
  readonly persist?: (
    bundle: ProofBundle,
    at: { readonly sessionId?: string; readonly turnNumber: number },
  ) => Promise<string | undefined>;
  /** Observe every bundle (the gateway envelope, the research report, tests). */
  readonly onBundle?: (bundle: ProofBundle, bundlePath?: string) => void;
  /**
   * 0.8.0 (design §8) — the rendered `provability` skill text. Never read by
   * this loop's own gate: the bridge projects it, with `level`, as the
   * READ-ONLY provability seam a Task child receives, so researcher children
   * cite the way the parent's gate reads. Absent ⇒ children get the floor
   * alone (the spawner's own framing).
   */
  readonly skill?: string;
};

/**
 * Loop contract 0.4 (G02) — the in-loop evaluation seam (spec
 * `evaluation:` on cli/channel/managed). See
 * {@link RunChatLoopOptions.evaluation} for semantics.
 */
export type RunEvaluation = {
  /**
   * The grader, INJECTED by the caller (target emitters construct it from
   * the IR's `evaluation.grader` — an llm_judge side-call or a
   * deterministic contains/regex check). runtime-core never constructs a
   * judge itself, so it gains no eval dependency. A grader that throws is
   * treated as grading INFRASTRUCTURE failure, not a verdict: the error is
   * logged (`error` event) and the turn stands un-gated (fail-open) — a
   * flaky judge model must not kill an otherwise healthy run.
   */
  readonly evaluate: (turn: EvaluationTurn) => Promise<EvaluationResult>;
  /** Passing bar: `score >= threshold` passes. (The compiler resolves the
   *  spec default: 0.7 for llm_judge; deterministic graders use 1.) */
  readonly threshold: number;
  /**
   * What a failing verdict does — see the option docblock. 0.6.0 §7.3 adds
   * `"escalate"` (spec `on_fail: escalate`), the CASCADE: the graded attempt
   * is the cheap DRAFT (its calls carry `role: "draft"`, `stage: "draft"`);
   * a failing grade re-runs the turn on the escalation rung through
   * `runOneTurn(messages, { force })` (`policy: "forced"`, `role:
   * "escalation"`, a `model_stage{stage: "escalate"}` pair around it), from
   * the PRE-DRAFT snapshot when `cleanPrompt` (the draft is truncated out of
   * the request) or with the draft kept plus the synthetic correction
   * otherwise; the escalation is re-graded, bounded by `maxEscalations`
   * (default 1 — a spent cap leaves the last rung's answer standing with a
   * `model_stage{outcome: "skipped", cause: "max_escalations"}`). The pool
   * outcomes of a cascade turn are folded at the TURN boundary, after the
   * grade, each member-arm line carrying its stage's judged quality
   * (§7.10); a grader that throws records no line and increments the arm's
   * `ungraded` counter. Past `budget.judge_share` the cascade serves the
   * strong rung DIRECTLY (`reason: "judge_share_exhausted"` on the route,
   * `cause: "judge_share_exhausted"` on the stage) instead of spending more
   * on judging. Without a `modelPool` there is nothing to escalate to: the
   * verdict is recorded and the draft stands (`note` semantics), with one
   * warning.
   */
  readonly onFail: "retry" | "halt" | "note" | "escalate";
  /** Hard cap on evaluation-triggered re-runs (>= 0; resolved default 1). */
  readonly maxRetries: number;
  /**
   * 0.6.0 §7.3 — under `onFail: "escalate"`, the roster arm the failing turn
   * is re-run on: a candidate's spec model string, its `models:` profile
   * name (with or without the `$` sigil) or a tag (the first candidate
   * carrying it). The compiler resolves it (`strategy.cascade.escalate_to`,
   * else the pool's strongest); absent → the pool's `strategy.cascade.
   * escalateTo`, else the router's strongest candidate. Never a model outside
   * the roster: an unknown value falls back to the strongest, logged.
   */
  readonly escalateTo?: string;
  /**
   * 0.6.0 §7.3 — truncate the request to the pre-draft snapshot before the
   * escalation (`strategy.cascade.clean_prompt`); absent → the pool blob's
   * value, else false (the draft stays, followed by the synthetic correction).
   */
  readonly cleanPrompt?: boolean;
  /** 0.6.0 §7.2 — escalations per turn (`strategy.max_escalations`); absent →
   *  the pool blob's value, else 1. */
  readonly maxEscalations?: number;
  /**
   * Which grader kind produced the score — stamped verbatim onto every
   * `eval_graded` trace event (the event field is required, and only the
   * caller knows what it built `evaluate` from).
   */
  readonly graderType: "llm_judge" | "contains" | "regex";
  /**
   * 0.6.0 §6.2 (PR 13, the PR-10 carry-over) — the JUDGE MODEL `evaluate`
   * calls, when it calls one. Purely declarative: the closure still owns the
   * call, this states which model it makes it with, because the identity of
   * the judge is part of the instrument a learned arm's quality was measured
   * on. Under `reward.quality_source`, the per-arm lineage folds it beside
   * `graderType` (§6.3 item 4 — `reset_on_profile_change`), so re-pointing
   * `evaluation.grader.model` at a different judge starts a NEW lineage
   * instead of averaging two instruments' verdicts into one arm.
   *
   * Emitted by the three `renderEvaluation` copies and the interpreter's
   * `buildRunEvaluation` for `llm_judge` graders only — a `contains`/`regex`
   * grader has no judge, and their bundles stay byte-identical. 0.6.0 §6.2
   * (PR 13b): under a declared `judges` PANEL this is every panelist joined
   * with `+`, because two panels are two instruments and a per-arm lineage
   * keyed on this string must re-baseline rather than average them.
   */
  readonly judgeModel?: string;
};

/**
 * 0.6.0 §7.2.4 — the seam between the `Escalate` tool and the loop (the
 * structural twin of `@crewhaus/tool-consult`'s `EscalationLatch`; kept
 * structural so runtime-core does not depend on the tool package). The tool
 * records a request when the serving model asks for a stronger sibling; the
 * loop consumes it exactly once, at its next model call, snapshotting the
 * transcript length onto the record.
 */
export type HybridEscalationLatch = {
  /** The accepted, not-yet-consumed request, if any. */
  pending(): HybridEscalationRequest | undefined;
  /** Take the pending request (clearing it), stamping the loop's snapshot. */
  consume(snapshot: { readonly transcriptLength: number }): HybridEscalationRequest | undefined;
};

export type HybridEscalationRequest = {
  readonly receipt: number;
  readonly reason: string;
  /** The roster candidate the escalation targets (its spec model string). */
  readonly target: { readonly modelString: string; readonly profile?: string };
  readonly turnNumber: number;
};

/**
 * 0.6.0 §7.4 / §7.6 / §7.8 (PR 9d) — the hybrid SIDE CALLS: closures the
 * composition root (`@crewhaus/model-service`'s `wireModels`) builds from
 * `model_pool.strategy` and hands the loop. Each runs as a nested single-turn
 * `runChatLoop` on its OWN child `RunContext` and child bus — the side-call
 * isolation contract (§7.6, §10.2): never a parallel `runOneTurn`, never the
 * parent's turn counter, `turnAbort`, `lastErrorForRecovery` or watchdog
 * slots — with the child's model events re-published on the PARENT bus so
 * the parent's meter counts them under `budget.judge_share`, and with
 * `persistSession: false` so no child session file is written (§16 Q6).
 * runtime-core owns the LIFECYCLE (when a side call runs, what its text
 * does, the `model_stage` events, the scoreboard fold); the closures own the
 * model calls. Absent → byte-identical to a pre-0.6.0 runtime.
 */
export type SideCallTurnContext = {
  /** The PARENT run's context — the closure mints its child from it. */
  readonly runContext: RunContext;
  /** The parent bus — the closure re-publishes its child's model events here. */
  readonly bus: TraceEventBus;
  readonly turnNumber: number;
  /** The run's user instructions (the system prompt a side call may reuse). */
  readonly instructions: string;
  /**
   * The transcript as of the side call — for a guide, before the turn's first
   * model call; for a shadow, exactly the messages the primary answered (the
   * turn's input last). A snapshot the closure may keep; the runtime's live
   * array is never handed out.
   */
  readonly messages: ReadonlyArray<Anthropic.MessageParam>;
  /** Aborting this signal aborts the side call (the turn's for guide and
   *  committee, the run's for the post-response shadow). */
  readonly signal: AbortSignal;
  /** The pool's scope (step / node / role name), when any. */
  readonly scope?: string;
  /** The span the side call nests under: the turn it serves. */
  readonly parentSpanId?: string;
  /**
   * §7.12 / §14(2) — the run's budget gate (`enforceBudget` for the current
   * turn), so a closure that makes SEVERAL model calls (the committee's
   * members and tie-breaker) can re-read the total cap between them: `"stop"`
   * means the cap is reached — exclude every call not yet made (cause
   * `budget`) rather than open it. Absent when the loop has no `budget`.
   * The single-call closures (guide, shadow) are gated by the loop itself
   * before they start.
   */
  readonly budgetGate?: () => Promise<"continue" | "stop">;
  /**
   * The run's spend meter, when it is budgeted, as a view fixed when this
   * context was built: it names the loop's call in progress at that moment
   * (if any) as an ancestor, and never a call that starts later. A side
   * call's model calls and its judge reserve on it.
   */
  readonly spend?: SpendMeter;
};

/** What a guide call produced: text to inject, or `null` with a `cause`. */
export type GuideReply = {
  readonly text: string | null;
  readonly cause?: string;
};

/**
 * §7.4 — the guide (plan-execute): a bounded single-turn call on the guide
 * model whose text the loop appends in the VOLATILE system region as a
 * `<guide>` block (after the continuity tail, before the candidate overlay),
 * classified at TrustOrigin `consult` and lineage-tagged. `every: "first_turn"`
 * IS plan-execute — the strong model plans once, the block stays for the rest
 * of the run, and the plan is written to the continuity plan store when
 * `continuity.savePlan` is wired; `every: "turn"` re-plans every turn (and
 * re-writes the transcript cache entry every turn — the documented cost).
 */
export type GuideSideCall = {
  readonly every: "first_turn" | "turn";
  /** Spec model string of the guide (for `model_stage`). */
  readonly model: string;
  readonly profile?: string;
  readonly run: (ctx: SideCallTurnContext) => Promise<GuideReply>;
};

/** The blind, order-swapped pairwise verdict of one shadow run. */
export type ShadowVerdict = {
  readonly verdict: "shadow" | "primary" | "tie";
  /** True when both presentation orders agreed (a disagreement is a tie). */
  readonly agreed: boolean;
  /** Wire model id that served the shadow call, and its provider. */
  readonly model: string;
  readonly provider: ProviderId;
  readonly usage: ModelUsage;
  readonly latencyMs: number;
  readonly judgeModel?: string;
};

/**
 * §7.8 — the audition lane: the same request re-run on the shadow candidate
 * AFTER the primary has answered, on a sampled share of turns, graded blind
 * against the primary; both arms record into `shadow:<scope>/<band>`. The
 * shadow's text never reaches the transcript — the closure returns only the
 * verdict.
 */
export type ShadowSideCall = {
  /** Spec model string of the shadow candidate — its arm id. */
  readonly candidate: string;
  readonly profile?: string;
  /** Share of turns that run the shadow, in [0, 1]. */
  readonly sampleRate: number;
  readonly run: (
    ctx: SideCallTurnContext & { readonly primaryText: string; readonly primaryModel: string },
  ) => Promise<ShadowVerdict>;
};

export type CommitteeMemberOutcome = {
  readonly modelString: string;
  readonly profile?: string;
  /** Wire model id that served (absent when the member failed before serving). */
  readonly model?: string;
  /** `skipped`: the member never ran — the budget gate stopped the committee
   *  before its turn came (`cause: "budget"`). */
  readonly outcome: "done" | "failed" | "skipped";
  readonly latencyMs: number;
  readonly usage?: ModelUsage;
  /** The member's judged quality (1 won, 0 lost, 0.5 unresolved), when judged. */
  readonly quality?: number;
  readonly cause?: string;
};

/** The committee's decision for one single-turn host turn. */
export type CommitteeVerdict = {
  /** The served text — the judged winner's, or the tie-breaker's. */
  readonly text: string;
  readonly winner: {
    readonly modelString: string;
    readonly model: string;
    readonly profile?: string;
  };
  /** True when the judge's two presentation orders agreed on the winner. */
  readonly agreed: boolean;
  /** True when the disagreement tie-breaker produced the served text. */
  readonly escalated: boolean;
  /** How the served text was chosen (`"agreed"`, `"escalated"`,
   *  `"disagreement"`, `"single-member"`, `"judge-failed"`, …); stamped on
   *  the committee's `model_stage` line. */
  readonly cause?: string;
  readonly members: ReadonlyArray<CommitteeMemberOutcome>;
  /** Usage summed over every member call and the tie-breaker. */
  readonly usage: ModelUsage;
};

/**
 * §7.6 — the committee, legal on SINGLE-TURN hosts only (a workflow step, a
 * graph node, a crew role): N tool-less nested side calls, then `decide:
 * judge` picks; `escalateOnDisagreement` runs the strong tie-breaker only
 * when the judge's orders disagree — agreement is an acceptor signal, never a
 * reward. Replaces the host's primary turn: the served text is the verdict.
 */
export type CommitteeSideCall = {
  readonly members: ReadonlyArray<{ readonly modelString: string; readonly profile?: string }>;
  /** Spec model string of the deciding judge (for `model_stage`). */
  readonly judge: string;
  readonly escalateOnDisagreement?: { readonly modelString: string; readonly profile?: string };
  readonly run: (ctx: SideCallTurnContext) => Promise<CommitteeVerdict>;
};

export type HybridSideCalls = {
  readonly guide?: GuideSideCall;
  readonly shadow?: ShadowSideCall;
  readonly committee?: CommitteeSideCall;
};

/**
 * 0.6.0 §7.2.3 — the injected `policy: classifier` label call. Built by
 * `@crewhaus/model-service`'s `wireModels` over `@crewhaus/eval-judge`'s
 * `classifyRouteLabel` (an enum-constrained forced-tool call metered with
 * `role: "classifier"`); runtime-core only calls it, inside `preRoute`, with
 * the latest HUMAN user text, and falls back to the heuristic policy on any
 * throw (`reason: "classifier failed"`). Publish on `bus` so the run's
 * budget meter counts the call under `judge_share`.
 */
export type RouteClassifierFn = (input: {
  readonly userText: string;
  /** The pool's declared tags — the closed vocabulary the verdict must come from. */
  readonly labels: readonly string[];
  readonly bus: TraceEventBus;
  readonly signal: AbortSignal;
  /** The run's spend meter, when it is budgeted: the label call reserves on it. */
  readonly spend?: SpendMeter;
}) => Promise<PreRouteClassifierVerdict>;

export type RunChatLoopOptions = {
  model: string;
  instructions: string;
  maxTokens?: number;
  /**
   * 0.6.0 §4.1 — sampling temperature for every MAIN-turn request (spec
   * `agent.temperature`, or the primary's `$profile`). Exclusive with
   * `thinking` on one request — the compiler rejects the pair on a slot, and
   * a pool candidate that pins one drops the run's other (see
   * {@link CandidatePlan}). Absent → the request carries no temperature,
   * byte-identical to a pre-0.6.0 runtime (`ProviderRequest.temperature`
   * already existed; nothing set it on main-turn calls before).
   */
  temperature?: number;
  /**
   * Section 17 — optional override for the model used by
   * `compaction-autocompact`. When undefined, compaction reuses
   * `opts.model` (and therefore the same adapter). Set to a different
   * model string (or even a different provider via the prefix
   * conventions, e.g. `openai/gpt-4o-mini`) to route compaction
   * elsewhere.
   */
  compactionModel?: string;
  /**
   * 0.6.0 §4.2 — the request params a `models:` profile pins on the
   * COMPACTION slot (`compaction.model: $summariser`), lowered as
   * `IrCompaction.params` and handed verbatim to
   * `@crewhaus/compaction-autocompact`, which folds them over the
   * summariser's own ceiling through the shared `buildRequestParams`. Absent
   * → the summariser's defaults, byte-identical to a pre-0.6.0 run.
   */
  compactionParams?: AuxRequestParams;
  /**
   * Test injection backdoor: pre-built ProviderAdapter that bypasses
   * the model-router. When set, `model` is still the user-facing
   * `agent.model` (used for trace events and as the `req.model` field
   * passed to the adapter), but no router lookup happens.
   *
   * Used by sub-agent-spawner.test.ts and runtime-core.test.ts to
   * inject scripted adapters; replaces the previous `client` /
   * `isOAuth` injection contract.
   */
  _adapter?: ProviderAdapter;
  /**
   * Section 17 — same as `_adapter` but for the compaction model.
   * When omitted, defaults to `_adapter` (or the routed primary).
   */
  _compactionAdapter?: ProviderAdapter;
  /**
   * Item 22 — same injection contract as `_adapter`, for the failover
   * chain's fallback candidates: pre-built adapters keyed by their spec
   * model string, bypassing the model-router. Only consulted when
   * `modelFallbacks` is non-empty. Tests script per-candidate failures
   * through this map; production callers leave it undefined.
   */
  _failoverAdapters?: ReadonlyMap<string, ProviderAdapter>;
  /**
   * Item 27 — test injection for the budget-degrade target: a pre-built
   * adapter used in place of `resolveModel(budget.onExceed.model)` when a
   * `degrade` breach fires. Production callers leave it undefined (the
   * runtime resolves the degrade model through the normal router path).
   */
  _budgetDegradeAdapter?: ProviderAdapter;
  /** Override the input stream (testing). Defaults to process.stdin. */
  input?: NodeJS.ReadableStream;
  /** Tools the model may invoke. When empty/undefined, tools are not advertised. */
  tools?: ReadonlyArray<RegisteredTool>;
  /**
   * Item 3 (G32) — plugin-contributed pieces to fold into this run. The caller
   * activates the spec's `plugins:` list (or the `--plugins` override) via
   * `@crewhaus/plugin-loader`'s `activatePlugins` and passes the result here.
   *
   * Only `tools` are the chat loop's to bind: they are APPENDED to `opts.tools`
   * and advertised to the model, with first-party tools winning any name
   * collision (a plugin can augment the catalog but not silently shadow a
   * built-in). The other contribution kinds (channels, models, graders,
   * target emitters) are bound by no host in this release —
   * `activatePlugins` collects them and says at boot that they have no effect
   * (plugin-loader's `UNBOUND_CONTRIBUTION_KINDS`) — so they are not accepted
   * here. A compiled bundle instead registers plugin tools directly on
   * its `defaultCatalog`; this option is the interpreter path's equivalent so a
   * `runChatLoop` caller need not mutate a global catalog. Absent → the run is
   * byte-identical to a pre-G32 runtime.
   */
  plugins?: { readonly tools?: ReadonlyArray<RegisteredTool> };
  /**
   * 0.6.0 §7.2.4 / §5.2 — the hybrid-strategy tools the composition root
   * (`@crewhaus/model-service`'s `wireModels`) registers when the pool declares
   * `strategy.model_directed: true`: `Consult` and `Escalate` from
   * `@crewhaus/tool-consult`. APPENDED to the effective tool list after the
   * caller's own tools and the plugin tools, first-party winning any name
   * collision (the plugin posture), and advertised like every other tool —
   * they survive a profile's `tools: []` like the auto-registered loop tools
   * and are dropped per profile through `permissions.deny`. Absent → the run
   * is byte-identical to a pre-0.6.0 runtime.
   */
  hybridTools?: ReadonlyArray<RegisteredTool>;
  /**
   * 0.6.0 §7.2.4 — the `Escalate` tool's latch (built by `wireModels` beside
   * the tool). When the serving model calls `Escalate`, the loop consumes the
   * request at its next model call: it arms the pool's escalation latch (the
   * same one a failed cheap pick arms) so the rest of the turn is served by
   * the request's target when that is a roster candidate, else the strongest
   * candidate, publishes `model_stage{stage: "escalate", strategy:
   * "model_directed", role: "escalation", cause: "self"}` and stamps the
   * remaining calls of the turn `role: "escalation"`. The turn CONTINUES on
   * the target rather than being re-run from a snapshot: the transcript
   * already carries the `Escalate` tool_use / tool_result pair, and a
   * truncating re-run would orphan it (the `isCuratableMessage` constraint);
   * the cascade's clean-prompt re-run belongs to `evaluation.onFail:
   * "escalate"`. Meaningful only with `modelPool`; without one a request is
   * consumed and logged, never served.
   */
  escalation?: HybridEscalationLatch;
  /**
   * 0.6.0 §7.3 — force EVERY main-turn model call of this run onto one roster
   * arm (a candidate's spec model string, its profile name, or a tag): the
   * seam the workflow and graph `retry_previous` closures use when the gating
   * judge declares `escalate_to`. The run publishes the same
   * `model_stage{stage: "escalate", strategy: "cascade", role: "escalation"}`
   * pair the in-loop cascade does around the forced turn, its `model_route`
   * carries `policy: "forced"`, and its model events carry `role:
   * "escalation"`. Requires a `modelPool`; a value outside the roster or a
   * pool-less run throws at boot rather than silently serving the primary.
   */
  forcedCandidate?: string;
  /**
   * 0.6.0 §7.4 / §7.6 / §7.8 — the guide / shadow / committee side calls
   * (see {@link HybridSideCalls}), built by `wireModels` from the pool's
   * `strategy` block. `committee` is legal in `singleTurn` mode only (a
   * workflow step, a graph node, a crew role) — the spec rejects it on REPL
   * hosts and the loop refuses it at boot as the second line of defence.
   * Absent → byte-identical to a pre-0.6.0 runtime.
   */
  sideCalls?: HybridSideCalls;
  /**
   * §7.8 — the shadow is NON-BLOCKING: on the REPL it runs while the loop
   * waits for the next line; on a `singleTurn` host the turn IS the run, so
   * without this seam the loop awaits an in-flight shadow at teardown and
   * the served text is not returned until the audition lane (the shadow call
   * plus two judge calls) has settled. A host that serves MANY single turns
   * from one process — `crewhaus serve`, a channel bot — supplies this: the
   * loop hands it the shadow's settled promise (never rejects) and returns
   * the served text at once; the host awaits every drained promise before it
   * exits (serve does so in its cleanup). A one-shot host (a workflow step, a
   * graph node, a crew role) leaves it undefined and keeps the inline await,
   * so its process never exits under a running shadow. Stage lines the
   * drained shadow publishes after the loop's teardown reach the parent
   * bus's live subscribers only (the run's session mirror is closed by then);
   * the scoreboard record — what the lane exists for — is unaffected.
   */
  sideCallDrain?: (settled: Promise<void>) => void;
  /** Per-run identity, abort signal, and logger. Defaults to a fresh `createRunContext()`. */
  runContext?: RunContext;
  /** Context-window limit in tokens. Defaults to 200_000 (Claude opus/sonnet 4.x). */
  contextLimit?: number;
  /** Fraction of `contextLimit` at which compaction kicks in. Defaults to 0.85. */
  compactionThreshold?: number;
  /** Number of head messages to keep when snipping. Defaults to 4. */
  snipKeepHead?: number;
  /** Number of tail messages to keep when snipping. Defaults to 20. */
  snipKeepTail?: number;
  /**
   * Pre-loaded conversation history. In `singleTurn` mode this is the
   * entire input; the last entry must be `role: "user"`.
   */
  seedMessages?: ReadonlyArray<Anthropic.MessageParam>;
  /**
   * Where the user-role `seedMessages` came from, when not from the person
   * the run serves: `"crew"` for a message one crew role sends another,
   * `"workflow"` for a step's input built from an earlier step. The
   * requirements ledger labels an evicted seed with it; `(user)` is kept for
   * the run's own user. Absent, a seed is the user's, unless it starts as a
   * workflow step's input does (`## Output of previous step:`). A seed's
   * `user_message` line records a source other than the user's, so a
   * resumed loop labels the replayed message the same.
   */
  seedSource?: "crew" | "workflow";
  /**
   * Single-shot mode: run exactly one user→assistant turn (with the tool
   * inner-loop until Done) using `seedMessages`, then return the terminal
   * assistant text. Skips the stdin REPL entirely. Used by the workflow
   * target to run each step as a discrete turn.
   */
  singleTurn?: boolean;
  /**
   * Permission mode. Defaults to "default" (ask for tools without an
   * explicit allow rule). The `bypass` mode is only legal when supplied
   * directly by the runtime caller (the CLI flag parser); the spec/config
   * loaders reject bypass at parse time.
   */
  permissionMode?: PermissionMode;
  /** Layered rule sources. Defaults to `{ ..., builtin: BUILTIN_DEFAULT_RULES }`. */
  permissionRules?: RuleSet;
  /**
   * Answers a call the rules would ask about, in place of a person or a park: the tool's
   * name and the model's input, `true` to go on. For a rehearsal, which records the question
   * and decides itself what the call may do; an interactive run sets its own. The loops this
   * run starts do not get it. Absent: an ask is prompted, parked or denied as always.
   */
  askApproval?: (toolName: string, input: unknown) => Promise<boolean>;
  /**
   * #383 — the harness root whose `.crewhaus/settings.json` supplies the
   * `settings`-source permission rules. Every run loads that file at loop
   * start and merges its rules into the `settings` layer (deduped against
   * any settings rules the caller already passed), so operator-persisted
   * standing allows (`crewhaus approvals grant --always`, the Slack "Always
   * allow" button) reach compiled daemons without a recompile. Defaults to
   * `process.cwd()` — the standalone-harness convention. A malformed
   * settings file throws (fail closed, matching the CLI's own reader).
   *
   * `null` DISABLES the load. Sub-agent child loops pass `null`: a child's
   * RuleSet arrives already narrowed by `resolveChildPermissions` from the
   * parent's MERGED rules (the bridge hands the disk-inclusive set to the
   * Task tool), and re-merging the harness file here would let a standing
   * allow in `settings` outrank a replace-mode child's explicit `yaml`
   * deny — widening a deliberately narrowed child.
   */
  settingsDir?: string | null;
  /**
   * Where this run's rows go: the harness root whose
   * `.crewhaus/run/control/runs/` holds the run ledger (`./run-ledger`).
   * Defaults to the harness root the settings load reads when one is given,
   * else `process.cwd()`. `null` writes no rows, as `CREWHAUS_RUN_LEDGER=0` does.
   */
  runLedgerDir?: string | null;
  /**
   * Who this run serves, as a verified source named them. The `running` row
   * records only a keyed digest of it (`subjectRef`, `./run-ledger`); unset,
   * the ambient scope's subject (run-context's `currentSubject`) is used.
   */
  subject?: string;
  /**
   * Install a SIGINT handler that aborts the current turn on first press
   * and exits on the second. Defaults to true in REPL mode when stdin is
   * a TTY; defaults to false otherwise (singleTurn, piped input, tests).
   */
  installSigintHandler?: boolean;
  /**
   * When true, drive the model stream with `@crewhaus/streaming-tool-executor`
   * so tool execution starts as soon as each `tool_use` block completes
   * (mid-stream) rather than waiting for the full response. Default: false.
   */
  streaming?: boolean;
  /**
   * Animate a "working" indicator (spinner + status label) on the otherwise
   * silent waits — model thinking, tool execution, retry/compaction. When
   * omitted, auto-enables only for an interactive REPL on a TTY with a
   * spinner-friendly env (see `isSpinnerEnabled`); force off with `false`.
   * `singleTurn` and injected-`input` runs never spin.
   */
  spinner?: boolean;
  /**
   * Sink for the loop's HUMAN-facing output — the `agent> ` prefix, streamed
   * assistant text, `[tool: X]` headers, the `[memory]` notices, abort/timeout
   * notes. Defaults to `process.stdout`.
   *
   * The seam exists because concurrent runs share one stdout: an eval or
   * optimizer pass runs N samples at once, and with every loop writing raw
   * token deltas to the same file descriptor the terminal splices sentences
   * from different samples together mid-word (audit item 20). Callers that
   * fan out give each run its own sink — see eval-runner's per-sample
   * line-buffered writer — so every line stays whole and attributable. A
   * single interactive run passes nothing and is byte-identical to before.
   */
  stdout?: (chunk: string) => void;
  /**
   * Override the directory under which session metadata `.json` files and
   * event-log `.jsonl` files live. Defaults to `.crewhaus/sessions`.
   */
  sessionRootDir?: string;
  /**
   * The directory of the spec this run was started from. When its real path is
   * not the working directory's, `<specDir>/.crewhaus/run`, all of it (the
   * spec's record, and the period ledger and intake state a declared
   * `budget.period` keeps there), is on the runtime-state floor for this run
   * and every loop it starts (`./state-roots`).
   * Absent: the directory {@link runSpecDirScope} holds for the run, if any.
   */
  specDir?: string;
  /**
   * The path of the spec this run was started from, as the person gave it. When
   * that file lies at the working directory, `dist`, `build` and `node_modules`
   * there are on the runtime-state floor for this run and every loop it starts,
   * whatever the file is called (`./state-roots`).
   * Absent: the path {@link runSpecFileScope} holds for the run, if any.
   */
  specFile?: string;
  /**
   * 0.6.0 §16 Q6 — `false` keeps this run entirely IN MEMORY: no session
   * `.json`, no event-log `.jsonl`, no watch-me sidecar, no TTL sweep of the
   * sessions dir or the approvals log. Set by the nested single-turn side
   * calls a hybrid strategy runs (consult, guide, shadow, committee members)
   * so a run never writes one child session file per member per turn — their
   * spend and stage transitions are re-published on the PARENT bus and land
   * in the parent's log. Cannot be combined with `resume`. Default `true`,
   * byte-identical to before.
   */
  persistSession?: boolean;
  /**
   * Human-readable label for new sessions; persisted to the session JSON.
   * Typically the spec `name`. Defaults to `(unnamed)`.
   */
  sessionName?: string;
  /**
   * Target shape this session belongs to (`"cli"`, `"workflow"`, …); persisted
   * to the session JSON for future filtering. Defaults to `"cli"`.
   */
  sessionTarget?: string;
  /**
   * #405 — identifies the AGENT CONTEXT that owns this run's toolset within a
   * session several contexts share. A crew is the case that forces it: every
   * role activation appends to ONE session log and each role carries its own
   * tools, so a cross-role comparison would report a "toolset changed"
   * that never happened. Records are written and read per scope; single-
   * context sessions (cli, channel, managed) leave it unset and compare
   * against their own unscoped history exactly as before.
   */
  toolsetScope?: string;
  /**
   * 0.6.0 (design §8.1) — the ROLE every model call this loop publishes is
   * attributed with (`model_request` / `model_response`, and therefore the
   * `cost_accrual` cost-tracker derives and the `model_meta` session line).
   * Left unset by the main agent loop — an absent role reads as `"primary"`
   * — and set by the nested single-turn loops a hybrid strategy runs
   * (`"consult"`, `"guide"`, `"committee"`, `"shadow"`, …) and by sub-agent
   * children (`"subagent"`), so a budget meter or cost fold on the run can
   * split spend by purpose. Pass-through only: the runtime stamps what it is
   * handed and never infers a role.
   */
  modelRole?: ModelRole;
  /**
   * 0.6.0 (design §8.1) — the hybrid-strategy STAGE name every model call
   * this loop publishes belongs to (`"draft"`, `"verify"`, `"plan"`, …).
   * Pass-through like `modelRole`; absent on the main loop.
   */
  modelStage?: string;
  /**
   * Resume an existing session: load its metadata, replay its event log
   * into the message history (only `user_message` + `assistant_message`
   * events; tool_use/tool_result are audit-only and already nested inside
   * those messages), then continue the loop. Mutually exclusive with
   * `seedMessages` (the resume payload becomes the seed). When the caller
   * supplies a `runContext`, its `sessionId` must already match
   * `resume.sessionId`; otherwise the runtime reseats the sessionId in
   * the run context for this run.
   */
  resume?: { readonly sessionId: string };
  /**
   * Section 11 — lifecycle hooks discovered from `.crewhaus/settings.json`.
   * The runtime fires events at key moments (session-start, pre/post tool,
   * pre/post model, pre/post compact, pre-slash, stop). A `deny` decision
   * on `pre-tool` short-circuits with the hook's reason as the result; on
   * `pre-model` it appends `[blocked by hook]` and ends the turn.
   */
  hooks?: ReadonlyArray<HookDef>;
  /**
   * Section 11 — discovered skills, advertised in the system prompt. The
   * caller is responsible for adding `createSkillTool(skills)` to the
   * `tools` array; runtime-core only formats them into the system block.
   */
  skills?: ReadonlyArray<SkillRef>;
  /**
   * Section 11 — slash-command registry. When the user input starts with
   * `/<name>` and `<name>` is in this map, the body is expanded with
   * `$ARGUMENTS` substitution before being sent to the model. Fires
   * `pre-slash` first; deny falls through to the original input.
   */
  slashCommands?: ReadonlyMap<string, SlashCommand>;
  /**
   * Item 1 — the spec's `feedback:` block (the `IrFeedback` subset the runtime
   * consumes). Presence opts the REPL into the one-keystroke exit rating
   * prompt at clean exit; the answer is appended as the same durable
   * `user_feedback` event `crewhaus rate` writes, so `distill` /
   * `optimize --ratings` read it whichever surface produced it.
   *
   * Owned here rather than in the caller so a COMPILED bundle gets the prompt
   * too: it used to live in the CLI's own teardown, and the cli emitter
   * dropped the block, so a compiled harness silently had no rating capture at
   * all. `enabled: false` disables the block; `exitPrompt: false` disables
   * just the prompt; `CREWHAUS_NO_EXIT_RATING=1` is the per-run opt-out.
   * Never prompts in non-TTY/piped mode, nor in `singleTurn` mode (the prompt
   * is a REPL affordance, not a scripting one).
   */
  feedback?: ExitRatingFeedback;
  /**
   * Feature #53 — cross-session memory auto-recall/auto-capture wiring. When
   * `store` is supplied (the caller builds it from `createMemoryStore`), the
   * runtime honours the auto-* switches:
   *   - `autoRecall`: at session start, recall the top-`recallK` memories for
   *     the current context and inject them into the system prompt (mirrors
   *     the project-memory auto-load block). `recallSeed` is the query used
   *     (defaults to the agent instructions).
   *   - `autoCapture`: at run teardown (in the same finally where the `stop`
   *     hook fires — NOT a credential-stripped hook), the caller-supplied
   *     `onCapture` is invoked with the completed-turn count so it can
   *     summarize the session's durable outcomes into the store.
   * Omitted → no memory injection or capture (Remember/Recall passed via
   * `tools` still work). Kept as an injected seam so runtime-core does not
   * depend on memory-store.
   */
  memory?: {
    readonly autoRecall?: boolean;
    readonly recallK?: number;
    readonly recallSeed?: string;
    /** Return recalled memory lines to inject; runtime wraps them in a block. */
    readonly recall?: (query: string, k: number) => Promise<readonly string[]>;
    /**
     * The same items `recall` returns, each with the entry it came from. When
     * present the runtime calls it in place of `recall` (one store query per
     * recall) and injects the items' text, so the run's context manifest can
     * name each recalled item by ref.
     */
    readonly recallItems?: (query: string, k: number) => Promise<readonly RecalledItem[]>;
    readonly autoCapture?: boolean;
    /** Invoked at teardown with the completed user-text turn count and the
     *  run's session id (so the callback can read the transcript to summarize). */
    readonly onCapture?: (completedTurns: number, sessionId: string) => Promise<void>;
    /**
     * Loop contract 0.4 (Batch E, G21) — WHEN auto-recall runs, lowered from
     * `IrMemory.recallMode`. `"session-start"` (the implicit default) recalls
     * ONCE at boot into the frozen, cache-marked system prefix — the pre-0.4
     * behaviour. `"per-turn"` instead re-runs `recall` against the LATEST user
     * message every `refreshEvery` turns and swaps a VOLATILE recalled block
     * that sits in the mutable tail region (alongside the continuity tail),
     * NEVER re-injecting into the frozen cache prefix — so a long daemon's
     * recalled evidence tracks the conversation instead of drifting from a
     * stale boot-time snapshot. Requires `recall` + `autoRecall: true`.
     */
    readonly recallMode?: "session-start" | "per-turn";
    /**
     * Loop contract 0.4 (Batch E, G21) — turns between per-turn recall
     * refreshes (`IrMemory.refreshEvery`, int > 0; runtime clamps to >= 1 and
     * defaults to 1). Only meaningful when `recallMode` is `"per-turn"`.
     */
    readonly refreshEvery?: number;
  };
  /**
   * Profile notes, in a conversation the person they are about let this harness
   * use them in (`./people-seam`). Omitted → no people block, and the request is
   * byte-identical. Kept as an injected seam so runtime-core imports neither
   * people package. Sub-agents get no people field.
   *
   * A conversation that used notes keeps to its grants' rules (`./people-guard`):
   * for its models, its tools, its sub-agents and its audit records, and again
   * whenever it is resumed. A resumed conversation is looked up in the harness's
   * records with or without this option; a harness with no grant in force passes
   * {@link fenceOnlyPeopleSeam} to say where the grants that ended let notes go.
   */
  people?: PeopleSeam;
  /**
   * Loop contract 0.4 (Batch E, G19) — the active-context curation pre-pass
   * (spec `compaction.curate`, lowered from `IrCompaction`; presence GATES the
   * pass). Once the pre-turn compaction ladder decides the context is already
   * approaching the limit, the runtime runs `@crewhaus/compaction-curator`
   * BEFORE snip→autocompact: it drops duplicate transcript messages
   * (embedding cosine at `dedupeThreshold` when an `embedder` is injected;
   * without one, only exact repeats, compared with case and whitespace
   * folded) and — when `relevanceTopK` is set — keeps only
   * the top-K most relevant to the latest user message, re-sorted back into
   * transcript order (the curator's relevance ranking SELECTS survivors; it
   * never scrambles the conversation, and messages carrying tool_use/tool_result
   * pairs or inside the snip-protected head/tail are never touched). When the
   * pass frees enough headroom the expensive summarizer call is skipped
   * entirely. Every pass publishes a `curate` trace event
   * (`before`/`after`/`dropped`/`bytesSaved`/`embedded`). The embedder is
   * INJECTED (runtime-core carries no embedder dependency): callers resolve it
   * from `memory.embedder ?? memory.wiki.embedder`; absent → exact-repeat
   * dedupe (`embedded: false`). Absent block → no curation, byte-identical to a
   * pre-0.4 runtime.
   */
  curate?: {
    readonly embedder?: EmbedderFn;
    readonly dedupeThreshold?: number;
    readonly relevanceTopK?: number;
  };
  /**
   * v0.3.0 Goal 1 — the continuity seam (§2.3 requirements ledger, §2.5
   * mutable tail region, §2.8 handoff). Injected closures exactly like
   * `memory` above: the composition root (memory-service) constructs them
   * over the continuity store; runtime-core never touches a store.
   *
   * When present:
   *  - A VOLATILE TAIL of system blocks (`<current_plan>` +
   *    `<requirements_ledger>`) is rebuilt on every model call and appended
   *    AFTER the cache-marked frozen prefix, so tail edits re-tokenize only
   *    the tail (see prompt-cache-manager's `volatile` flag). The rendered
   *    tail is hard-capped at {@link DEFAULT_CONTINUITY_TAIL_MAX_CHARS}.
   *  - `loadPlan` renders the initial `<current_plan>` content at boot;
   *    `onPlanDirty` re-renders it when a tool has set
   *    `"plan.dirty": true` in the per-run state-store (reachable via the
   *    RuntimeBridge's `runState`); absent `onPlanDirty` falls back to
   *    `loadPlan`.
   *  - `ledger !== false` (the default) turns on the requirements ledger —
   *    the deterministic fix for the release's motivating failure: every
   *    USER message compaction is about to drop is appended VERBATIM to the
   *    session event log as a `context_evicted` event and folded into the
   *    in-run ledger ({@link CONTINUITY_LEDGER_MAX_CHARS} cap, oldest-first
   *    eviction), which re-injects on every model call — the user's answer
   *    survives any number of compactions regardless of summary quality.
   *    Evicted assistant text, tool findings and runtime-authored turns
   *    (logged `synthetic: true`) are also persisted as `context_evicted`
   *    events (episodic externalization for a later recall integration) and
   *    stay out of the ledger. `--resume` rebuilds the ledger from the logged
   *    events. The autocompact summarizer's prompt receives the ledger text
   *    as an anchor, but nothing depends on the summary being right.
   *  - `onHandoff` fires ONCE at teardown (the same finally slot as
   *    `memory.onCapture`) with a deterministic {@link HandoffInput} — no
   *    model calls.
   *
   * ABSENT → byte-identical behavior to a pre-0.3.0 runtime: no tail
   * blocks, no `context_evicted` events, no ledger anchor in the compaction
   * prompt, no handoff (regression-pinned in continuity.test.ts).
   */
  continuity?: {
    /** Rendered `<current_plan>` tail content, or null when no plan exists. */
    readonly loadPlan: () => Promise<string | null>;
    /** Re-render after a Plan/Goal mutation (the `plan.dirty` flag). */
    readonly onPlanDirty?: () => Promise<string | null>;
    /** `context_evicted` externalization + reinjection. Default: true. */
    readonly ledger?: boolean;
    /** Deterministic teardown handoff write. */
    readonly onHandoff?: (input: HandoffInput) => Promise<void>;
    /**
     * 0.6.0 §7.4 — write a plan the GUIDE produced (`strategy.guide` with
     * `every: first_turn`) into the continuity plan store, so plan-execute
     * survives the run: the strong model plans once, the store re-renders it
     * as `<current_plan>` on every later call and on resume. Best-effort — a
     * store failure leaves the volatile `<guide>` block in place and warns.
     * `from` is this conversation, which the store notes as the plan's writer.
     */
    readonly savePlan?: (planText: string, from: { readonly sessionId: string }) => Promise<void>;
    /**
     * The continuity store's own files (`ContinuityStore.storeFiles()`): the
     * floor refuses any tool but the store's own a write to one, or beneath a
     * directory holding one (`EvaluateOptions.protectedFiles`); a tool that
     * checks its own targets on the bridge (`checksOwnTargets`, StateImport)
     * is read the `inside` way only. Forwarded to sub-agents.
     */
    readonly storeFiles?: readonly string[];
    /**
     * What the last `loadPlan` / `onPlanDirty` render showed, by reference:
     * the focus, the active plan and each open goal, each with the lines of
     * the text it rendered when the store says which. Read after each plan
     * load; the run records them as knowledge usage (`via: "tail"`) and on
     * the plan block of each context manifest. A record holds the ids only; a
     * ref's `units` (what it rendered, as plain text) are read by the screen
     * alone.
     */
    readonly tailRefs?: () => Promise<readonly ContinuityTailRef[]>;
  };
  /**
   * Item #56 — absolute paths to per-user preference files injected at run
   * start via the project-memory auto-load path (alongside LESSONS.md, which
   * is now a canonical memory file). The CLI resolves the current user's
   * `.crewhaus/preferences/<user>.md` and threads it here. Absent → no-op.
   */
  preferenceFiles?: ReadonlyArray<string>;
  /**
   * Section 13 — inline sub-agent definitions exposed via the `Task` tool.
   * Threaded into the `RuntimeBridge` and surfaced to framework-aware
   * tools (only `Task` today). Codegen sets this from the IR; ordinary
   * runChatLoop callers leave it undefined.
   */
  subAgents?: ReadonlyMap<string, SubAgentDefinition>;
  /**
   * Section 13 — sub-agent spawner injection. Codegen passes
   * `spawnSubAgent` from `@crewhaus/sub-agent-spawner`. The runtime stamps
   * it onto the bridge; the Task tool dispatches via it. Inverted-DI to
   * avoid a runtime-core → sub-agent-spawner cycle (the spawner consumes
   * runChatLoop).
   */
  spawnSubAgent?: SpawnSubAgentFn;
  /**
   * Section 22 — crew orchestrator injection. The orchestrator
   * implements `CrewMailbox` and threads itself in here per role-turn so
   * the in-band Handoff and A2A SendMessage tools can record intent /
   * make synchronous peer requests through `ctx.bridge.crewMailbox`.
   * Inverted-DI to avoid a runtime-core → crew-orchestrator cycle (the
   * orchestrator consumes runChatLoop).
   */
  crewMailbox?: CrewMailbox;
  /**
   * Section 18 — set true when the bundle has wired a non-noop sandbox
   * backend. The permission engine refuses to grant `allow` for tools
   * with `requiresSandbox: true` unless this is set. Codegen flips this
   * automatically when the spec lists any `requiresSandbox` tool.
   */
  sandboxAvailable?: boolean;
  /**
   * Section 18 — when set, suspicious or malicious tool outputs are
   * classified by an LLM after the regex/structural layers. The runtime
   * supplies the function; the prompt-injection-detector calls it as
   * a best-effort tier-3. When omitted (the common case), the classifier
   * stays at tiers 1-2.
   */
  promptInjectionLlmClassifier?: (
    text: string,
  ) => Promise<{ verdict: "clean" | "suspicious" | "malicious"; rationale?: string } | undefined>;
  /**
   * Pillar 3 intent gate — when supplied, runtime-core wires this judge
   * into `evaluateJustification` for every tool call whose descriptor
   * sets `requireJustification: true`. Defaults to the rule-based judge
   * exported by `permission-engine`. Production deployments should pass
   * an LLM-backed judge that compares the agent's stated justification
   * against the session goal with model-quality reasoning.
   */
  justificationJudge?: JustificationJudge;
  /**
   * Pillar 3 (FR-004) intent gate — durable audit sink. When supplied,
   * every justification-evaluated tool call appends a
   * `permission_justification_evaluated` record (verbatim payload; in a
   * conversation that used profile notes, its text sealed) to this
   * hash-chained sink IN ADDITION to publishing the `permission_decision`
   * trace event. This is the durable, tamper-evident audit artifact the
   * `permission_justification_evaluated` AuditKind was created for; the
   * trace-bus event is ephemeral. Omitting it leaves the trace bus as the
   * only surface (no behaviour change for existing callers). The CLI `run`
   * path wires a real `@crewhaus/audit-log` instance rooted at
   * `.crewhaus/audit`.
   */
  justificationAuditSink?: JustificationAuditSink;
  /**
   * Ops item 31 — durable + off-box delivery for the alert watchdog (gated by
   * CREWHAUS_ALERTS). When supplied, a baseline-threshold breach appends an
   * audit record and/or fires the settings.json `alert` hook / webhook via
   * these callbacks. Omitted → the watchdog still persists its per-session
   * metrics snapshot and publishes the `alert_raised` trace event, it just has
   * no durable/off-box delivery (zero behaviour change for existing callers).
   * The CLI `run` path wires the audit log + settings.json alert hook here.
   */
  alertSink?: AlertSink;
  /** Item 31 — override the per-session metrics-history dir (tests/tenants). */
  alertMetricsDir?: string;
  /**
   * Ops item 37 — lowered `observability.slo` targets (gated by CREWHAUS_SLO).
   * When supplied, the runtime SLO monitor folds live events into rolling
   * windows and walks the declared mitigation ladder on a sustained breach.
   * Omitted → no monitor (zero behaviour change). The CLI `run` path lowers
   * the cwd spec's `observability.slo` block and wires the mitigation sink.
   */
  sloTargets?: SloTargets;
  /** Item 37 — injected SLO mitigation ladder delivery (audit / pause-intake /
   *  rollback), supplied by the CLI so runtime-core owns no deploy/gateway I/O. */
  sloSink?: SloMitigationSink;
  /**
   * Ops item 32 — spec identity stamped into an auto-assembled incident
   * capture (gated by CREWHAUS_INCIDENTS). Absent → the capture records a null
   * spec; the CLI `run` path passes `{ name, version?, hash? }`.
   */
  incidentSpec?: { readonly name: string; readonly version?: string; readonly hash?: string };
  /**
   * The revision of the spec this loop interprets (`specRevision` of its
   * text), recorded in the run's `run_stamp` when its environment names no
   * `CREWHAUS_SPEC_HASH`. Recording only: it binds no approval.
   */
  specRevision?: string;
  /**
   * How the run got past the intake check, recorded on its `run_stamp`:
   * `pauseIgnored: true` when `--ignore-pause` let it start while new work
   * was paused. Wins over `CREWHAUS_INTAKE_PAUSE_IGNORED` in the environment.
   * Recording only: it gates nothing.
   */
  intake?: { readonly pauseIgnored: boolean };
  /** Item 32 — override the incidents dir (tests/tenants). */
  incidentsDir?: string;
  /**
   * Pillar 3 sink-side fabric (FR-006) — pluggable egress-matching
   * strategy. When supplied, every external-scope tool call routes its
   * payload through this matcher inside `classifyEgress` instead of the
   * built-in `SubstringEgressMatcher`. The matcher only decides *which*
   * tagged data-lineage entries the payload contains; the per-origin/
   * per-sink policy and the three audit outcomes (`egress-passed |
   * egress-warned | egress-blocked`) are unchanged. Omitting it preserves
   * the substring default (zero behaviour change for existing callers).
   * Production deployments that opt into semantic detection pass an
   * instance of `@crewhaus/egress-matcher-semantic`.
   */
  egressMatcher?: EgressMatcher;
  /**
   * Pillar 3 sink-side fabric — durable egress audit sink (item 20). When
   * supplied, every NON-PASS egress verdict (warn OR block) appends one
   * `egress_decision` record (lineage summary only, never the raw payload) to
   * this hash-chained sink IN ADDITION to the ephemeral `permission_decision`
   * trace event. This is what makes egress history triageable offline by
   * `crewhaus egress review`. Omitting it leaves the trace bus as the only
   * surface (no behaviour change for existing callers). The CLI `run` path
   * wires a real `@crewhaus/audit-log` instance rooted at `.crewhaus/audit`.
   */
  egressAuditSink?: EgressAuditSink;
  /**
   * Pillar 3 sink-side — classify a tool sink as `"external-configured"` (a
   * spec-declared sink → warn on non-user content) or `"external-dynamic"` (a
   * runtime-joined sink → block on non-user content). Defaults to
   * {@link defaultSinkScope}: `mcp__*` sinks and tools that send to a
   * destination the model chooses are dynamic, everything else configured
   * (#144); wire this to mark federation-joined or other runtime-discovered
   * sinks dynamic. It receives the tool as well as its name.
   */
  resolveSinkScope?: (toolName: string, tool?: RegisteredTool) => SinkScope;
  /**
   * Hard cap on the number of model→tool cycles in a single turn. The loop
   * detector is advisory (it only injects a one-time warning and is defeated
   * by trivial argument churn), so this is the ENFORCING bound: a prompt-
   * injected model steered into an unbounded tool loop is aborted here rather
   * than burning tokens/tool calls until a provider quota or OOM trips.
   * Defaults to `DEFAULT_MAX_TOOL_ITERATIONS`; set higher for genuinely long
   * agentic turns, or lower to tighten.
   */
  maxToolIterations?: number;
  /**
   * Max number of concurrency-safe tool calls executed in parallel within
   * a single turn. Chiefly bounds parallel sub-agent (`Task`) fan-out so a
   * wide dispatch can't open unbounded model connections; parallel reads
   * are also capped but their per-call cost is negligible. Defaults to
   * `DEFAULT_MAX_CONCURRENT_TOOLS` (4). `<= 0` is clamped to 1 (serial).
   */
  maxConcurrentTools?: number;
  /**
   * Section 27 / item 22 — wrap the resolved primary `ProviderAdapter` in a
   * circuit breaker before any `stream()` call. When the breaker trips,
   * subsequent model calls reject immediately rather than hammering a
   * degraded upstream. Set by codegen (and the `crewhaus run` path) from the
   * spec's `agent.circuit_breaker` block; field names mirror
   * `CircuitBreakerOptions` in `@crewhaus/circuit-breaker`. When
   * `modelFallbacks` is also set, this tuning applies to EVERY candidate's
   * breaker in the failover chain.
   */
  circuitBreaker?: {
    readonly failureThreshold?: number;
    readonly windowMs?: number;
    readonly cooldownMs?: number;
  };
  /**
   * Item 22 — ordered fallback model strings (spec `agent.model_fallbacks`).
   * When non-empty, the primary adapter is replaced by a
   * `@crewhaus/model-router` failover chain: every candidate (primary
   * first) gets its own circuit breaker, each model call routes to the
   * first candidate whose breaker admits traffic, and routing changes are
   * published as `model_failover` trace events. Fallbacks resolve their
   * credentials lazily via the normal `resolveModel` path — a candidate
   * with a missing key warns at boot (doctor-style, stderr) and is skipped
   * when actually tried, never hard-failing boot. v1 scope: only the
   * primary agent model gets the chain — `compactionModel` (when it names
   * its own model) and judge/grader slots keep their single adapters. When
   * compaction reuses the primary model (no `compactionModel`), it flows
   * through the same chain by construction.
   */
  modelFallbacks?: ReadonlyArray<string>;
  /**
   * Item 26 — opt-in two-tier turn-difficulty router (spec `agent.model_tiers`).
   * When set, BOTH tier adapters resolve at boot (mirroring the compaction
   * second-adapter wiring), and each turn the loop picks a tier from
   * deterministic signals (estimated context tokens, tools-in-play, turn
   * index, prior-turn tool_use density), streams through the chosen tier's
   * adapter, and publishes a `model_tier_route` trace event. A `fast`-tier
   * turn that FAILS is re-run on `default` (misroute recovery). Absent → the
   * single primary adapter path, unchanged. Mutually independent of
   * `modelFallbacks`: when both are set the primary chain still governs the
   * `default` tier; the `fast` tier is its own single adapter (v1 scope).
   */
  modelTiers?: {
    readonly fast: string;
    readonly default: string;
    readonly routing?: {
      readonly contextTokenThreshold?: number;
      readonly toolsToDefault?: boolean;
      readonly firstTurnToDefault?: boolean;
      readonly priorToolDensityThreshold?: number;
    };
  };
  /**
   * Item 26 — test injection for the two tier adapters, keyed by their spec
   * model string (mirrors `_failoverAdapters`). Production callers leave it
   * undefined (the runtime resolves both tiers through the normal router).
   */
  _tierAdapters?: ReadonlyMap<string, ProviderAdapter>;
  /**
   * Adaptive model routing (spec `agent.model_pool`). When set, every
   * candidate adapter resolves at boot and each turn a `PolicyRouter` selects
   * one from deterministic signals (`static`/`heuristic`) or the durable reward
   * scoreboard (`learned`), publishing a `model_route` trace event. After each
   * turn the observed outcome (success, latency, cost) is folded into the
   * scoreboard so selection improves the more the harness runs. Mutually
   * exclusive with `modelTiers`/`modelFallbacks` (enforced in the spec); the
   * pool takes precedence if all are somehow set. Absent → single-model path.
   */
  modelPool?: {
    /**
     * 0.6.0 §4.2 / §4.4 — each candidate is a full {@link ModelProfile}
     * (`@crewhaus/model-plan`, structurally the IR's `IrModelPoolCandidate`)
     * plus its routing identity `tags`. At boot the loop builds ONE
     * {@link CandidatePlan} per enabled candidate from these fields —
     * request params (`thinking` / `maxTokens` / `temperature` /
     * `limits.model_call_timeout_ms`), the subset-only tool advertisement
     * (`tools`, capability-filtered), the narrowed permission rule set
     * (`permissions.deny` / `.ask`), per-candidate rate buckets
     * (`rate_limits`), per-call `tool_config`, the volatile `overlay`,
     * `caching: off`, and the per-run spend cap (`cost`) — and selects that
     * plan on every model call the candidate serves. A bare `{ model, tags }`
     * candidate serves on the run's own settings, exactly as before.
     * `fallbacks` / `circuitBreaker` / `requires` are carried for PR 10's
     * per-candidate chains and breakers and the preRoute eligibility phase.
     */
    readonly candidates: ReadonlyArray<
      Omit<ModelProfile, "capabilities"> & {
        readonly tags: readonly string[];
        /**
         * The IR's FLAT declared-capability override (`IrModelCapabilities`:
         * the four feature booleans, `caching`, `contextWindow`,
         * `maxOutputTokens`) as the pool blob carries it — the plan table
         * folds it over the adapter's `features`. (`@crewhaus/model-plan`'s
         * `CandidateCapabilities` nests the features; the blob does not.)
         */
        readonly capabilities?: {
          readonly tool_use?: boolean;
          readonly vision?: boolean;
          readonly thinking?: boolean;
          readonly web_search?: boolean;
          readonly caching?: "explicit" | "automatic" | false;
          readonly contextWindow?: number;
          readonly maxOutputTokens?: number;
        };
        /**
         * 0.6.0 §7.1 — `false` withdraws the candidate from routing without
         * deleting its learned history: it is skipped at boot. The compiler
         * and the `modelPlanIntegrity` pass guarantee at least one candidate
         * stays routable.
         */
        readonly enabled?: false;
      }
    >;
    /**
     * 0.6.0 §7.9 — the scoped `routeKey` prefix: the step / role / node /
     * sub-agent the pool belongs to. The compiler never stamps it (that would
     * change every pre-0.6.0 pooled blob); the host that knows the scope
     * does — the crew orchestrator (role name), the workflow and graph
     * emitters (step / node name). Absent → the caller's `toolsetScope`, else
     * unscoped. Stamped on `model_route` as `scope`; the routing store keys
     * arms by it from PR 10 on.
     */
    readonly scope?: string;
    /**
     * 0.6.0 §7.2.3 — `classifier` runs the injected {@link RouteClassifierFn}
     * (`routeClassifier`) inside the `preRoute` phase on every model call and
     * serves the arm its label names; without a wired classifier, past the
     * `judge_share`, or on any classifier error the turn routes as
     * `heuristic` with `reason: "classifier failed"` — the documented
     * fallback, never a stop.
     */
    readonly policy: "static" | "heuristic" | "learned" | "classifier";
    /**
     * 0.6.0 §7.2.1 — per-message `/model <$profile|tag>` / `/model auto`
     * steering, parsed at the typed INPUT seams (the REPL input, the
     * single-turn seed message — never the transcript) and sticky per
     * session through the additive session-metadata `pin`. Default OFF on
     * every shape: a channel shape has no sender allowlist and inbound text
     * is untrusted.
     */
    readonly directives?: boolean;
    /**
     * 0.6.0 §7.2.2 — rule-directed routing, first match wins, evaluated in
     * `preRoute` before the policy over the turn's `RouteSignals`
     * (`@crewhaus/model-plan`'s `evaluateRules`). The matched `ruleId` is
     * persisted on the `model_route` line. Carried verbatim from the IR.
     */
    readonly rules?: readonly RouteRule[];
    /**
     * 0.6.0 §7.2.3 — the `policy: classifier` block (model, its declared
     * labels — one per routable tag — and the label call's output cap).
     * Consumed by the composition root that builds `routeClassifier`; the
     * loop reads `labels` as the closed verdict vocabulary.
     */
    readonly classifier?: {
      readonly model: string;
      readonly modelProfile?: string;
      readonly labels: Readonly<Record<string, string>>;
      readonly maxTokens?: number;
    };
    readonly objective?: {
      readonly quality?: number;
      readonly cost?: number;
      readonly latency?: number;
    };
    readonly routing?: {
      readonly contextTokenThreshold?: number;
      readonly toolsToDefault?: boolean;
      readonly firstTurnToDefault?: boolean;
      readonly priorToolDensityThreshold?: number;
      readonly strongTag?: string;
      readonly cheapTag?: string;
    };
    readonly learning?: {
      readonly minSamplesPerArm?: number;
      readonly costRefUsd?: number;
      readonly latencyRefMs?: number;
      readonly explorationRate?: number;
      readonly seed?: string;
      readonly bandit?: "epsilon-greedy" | "thompson";
    };
    /**
     * 0.6.0 §7.3 — the hybrid strategy block (structurally the IR's
     * `IrModelPoolStrategy`; the pool blob carries it verbatim). The loop reads
     * `cascade` (`escalateTo` / `cleanPrompt`, the fallbacks for the
     * `evaluation` option's own fields) and `maxEscalations`; `guide` /
     * `shadow` / `committee` are consumed by the side-call closures (PR 9d),
     * `modelDirected` by the composition root that registers the tools.
     */
    readonly strategy?: {
      readonly cascade?: {
        readonly draft: string;
        readonly escalateTo: string;
        readonly cleanPrompt?: boolean;
      };
      readonly modelDirected?: boolean;
      readonly maxEscalations?: number;
    };
    /**
     * 0.6.0 §6.3 / §7.10 / §7.11 — the reward block. `qualitySource: "in_loop"`
     * lets a cascade turn's judged quality reach the REWARD (`computeReward`);
     * under the default `none` the quality is still persisted on the `v:2`
     * arm line (`route status` shows it) but the reward is computed without
     * it — byte-identical to a 0.5.x reward. `priors: "eval"` seeds the
     * learned policy from `<root>/routing/priors.json` (N2 — a malformed or
     * stale file is ignored with a boot warning). `floor` bounds learned
     * exploitation to arms whose judged-quality lower bound clears the floor
     * arm's mean (`reason: "floor-blocked"` otherwise). `resetOnProfileChange`
     * (default true) discards a profiled arm's lines recorded under a
     * different profile / quality-source lineage.
     */
    readonly reward?: {
      readonly qualitySource?: "none" | "in_loop" | "shadow" | "promoted";
      readonly priors?: "none" | "eval";
      readonly floor?: {
        readonly arm?: string;
        readonly confidence?: number;
        readonly tolerance?: number;
      };
      readonly resetOnProfileChange?: boolean;
    };
  };
  /**
   * 0.6.0 §7.9 — the pricing table the pool's reward and the per-tool cost
   * attribution price with: the INSTALLED feed (`crewhaus pricing sync`,
   * `loadUserPricing` on the CLI) injected by the host, so the learned
   * policy's cost term and `cost_accrual` agree. Absent → the compiled-in
   * `DEFAULT_PRICING`, exactly as before.
   */
  pricing?: PricingTable;
  /**
   * Prices the spec declares for its own models (`models.<name>.price`),
   * keyed by resolved model string. Merged over {@link pricing} into one
   * effective table that every tracker of the run prices with: the
   * env-attached cost tracker, the budget meter, the spend meter, the pool's
   * reward, and the children a Task call starts. Absent: the table as is.
   */
  declaredPricing?: DeclaredPricing;
  /**
   * The spend meter this loop reserves from, handed down by its parent (a
   * sub-agent spends from its parent's meter, or from a nested one capped at
   * its `budget_share`). Absent: a budgeted loop meters its run tree with
   * one meter shared by every loop on its `runContext`, and an unbudgeted one
   * reserves nothing.
   */
  spendMeter?: SpendMeter;
  /**
   * The harness directory a declared `budget.period`'s ledger lives in when
   * loop admission names none (`crewhaus run` sets the spec's directory, the
   * one its gate checks). A served bundle's admission root wins over it.
   * Absent: the working directory.
   */
  spendLedgerRoot?: string;
  /**
   * 0.6.0 §7.2.3 — the `policy: classifier` label call (see
   * {@link RouteClassifierFn}). Wired by `@crewhaus/model-service` when the
   * pool declares `policy: classifier` + `classifier:`; meaningful only with
   * such a pool. Absent under `policy: classifier` → every turn routes
   * heuristically with `reason: "classifier failed: no classifier wired"`.
   */
  routeClassifier?: RouteClassifierFn;
  /**
   * 0.6.0 §7.2.2 — a host-supplied routing hint for the `channel` rule
   * condition (a Slack channel name, a Telegram chat kind, …). Carried on
   * `RouteSignals.channelHint` and persisted on the route line; never
   * user-controlled text.
   */
  channelHint?: string;
  /**
   * Test injection for the pool candidate adapters, keyed by their spec model
   * string (mirrors `_tierAdapters`). Production callers leave it undefined —
   * including a routed `crewhaus eval`, which injects only `_scoreboard` and
   * lets every candidate resolve through the normal router, so the eval
   * measures the real providers.
   */
  _poolAdapters?: ReadonlyMap<string, ProviderAdapter>;
  /**
   * The reward scoreboard the pool learns into. Production `run` / bundle
   * callers leave it undefined (the runtime opens a file-backed scoreboard
   * beside the sessions dir) and tests inject an in-memory or tmp-dir
   * instance to assert learning.
   *
   * 0.6.0 §6.1 — `@crewhaus/eval-runner` is now a PRODUCTION consumer of this
   * seam, not only a test one: a routed eval (`crewhaus eval --routing`)
   * injects a FROZEN arm snapshot here, whose `score()` answers from
   * statistics read once at run start and whose `record()` / `ungraded()` /
   * `compact()` are no-op sinks. That is what makes a routed measurement
   * reproducible (samples run four-wide, so a shared mutable scoreboard would
   * race across them) AND safe (a measurement run can never move the
   * harness's learned policy). The snapshot's digest is the eval's instrument
   * identity — see `packages/eval-runner/src/routing.ts`.
   */
  _scoreboard?: Scoreboard;
  /**
   * Section 55 (Track A) / item 23 — the spec's `failure_taxonomy`, lowered
   * from the IR. Consulted by `recovery-engine.recover()` BEFORE its
   * built-in classify+recover flow so user-named error classes take
   * precedence (their declared `recovery` action wins). Item 23 adds the
   * `switch-model` action: a matched entry reroutes the same turn onto the
   * next provider-failover candidate (opening the active breaker) instead
   * of exhausting backoff retries — only meaningful with `modelFallbacks`
   * set; a no-op re-issue otherwise. When absent, recovery is the built-in
   * taxonomy exactly as before (zero behaviour change for existing callers).
   */
  failureTaxonomy?: ReadonlyArray<NamedFailureClass>;
  /**
   * Section 27 — pre-call rate gating. The runtime calls
   * `rateLimiter.acquire(rateLimitKeys, 1)` before each model invocation.
   * Codegen sets `rateLimitKeys` to `[provider, tenant?]` from the
   * spec's tools/permissions/tenancy block. Without `rateLimiter` set,
   * gating is skipped (no allow-list error).
   */
  rateLimiter?: RateLimiter;
  /** Keys to acquire per model call. Default: `[]`. */
  rateLimitKeys?: ReadonlyArray<{
    readonly dimension: "tenant" | "provider" | "tool";
    readonly id: string;
  }>;
  /**
   * Section 27 — when set, the system block array goes through
   * `prompt-cache-manager.manage()` once at run start; a valid recent
   * timestamp makes `manage()` skip, so the run REUSES the existing cached
   * prefix instead of force-rotating (and cold-starting the cache) at every
   * boot. Pass `0` (or omit) to force a refresh on the first turn.
   *
   * v0.3.0 Goal 1 (§2.5) — the cross-run bookkeeping is live now: a
   * rotation publishes a `cache_rotation` trace event and invokes
   * `onPromptCacheRotated` with the fresh timestamp so the caller can
   * persist it and thread it back here on the next run (store wiring lands
   * with memory-service/threading, PR 10/11).
   */
  promptCacheLastRotatedAt?: number;
  /**
   * v0.3.0 Goal 1 (§2.5) — invoked once at boot IF `manage()` injected a
   * fresh cache marker, with the `rotatedAt` timestamp to persist. The
   * caller threads the persisted value back as `promptCacheLastRotatedAt`
   * on the next run, which stops the boot-time force-rotation. Best-effort:
   * a persist failure is logged and never aborts the run.
   */
  onPromptCacheRotated?: (rotatedAt: number) => void | Promise<void>;
  /**
   * Item 27 — run-level spend cap with a degradation ladder. Generalizes
   * the optimizer's `BudgetMeter` to normal runs (`crewhaus run
   * --budget-usd` / spec `budget: { usd, on_exceed }`). An always-on cost
   * meter (independent of `CREWHAUS_COST_TRACKING`) accrues per-response
   * spend priced off the WIRE model that actually served, and the cap is
   * enforced at two gates:
   *   - the REPL's PRE-TURN check — beside the token-budget/compaction
   *     check — before the next user turn opens (an idle run that has hit
   *     the cap ends cleanly, exit 0, with a `[budget]` notice); and
   *   - 0.6.0 §7.12: a PER-MODEL-CALL gate at the top of the tool loop's
   *     `NeedModel` arm, on every host (singleTurn included — the workflow
   *     step, channel message and managed request paths never reached the
   *     REPL check, so the cap was inert there). A breach mid-turn ends the
   *     run with the classified `crewhaus_budget` failure (`run_failed`
   *     published + logged, `RunFailedError` thrown, exit
   *     {@link EXIT_CODES.crewhaus_budget}). This is a stated change to the
   *     pre-0.6.0 "an in-flight tool loop is never severed" contract: the
   *     gate sits BEFORE the model call, so every tool result already
   *     obtained is committed to the transcript and no `tool_use` is left
   *     unanswered — the run stops at a request boundary, never mid-tool.
   *   - `on_exceed.kind: "stop"` ends the run at whichever gate trips.
   *   - `on_exceed.kind: "degrade"` re-resolves the primary model to
   *     `on_exceed.model` ONCE (the cheaper rung of the ladder) and
   *     continues; a `model_failover` event (reason `budget_degrade`)
   *     records the switch — published ONLY when the adapter swap actually
   *     takes effect (single-model and `modelTiers` runs; under tiers the
   *     rung replaces both tiers). Under a `modelPool` the rung is
   *     pre-resolved at boot as one extra `PoolCandidate` (bound to the
   *     roster member when `on_exceed.model` names one) and, on a breach,
   *     becomes the FORCED candidate — `model_route` policy `forced`,
   *     reason `budget_degrade` — instead of swapping the closed-over
   *     adapter the pool overwrote on every call (dead config before
   *     0.6.0). The second breach is defined at a TURN boundary, not an
   *     accrual boundary: the rung serves EVERY remaining model call of the
   *     turn in which the degrade fired (a mid-turn degrade finishes its
   *     tool loop; a single-turn host gets one complete degraded reply),
   *     and the first gate of the NEXT turn — the REPL's pre-turn check —
   *     ends the run cleanly (exit 0). The ladder has one rung in v1.
   *   - `scope` (0.6.0, default `"run"`): `"session"` seeds the meter on
   *     `resume` from the `cost_accrual` lines persisted in the session log
   *     (and persists them for this run even without
   *     `CREWHAUS_COST_TRACKING`), so a channel/managed cap bounds the
   *     conversation, not one inbound message.
   *   - `judgeShare` (0.6.0 §6.2, default {@link DEFAULT_JUDGE_SHARE} = 0.3):
   *     the fraction of `usdMicros` the AUXILIARY roles
   *     (`AUXILIARY_MODEL_ROLES` — judge, compaction, guide, classifier,
   *     consult, committee, shadow) may spend between them. Those calls now
   *     ride the run bus with a `role`, so the always-on meter counts them
   *     toward the cap like any other call; the share is the sub-cap inside
   *     it. Crossing it is an ACCOUNTING signal in this release: the share is
   *     re-read at every budget gate (`enforceBudget` — the per-model-call
   *     gate and the REPL's pre-turn gate) and after every in-loop grade, so
   *     once auxiliary spend reaches it the runtime prints one `[budget]`
   *     notice per METER (once per run on a shared `budgetMeter`) whether or
   *     not the run declares `evaluation:` — a compaction-only run, or a
   *     workflow whose `kind: judge` gates run between steps, raises it from
   *     the next per-call gate — and every `eval_graded` published while the
   *     share stands exhausted carries `reason: "judge_share_exhausted"` (the
   *     workflow bundle stamps the same `reason` on `judge_verdict` from its
   *     shared meter). The judge keeps judging under the TOTAL cap (the
   *     in-loop retry path is unchanged); the cascade that consumes the
   *     signal — serving its strong rung directly instead of spending more on
   *     judging — lands with the hybrid strategies.
   *   - `period` (`budget.period`): a harness-wide cap per day, week or month
   *     across processes, kept in the harness's period ledger. Every model
   *     call reserves its worst case there too; a used-up period ends the run
   *     as a cap does and closes intake until it renews.
   * `usdMicros` is the ceiling in USD-micros (1 USD = 1_000_000). Absent →
   * no cap (zero behaviour change for existing callers).
   *
   * Every model call of a budgeted run reserves its worst case on the run's
   * spend meter before it is sent: it is admitted while the spend so far plus
   * the other calls in flight stays under the cap, settles on its response and
   * is released if it fails. A model nothing can price has an unknown cost,
   * never $0: its calls are let through (an unknown cost never stops or
   * degrades a run), counted as unknown in every total, and the run publishes
   * one `budget_unpriced` event per such model. A declared price
   * (`models.<name>.price`) makes its cost known.
   */
  budget?: {
    readonly usdMicros: number;
    readonly onExceed:
      | { readonly kind: "stop" }
      /** 0.6.0 §4.2 — `params` is the degrade profile's pinned request
       *  params: once the rung takes over, the serving plan's params ARE
       *  the profile's, so a `$cheap` degrade target gets its own
       *  `max_tokens` / `thinking` / `temperature` and not the primary's. */
      | { readonly kind: "degrade"; readonly model: string; readonly params?: AuxRequestParams };
    readonly scope?: "run" | "session";
    readonly judgeShare?: number;
    readonly period?: {
      readonly every: "day" | "week" | "month";
      readonly usdMicros: number;
      readonly starts?: string;
      readonly timezone?: string;
    };
  };
  /**
   * 0.6.0 §7.12 — a caller-owned, RUN-spanning budget meter. The loop's own
   * meter is created per `runChatLoop` call and reads `getRunCost(bus.runId)`,
   * so a shape that runs several loops per run (the workflow target: one
   * `singleTurn` loop per step) had `budget.usd` bounding each STEP — N steps
   * could spend N× the cap. The compiled workflow bundle now creates ONE
   * `createCostTracker(__runContext.eventBus, { suppressEvents: true })` on
   * the shared run context and hands it to every step through this option
   * (together with `runContext`, so every step publishes on the meter's
   * bus under one `runId`); the gates then read the accumulated run spend.
   * When supplied, the loop neither creates its own meter nor unsubscribes
   * this one — its lifetime is the caller's. Absent (every other shape) →
   * the per-loop meter, byte-identical to before. Meaningful only alongside
   * `budget`.
   */
  budgetMeter?: CostTracker;
  /**
   * Loop contract 0.4 (G10) — whole-run wall-clock ceiling in ms (spec
   * `limits.deadline_ms`). Armed once at loop start; on fire it aborts the
   * ROOT of the abort tree (`runAbort`) with a branded reason, the in-flight
   * turn winds down through the normal cancellation paths, and the run ends
   * with a classified `run_failed` (class `"timeout"`, exit
   * `EXIT_CODES.timeout`) + `RunFailedError` throw — in REPL mode too (a
   * deadline is terminal everywhere, including while idle at the prompt).
   * Absent → no timer (zero behaviour change).
   */
  deadlineMs?: number;
  /**
   * Loop contract 0.4 (G10) — per-turn wall-clock ceiling in ms (spec
   * `limits.turn_timeout_ms`). Armed when a user→assistant turn starts and
   * cleared when it ends; on fire it aborts the TURN (`turnAbort`) with a
   * branded reason, cancelling the in-flight model call / tool children.
   * In `singleTurn` mode the turn IS the run, so the stop is terminal:
   * classified `run_failed` (class `"timeout"`) + `RunFailedError`. In REPL
   * mode it mirrors the first-SIGINT semantics — the turn aborts with a
   * printed notice and an `error` event (name `"TurnTimeout"`), and the
   * session continues at the prompt (no `run_failed`: the run didn't end).
   */
  turnTimeoutMs?: number;
  /**
   * Loop contract 0.4 (G10) — per-model-call wall-clock ceiling in ms (spec
   * `limits.model_call_timeout_ms`), the hung-stream watchdog. Re-armed
   * before EVERY main-turn stream and cleared when the stream drains; on
   * fire it aborts the turn (`turnAbort` — the turn cannot proceed without
   * its model call) with a branded reason. Terminal/REPL posture identical
   * to `turnTimeoutMs` (error-event name `"ModelCallTimeout"`). Note: under
   * `streaming: true` the drain overlaps mid-stream tool dispatch, so the
   * window covers those tools too — use `turnTimeoutMs` for tool-inclusive
   * bounds and keep this one comfortably above normal stream latency.
   */
  modelCallTimeoutMs?: number;
  /**
   * Loop contract 0.4 (G27) — tool-loop detection tuning + escalation
   * ladder (spec `limits.loop_detection`). `window`/`threshold` thread to
   * `@crewhaus/tool-loop-detection.detectLoop` (defaults 10 / 3). The
   * detector now has a NEAR-DUPLICATE tier — same tool, inputs identical
   * after volatile-substring stripping (numbers/UUIDs/hashes/whitespace),
   * counted at reduced weight — so trivial argument churn no longer defeats
   * it. `escalation` picks what happens when a signature trips detection
   * AGAIN after its one-time warning was ignored:
   *   - `"warn"` (default) — nothing further; byte-identical to the pre-0.4
   *     warn-once behaviour.
   *   - `"justify"` — inject a requireJustification-STYLE demand as a
   *     synthetic user message: the model must state a one-sentence
   *     justification tied to the session goal before repeating the call.
   *     (Deliberately NOT the permission-engine justification gate: that
   *     gate is a per-tool-descriptor compile-time contract whose schema
   *     advertises a `justification` input field — retrofitting descriptors
   *     mid-run would change the advertised tool schema under the model.
   *     The synthetic nudge is the proportionate in-band mechanism.)
   *   - `"abort"` — abort the TURN, ToolLoopLimit-style: an `error` event
   *     (name `"ToolLoopAbort"`) is logged and the state machine takes the
   *     Aborted transition, exactly like the `maxToolIterations` cap.
   */
  loopDetection?: {
    readonly window?: number;
    readonly threshold?: number;
    readonly escalation?: "warn" | "justify" | "abort";
  };
  /**
   * Loop contract 0.4 (G17) — per-tool rate limits (spec
   * `agent.rate_limits`): tool name (or `"*"` for the every-tool default)
   * → sustained `rpm` + optional short-burst allowance. At loop start the
   * runtime builds a `@crewhaus/rate-limiter` with one token bucket per
   * entry (`refillPerSec = rpm/60`, `capacity = burst ?? rpm`) and every
   * tool execution acquires `tool:<name>` BEFORE dispatch (after the
   * permission/justification/egress gates, so denied calls never consume
   * tokens). Tools with neither a named bucket nor a `"*"` default are not
   * gated. An acquire that exhausts the limiter's wait budget fails just
   * that call with an `is_error` tool_result (`[rate-limited] …`) so the
   * model can adapt — it never kills the run. Independent of the
   * model-call `rateLimiter`/`rateLimitKeys` pair above.
   */
  rateLimits?: Readonly<Record<string, { readonly rpm: number; readonly burst?: number }>>;
  /**
   * Loop contract 0.4 (G01) — extended thinking for every MAIN-TURN model
   * stream (spec `thinking`; same two forms as `IrThinking`). Compaction
   * and judge side-calls are deliberately untouched — they build their own
   * `ProviderRequest`s and summarization/grading gains nothing from
   * spending thinking tokens.
   *   - `{ budgetTokens }` → `ProviderRequest.thinking =
   *     { type: "enabled", budget_tokens }` verbatim.
   *   - `{ effort }` → BOTH fields are set: `thinking` converted through
   *     `EFFORT_THINKING_BUDGET_TOKENS` (for budget-style providers:
   *     anthropic/bedrock/gemini) AND `reasoningEffort` passed through (for
   *     native-effort providers: openai). Adapters ignore the field they
   *     don't support; anthropic's translate gives an explicit `thinking`
   *     precedence, so setting both is convergent.
   * When the resolved budget crowds out the output budget (Anthropic
   * requires `max_tokens > thinking.budget_tokens`), the per-request token
   * ceiling is lifted to `budget + maxTokens` so the declared output budget
   * survives intact (logged once at boot).
   */
  thinking?: { readonly budgetTokens: number } | { readonly effort: "low" | "medium" | "high" };
  /**
   * Loop contract 0.4 (G02) — in-loop evaluation of every COMPLETED turn
   * (spec `evaluation:` on cli/channel/managed; both `singleTurn` and REPL
   * paths). After the turn's tool inner-loop reaches Done — never on a
   * tool-only intermediate iteration — the injected `evaluate` grades the
   * terminal assistant text and one `eval_graded` trace event is published
   * per grading pass (`retryIndex` 0 for the original attempt, n for the
   * n-th evaluation-triggered retry). On `score < threshold`:
   *
   *  - `onFail: "retry"` — the grader rationale is appended to history as a
   *    synthetic corrective user message (event-logged `synthetic: true`,
   *    like the recovery/loop nudges) and the turn re-runs, up to
   *    `maxRetries` times. Each re-run makes REAL model calls, so its spend
   *    accrues through the existing cost path (`model_response` → budget
   *    meter) and counts against `budget:` exactly like any other call.
   *    Retries exhausted → the last attempt stands and the run continues
   *    (the failing verdict trail is on the trace bus).
   *  - `onFail: "halt"` — classified terminal stop: `run_failed` (class
   *    `"evaluation"`, exit {@link EXIT_CODES.evaluation}) is published +
   *    event-logged and the matching `RunFailedError` is thrown, in REPL
   *    mode too (a quality-floor halt is terminal everywhere).
   *  - `onFail: "note"` — the failing `eval_graded` event is the whole
   *    story; the turn stands and the run continues.
   *
   * A turn that ABORTED (SIGINT / wall-clock timer) never completed, so it
   * is not evaluated. Absent → zero behaviour change for existing callers.
   */
  evaluation?: RunEvaluation;
  /**
   * 0.8.0 (design/0.8.0-provability-release.md §5.1) — the provability gate.
   * See {@link RunProvability}. Runs on every completed attempt BEFORE
   * `evaluation` grades it (provability first: free and deterministic, the
   * judge may spend); a failing verdict re-runs the turn without a judge
   * call, so a served answer has passed both gates when retries allow.
   * Absent → zero behaviour change.
   */
  provability?: RunProvability;
  /**
   * Loop contract 0.4 (Batch C, item 4) — the publishing agent's identity
   * fingerprint (the `agentId` from `loadOrCreateAgentIdentity`). When set AND
   * runChatLoop constructs the run context itself (no `opts.runContext`), the
   * run's `TraceEventBus` is built with this `agentId` so every trace envelope
   * carries it and audit sinks can attribute the run to one agent. When the
   * caller supplies `opts.runContext`, they own `agentId` on its bus (a
   * sub-agent spawner threads the parent's `agentId` into the child bus) and
   * this field is ignored — matching how `runContext` overrides the other
   * per-run construction inputs. Absent → no stamping (byte-identical to a
   * pre-0.4 runtime).
   */
  agentId?: string;
  /**
   * Loop contract 0.4 (Batch C, G11) — how a tool permission that resolves to
   * `ask` behaves on a NON-interactive surface (`permissions.ask_mode`,
   * lowered from the IR; absent ⇒ `"pause"`):
   *   - `"pause"` (default) — WITH an `approvals` store, PARK the run: persist
   *     a `PendingApproval`, publish `approval_requested`, and end with the
   *     `approval_pending` failure class so the call can be granted/denied out
   *     of band and re-resolved on the next execution. WITHOUT an `approvals`
   *     store there is nowhere to park, so it collapses to the pre-0.4 deny.
   *   - `"deny"` — the pre-0.4 collapse-in-place: the ask denies immediately
   *     with a note (never parks), regardless of any `approvals` store.
   * The interactive REPL path is unaffected either way — an `ask` there always
   * prompts on stdin.
   */
  askMode?: "pause" | "deny";
  /**
   * Loop contract 0.4 (Batch C, G11) — the pending-approval seam. When
   * supplied AND `askMode` is `"pause"` (the default), a headless `ask`
   * consults `store.get(toolName, inputHash)`:
   *   - a `"grant"` → allow this ONE call (the grant is one-shot: consumed via
   *     `store.persist`, so a later identical call re-asks);
   *   - a `"deny"` → deny with a note;
   *   - nothing yet → persist a fresh `PendingApproval`, fire `notify` (if
   *     given), publish `approval_requested`, and PARK the run.
   * The store is injected (the CLI builds `createPendingApprovalStore`); the
   * `surface` classifier stamps the `approval_requested` event (defaults to
   * `"single-turn"` under `singleTurn`, else `"headless"`). Omitted → no
   * parking (headless `ask` collapses to the pre-0.4 deny).
   */
  approvals?: {
    /**
     * The persistence seam. Only `{ persist, get, resolve }` are contracted;
     * the runtime calls `get` (look up a prior decision) and `persist` (park a
     * fresh request / consume a one-shot grant), while `resolve` is the
     * out-of-band CLI/Slack surface's entry point on the SAME store. Narrowed
     * from the full `PendingApprovalStore` so a caller may inject a minimal
     * store; the concrete `createPendingApprovalStore` satisfies it.
     */
    readonly store: Pick<PendingApprovalStore, "persist" | "get" | "resolve"> &
      // #400 — OPTIONAL: supplied, a resumed run can replay the input an
      // operator approved when the model regenerates the call differently.
      // Omitted, that path is simply never taken (pre-#400 behaviour).
      Partial<Pick<PendingApprovalStore, "list">> &
      // 0.9.0 — OPTIONAL: `consume` spends a grant by an exclusive claim, after
      // the checks a grant must pass where its call runs; without it a grant is
      // checked here and spent once per process only. `supersedeRun` withdraws
      // what a cancelled run waits on.
      Partial<Pick<PendingApprovalStore, "consume" | "supersedeRun">> &
      // 0.9.0 (#517) — OPTIONAL: applies the agreement's fallback to a request nobody
      // decided in time (`decision-policy.ts`).
      Partial<Pick<FilePendingApprovalStore, "applyFallback">>;
    readonly notify?: (approval: PendingApproval) => Promise<void>;
    readonly surface?: string;
    /**
     * 0.9.0 (#517) — the agreement's decision policy, as the compiled bundle's literal
     * (`renderDecisionPolicyField`) or `crewhaus run` passes it: what a park stamps.
     */
    readonly policy?: DecisionPolicyLiteral;
  };
};

/**
 * Runs the streaming chat loop and returns the terminal assistant text.
 *
 * - REPL mode (default): reads stdin in a loop, prints assistant turns to
 *   stdout, returns `""` when the loop exits.
 * - Single-turn mode (`singleTurn: true`): runs one turn from the seeded
 *   message history and returns the concatenated text content of the final
 *   assistant message. Does not touch stdin.
 */
/**
 * Resolve the root directory for session + event-log persistence (and the
 * sub-agent storage it threads onward).
 *
 * Tenant isolation is MANDATORY at the storage layer, not cooperative: the
 * managed daemon wraps every gateway request in `withTenant(...)`, so when a
 * tenant context is active we use that tenant's path-rebased `sessionRoot`
 * and never fall back to the process-global default — one tenant's prompts
 * and transcripts can no longer land in another tenant's directory (#142).
 *
 * Precedence: an explicit per-call `optsRoot` (set only by trusted callers
 * such as a target emitter or a test) wins; then the active tenant's
 * `sessionRoot`; then `CREWHAUS_SESSION_DIR`; otherwise `undefined` (which
 * lets `session-store` apply its own non-tenant default). The env var and the
 * global default are only consulted OUTSIDE any tenant scope.
 */
/**
 * 0.6.0 §7.3 / §8.1 (PR 9c) — a durable sink for the routing kinds a HOST
 * publishes on a shared `RunContext` bus BETWEEN loops, when no `runChatLoop`
 * is live to mirror them into the session JSONL: the workflow / graph bundles'
 * `kind: judge` gates publish `judge_verdict` between steps / nodes. Every
 * step and node runs on the same `RunContext`, so they all persist into the
 * session log named by its `sessionId`; this sink appends the between-loop
 * lines to that same file (`<sessionRootDir>/<sessionId>.jsonl`), so `route
 * explain`, `sessions tail` and Hangar read them from disk. Defaults to
 * `judge_verdict` only: the `model_stage` / `model_failover` /
 * `model_directive` lines are published INSIDE a loop, whose own
 * `attachRoutingPersistence` already writes them to the same file — a second
 * subscriber there would duplicate every line. `close()` unsubscribes.
 */
export type RunEventSink = {
  readonly sessionId: string;
  close(): Promise<void>;
};

export async function attachRunEventSink(
  runContext: RunContext,
  opts: {
    readonly sessionRootDir?: string;
    readonly kinds?: ReadonlyArray<RoutingPersistedKind>;
  } = {},
): Promise<RunEventSink> {
  const rootDir = resolveSessionRootDir(opts.sessionRootDir);
  const log = await openEventLog(runContext.sessionId, { rootDir });
  const attached = attachRoutingPersistence(runContext.eventBus, log, runContext, {
    kinds: opts.kinds ?? ["judge_verdict"],
  });
  return {
    sessionId: runContext.sessionId,
    async close(): Promise<void> {
      attached.unsubscribe();
      await log.close();
    },
  };
}

export function resolveSessionRootDir(optsRoot: string | undefined): string | undefined {
  if (optsRoot !== undefined) return optsRoot;
  const tenant = currentTenantContext()?.tenant;
  if (tenant !== undefined) return tenant.sessionRoot;
  return process.env["CREWHAUS_SESSION_DIR"] ?? undefined;
}

/**
 * Tenant-scoped root for the tool-result spill store, mirroring
 * resolveSessionRootDir (#150). Inside a tenant scope the tenant's rebased
 * `toolResultRoot` is used so one tenant's persisted tool outputs never share
 * a directory with another's; otherwise `undefined` lets tool-result-store
 * apply its own non-tenant default.
 */
export function resolveToolResultRoot(): string | undefined {
  return currentTenantContext()?.tenant.toolResultRoot;
}

/**
 * The names that were model-destination sinks before tools could say so
 * themselves. They stay dynamic whatever a tool of that name declares, so
 * the declaration can only add sinks to the block tier, never take one out
 * (see {@link defaultSinkScope}).
 */
const MODEL_DESTINATION_SINKS: ReadonlySet<string> = new Set([
  "Fetch",
  "WebFetch",
  "Navigate",
  "EvmSendTransaction",
]);

/**
 * 0.7.1 — the tool-name fields of a `pre-tool` / `post-tool` hook payload.
 * `name` is the registered name; an MCP tool also carries `legacyName`, the
 * `<server>__<tool>` spelling it had before 0.7.1. A hook matcher accepts
 * either spelling, but a script that reads `name` from its stdin and compares
 * it cannot know about the rename, and a guard that stops matching is a
 * guard that silently stops guarding — so it gets a stable field to compare.
 */
function hookToolName(name: string): { name: string; legacyName?: string } {
  const legacyName = legacyMcpToolName(name);
  return legacyName !== undefined ? { name, legacyName } : { name };
}

/**
 * 0.7.1 — re-key a tool-name map (rate limits) written with the pre-0.7.1
 * MCP spelling `<server>__<tool>` onto the registered `mcp__<server>__<tool>`
 * name. A key that already names a tool, `"*"`, or an old spelling whose new
 * name the map also carries is left alone. Returns the input by reference
 * when nothing moved.
 */
export function rekeyLegacyMcpToolKeys<V>(
  map: Readonly<Record<string, V>> | undefined,
  toolNames: ReadonlySet<string>,
): Readonly<Record<string, V>> | undefined {
  if (map === undefined) return undefined;
  const byLegacy = new Map<string, string>();
  for (const name of toolNames) {
    const legacy = legacyMcpToolName(name);
    if (legacy !== undefined) byLegacy.set(legacy, name);
  }
  if (byLegacy.size === 0) return map;
  let moved = false;
  const out: Record<string, V> = {};
  for (const [key, value] of Object.entries(map)) {
    const registered = key === "*" || toolNames.has(key) ? undefined : byLegacy.get(key);
    if (registered !== undefined && !Object.hasOwn(map, registered)) {
      out[registered] = value;
      moved = true;
    } else {
      out[key] = value;
    }
  }
  return moved ? out : map;
}

/**
 * Default egress sink-scope.
 *
 * A sink whose DESTINATION the (prompt-injectable) model chooses is dynamic
 * even when the spec declares the tool: an attacker who steers the model
 * picks where the data goes, so content from a non-user origin reaching it
 * must reach the egress BLOCK tier, not merely warn (#144). Which tools those
 * are is read from the tool itself: an external tool whose `operativeArgs`
 * include a `url` or a `recipient` (`hasModelChosenDestination`) — Fetch,
 * HttpRequest, HttpBatch, WebhookPost, EmailSend, OpenExternal, the RPC
 * readers, … (permission-integration#5). Runtime-joined MCP sinks (`mcp__*`)
 * are dynamic too.
 *
 * A fixed-destination sink stays `"external-configured"` (warn): `SendMessage`
 * replies to the operator's channel, `WebSearch` and `ImageGenerate` call a
 * fixed provider, a code host is reached at its configured origin. The
 * names that were dynamic before tools declared their destinations (Fetch,
 * WebFetch, Navigate, EvmSendTransaction) stay dynamic, so a caller that
 * passes only a name gets the 0.7.0 answer. Override per deployment with
 * `runChatLoop({ resolveSinkScope })`.
 */
export function defaultSinkScope(
  toolName: string,
  tool?: Pick<RegisteredTool, "scope" | "operativeArgs">,
): SinkScope {
  if (toolName.startsWith("mcp__")) return "external-dynamic";
  if (MODEL_DESTINATION_SINKS.has(toolName)) return "external-dynamic";
  if (tool !== undefined && hasModelChosenDestination(tool)) return "external-dynamic";
  return "external-configured";
}

/**
 * Neutralize a boundary-block closing delimiter embedded in untrusted content
 * so a poisoned line can't terminate its wrapper block early and inject
 * trailing instructions. Replaces `</tag>` (any casing/whitespace) with a
 * visually-inert `<\/tag>` so the content survives for the model to read but
 * no longer parses as the real closing tag. Used for the recalled-memory block
 * (#53) — recalled memories may carry content shaped by untrusted tool output.
 */
function escapeBoundaryDelimiter(text: string, tag: string): string {
  // Match `</tag>` tolerantly (leading whitespace inside the tag, any casing).
  const re = new RegExp(`</\\s*${tag}\\s*>`, "gi");
  return text.replace(re, `<\\/${tag}>`);
}

/**
 * Strip the model-string provider grammar down to the wire model id
 * (`"bedrock/us.anthropic.claude-..."` → `"us.anthropic.claude-..."`)
 * WITHOUT loading the provider package. Used on the `_adapter` injection
 * path where `resolveModel` is bypassed entirely; synthetic ids that
 * don't parse (`"test-model"`) pass through verbatim so existing test
 * stubs keep their ids untouched.
 */
function bestEffortWireModelId(modelString: string): string {
  try {
    return parseModelString(modelString).modelId;
  } catch {
    return modelString;
  }
}

/**
 * 0.7.1 — every model string the run was configured with, for the bridge's
 * `specModels` (the Task tool's allow-list for a `.crewhaus/sub-agents`
 * definition's models). Exact strings, in first-seen order, no duplicates.
 */
export function specModelsOf(
  opts: Pick<
    RunChatLoopOptions,
    "model" | "modelFallbacks" | "modelTiers" | "modelPool" | "compactionModel" | "budget"
  >,
): ReadonlyArray<string> {
  const out = new Set<string>([opts.model]);
  for (const m of opts.modelFallbacks ?? []) out.add(m);
  if (opts.modelTiers !== undefined) {
    out.add(opts.modelTiers.fast);
    out.add(opts.modelTiers.default);
  }
  for (const c of opts.modelPool?.candidates ?? []) {
    out.add(c.model);
    for (const m of c.fallbacks ?? []) out.add(m);
  }
  if (opts.compactionModel !== undefined) out.add(opts.compactionModel);
  if (opts.budget?.onExceed.kind === "degrade") out.add(opts.budget.onExceed.model);
  return [...out];
}

/**
 * A short, stable fingerprint of a `model_pool` config, stamped on every
 * `model_route` event as `policyVersion` so a learned decision can be tied back
 * to the exact policy that made it. Deterministic — no clock, no randomness.
 *
 * 0.6.0 §4.4 — hashes the FULL pool (every per-candidate setting, rules,
 * strategy, reward, scope …) through `@crewhaus/model-plan`'s canonical
 * `planFingerprint`, not just `{policy, model, tags, objective}`: a profile's
 * `max_tokens` or `tools` edit must change `policyVersion`, or a learned
 * decision could be attributed to a policy that no longer exists.
 */
function poolFingerprint(pool: unknown, priorsDigest?: string): string {
  // §7.11 — the accepted priors file is part of the policy: fold its digest
  // in only when one was loaded, so a pool without priors keeps its version.
  return `pool-${planFingerprint(priorsDigest === undefined ? pool : { pool, priors: priorsDigest })}`;
}

// ---------------------------------------------------------------------------
// 0.6.0 §4.4 — the per-candidate plan table.
// ---------------------------------------------------------------------------

/**
 * Everything the loop needs to serve ONE model — computed once per pool
 * candidate at boot (plus one `primaryPlan` for the single-model path and
 * any degrade rung) and SELECTED once per model call, after the routing
 * if-else chain and before the request is built. Four hot paths read it: the
 * request build (params, tools, overlay, cache mode), the dispatch gate in
 * `executeOneToolUse` (`advertisedNames`, `permissionRules`, rate buckets,
 * `toolConfigs`), `ListTools` (`listToolsSummaries`) and reporting
 * (`model_request.toolCount`, `model_route.toolsetFingerprint`).
 *
 * `fromPool` is false only for the primary plan (and a non-roster degrade
 * rung): those serve on the run's settings with NOTHING narrowed, so a run
 * without a pool — or a pool of bare `{model, tags}` candidates — produces
 * byte-identical requests and events.
 */
export type CandidatePlan = {
  /** Scoreboard arm identity: the `models:` profile name, else the spec model string (§7.9). */
  readonly armId: string;
  readonly profile?: string;
  readonly modelString: string;
  readonly wireModelId: string;
  readonly fromPool: boolean;
  readonly params: RequestParams;
  readonly paramsFingerprint: string;
  readonly modelCallTimeoutMs?: number;
  /** The subset advertised to this candidate, in the shape's declared order (justification contract injected). */
  readonly anthropicTools: Anthropic.Tool[] | undefined;
  /** `anthropicTools`' names — the dispatch gate's allow list. */
  readonly advertisedNames: ReadonlySet<string>;
  readonly listToolsSummaries: ReadonlyArray<AdvertisedToolSummary>;
  /** Advertised tools by name — what the batch / streaming executors partition over. */
  readonly toolByName: Map<string, RegisteredTool>;
  readonly toolsetFingerprint: string;
  /** Tool names the profile / capability filter removed, for the boot log. */
  readonly excludedTools: ReadonlyArray<string>;
  readonly permissionRules: RuleSet;
  /** Per-candidate `rate_limits` buckets (`tool:<name>@<armId>`); absent → the run's limiter. */
  readonly toolRateLimiter?: RateLimiter;
  readonly hasToolRateBucket: (toolName: string) => boolean;
  readonly toolConfigs?: Readonly<Record<string, unknown>>;
  /** The per-model instructions overlay, appended in the VOLATILE region (never cache-marked). */
  readonly overlayBlock?: Anthropic.TextBlockParam;
  /** `off` strips every `cache_control` marker (system AND transcript) for this candidate. */
  readonly cacheMode: "prefer" | "off";
  /** The adapter's features, overridden by a declared `capabilities:` block. */
  readonly features: ProviderFeatures;
  readonly costCapUsdMicros?: number;
  /** Priced spend attributed to this arm in this run (micro-USD); read by the cost-cap gate. */
  spentUsdMicros: number;
};

/**
 * The auto-registered loop tools that survive a profile's `tools: []` (§5.2):
 * the runtime-bookkeeping family `BUILTIN_BOOKKEEPING_RULES` already allows
 * (`Skill`, `ListTools`, the Focus / Plan / Goal tools), `Task`, and the
 * memory tools. A judge profile that could not call `ListTools` would
 * deadlock a headless run, so these are dropped only by an explicit
 * `permissions.deny`. Hybrid tools (`Consult` / `Escalate`) join the list at
 * boot from `opts.hybridTools`.
 */
export const RETAINED_LOOP_TOOL_NAMES: ReadonlyArray<string> = [
  LIST_TOOLS_NAME,
  "Skill",
  "Task",
  "FocusRead",
  "FocusWrite",
  "PlanRead",
  "PlanUpdate",
  "PlanComplete",
  "GoalWrite",
  "GoalUpdate",
  "GoalList",
  "Remember",
  "Recall",
  "MemoryForget",
  "MemoryClear",
];

/**
 * 0.6.0 §4.2 — the SINGLE-MODEL degrade rung's plan. `budget.on_exceed:
 * degrade` re-resolves the primary model to a cheaper rung mid-run; when
 * that rung's slot resolved through a `models:` profile, the profile's
 * pinned request params must serve from then on — otherwise the cheap rung
 * would keep answering with the expensive model's thinking budget and output
 * ceiling, which is the opposite of what a degrade is for.
 *
 * Everything except the model identity and the params is INHERITED from the
 * primary plan: a degrade narrows spend, never the toolset, the permission
 * rules or the rate buckets. Returns `undefined` when the rung pinned no
 * params, so a degrade without a profile leaves the serving plan exactly as
 * it was (byte-identical to a pre-0.6.0 run).
 *
 * Exclusivity (§4.1) is the pool's rule verbatim: a rung that pins
 * `temperature` drops the run's `thinking`, and one that pins `thinking`
 * drops the run's `temperature` — the two never ride one request.
 */
function degradePlanFrom(
  base: CandidatePlan,
  specModel: string,
  wireModelId: string,
  params: AuxRequestParams | undefined,
): CandidatePlan | undefined {
  if (params === undefined) return undefined;
  const baseThinking: ModelThinking | undefined =
    base.params.reasoningEffort !== undefined
      ? { effort: base.params.reasoningEffort }
      : base.params.thinking !== undefined
        ? { budgetTokens: base.params.thinking.budgetTokens }
        : undefined;
  const keepThinking =
    params.temperature !== undefined && params.thinking === undefined ? undefined : baseThinking;
  const keepTemperature =
    params.thinking !== undefined && params.temperature === undefined
      ? undefined
      : base.params.temperature;
  const merged = buildRequestParams(params, {
    maxTokens: base.params.maxTokens,
    ...(keepThinking !== undefined ? { thinking: keepThinking } : {}),
    ...(keepTemperature !== undefined ? { temperature: keepTemperature } : {}),
  });
  return {
    ...base,
    armId: specModel,
    modelString: specModel,
    wireModelId,
    params: merged,
    paramsFingerprint: planFingerprint(merged),
  };
}

/**
 * Does ANY user message in the request transcript carry an image block
 * (directly or inside a `tool_result`)? Transcript-wide on purpose: the
 * request sends the whole `messages` array, so an image seeded two turns
 * back, or one a sighted candidate's `ReadImage` returned earlier in this
 * turn, still reaches the provider on every later call — a `vision: false`
 * candidate would 400 or silently drop it just the same. Recomputed per
 * call from the live array, so compaction that summarises the image away
 * re-admits the candidate naturally. Early-exits on the first hit.
 */
function transcriptHasImages(messages: ReadonlyArray<Anthropic.MessageParam>): boolean {
  for (const m of messages) {
    if (m.role !== "user" || typeof m.content === "string") continue;
    for (const block of m.content) {
      if (block.type === "image") return true;
      if (block.type === "tool_result" && Array.isArray(block.content)) {
        if (block.content.some((b) => b.type === "image")) return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Loop contract 0.4 (G10) — wall-clock stops. Three configurable timers
// (`deadlineMs` / `turnTimeoutMs` / `modelCallTimeoutMs`) fire through the
// EXISTING abort tree (`runAbort` for the deadline, `turnAbort` for the two
// turn-scoped limits) with a BRANDED abort reason, so the run winds down
// through the same cancellation paths a SIGINT uses — in-flight model
// streams reject on their `signal`, tool children cascade — and the loop can
// afterwards tell a timeout stop from a user abort and classify it.
// ---------------------------------------------------------------------------

/** Which configured limit fired. `run` = `limits.deadline_ms`,
 *  `turn` = `limits.turn_timeout_ms`, `model_call` = `limits.model_call_timeout_ms`. */
export type TimeoutScope = "run" | "turn" | "model_call";

/** The branded abort reason a G10 timer aborts with. Carried on
 *  `AbortSignal.reason` (the abort tree propagates reasons parent→child, so
 *  a run-deadline reason is visible on the turn signal too). */
export type TimeoutAbortReason = {
  readonly crewhausTimeout: TimeoutScope;
  readonly limitMs: number;
};

/** Read the branded timeout reason off an aborted signal, or undefined when
 *  the signal is not aborted / was aborted for another cause (SIGINT, EOF). */
export function timeoutAbortReason(signal: AbortSignal): TimeoutAbortReason | undefined {
  if (!signal.aborted) return undefined;
  const reason = signal.reason as { crewhausTimeout?: unknown; limitMs?: unknown } | null;
  if (reason === null || typeof reason !== "object") return undefined;
  const scope = reason.crewhausTimeout;
  if (scope !== "run" && scope !== "turn" && scope !== "model_call") return undefined;
  return {
    crewhausTimeout: scope,
    limitMs: typeof reason.limitMs === "number" ? reason.limitMs : 0,
  };
}

/** Wait `ms`, or only until `signal` is aborted. */
function waitOrStop(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const end = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal.addEventListener("abort", end, { once: true });
  });
}

/** Spec key each scope lowers from — used in detail/remediation copy. */
const TIMEOUT_SPEC_KEYS: Readonly<Record<TimeoutScope, string>> = {
  run: "limits.deadline_ms",
  turn: "limits.turn_timeout_ms",
  model_call: "limits.model_call_timeout_ms",
};

const TIMEOUT_TITLES: Readonly<Record<TimeoutScope, string>> = {
  run: "run deadline exceeded",
  turn: "turn wall-clock limit exceeded",
  model_call: "model call wall-clock limit exceeded",
};

/**
 * G10 — build the classified terminal report for a fired wall-clock limit.
 * `class: "timeout"` / exit {@link EXIT_CODES.timeout} joins the failure
 * taxonomy beside `crewhaus_budget`: like the spend cap, the stop was
 * CrewHaus's OWN configured ceiling, not a provider failure. Exported for
 * emitters/tests that render or assert on the report.
 */
export function buildTimeoutFailureReport(timeout: TimeoutAbortReason): FailureReport {
  const scope = timeout.crewhausTimeout;
  return {
    class: "timeout",
    title: TIMEOUT_TITLES[scope],
    detail: `the configured ${TIMEOUT_SPEC_KEYS[scope]} (${timeout.limitMs}ms) elapsed before the ${
      scope === "run" ? "run" : scope === "turn" ? "turn" : "model call"
    } completed`,
    remediation: `raise ${TIMEOUT_SPEC_KEYS[scope]} in the spec's limits block (or remove it), then rerun.`,
    exitCode: EXIT_CODES.timeout,
  };
}

/**
 * provider-limits#0 — act on a boot tool-limit verdict: no model can take the
 * run's tools → a `ConfigError` before any model call; some model cannot →
 * one `[tools]` line per model on stderr, beside the `[failover]` and
 * `[model_pool]` boot lines. A daemon runs one loop per message, so each
 * line is written once per process (`unreportedToolLimitLines`).
 */
function reportToolLimits(verdict: ToolLimitVerdict): void {
  if (verdict.fatal !== undefined) throw new ConfigError(verdict.fatal);
  for (const line of unreportedToolLimitLines(verdict.warnings)) {
    process.stderr.write(`[tools] ${line}\n`);
  }
}

/** One `[workspace]` line on stderr when the working directory holds the home directory, once per process. */
function reportWorkspaceHoldsHome(): void {
  const cwd = process.cwd();
  if (homeHeldBy(cwd, process.env) === undefined) return;
  const line = `this harness runs in ${cwd}, which holds your home directory. A harness's tools work inside its directory, so give it a directory of its own.`;
  for (const fresh of unreportedToolLimitLines([line]))
    process.stderr.write(`[workspace] ${fresh}\n`);
}

/**
 * Item 3 (G32) — merge plugin-contributed tools into the run's advertised tool
 * set. First-party `base` tools WIN any name collision, so an activated plugin
 * can augment the catalog but never silently shadow a built-in; nor can it
 * take a name in `reserved` — the tools the loop adds itself (`ListTools`,
 * and `Consult` / `Escalate`), which would otherwise give way to it. Returns
 * the `base` array unchanged (same reference) when there are no plugin tools,
 * so a run without the `plugins` option is byte-identical to a pre-G32
 * runtime.
 */
function mergeEffectiveTools(
  base: ReadonlyArray<RegisteredTool>,
  pluginTools: ReadonlyArray<RegisteredTool> | undefined,
  reserved: ReadonlySet<string> = new Set(),
): ReadonlyArray<RegisteredTool> {
  if (pluginTools === undefined || pluginTools.length === 0) return base;
  const byName = new Set(base.map((t) => t.name));
  const merged: RegisteredTool[] = [...base];
  for (const tool of pluginTools) {
    if (byName.has(tool.name) || reserved.has(tool.name)) continue; // first-party wins
    byName.add(tool.name);
    merged.push(tool);
  }
  return merged;
}

/**
 * Does `limits` set a limit for `toolName` itself? Own keys only: a tool may
 * be named after an Object.prototype member (`toString`, `constructor`),
 * which a plain `rate_limits` object inherits but never sets.
 */
function ownLimit(limits: Readonly<Record<string, unknown>>, toolName: string): boolean {
  return Object.hasOwn(limits, toolName) && limits[toolName] !== undefined;
}

/** A transcript `tool_result` block's text: a string as is, the text blocks of an array joined. */
function gateResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b["type"] === "text" && typeof b["text"] === "string") texts.push(b["text"]);
  }
  return texts.join("\n");
}

/**
 * §5.4 — a claimless final message that hands the reader an earlier answer
 * again: "See above.", "As I said before.", "Same as my previous answer.".
 * Where that earlier answer was rejected, its ✗ stands with it.
 */
const POINTS_BACK =
  /\b(?:see|as|per)\s+(?:above|before|earlier|(?:my|the)\s+(?:previous|last|earlier|above)\s+(?:answer|reply|message|response))\b|\bas\s+(?:i\s+)?(?:said|stated|mentioned|noted)\b|\b(?:same|unchanged)\s+(?:as\s+)?(?:above|before)\b|^\s*(?:↑+|\^+)\s*$/i;

/** The verbs an agent announces a tool call with, as a bare verb ("I can look …", "Step 1: fetch …"). */
const ACTION_VERB =
  "look|check|fetch|pull|search|find|get|read|open|load|query|call|run|grab|retrieve|verify|confirm|review|scan|browse|consult|research|investigate|book|save|write|create|send|update|cancel|schedule|submit|place|add|remove|delete|download|upload|process|prepare|draft|dig|try|start|contact|ping|help|take|see|do";

/**
 * The verbs "I can …" offers a tool call with ("I can look that up."): the
 * fetch-style ones only. "I can see / confirm / verify / find / review /
 * help / do / take …" opens what the agent says it knows ("I can confirm
 * your refund has been processed."), and is read as written.
 */
const FETCH_VERB =
  "look|check|fetch|pull|search|get|grab|retrieve|dig|query|load|open|read|browse|scan|run|try|book|save|draft|prepare|send|schedule|cancel|update|add|remove|create|write|submit|place|start|contact|ping|download|upload";

/** The same verbs as a gerund opener ("Fetching the policy page."). */
const ACTION_GERUND =
  "looking|checking|double-checking|fetching|pulling|searching|finding|getting|reading|opening|loading|querying|calling|running|grabbing|retrieving|verifying|confirming|reviewing|scanning|browsing|consulting|researching|investigating|booking|saving|writing|creating|sending|updating|cancel(?:l)?ing|scheduling|submitting|placing|adding|removing|deleting|downloading|uploading|processing|preparing|drafting|digging|trying|starting|contacting|pinging|working";

/**
 * §5.4 — a sentence that only says what the agent is about to do, whatever
 * its wording: "Let me fetch the refund policy page first.", "I'll save the
 * note to your notes file now.", "Fetching the refund policy page.", "One
 * moment while I look that up.", "Give me a second to check.", "I can look
 * that up.", "Step 1: fetch the policy page." — an acknowledgement before it
 * included ("Okay,", "Sure —", "Great question —", "To answer that,").
 * Printed before a tool call, it is narration, not an answer the reader is
 * handed. A gerund opener announces only while no verb of its own follows:
 * "Processing the refund takes a few days." states something.
 */
const NARRATION = new RegExp(
  [
    "^(?:(?:ok(?:ay)?|now|next|first|then|alright|all right|sure|great|perfect|right|got it|understood|of course|certainly|absolutely|no problem|sounds good|thanks|thank you|good question|great question|happy to help",
    "|to (?:answer|check|confirm|find|look|do|help|get|figure|see|verify)\\b[^,.!?—–]{0,40})",
    "(?:\\s*[,!:—–-]\\s*|\\s+)){0,2}",
    "(?:let me|let's|let us|allow me to|i'll|i will|i'm going to|i am going to|i'm gonna|i'm about to|i am about to",
    "|i need to|i want to|i'd (?:like|need|want) to",
    `|i can (?:${FETCH_VERB})\\b`,
    "|i'm (?:now |first |just )?\\w+ing|i am (?:now |first |just )?\\w+ing",
    "|(?:just )?(?:one|a) (?:moment|sec(?:ond)?|minute)|give me (?:a|one) (?:moment|sec(?:ond)?|minute)",
    "|hold on|hang on|bear with me|stand by",
    `|step \\d+[:.)]\\s+(?:${ACTION_VERB})`,
    `|(?:now |first |just )?(?:${ACTION_GERUND})\\s+(?:the|your|my|our|a|an|that|this|these|those|it|them|for|up|into|through|over|on|in|at|now|with|out|back|again|some|all)\\b(?!.*\\b(?:is|are|was|were|isn't|aren't|wasn't|weren't|has|have|had|hasn't|haven't|takes?|took|costs?|requires?|means?|needs?|will|would|can|could|should|must|may|might|does|doesn't|did|didn't|gets?|got|makes?|made|includes?|lasts?|shows?|says?|said|returns?|returned)\\b))\\b`,
  ].join(""),
  "i",
);

/**
 * A word that makes what follows a narration opener a statement: a finite
 * "be" / "have" / "do", a modal, a negation's contraction, or a verb a
 * statement of fact is made with ("Of course, I'll note that refunds are not
 * allowed.", "Let me record that your plan costs $49 per month."). Narration
 * that only announces a call carries none of these: "Let me fetch the refund
 * policy page first." Third-person and past forms only, never a base verb
 * ("Let me take a look.", "I'll have a look."), and not "may", which is a
 * month as often ("Let me pull up your May invoice."). The list is closed on
 * purpose — a word it misses is caught by the clause rules below or graded
 * as written.
 */
const STATES =
  /\b(?:is|are|was|were|isn't|aren't|wasn't|weren't|am|been|has|had|hasn't|haven't|hadn't|does|did|doesn't|don't|didn't|won't|can't|cannot|couldn't|shouldn't|wouldn't|will|would|can|could|should|must|might|shall|(?:it|that|there|here|this|what|who|he|she)'s|\w+'(?:re|ve)|takes|took|costs|requires|means|needs|gets|got|makes|made|includes|lasts|shows|says|said|told|returns|returned|covers|renews|went|came|became|began|owes|equals|totals|remains|seems|appears|looks like|expires|expired|applies|allows|contains|qualifies)\b/i;

/** "that" opening a clause with its own subject ("I'll note that the window …"), not "look that up". */
const THAT_CLAUSE =
  /\bthat\s+(?:the|your|my|our|their|his|her|its|it|they|we|you|he|she|there|everything|nothing|all|each|every|no|refunds?|orders?)\b/i;

/** An embedded question: what follows it asks, and asserts nothing ("Let me check whether the refund has gone through."). */
const ASKS = /\b(?:if|whether|what|which|where|when|how|who|whom)\b/i;

/** Where a clause of its own may begin: a comma, colon or semicolon before a space, or a dash. */
const CLAUSE_BREAK = /[,;:](?=\s)|\s[-–—]\s|[—–]/;

/** A clause after a break that adds nothing a reader could check ("…, please.", "— one moment."). */
const AFTERTHOUGHT =
  /^(?:please|thanks|thank you|for you|now|first|then|again|real quick|quickly|right away|right now|in a (?:moment|sec(?:ond)?|minute)|if (?:that's|that is) (?:ok(?:ay)?|alright|all right|fine)|if you don't mind|if that works|one (?:moment|sec(?:ond)?|minute)|just a (?:moment|sec(?:ond)?|minute)|bear with me|hang on|hold on)$/i;

/** A clause after a break that goes on announcing a call ("…, then save a note."). */
const ANNOUNCES_MORE = new RegExp(
  `^(?:and |then |and then |or |so |before |after that )?(?:i'll |i will |i can |let me )?(?:${ACTION_VERB})\\b`,
  "i",
);

/** Does `words` assert something, outside an embedded question it may end in? */
function asserts(words: string): boolean {
  const asked = ASKS.exec(words);
  const said = asked === null ? words : words.slice(0, asked.index);
  return STATES.test(said) || THAT_CLAUSE.test(said);
}

/**
 * Does a narration sentence state something beyond its announcement? What
 * follows the opener {@link NARRATION} matched is read clause by clause:
 * the announcement's own clause states something when it asserts
 * ({@link asserts}); every clause after a break ({@link CLAUSE_BREAK}) does
 * unless it is an afterthought, goes on announcing, or is narration itself.
 * "Hold on, refunds are not allowed on sale items.", "Looking at your
 * account, your refund went through yesterday." and "Pulling up your order
 * — it shipped Tuesday via UPS." state something; "Let me check the policy
 * page, then save a note." does not.
 */
function statesSomething(plain: string, openerEnd: number): boolean {
  const clauses = plain.slice(openerEnd).split(CLAUSE_BREAK);
  if (asserts(clauses[0] ?? "")) return true;
  for (const raw of clauses.slice(1)) {
    const clause = raw
      .trim()
      .replace(/[.!?…]+$/, "")
      .trim();
    if (clause === "" || AFTERTHOUGHT.test(clause)) continue;
    if (asserts(clause)) return true;
    if (ANNOUNCES_MORE.test(clause)) continue;
    const opener = NARRATION.exec(clause);
    if (opener === null || statesSomething(clause, opener[0].length)) return true;
  }
  return false;
}

/** A figure as written: a run of digits with its inner separators ("4512", "10:30", "1,284.50", "2025-01-31"). */
const FIGURE = /\d+(?:[.,:/-]\d+)*/g;

/**
 * A figure that names a thing rather than measures one: a label before it
 * ("section 4", "order #4512", "ticket 88", "v2") or a year ("the 2025
 * terms"). Narration that names one is still narration.
 */
const NAMING_LABEL =
  /(?:#|\b(?:section|order|ticket|case|invoice|item|step|page|chapter|part|line|row|issue|pr|no\.|number|id|version|v|room|seat|flight|gate|account|ref|reference|clause|article|rule|question|q)\s*)$/i;

/** Is the figure at `index` in `sentence` a name ({@link NAMING_LABEL}, a year)? */
function namesAThing(sentence: string, figure: string, index: number): boolean {
  return (
    /^(?:19|20)\d\d$/.test(figure) ||
    NAMING_LABEL.test(sentence.slice(Math.max(0, index - 16), index))
  );
}

/**
 * The figures `text` holds, each as written and each run of up to four of
 * its parts ("10:30:00" holds "10:30" and "30"): a narration's figure is
 * echoed when it is one of them. Built once, in one pass, so a long input or
 * tool call costs a set lookup per figure, not a scan.
 */
function figuresIn(text: string, into: Set<string> = new Set<string>()): Set<string> {
  const out = into;
  for (const [figure] of text.matchAll(FIGURE)) {
    out.add(figure);
    // Digit runs at the even indexes, the separators between them at the odd.
    const parts = figure.split(/([.,:/-])/);
    for (let from = 0; from < parts.length; from += 2) {
      let window = parts[from] ?? "";
      out.add(window);
      for (let to = from + 2; to < parts.length && to < from + 8; to += 2) {
        window += `${parts[to - 1] ?? ""}${parts[to] ?? ""}`;
        out.add(window);
      }
    }
  }
  return out;
}

/**
 * The figures a tool call's input carries as values of their own: a number,
 * a string that is one figure ("10:30", "4512"), or a string with no space
 * in it (an id, a time, a URL or a path: "https://…/orders/4512"). A figure
 * inside free text the call is handed (a note's `text`, a message's
 * `body`) is the agent's own writing, not the call's argument: "I'll save a
 * note that the window is 30 days." with `{text: "Refund window: 30 days"}`
 * is graded. Walked to a bounded depth and breadth.
 */
function callFigures(input: unknown, into: Set<string>, depth = 0): void {
  if (depth > 8) return;
  if (typeof input === "number" && Number.isFinite(input)) {
    figuresIn(String(input), into);
    return;
  }
  if (typeof input === "string") {
    if (input.length <= 2048 && !/\s/.test(input.trim())) figuresIn(input, into);
    return;
  }
  if (typeof input !== "object" || input === null) return;
  const values = Array.isArray(input) ? input : Object.values(input as Record<string, unknown>);
  for (const value of values.slice(0, 256)) callFigures(value, into, depth + 1);
}

/**
 * `text` with its narration sentences ({@link NARRATION}) taken out and the
 * rest exactly as written — its lines too, so a definition line stays one.
 * A sentence ends at a terminator that whitespace or the end follows, so a
 * URL's dots or a decimal point do not cut it in two. A narration sentence
 * with a marker in it stays, as does one with a figure the agent brings
 * itself ("Let me note: the window is 30 days.", "I'll double-check the
 * 30-day window."): that is a claim the reader was handed. A figure that
 * names a thing ({@link namesAThing}: "section 4", "the 2025 terms"), or
 * that `echo` holds ({@link figuresIn} the turn's own input, and the input
 * of the tool calls the narration announces) is the reader's or the call's,
 * not the agent's: "Let me book the 10:30 slot.", "Let me fetch
 * https://…/policy/2024." stay narration. None of that exempts a sentence
 * that states something past its announcement ({@link statesSomething}):
 * "Let me confirm — yes, the refund window is 30 days." is graded however
 * often the reader asked about 30 days.
 *
 * A sentence starts on a character that is no terminator, so a line of
 * terminators is never re-read from inside (each start position used to
 * walk the whole run again: quadratic on a long one); a run that opens a
 * line is kept as written.
 */
function withoutNarration(text: string, echo: ReadonlyArray<ReadonlySet<string>>): string {
  return text
    .replace(/[^\n.!?…]+(?:[.!?…]+(?=[^\s.!?…])[^\n.!?…]*)*(?:[.!?…]+|$)/gm, (sentence) => {
      const plain = sentence
        .trim()
        .replace(/^[*_>#\s-]+/, "")
        .replace(/’/g, "'");
      if (plain === "" || plain.includes("[")) return sentence;
      const opener = NARRATION.exec(plain);
      if (opener === null || statesSomething(plain, opener[0].length)) return sentence;
      for (const found of plain.matchAll(FIGURE)) {
        const figure = found[0];
        if (!namesAThing(plain, figure, found.index) && !echo.some((held) => held.has(figure))) {
          return sentence;
        }
      }
      return "";
    })
    .replace(/[ \t]+$/gm, "")
    .trim();
}

/** Where the records of who used profile notes are, for the guard (`./people-guard`). */
const peoplePlaces = (opts: RunChatLoopOptions): PeopleGuardPlaces => ({
  harnessDir: resolvePath(ledgerRoot(opts, opts.settingsDir)),
  sessionRoot: resolvePath(resolveSessionRootDir(opts.sessionRootDir) ?? DEFAULT_ROOT_DIR),
});

export async function runChatLoop(opts: RunChatLoopOptions): Promise<string> {
  // A `channel` or `managed` run answers people other than its operator, so it
  // and the loops it starts (a sub-agent, a consult) share one scope, and each
  // keeps the credential files from its tools (`./state-roots`).
  if (
    (opts.sessionTarget === "channel" || opts.sessionTarget === "managed") &&
    credentialFloorScope.getStore() !== true
  ) {
    return credentialFloorScope.run(true, () => runChatLoop(opts));
  }
  // The spec's directory and file hold for this run and the loops it starts (a sub-agent,
  // a workflow step, a crew role), which compute their own floor.
  if (opts.specDir !== undefined && runSpecDirScope.getStore() !== opts.specDir) {
    const specDir = opts.specDir;
    return runSpecDirScope.run(specDir, () => runChatLoop(opts));
  }
  if (opts.specFile !== undefined && runSpecFileScope.getStore() !== opts.specFile) {
    const specFile = opts.specFile;
    return runSpecFileScope.run(specFile, () => runChatLoop(opts));
  }
  // A conversation that may use profile notes, or that used them before it is resumed
  // here, runs inside its grants' locality fence (inside any fence already around it,
  // never wider) and under their rule for its tools and sub-agents, so this loop and
  // every loop it starts is held to both (`./people-guard`).
  if (!hasRunRows(opts) && mayNeedPeopleGuard(opts)) {
    const guard = await peopleGuardOf(opts, peoplePlaces(opts));
    if (guard !== undefined) return underPeopleGuard(opts, guard, () => runChatLoop(opts));
  }
  // Each invocation records how it ended for its run's rows (`./run-ledger`), once
  // the operator record admits it (`./admission`).
  if (!hasRunRows(opts)) {
    const admitted = admitLoop(opts, () => resolveSessionRootDir(opts.sessionRootDir));
    if (!admitted.admit) return admitted.reply;
    return noteLoopReply(opts, await withRunRows(opts, () => runChatLoop(opts)));
  }
  // A one-shot job's seed is checked at "api" under CREWHAUS_INPUT_ORIGIN (`./input-origin`).
  const seed = await seedVerdict(opts);
  // One pricing table for every tracker of this run: declared prices over the installed table.
  const effectivePricing = mergeDeclaredPricing(
    opts.pricing ?? DEFAULT_PRICING,
    opts.declaredPricing,
  );
  // Item 3 (G32) — resolve the advertised tool set ONCE, up front, folding in
  // any plugin-contributed tools so the tool-capable-model feature gate and the
  // per-turn advertisement below read the same list.
  // 0.6.0 — then the hybrid-strategy tools (`Consult` / `Escalate`) the
  // composition root registered, same first-party-wins posture.
  const mergedTools = mergeEffectiveTools(
    mergeEffectiveTools(opts.tools ?? [], opts.plugins?.tools, new Set(LOOP_TOOL_NAMES)),
    opts.hybridTools,
  );
  // #405 — the runtime's own toolset-introspection tool rides every
  // TOOL-CARRYING loop. Late-bound: it is part of the list it reports, so it
  // reads the advertised summaries assigned after that list is built below.
  // A ZERO-tool loop stays zero-tool (the tool-capable-model gate reads this
  // list, and a chat-only spec must not become tool-requiring), and a caller
  // that brings its own tool under the same name wins — the same
  // first-party-wins posture the plugin merge takes.
  let listToolsSummaries: ReadonlyArray<AdvertisedToolSummary> = [];
  const effectiveTools =
    mergedTools.length === 0 || mergedTools.some((t) => t.name === LIST_TOOLS_NAME)
      ? mergedTools
      : [...mergedTools, buildListToolsTool(() => listToolsSummaries)];
  // Pillar 3 — make the model-backed Layer-3 classifier reachable at EVERY
  // trust boundary (MCP / sub-agent / channel / federation / skill /
  // compaction / chain / orchestrator). Boundary call sites don't thread an
  // `llmClassifier` through, so we register the runtime's classifier as the
  // process-wide default — gated on the same `llmClassifierEnabled` env switch
  // as the post-tool path. Set-or-clear on each entry keeps boundary behaviour
  // consistent with that gate; idempotent re-registration is a no-op.
  setDefaultBoundaryLlmClassifier(
    opts.promptInjectionLlmClassifier !== undefined && llmClassifierEnabled(process.env)
      ? opts.promptInjectionLlmClassifier
      : undefined,
  );
  // Section 17 — resolve the primary adapter via the model-router.
  // The router lazy-loads the matching provider package; an
  // Anthropic-only spec never pulls AWS / OpenAI / Gemini SDKs.
  // Section 17 — resolve the primary adapter via the model-router and
  // capture the *stripped* modelId (the form the provider expects, e.g.
  // `openai/gpt-4o-mini` → `gpt-4o-mini`). When the caller injects an
  // `_adapter`, still strip any provider prefix grammar (best-effort) so
  // trace events carry the same wire model id either way — but fall back
  // to `opts.model` verbatim for the synthetic ids tests typically pass
  // (`"test-model"`), which the stub adapter ignores.
  const primaryResolution = opts._adapter
    ? {
        adapter: opts._adapter,
        modelId: bestEffortWireModelId(opts.model),
        providerId: opts._adapter.providerId,
      }
    : await resolveModel(opts.model);
  // Section 27 / item 22 — resilience wrapping around the primary adapter.
  //   - `modelFallbacks` non-empty → a model-router failover chain: every
  //     candidate (primary first) breaker-wrapped with the `circuitBreaker`
  //     tuning; calls route to the first candidate whose breaker admits
  //     traffic; `model_failover` trace events surface routing changes.
  //   - `circuitBreaker` alone → the single-adapter breaker wrap.
  // The chain publishes through a LATE-BOUND bus getter: the run's real bus
  // is minted below (createRunContext), so `observabilityBus` is re-pointed
  // at it once it exists — a `crewhaus run` without a caller-supplied
  // runContext still surfaces model_failover + circuit_state_changed.
  const baseAdapter: ProviderAdapter = primaryResolution.adapter;
  let breakerWrap: WrappedAdapter | undefined;
  let failoverChain: FailoverChain | undefined;
  let observabilityBus: TraceEventBus | undefined = opts.runContext?.eventBus;
  const modelFallbacks = opts.modelFallbacks ?? [];
  let adapter: ProviderAdapter;
  if (modelFallbacks.length > 0) {
    // Seed the chain with the already-resolved primary (honours `_adapter`
    // injection and avoids a second resolveModel round-trip) plus any
    // test-injected fallback adapters.
    const injectedAdapters = new Map<string, ProviderAdapter>();
    injectedAdapters.set(opts.model, baseAdapter);
    for (const [modelString, injected] of opts._failoverAdapters ?? []) {
      injectedAdapters.set(modelString, injected);
    }
    failoverChain = await createFailoverChain({
      model: opts.model,
      fallbacks: modelFallbacks,
      ...(opts.circuitBreaker !== undefined ? { breaker: opts.circuitBreaker } : {}),
      getBus: () => observabilityBus,
      adapters: injectedAdapters,
    });
    // Doctor-style boot report: fallbacks that failed credential/package
    // resolution are listed once, loudly, on stderr — and stay in the chain
    // (they are re-tried when routing actually reaches them; see item 22).
    for (const warning of failoverChain.warnings()) {
      process.stderr.write(`[failover] ${warning}\n`);
    }
    adapter = failoverChain;
  } else if (opts.circuitBreaker !== undefined) {
    breakerWrap = wrapWithCircuitBreaker(baseAdapter, {
      ...opts.circuitBreaker,
      adapterName: baseAdapter.providerId,
      bus: opts.runContext?.eventBus,
    });
    adapter = breakerWrap;
  } else {
    adapter = baseAdapter;
  }
  void breakerWrap; // exposed via runtime stats once gateway/eval consumers land
  // `let` (item 27): a `budget: { on_exceed: degrade }` breach re-resolves
  // the primary model in place, so these become the degraded model's
  // identity. `degradedSpecModel` overrides `opts.model` as the specModel
  // stamped on model_request/response once a degrade has happened.
  let providerId: ProviderId = primaryResolution.providerId;
  let wireModelId: string = primaryResolution.modelId;
  let degradedSpecModel: string | undefined;
  // Section 17 — feature gate: a spec that declares tools cannot run on an
  // adapter that doesn't speak tool use (e.g. Bedrock Llama/Mistral
  // families). Fail with a clear ConfigError naming the model instead of
  // letting the provider 400 (or silently drop the tools) mid-run.
  if (effectiveTools.length > 0 && adapter.features.tool_use === false) {
    throw new ConfigError(
      `model "${opts.model}" (provider ${providerId}) does not support tool use — remove tools or pick a tool-capable model`,
    );
  }
  // provider-limits#0 — the same fail-early rule for the tool COUNT: OpenAI
  // (and Azure OpenAI, Groq) refuse more than 128 tools on one request,
  // Gemini more than 512, and they refuse every request of the run. The list
  // is final here (builtins, loop tools, MCP, plugin and hybrid tools), so
  // this is the check `--model` overrides and MCP servers cannot slip past.
  // A pool is checked per candidate below, once each candidate's subset is
  // known.
  if (opts.modelPool === undefined) {
    const count = effectiveTools.length;
    const serving: ServingModel[] =
      opts.modelTiers !== undefined
        ? (["fast", "default"] as const).map((tier) => {
            const model = (opts.modelTiers as NonNullable<typeof opts.modelTiers>)[tier];
            return {
              model,
              toolCount: count,
              role: "serves",
              label: `model_tiers.${tier} "${model}"`,
              whenOver: `the run starts, and every turn routed to the ${tier} tier fails`,
            } satisfies ServingModel;
          })
        : [opts.model, ...modelFallbacks].map(
            (model, i) =>
              ({
                model,
                toolCount: count,
                role: "serves",
                label: i === 0 ? `model "${model}"` : `model_fallbacks[${i - 1}] "${model}"`,
                whenOver: "the run starts because another model in the chain can serve",
              }) satisfies ServingModel,
          );
    if (opts.budget?.onExceed.kind === "degrade") {
      serving.push({
        model: opts.budget.onExceed.model,
        toolCount: count,
        role: "degrade",
        label: `budget degrade model "${opts.budget.onExceed.model}"`,
        whenOver: "a budget degrade to it would fail every call",
      });
    }
    reportToolLimits(checkServingToolLimits(serving, process.env));
  }
  let compactionAdapter: ProviderAdapter;
  let compactionWireModelId: string;
  if (opts._compactionAdapter !== undefined) {
    compactionAdapter = opts._compactionAdapter;
    compactionWireModelId = opts.compactionModel ?? wireModelId;
  } else if (opts.compactionModel !== undefined) {
    const c = await resolveModel(opts.compactionModel);
    compactionAdapter = c.adapter;
    compactionWireModelId = c.modelId;
  } else {
    // Item 22 v1 scope note: with no explicit `compactionModel`, compaction
    // reuses the primary adapter — which IS the failover chain when
    // `modelFallbacks` is set, so compaction inherits the chain by
    // construction. An explicit `compactionModel` keeps its own single
    // adapter (no chain), as do judge/grader slots.
    compactionAdapter = adapter;
    compactionWireModelId = wireModelId;
  }

  // Item 26 — two-tier turn-difficulty router. When `modelTiers` is set, BOTH
  // tier adapters resolve HERE at boot (adapters bind once; the per-turn pick
  // just selects between the two already-resolved adapters — the same
  // discipline as compaction's second adapter and the failover chain's
  // multiple candidates). The `_tierAdapters` map is a test seam mirroring
  // `_failoverAdapters`.
  let tierRouter: TierRouter | undefined;
  if (opts.modelTiers !== undefined) {
    const resolveTier = async (modelString: string): Promise<ResolvedTier> => {
      const injected = opts._tierAdapters?.get(modelString);
      if (injected !== undefined) {
        return { adapter: injected, modelId: bestEffortWireModelId(modelString), modelString };
      }
      const r = await resolveModel(modelString);
      return { adapter: r.adapter, modelId: r.modelId, modelString };
    };
    const fast = await resolveTier(opts.modelTiers.fast);
    const dflt = await resolveTier(opts.modelTiers.default);
    tierRouter = createTierRouter({
      fast,
      default: dflt,
      ...(opts.modelTiers.routing !== undefined ? { config: opts.modelTiers.routing } : {}),
    });
  }
  // Item 26 — tool_use blocks the PREVIOUS turn produced (a tier-routing
  // signal). Persists across `runOneTurn` calls; 0 on the first turn.
  let priorTurnToolUseCount = 0;
  // 0.6.0 §7.2.2 — the names behind that count (the `toolNamesLastTurn`
  // routing signal a rule can read).
  let priorTurnToolNames: readonly string[] = [];

  // Item 4 / G28 — the provider's ACTUAL input_tokens (input + cache read +
  // cache create) from the MOST RECENT `model_response`. Updated after every
  // main-turn model call; feeds the pre-turn compaction trigger and the
  // tier/pool routing `contextTokens` signal a real count instead of the
  // chars/4 heuristic. `undefined` before the first response — the heuristic
  // is used only pre-first-call.
  let lastModelInputTokens: number | undefined;
  // 0.6.0 §8.1 — the WIRE model id of the most recent main-turn
  // `model_response`, i.e. the arm that produced the text an in-loop
  // evaluation grades; stamped as `eval_graded.model`.
  let lastResponseWireModel: string | undefined;
  /** The context-size signal for routing/compaction: the provider's real
   *  last-call input_tokens once available, else the chars/4 estimate. */
  const contextTokenSignal = (msgs: ReadonlyArray<Anthropic.MessageParam>): number =>
    lastModelInputTokens ?? estimateTokens(msgs);

  // Default model max OUTPUT tokens for one turn. Callers thread the spec's
  // `agent.max_tokens` here when set (the CLI target's codegen + apps/cli);
  // this fallback applies when the spec is silent. Kept comfortably above the
  // old 4096 floor so a single turn that writes a few files no longer truncates
  // mid-`tool_use` by default — every supported Claude model accepts >= 8192
  // output tokens. A truncation is no longer fatal regardless (see the
  // `max_tokens` recovery + `sanitizeOrphanToolUses`), but a higher ceiling
  // avoids the churn. Raise it per spec with `agent.max_tokens`.
  const maxTokens = opts.maxTokens ?? 8192;

  // G01 — resolve the extended-thinking request fields ONCE at boot. The
  // budget form maps verbatim; the effort form sets BOTH `thinking`
  // (converted through the shared preset table for budget-style providers)
  // and `reasoningEffort` (passed through for native-effort providers) —
  // adapters ignore whichever field they don't support, and anthropic's
  // translate gives the explicit `thinking` precedence, so the two agree.
  const thinkingRequest:
    | {
        readonly thinking: { readonly type: "enabled"; readonly budgetTokens: number };
        readonly reasoningEffort?: ReasoningEffort;
      }
    | undefined =
    opts.thinking === undefined
      ? undefined
      : "budgetTokens" in opts.thinking
        ? { thinking: { type: "enabled", budgetTokens: opts.thinking.budgetTokens } }
        : {
            thinking: {
              type: "enabled",
              budgetTokens: EFFORT_THINKING_BUDGET_TOKENS[opts.thinking.effort],
            },
            reasoningEffort: opts.thinking.effort,
          };
  // Anthropic (and the other budget-style providers) require
  // `max_tokens > thinking.budget_tokens` — thinking tokens spend from the
  // same output ceiling. When the configured budget crowds the ceiling out,
  // lift the per-request ceiling to `budget + maxTokens` so the declared
  // output budget survives intact instead of 400-ing every call (e.g.
  // `effort: high` = 24576 over the 8192 default). The spec-declared
  // `maxTokens` stays the bridge/sub-agent value — only main-turn requests
  // (the only ones that carry `thinking`) use the lifted ceiling.
  const effectiveMaxTokens =
    thinkingRequest !== undefined && thinkingRequest.thinking.budgetTokens >= maxTokens
      ? thinkingRequest.thinking.budgetTokens + maxTokens
      : maxTokens;

  // Mutual exclusion: resume takes priority and replaces any seedMessages
  // in REPL mode (the resume payload becomes the seed). Section 12 carves
  // out an exception for singleTurn + resume: the seed is the NEW inbound
  // message, the resumed history is the prefix.
  if (opts.resume !== undefined && opts.seedMessages !== undefined && opts.singleTurn !== true) {
    throw new RuntimeError(
      "runChatLoop: `resume` and `seedMessages` are mutually exclusive in REPL mode — the resume payload becomes the seed",
    );
  }
  // Section 12: singleTurn + resume IS supported — used by the channel-bot
  // session-router for "resume the thread, append the inbound message, run
  // one turn". The seed must contain only the new turn's input (a single
  // user message); the replayed event-log history becomes the prefix and
  // is NOT re-logged.
  if (
    opts.runContext !== undefined &&
    opts.resume !== undefined &&
    opts.runContext.sessionId !== opts.resume.sessionId
  ) {
    throw new RuntimeError(
      "runChatLoop: opts.runContext.sessionId must match opts.resume.sessionId when both are supplied",
    );
  }

  // Persistence boot: session create/resume + event log open. Runs first
  // so the run context's sessionId — possibly carried over from a prior
  // run — is the one the rest of the loop logs against.
  // 0.6.0 §16 Q6 — `persistSession: false` swaps BOTH stores for in-memory
  // twins and skips every disk sweep below: a nested side call leaves no
  // file behind. There is then nothing to resume from, so `resume` is refused.
  const persistSession = opts.persistSession !== false;
  if (!persistSession && opts.resume !== undefined) {
    throw new RuntimeError(
      "runChatLoop: `persistSession: false` cannot be combined with `resume` — an in-memory run has no session file to resume from",
    );
  }
  // 0.6.0 §7.6 — the committee replaces the host's ONE turn; on a REPL loop
  // it would replace every turn the user is waiting on. The spec rejects it
  // on cli / channel / managed; the loop refuses it here as the second gate.
  if (opts.sideCalls?.committee !== undefined && opts.singleTurn !== true) {
    throw new RuntimeError(
      "runChatLoop: `sideCalls.committee` is legal in singleTurn mode only (a workflow step, a graph node, a crew role) — a REPL or per-message turn is one the user is waiting on",
    );
  }
  reportWorkspaceHoldsHome();
  const sessionRootDir = resolveSessionRootDir(opts.sessionRootDir);
  // 0.8.0 (design §1 principle 1, §5.2) — the session logs, the spilled
  // tool results and the proof bundles this run's gates read as evidence: no
  // tool call the agent makes may write there, whatever a rule says
  // (permission-engine's runtime-state floor, `./state-roots`).
  const protectedRoots = runtimeStateRoots(
    sessionRootDir,
    currentTenantContext()?.tenant,
    undefined,
    undefined,
    undefined,
    {
      hookCommands: opts.hooks?.map((hook) => hook.command) ?? [],
      ...(opts.specDir !== undefined ? { specDir: opts.specDir } : {}),
      ...(opts.specFile !== undefined ? { specFile: opts.specFile } : {}),
    },
  );
  // The continuity store's own files: only its tools write them. Files, not
  // roots, so a tool that checks its own targets (StateImport) keeps working
  // on the whole of `.crewhaus/state`.
  const protectedFiles = storeFileRoots(opts.continuity?.storeFiles ?? []);
  const credentialRoots =
    credentialFloorScope.getStore() === true ? credentialFileRoots() : undefined;
  // What the file tools of a conversation that used profile notes write nothing in, whatever its
  // mode: a copy of the harness keeps it. Asked at each call, since the first use comes in the
  // middle of a loop.
  const stateDirectories = stateDirectoriesOf(peoplePlaces(opts).harnessDir);
  const usedNotes = (): boolean => currentPeopleRule()?.touched() === true;
  /** What each evaluation of a call is held to, as it is made. */
  const floorOptions = (): EvaluateOptions => ({
    sandboxAvailable: opts.sandboxAvailable === true,
    protectedRoots,
    ...(protectedFiles.length > 0 ? { protectedFiles } : {}),
    ...(credentialRoots !== undefined ? { credentialRoots } : {}),
    ...(usedNotes() ? { notesKeptOut: stateDirectories.spellings } : {}),
    ...textReadingOptions(),
  });
  const recordRoots = runtimeRecordRoots(sessionRootDir, currentTenantContext()?.tenant);
  /**
   * The floor's reading of a call: where it WRITES. Two kinds of field are
   * left out, field by field:
   *
   *  - one declared `relocates` that names a store the tool works in through
   *    its own format inside the run's record (EmitTraceEvent's namespaced
   *    `custom.*` lines) or in the gate record that is its own store
   *    (DatasetPut's versions, EvalBaselinePin's pins), or one it reads whole
   *    (IncidentBundle's sessions). A store anywhere else is read as any path
   *    is (`relocatingFieldLeftOut`, `./state-roots`);
   *  - one declared `source` holds where the tool takes a value FROM (the
   *    files IndexBuild indexes, the file DatasetPut reads, the reference
   *    EnvFileUpsert copies a secret out of): reading a spilled output or a
   *    session log forges nothing, and the runtime itself points the model
   *    at a spill (`[truncated, full output at …]`), so a copy, an index or
   *    an import of one is no write into the record (§1 principle 3: the
   *    floor must not refuse what a harness without the block could do).
   *
   *  - one declared `reads` (or `readsWhen`, when the call names the field
   *    it names) the tool only reads, writing where another field says:
   *    CopyPath's and ArchiveCreate's `source`, ArchiveExtract's `archive`,
   *    an importer's `file`. A backup of `.crewhaus` copies the record; it
   *    writes none of it. MovePath's `source` is not one: a move takes it
   *    away.
   *
   *  - one opening declared `selfChecked` (RouteControl's freeze marker): the
   *    tool holds that file against the floor's roots itself, on every call
   *    that writes it, so a call that only reads it or writes the store's
   *    other files is not refused for it. A deny or ask still reads it.
   *
   * Every other operative value counts — a secret reference's file included
   * (SecretRotate's `ref` names the file it writes). `undefined` ⇒ the
   * call's operative values as they are (a tool with neither kind of field).
   *
   * A tool that declares `[]` says no argument decides where it acts: what it
   * carries is text (a memory, a plan step, a clipboard's contents), so the
   * floor reads none of it as a path. One that declares nothing (an MCP or
   * plugin tool) says nothing, and the floor reads every string it carries.
   */
  const floorValuesOf = (
    tool: RegisteredTool,
    parsedInput: unknown,
  ): ReturnType<typeof operativeValuesFor> => {
    const args = tool.operativeArgs;
    if (args !== undefined && args.length === 0) return [];
    const named = (name: string): boolean => {
      if (typeof parsedInput !== "object" || parsedInput === null) return false;
      const value = (parsedInput as Record<string, unknown>)[name];
      return value !== undefined && value !== null && value !== "";
    };
    const skipped = (arg: NonNullable<typeof args>[number]): boolean =>
      (arg.relocates === true &&
        relocatingFieldLeftOut(arg, parsedInput, recordRoots, protectedRoots)) ||
      arg.source === true ||
      arg.reads === true ||
      (arg.readsWhen !== undefined && named(arg.readsWhen));
    if (args === undefined || !args.some((arg) => skipped(arg) || hasSelfCheckedOpening(arg))) {
      return undefined;
    }
    const written = args.filter((arg) => !skipped(arg)).map(withoutSelfCheckedOpenings);
    if (written.length === 0) return [];
    return (
      operativeValuesFor({ ...tool, operativeArgs: written }, parsedInput, {
        canonicalizePath: placeRecordingCanonicalizer().canonicalizePath,
      }) ?? []
    );
  };
  /**
   * The values of the fields a call writes, for a park's reading of whether it changes the
   * harness's own setup (`touchesHarnessSetup`): every operative field but a store the tool
   * keeps through its own layout (`relocates`) and one it only reads from (`source`,
   * `reads`, `readsWhen` when the call names that field). `undefined` ⇒ every value counts
   * (a tool with no such field, or one that declares none).
   */
  const writtenValuesOf = (
    tool: RegisteredTool,
    parsedInput: unknown,
  ): ReturnType<typeof operativeValuesFor> => {
    if (tool.operativeArgs?.length === 0) return [];
    const written = writtenArgsOf(tool.operativeArgs, parsedInput);
    if (written === undefined) return undefined;
    if (written.length === 0) return [];
    return (
      operativeValuesFor({ ...tool, operativeArgs: written }, parsedInput, {
        canonicalizePath: placeRecordingCanonicalizer().canonicalizePath,
      }) ?? []
    );
  };
  /** `subject` with the values of the fields it writes, when they are read apart. */
  const withWrittenValues = <S extends { readonly input: unknown }>(
    tool: RegisteredTool,
    subject: S,
  ): S & { readonly writtenValues?: ReturnType<typeof operativeValuesFor> } => {
    const writtenValues = writtenValuesOf(tool, subject.input);
    return writtenValues === undefined ? subject : { ...subject, writtenValues };
  };
  /**
   * `floorValues` as a gate hands them to the engine: `floorValuesOf` for a call
   * that writes, and for a tool that declares `[]` whatever it does, since the
   * engine reads that empty list as "this call carries text" when it looks for a
   * credential file.
   */
  const gateFloorValues = (
    tool: RegisteredTool,
    parsedInput: unknown,
  ): ReturnType<typeof operativeValuesFor> =>
    tool.readOnly && tool.operativeArgs?.length !== 0
      ? undefined
      : floorValuesOf(tool, parsedInput);
  const sessionStore: SessionStore = persistSession
    ? createSessionStore({ rootDir: sessionRootDir })
    : createMemorySessionStore();
  // Housekeeping side-effect: evicts any session whose mtime is older than
  // the TTL (default 30 days). The returned list is intentionally discarded.
  if (persistSession) await sessionStore.list();
  // Loop contract 0.4 (G11) — the same sweep for the approvals log sitting
  // beside those sessions. It has no other unattended pruner: only `list()`
  // compacts it, and `list()`'s only production callers are the human-invoked
  // `crewhaus approvals` verbs — so on a daemon or a cron'd run the file grew
  // forever, carrying the raw tool input of every park.
  //
  // Deliberately NOT routed through `opts.approvals.store`: that option is
  // narrowed to `persist | get | resolve` so callers can inject minimal twins,
  // and widening the Pick would break them. Unconditional (not gated on
  // `opts.approvals`) so a harness that has since switched to `ask_mode: deny`
  // still gets its old parks pruned; it costs one ENOENT when the file does
  // not exist. Best-effort, exactly like the session sweep above.
  if (persistSession) {
    await evictExpiredApprovals({
      ...(sessionRootDir !== undefined ? { rootDir: sessionRootDir } : {}),
    }).catch(() => undefined);
  }

  // Adaptive model routing (spec `agent.model_pool`). Resolve every candidate
  // adapter ONCE at boot (mirroring the tier router), open the durable reward
  // scoreboard beside the sessions dir, and build the PolicyRouter. The
  // scoreboard is opened whenever a pool is present — not just for `learned` —
  // so `route status` has data and a later switch to `learned` inherits the
  // accumulated history. `recordPoolOutcome`/`poolCostUsd` fold each turn's
  // observed result back in; they no-op when no pool is active.
  let poolRouter: PolicyRouter | undefined;
  let scoreboard: Scoreboard | undefined;
  let rewardConfig: RewardConfig | undefined;
  let poolPolicyVersion: string | undefined;
  // 0.6.0 §4.4 — each resolved candidate's declared profile (the pool blob
  // entry it was built from), keyed by the router's own candidate object so
  // the plan table below and the per-turn selection agree on identity.
  type PoolCandidateConfig = NonNullable<RunChatLoopOptions["modelPool"]>["candidates"][number];
  const poolCandidateConfigs = new Map<PoolCandidate, PoolCandidateConfig>();
  // §7.9 — the scoped routeKey prefix: declared on the pool, else the
  // caller's toolset scope (the crew orchestrator / workflow / graph stamp the
  // former; a cli agent has neither and stays unscoped).
  const poolScope = opts.modelPool?.scope ?? opts.toolsetScope;
  if (opts.modelPool !== undefined) {
    const pool = opts.modelPool;
    const candidates: PoolCandidate[] = [];
    for (const c of pool.candidates) {
      // 0.6.0 §7.1 — a withdrawn candidate never becomes an arm.
      if (c.enabled === false) continue;
      const injected = opts._poolAdapters?.get(c.model);
      // §7.9 — the ARM IDENTITY (what the scoreboard keys on and the preRoute
      // hint names the candidate by): the profile name when it is a profile,
      // else the model string.
      const armId = c.profile ?? c.model;
      const base: { readonly adapter: ProviderAdapter; readonly modelId: string } =
        injected !== undefined
          ? { adapter: injected, modelId: bestEffortWireModelId(c.model) }
          : await (async () => {
              const r = await resolveModel(c.model);
              return { adapter: r.adapter, modelId: r.modelId };
            })();
      let resolved: PoolCandidate;
      if (c.fallbacks !== undefined && c.fallbacks.length > 0) {
        // §4.4 — a per-profile failover chain: the candidate's adapter IS the
        // chain (itself a ProviderAdapter, every member breaker-wrapped inside
        // it). Seeded with the already-resolved primary plus any injected
        // pool adapters, mirroring the run-level chain above. The chain
        // rewrites `model` internally, so `lastServed()` names the member
        // that actually served — what both attribution sites read.
        const chainAdapters = new Map<string, ProviderAdapter>();
        chainAdapters.set(c.model, base.adapter);
        for (const [modelString, a] of opts._poolAdapters ?? []) {
          if (!chainAdapters.has(modelString)) chainAdapters.set(modelString, a);
        }
        const chain = await createFailoverChain({
          model: c.model,
          fallbacks: c.fallbacks,
          ...(c.circuitBreaker !== undefined ? { breaker: c.circuitBreaker } : {}),
          getBus: () => observabilityBus,
          adapters: chainAdapters,
        });
        for (const warning of chain.warnings()) {
          process.stderr.write(`[model_pool] ${armId}: ${warning}\n`);
        }
        resolved = {
          adapter: chain,
          modelId: base.modelId,
          modelString: c.model,
          tags: c.tags,
          armId,
          // The chain is "open" only when every member's breaker is (a chain
          // with one closed member can still serve).
          breaker: {
            state: () => {
              const members = chain.candidates();
              return members.length > 0 && members.every((m) => m.breakerState === "open")
                ? "open"
                : "closed";
            },
          },
          lastServed: (): PoolCandidateServed => chain.lastServed(),
        };
      } else {
        // §4.4 — every candidate is breaker-wrapped; `state() !== "open"` is
        // the eligibility filter (preRoute's N1 check and the router both
        // read it). The profile's `circuit_breaker` tunes it; package
        // defaults apply otherwise.
        const wrapped = wrapWithCircuitBreaker(base.adapter, {
          ...(c.circuitBreaker ?? {}),
          adapterName: armId,
          bus: opts.runContext?.eventBus,
        });
        resolved = {
          adapter: wrapped,
          modelId: base.modelId,
          modelString: c.model,
          tags: c.tags,
          armId,
          breaker: wrapped,
        };
      }
      candidates.push(resolved);
      poolCandidateConfigs.set(resolved, c);
    }
    const routingRoot = sessionRootDir !== undefined ? pathDirname(sessionRootDir) : ".crewhaus";
    const rewardBlock = pool.reward;
    // §6.3 item 4 — the per-arm LINEAGE: a PROFILED arm's lines are stamped
    // with a fingerprint of its profile + the pool's quality source + the
    // grader kind; a line stamped under a different lineage is history from a
    // profile that changed under the same arm id and is skipped on load
    // (`reset_on_profile_change`, default true). Unprofiled arms (arm id =
    // model string) are not stamped, so a bare 0.5.x pool writes 0.5.x lines.
    // 0.6.0 §6.2 (PR 13) — the JUDGE MODEL now folds in too. PR 10 could not
    // see it: the judge was closed over by `evaluation.evaluate` and nothing
    // at this seam knew which model graded. `RunEvaluation.judgeModel` states
    // it declaratively (emitted for `llm_judge` graders by the three
    // `renderEvaluation` copies and the interpreter), so re-pointing the
    // judge at a different model starts a NEW lineage rather than averaging
    // two instruments' verdicts into one arm's quality. Absent for
    // deterministic graders and for hand-built IR — a `contains` grader has
    // no judge — and `planFingerprint` drops `undefined` members, so a
    // judge-less pool's lineage is byte-identical to PR 10's.
    const lineage: Record<string, string> = {};
    for (const candidate of candidates) {
      const cfg = poolCandidateConfigs.get(candidate);
      if (cfg?.profile === undefined) continue;
      lineage[cfg.profile] = planFingerprint({
        candidate: cfg,
        qualitySource: rewardBlock?.qualitySource ?? "none",
        grader: opts.evaluation?.graderType,
        judge: opts.evaluation?.judgeModel,
      });
    }
    const liveScoreboard =
      opts._scoreboard ??
      openScoreboard(routingRoot, {
        ...(Object.keys(lineage).length > 0 ? { lineage } : {}),
        ...(rewardBlock?.resetOnProfileChange !== undefined
          ? { resetOnProfileChange: rewardBlock.resetOnProfileChange }
          : {}),
      });
    // §10.1 — `crewhaus route freeze <policyVersion>`: the kill switch. While
    // the marker exists the scoreboard is read-only for this run and every
    // decision reports the FROZEN policyVersion.
    const routeFreeze = readRouteFreeze(routingRoot, (detail) =>
      process.stderr.write(`[model_pool] route freeze marker ignored: ${detail}\n`),
    );
    scoreboard = routeFreeze !== undefined ? freezeScoreboard(liveScoreboard) : liveScoreboard;
    const sb = scoreboard;
    rewardConfig = {
      ...(pool.objective !== undefined ? { objective: pool.objective } : {}),
      ...(pool.learning?.costRefUsd !== undefined ? { costRefUsd: pool.learning.costRefUsd } : {}),
      ...(pool.learning?.latencyRefMs !== undefined
        ? { latencyRefMs: pool.learning.latencyRefMs }
        : {}),
    };
    // §7.11 N2 — eval-seeded priors. Read beside the arms, validated against
    // the ROSTER fingerprint, and composed over the live lookup so a seeded
    // arm skips warm-up. Any problem is a boot warning and cold warm-up —
    // never a silently wrong prior. The accepted file's digest is folded into
    // `policyVersion`, so a new leaderboard is a new policy.
    let liveLookup: ScoreLookup = (rk, m) => sb.score(rk, m);
    let priorsDigest: string | undefined;
    if (rewardBlock?.priors === "eval") {
      const raw = readRoutingPriorsRaw(routingRoot);
      const warnPriors = (detail: string): void => {
        process.stderr.write(
          `[model_pool] reward.priors: eval — priors ignored (${detail}); the learned policy warms up cold.\n`,
        );
      };
      if (raw === undefined) {
        warnPriors(`no ${routingPriorsPath(routingRoot)} — run eval leaderboard --export-priors`);
      } else if (!raw.ok) {
        warnPriors(raw.error);
      } else {
        const loaded = loadPriors(raw.raw, {
          expectFingerprint: priorsFingerprint(pool.candidates),
        });
        if (loaded.ok) {
          priorsDigest = loaded.priors.digest;
          liveLookup = seededScoreLookup(liveLookup, loaded.priors);
        } else {
          warnPriors(`${loaded.reason}: ${loaded.detail}`);
        }
      }
    }
    const computedPolicyVersion = poolFingerprint(pool, priorsDigest);
    if (routeFreeze !== undefined) {
      poolPolicyVersion = routeFreeze.policyVersion;
      process.stderr.write(
        `[model_pool] routing is FROZEN at policyVersion ${routeFreeze.policyVersion}${
          routeFreeze.policyVersion !== computedPolicyVersion
            ? ` (the current pool would be ${computedPolicyVersion})`
            : ""
        } — no new observations are recorded; \`crewhaus route freeze --clear\` lifts it.\n`,
      );
    } else {
      poolPolicyVersion = computedPolicyVersion;
    }
    // 0.6.0 §7.2.3 — under `classifier` the router itself stays the heuristic
    // selector: the classifier's verdict arrives as the preRoute hint's forced
    // arm, and the heuristic is the documented fallback when it does not.
    const routerPolicy: PoolPolicy = pool.policy === "classifier" ? "heuristic" : pool.policy;
    // §7.10 — `reward.floor.arm` is a ROLE SLOT (a candidate tag, a
    // `$profile` the compiler has already lowered to its bare name, or a
    // model string); the router compares the floor arm to arm IDS by strict
    // equality, so resolve the slot against the booted roster HERE. An
    // unresolvable floor is a boot error, never a silently `unavailable`
    // check — the floor is the acceptance guarantee (§1) that a learned
    // policy cannot exploit below a pinned arm.
    let routerFloor: PoolFloorConfig | undefined;
    if (rewardBlock?.floor !== undefined) {
      const declared = rewardBlock.floor.arm;
      if (declared === undefined) {
        routerFloor = rewardBlock.floor;
      } else {
        const wanted = declared.startsWith("$") ? declared.slice(1) : declared;
        const floorCandidate =
          candidates.find((c) => c.modelString === declared) ??
          candidates.find((c) => poolCandidateConfigs.get(c)?.profile === wanted) ??
          candidates.find((c) => c.tags.includes(wanted));
        if (floorCandidate === undefined) {
          const roster = candidates
            .map((c) => poolCandidateConfigs.get(c)?.profile ?? c.modelString)
            .join(", ");
          throw new RuntimeError(
            `model_pool.reward.floor.arm "${declared}" is not a roster arm (declared: ${roster}) — name a candidate's model, its profile or a tag`,
          );
        }
        routerFloor = { ...rewardBlock.floor, arm: poolCandidateArmId(floorCandidate) };
      }
    }
    poolRouter = createPolicyRouter({
      candidates,
      policy: routerPolicy,
      // §7.9 — scoped arms (`<scope>/<band>`, backing off to the band while
      // under-sampled); §7.10 — the floor the learned policy exploits above.
      ...(poolScope !== undefined ? { scope: poolScope } : {}),
      ...(routerFloor !== undefined ? { floor: routerFloor } : {}),
      ...(pool.routing !== undefined ? { routing: pool.routing } : {}),
      ...(pool.learning !== undefined
        ? {
            learning: {
              ...(pool.learning.minSamplesPerArm !== undefined
                ? { minSamplesPerArm: pool.learning.minSamplesPerArm }
                : {}),
              ...(pool.learning.explorationRate !== undefined
                ? { explorationRate: pool.learning.explorationRate }
                : {}),
              ...(pool.learning.bandit !== undefined ? { bandit: pool.learning.bandit } : {}),
            },
          }
        : {}),
      // The learned policy reads the live scoreboard (seeded by the priors
      // when declared); static/heuristic ignore it.
      ...(pool.policy === "learned" ? { score: liveLookup } : {}),
    });
  }
  // 0.6.0 §7.12 — under a pool, `budget.on_exceed: degrade` is an ELIGIBILITY
  // restriction, not an adapter swap (the pool branch overwrote `turnAdapter`
  // on every call, so the swap was dead config). Pre-resolve the degrade
  // model as one more `PoolCandidate` at boot: bound to the roster member
  // when the spec names one, else an extra always-eligible rung (the
  // compiler warned `budget-degrade-outside-pool`). Resolution is
  // best-effort — a rung that cannot resolve is reported once here and the
  // breach then ends the run, exactly as the lazy path did before.
  let budgetDegradeRung: PoolCandidate | undefined;
  let budgetDegradeRungError: string | undefined;
  if (poolRouter !== undefined && opts.budget?.onExceed.kind === "degrade") {
    const target = opts.budget.onExceed.model;
    const member = poolRouter.candidates().find((c) => c.modelString === target);
    if (member !== undefined) {
      budgetDegradeRung = member;
    } else if (opts._budgetDegradeAdapter !== undefined) {
      budgetDegradeRung = {
        adapter: opts._budgetDegradeAdapter,
        modelId: bestEffortWireModelId(target),
        modelString: target,
        tags: [],
      };
    } else {
      try {
        const r = await resolveModel(target);
        budgetDegradeRung = {
          adapter: r.adapter,
          modelId: r.modelId,
          modelString: target,
          tags: [],
        };
      } catch (err) {
        budgetDegradeRungError = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[budget] degrade model "${target}" could not be resolved at boot (${budgetDegradeRungError}) — a budget breach will end the run.\n`,
        );
      }
    }
  }
  // 0.6.0 §6.3 — a judged quality reaches the REWARD only under
  // `reward.quality_source: in_loop`; otherwise it is persisted on the `v:2`
  // line but the reward is computed without it (byte-identical to 0.5.x).
  const qualityIntoReward = opts.modelPool?.reward?.qualitySource === "in_loop";
  // 0.6.0 §7.8 — the LAST successfully served pool call of the current turn
  // (arm, band, latency, cost): what the shadow lane grades against and
  // records beside the shadow arm. Undefined without a pool.
  let lastPoolOutcome:
    | {
        readonly modelString: string;
        /** §7.9 — the arm id the outcome was recorded under. */
        readonly armId: string;
        readonly routeKey: string;
        /** Absent when nothing measured the call (see `RouteObservation`). */
        readonly latencyMs?: number;
        readonly costUsd?: number;
      }
    | undefined;
  /** §7.9 — the routing provenance every arm line carries (`pv` / `sc` / `h`). */
  const routeProvenance = (): Pick<RouteObservation, "policyVersion" | "scope" | "harness"> => ({
    ...(poolPolicyVersion !== undefined ? { policyVersion: poolPolicyVersion } : {}),
    ...(poolScope !== undefined ? { scope: poolScope } : {}),
    ...(opts.sessionName !== undefined ? { harness: opts.sessionName } : {}),
  });
  // Fold one turn's observed outcome into the scoreboard (no-op without a pool).
  // The arm is `turn.armId` (the profile name for a profiled candidate, §7.9),
  // falling back to the model string for the strategy arm and bare candidates.
  const recordPoolOutcome = (
    turn:
      | { readonly modelString: string; readonly routeKey: string; readonly armId?: string }
      | undefined,
    obs: RouteObservation,
  ): void => {
    // Capture into consts so the narrowing survives (they are closed-over lets).
    const sb = scoreboard;
    const rc = rewardConfig;
    if (turn === undefined || sb === undefined || rc === undefined) return;
    const arm = turn.armId ?? turn.modelString;
    if (obs.success) {
      lastPoolOutcome = {
        modelString: turn.modelString,
        armId: arm,
        routeKey: turn.routeKey,
        ...(obs.latencyMs !== undefined ? { latencyMs: obs.latencyMs } : {}),
        ...(obs.costUsd !== undefined ? { costUsd: obs.costUsd } : {}),
      };
    }
    // §6.3 item 1 / §7.13 — under `in_loop` an OMITTED quality is
    // unrepresentable: `computeReward` reads it as a perfect 1.0, so a
    // successful observation the judge never scored (a direct-served strong
    // rung past the judge share, an aborted turn, a stage whose grader threw)
    // is counted `ungraded` instead of recorded. Failed calls still record —
    // the reward short-circuits on `!success` before reading quality.
    if (qualityIntoReward && obs.success && obs.quality === undefined) {
      sb.ungraded(turn.routeKey, arm);
      return;
    }
    const { quality: _quality, ...withoutQuality } = obs;
    sb.record(turn.routeKey, arm, computeReward(qualityIntoReward ? obs : withoutQuality, rc), {
      ...obs,
      ...routeProvenance(),
    });
  };
  /** 0.6.0 §7.3 — resolve a roster arm by spec model string, profile name (`$` optional) or tag. */
  const resolveRosterArm = (value: string): PoolCandidate | undefined => {
    if (poolRouter === undefined) return undefined;
    const roster = poolRouter.candidates();
    const wanted = value.startsWith("$") ? value.slice(1) : value;
    return (
      roster.find((c) => c.modelString === value) ??
      roster.find((c) => poolCandidateConfigs.get(c)?.profile === wanted) ??
      roster.find((c) => c.tags.includes(wanted))
    );
  };
  // 0.6.0 §7.3 — `forcedCandidate`: the workflow / graph retry closure's
  // escalation rung, resolved against the booted roster ONCE. Refused loudly
  // when nothing can honour it — forcing is only meaningful over a roster.
  let forcedRunCandidate: PoolCandidate | undefined;
  if (opts.forcedCandidate !== undefined) {
    if (poolRouter === undefined) {
      throw new RuntimeError(
        `forcedCandidate "${opts.forcedCandidate}" requires a model_pool — this run declares none, so there is no roster arm to force the turn onto`,
      );
    }
    forcedRunCandidate = resolveRosterArm(opts.forcedCandidate);
    if (forcedRunCandidate === undefined) {
      const declared = poolRouter
        .candidates()
        .map((c) => poolCandidateConfigs.get(c)?.profile ?? c.modelString)
        .join(", ");
      throw new RuntimeError(
        `forcedCandidate "${opts.forcedCandidate}" is not a roster arm (declared: ${declared}) — name a candidate's model, its profile or a tag`,
      );
    }
  }
  // Per-turn USD cost from token usage + the static pricing table. Undefined
  // when the served model isn't on the table (the reward then drops the cost
  // term and reweights over quality + latency).
  const poolCostUsd = (
    provider: ProviderId,
    wireModelId: string,
    usage: { input: number; output: number; cacheRead?: number; cacheCreate?: number },
  ): number | undefined => {
    // §7.9 — the INSTALLED feed when the host injected one, else the table.
    const row = resolvePricing(effectivePricing, provider, wireModelId);
    if (row === undefined) return undefined;
    return (
      computeCostMicros(
        row,
        usage.input,
        usage.output,
        usage.cacheRead ?? 0,
        usage.cacheCreate ?? 0,
      ) / 1_000_000
    );
  };

  let sessionId: string;
  let resumedMessages: Anthropic.MessageParam[] | undefined;
  // 0.6.0 (design §8.1) — the session's `models` provenance: every wire model
  // that served a main-turn response, first-seen order. Seeded from the
  // resumed session and folded on every `model_response` below
  // (`recordServedModel`), so `sessions tail` can name the arms a pooled
  // conversation actually used without replaying its event log.
  let sessionModels: string[] | undefined;
  // 0.6.0 §7.2.1 — the resumed session's `/model` pin, read back UNTRUSTED
  // (type + roster check against the pool once it is resolved below).
  let resumedPin: string | undefined;
  // #405 — the toolset recorded by this session's LAST run (undefined when
  // the session predates the record, or on a fresh session).
  let resumedToolNames: readonly string[] | undefined;
  // §2.3 — on resume, the requirements ledger rebuilds DETERMINISTICALLY
  // from the `context_evicted` events already on disk (dedup against
  // re-evictions happens at fold time): a resumed session recovers every
  // externalized user requirement without trusting any summary.
  const resumedLedgerSeed: ContinuityLedgerEntry[] = [];
  // 0.6.0 §7.12 — `budget.scope: "session"`: the spend the session log
  // already persisted (top-level `cost_accrual` lines, per-call only — the
  // persist subscriber skips `summary` aggregates) seeds this run's meter, so
  // the cap bounds the conversation rather than one resumed run. Stays 0
  // under the default `run` scope.
  let resumedCostUsdMicros = 0;
  // 0.8.0 (design §5.3) — the turns the resumed session already ran. The
  // run's own counter (`runContext.turnNumber`) restarts at 0 on every run,
  // and every channel message after a thread's first, every managed
  // `runs.continue` and every `--resume` is a new run; a proof bundle is
  // filed per SESSION turn (`<sessionId>/turn-<n>.json`, the audit artifact),
  // so the gate numbers its turns from here (`provabilityTurn`). Nothing else
  // reads it: the run-local counter keeps its meaning everywhere else.
  let resumedTurns = 0;
  const budgetSessionScoped = opts.budget?.scope === "session";
  if (opts.resume) {
    const existing = await sessionStore.get(opts.resume.sessionId);
    if (existing === null) {
      throw new RuntimeError(
        `cannot --resume "${opts.resume.sessionId}": session not found in ${sessionRootDir ?? ".crewhaus/sessions"}`,
      );
    }
    sessionId = existing.id;
    sessionModels = existing.models;
    resumedPin = existing.pin;
    const replayLog = await openEventLog(sessionId, { rootDir: sessionRootDir });
    resumedMessages = await replayMessageHistory(replayLog);
    resumedTurns = openedTurnCount(resumedMessages);
    // One pass gathers both resume-time reads: the continuity ledger seed
    // (conditional) and the LAST recorded toolset (#405 — unconditional, so
    // the marker below can tell a resumed session its capabilities changed
    // while it was parked).
    const wantLedger = opts.continuity !== undefined && opts.continuity.ledger !== false;
    // Mirror `replayMessageHistory` / the janitor's orphan scan: events nested
    // inside a2a_turn_start / sub_agent_start brackets belong to a PEER's or a
    // sub-agent's transcript — their toolsets are legitimately different and
    // must not be mistaken for this context's previous one.
    let nestDepth = 0;
    for await (const ev of replayLog.read()) {
      if (!isRuntimeLogLine(ev)) continue;
      if (ev.kind === "a2a_turn_start" || ev.kind === "sub_agent_start") {
        nestDepth += 1;
        continue;
      }
      if (ev.kind === "a2a_turn_end" || ev.kind === "sub_agent_end") {
        nestDepth = Math.max(0, nestDepth - 1);
        continue;
      }
      if (ev.kind === "cost_accrual") {
        if (!budgetSessionScoped) continue;
        const p = ev.payload as { costUsdMicros?: unknown; summary?: unknown; role?: unknown };
        // 0.6.0 §10.2 — a child's role-bearing roll-up sits INSIDE its
        // sub_agent bracket but was published on THIS bus and counted by this
        // run's meter, so it seeds the resumed meter too; a peer's per-call
        // lines inside a bracket stay skipped as before.
        const childRollup = p.summary === true && typeof p.role === "string";
        if (nestDepth > 0 && !childRollup) continue;
        if (typeof p.costUsdMicros === "number" && Number.isFinite(p.costUsdMicros)) {
          resumedCostUsdMicros += Math.max(0, p.costUsdMicros);
        }
        continue;
      }
      if (ev.kind === "toolset") {
        if (nestDepth > 0) continue;
        const p = ev.payload as { toolNames?: unknown; scope?: unknown };
        // Records from a DIFFERENT agent context in the same session (crew
        // roles share one log) describe a different toolset by design.
        const recordScope = typeof p.scope === "string" ? p.scope : undefined;
        if (recordScope !== opts.toolsetScope) continue;
        if (Array.isArray(p.toolNames) && p.toolNames.every((n) => typeof n === "string")) {
          resumedToolNames = p.toolNames as string[];
        }
        continue;
      }
      // NOTE: the ledger seed below deliberately keeps its pre-#405 behaviour
      // (no depth filter) — the guard above applies to `toolset` only.
      if (!wantLedger || ev.kind !== "context_evicted") continue;
      const p = ev.payload as {
        role?: unknown;
        text?: unknown;
        turnNumber?: unknown;
        synthetic?: unknown;
        source?: unknown;
      };
      if (p.synthetic === true) continue;
      if (p.role === "user" && typeof p.text === "string") {
        const source = seedSourceFrom(p.source);
        resumedLedgerSeed.push({
          role: "user",
          text: p.text,
          ...(typeof p.turnNumber === "number" ? { turnNumber: p.turnNumber } : {}),
          ...(source !== "user" ? { source } : {}),
        });
      }
    }
    await replayLog.close();
    // Its messages are read: the rule this loop runs under has to cover them all.
    if (!peopleGuardCovers(opts, peoplePlaces(opts))) {
      throw new RuntimeError(
        `cannot --resume "${sessionId}": it used private profile notes somewhere else while it was being resumed here. Resume it again.`,
      );
    }
  } else {
    // If the caller supplied a runContext, honour its sessionId (already
    // sess_<16 hex> by construction) so logs and the persisted file agree.
    // Otherwise, let session-store mint a fresh id.
    const created = await sessionStore.create({
      id: opts.runContext?.sessionId,
      name: opts.sessionName ?? "(unnamed)",
      target: opts.sessionTarget ?? "cli",
      model: opts.model,
    });
    sessionId = created.id;
  }

  // Use the supplied runContext as-is when it agrees with the resolved
  // sessionId; otherwise build a fresh context bound to that sessionId.
  // Tests that pass their own runContext rely on observing turnNumber on
  // it after the loop returns, so we never silently swap it out.
  //
  // Loop contract 0.4 (Batch C, item 4) — when the caller supplies an
  // `agentId` and lets runChatLoop own the context, build the bus with that
  // identity so `envelope()` stamps every trace event with it. runId is minted
  // here (by run-context's one minter, `mintRunId()`) and threaded into BOTH
  // the bus and the context so their ids stay coherent. When `opts.runContext`
  // is supplied the caller owns `agentId` on its bus, so this is skipped.
  const runContext: RunContext = contextForSeed(seed, opts.runContext, () =>
    opts.agentId !== undefined
      ? (() => {
          const runId = mintRunId();
          const eventBus = new TraceEventBus({ runId, sessionId, agentId: opts.agentId });
          return createRunContext({ runId, sessionId, eventBus });
        })()
      : createRunContext({ sessionId }),
  );
  if (resumedMessages !== undefined) tagReplayedToolResults(runContext, resumedMessages);
  // A run that carries on a conversation that used profile notes is on record as one of its
  // runs before anything else of the run is written, and before a model is asked.
  if (opts.resume !== undefined) {
    const { parent } = runFactsOf(runContext, opts, sessionId);
    const run = { run: runContext.runId, ...(parent !== undefined ? { parent } : {}) };
    if (!(await recordCarriedOn(opts, peoplePlaces(opts), run))) {
      throw new RuntimeError(
        `cannot --resume "${sessionId}": it used private profile notes, and that this run carries it on could not be recorded in .crewhaus/run/control/people/touched.jsonl. Check that the harness's .crewhaus folder can be written to, then resume it again.`,
      );
    }
  }

  // G01 — surface the max-tokens lift once, at boot (see `effectiveMaxTokens`).
  if (effectiveMaxTokens !== maxTokens) {
    runContext.logger.info("thinking budget >= max_tokens — lifting the per-request ceiling", {
      thinkingBudgetTokens: thinkingRequest?.thinking.budgetTokens,
      maxTokens,
      effectiveMaxTokens,
    });
  }

  // Adaptive model routing — ε-greedy exploration seed. A spec-fixed
  // `learning.seed` reproduces exploration across runs (tests); otherwise the
  // sessionId seeds it, so each run explores differently yet still replays
  // exactly from its own transcript. Constant per run; the per-turn draw mixes
  // in turnIndex + band (see PolicyRouter.route).
  const poolSeed = opts.modelPool?.learning?.seed ?? sessionId;

  // Section 15 — every observability subscriber (otel, metrics, printer)
  // hangs off this single bus. The default constructor in `createRunContext`
  // mints a no-subscriber bus; here we attach the env-gated set so a fresh
  // run with `OTEL_EXPORTER_OTLP_ENDPOINT` set automatically exports.
  const bus: TraceEventBus = runContext.eventBus;
  // Item 22 — re-point the failover chain's late-bound bus getter at the
  // run's real bus (see the chain construction above): the chain and its
  // per-candidate breakers publish model_failover / circuit_state_changed
  // through this reference from the first stream() call onward.
  observabilityBus = bus;
  const subscribers = await attachDefaultSubscribers(bus, runContext, process.env, {
    ...(opts.alertSink !== undefined ? { alertSink: opts.alertSink } : {}),
    ...(opts.alertMetricsDir !== undefined ? { metricsDir: opts.alertMetricsDir } : {}),
    ...(opts.sloTargets !== undefined ? { sloTargets: opts.sloTargets } : {}),
    ...(opts.sloSink !== undefined ? { sloSink: opts.sloSink } : {}),
    pricing: effectivePricing,
  });

  // Ops item 32 — auto-assemble an incident bundle on the first failure-class
  // trigger (circuit → open, egress-blocked, justification-deny storm). Gated
  // by CREWHAUS_INCIDENTS; writes a raw capture (ring buffer + trigger meta)
  // that `crewhaus incident collect --session <id>` turns into a full bundle.
  const incidentCollector = attachIncidentCollector(bus, runContext, process.env, {
    ...(opts.incidentsDir !== undefined ? { incidentsDir: opts.incidentsDir } : {}),
    ...(opts.incidentSpec !== undefined ? { spec: opts.incidentSpec } : {}),
  });

  // Item 22 — surface each failover on stderr so an operator watching a
  // plain (non-CREWHAUS_TRACE) run still sees provider switches. The durable
  // half landed in 0.6.0 (design §8.1): `attachRoutingPersistence` below
  // mirrors every `model_failover` into the session JSONL as the event-log
  // kind of the same name, so this note is the live surface and the JSONL
  // line is the offline one.
  let failoverNoteUnsubscribe: Unsubscribe | undefined;
  if (failoverChain !== undefined) {
    failoverNoteUnsubscribe = bus.subscribe((event): void => {
      if (event.kind !== "model_failover") return;
      process.stderr.write(`[failover] ${event.from} → ${event.to} (${event.reason})\n`);
    });
  }

  // Item 27 — run-level spend cap. An ALWAYS-ON cost meter (independent of
  // the CREWHAUS_COST_TRACKING env flag) accrues per-response spend priced
  // off the wire model that actually served — `suppressEvents` keeps it off
  // the trace surface so it never double-prints beside an env-attached
  // cost-tracker. The pre-turn check (`enforceBudget`, below) reads
  // `budgetMeter.getRunCost(runId).totalUsdMicros`. `budgetDegraded` gates
  // the ladder to a single rung: once we degrade, we never degrade again —
  // the run stops at the next turn boundary.
  // 0.6.0 — `budget.scope: "session"` needs the per-call spend ON DISK so the
  // next resume can seed from it. When an env-attached cost-tracker already
  // publishes `cost_accrual` (persisted below) the meter stays silent as
  // before; otherwise the meter itself publishes, and the persist subscriber
  // below is armed for it. `run`-scoped budgets are byte-identical to 0.5.x.
  const budgetSessionPersist = budgetSessionScoped && subscribers.costTracker === undefined;
  // 0.6.0 §7.12 — a caller-supplied meter (the workflow bundle's run-spanning
  // tracker) is used as-is and outlives this loop; otherwise the per-loop
  // meter, exactly as before.
  const ownBudgetMeter =
    opts.budgetMeter === undefined && opts.budget !== undefined
      ? createCostTracker(bus, { suppressEvents: !budgetSessionPersist, pricing: effectivePricing })
      : undefined;
  const budgetMeter: CostTracker | undefined = opts.budgetMeter ?? ownBudgetMeter;
  // The reservation of this loop's model call in progress, while it is held: a
  // loop nested inside that call (a tool's sub-agent, a side call) names it as
  // an ancestor, so it never waits on the call running it.
  let inFlightReservation: string | undefined;
  // The run tree's spend meter (`./spend-wiring`): each model call reserves its worst case first.
  const spendMeter = attachSpendMeter({
    runContext,
    given: opts.spendMeter,
    budget: opts.budget,
    sharedWith: opts.budgetMeter,
    seedMicros: resumedCostUsdMicros,
    pricing: effectivePricing,
    trigger: runContext.trigger?.kind,
    inFlight: () => inFlightReservation,
    ...(opts.spendLedgerRoot !== undefined ? { ledgerRoot: opts.spendLedgerRoot } : {}),
  });
  // 0.6.0 §6.2 — `budget.judge_share`: the sub-cap on AUXILIARY-role spend
  // (judge, compaction, guide, classifier, consult, committee, shadow) inside
  // the run cap. The meter already splits priced spend by `role`, so the
  // share is a read over `byRole`. Exhaustion is an accounting signal here —
  // one stderr notice per meter, plus `reason: "judge_share_exhausted"` on
  // every `eval_graded` published while the share stands exhausted — never a
  // stop (the total cap is the stop); the cascade behaviour consuming it
  // lands with the hybrid strategies. The read rides EVERY budget gate (see
  // `enforceBudget`), not only the in-loop grade, so a run without
  // `evaluation:` still surfaces the signal.
  const judgeShareMicros =
    opts.budget !== undefined
      ? Math.round(opts.budget.usdMicros * (opts.budget.judgeShare ?? DEFAULT_JUDGE_SHARE))
      : undefined;
  const auxiliarySpentMicros = (): number =>
    budgetMeter === undefined
      ? 0
      : sumRoleCost(budgetMeter.getRunCost(bus.runId), AUXILIARY_MODEL_ROLES);
  /** True once auxiliary spend has reached the share. Re-read on demand so a
   *  reader (every budget gate and the eval gate today, the cascade later)
   *  sees the live state; the notice prints once per meter. */
  const judgeShareExhausted = (): boolean => {
    if (judgeShareMicros === undefined || budgetMeter === undefined) return false;
    const aux = auxiliarySpentMicros();
    if (aux < judgeShareMicros) return false;
    if (!judgeShareNoticedMeters.has(budgetMeter)) {
      judgeShareNoticedMeters.add(budgetMeter);
      const share = opts.budget?.judgeShare ?? DEFAULT_JUDGE_SHARE;
      process.stderr.write(
        `[budget] auxiliary spend $${(aux / 1_000_000).toFixed(4)} ≥ judge_share $${(
          judgeShareMicros / 1_000_000
        ).toFixed(4)} (${share} of the $${((opts.budget?.usdMicros ?? 0) / 1_000_000).toFixed(
          4,
        )} cap) — judge_share_exhausted; judging continues under the total cap.\n`,
      );
    }
    return true;
  };
  let budgetDegraded = false;
  /**
   * 0.6.0 §4.2 — the SINGLE-MODEL degrade rung's plan, built once when the
   * rung takes over (`enforceBudget`'s non-pool branch) and read by the
   * per-call plan selection from then on, so the degrade profile's pinned
   * request params serve instead of the primary's. Undefined until a degrade
   * fires — and always undefined under a pool, where degrade is an
   * ELIGIBILITY restriction and the rung's own candidate plan already serves.
   */
  let degradedPlan: CandidatePlan | undefined;
  // 0.6.0 — the turn in which the degrade fired. Spend never falls back
  // under the cap, so "a later breach on the degraded rung" cannot be an
  // accrual boundary (the rung's first priced response would trip the very
  // next per-call gate and sever the turn — degrade would collapse to one
  // model call). It is a TURN boundary: every gate of this turn lets the
  // rung serve; the first gate of the next turn stops the run.
  let budgetDegradedAtTurn = 0;
  /**
   * 0.6.0 §7.12 — the READ-ONLY twin of `enforceBudget` for the post-answer
   * shadow: true when the total cap is reached and this is not the turn a
   * `degrade` fired in (the rung serves every remaining call of that turn).
   * The shadow cannot call `enforceBudget` itself — a `degrade` breach is a
   * TURN-BOUNDARY latch, and firing it from the audition lane after the
   * answer would consume the degraded turn (the next pre-turn gate would
   * then stop instead of serving one degraded turn). Auxiliary spend past
   * the cap is skipped, never opened.
   */
  const totalCapReached = (turn: number): boolean => {
    if (opts.budget === undefined || budgetMeter === undefined) return false;
    const spent = resumedCostUsdMicros + budgetMeter.getRunCost(bus.runId).totalUsdMicros;
    if (spent < opts.budget.usdMicros) return false;
    return !(budgetDegraded && turn === budgetDegradedAtTurn);
  };

  /**
   * Item 27 / 0.6.0 §7.12 — the budget gate. Returns "stop" when the run
   * must end; "continue" otherwise. Called from TWO sites: the REPL's
   * pre-turn check (unchanged — an idle run ends cleanly) and, since 0.6.0,
   * the per-model-call gate at the top of `NeedModel`, so a tool loop that
   * keeps calling the model is stopped at the cap on every host. `spent`
   * is this run's metered spend plus, under `scope: "session"`, the spend
   * the session log persisted before this resume. `turn` is the 1-based
   * number of the turn being gated: the per-call gate passes the current
   * `runContext.turnNumber`; the pre-turn gate runs BEFORE the increment,
   * so it passes `turnNumber + 1` (the turn about to open).
   *
   * On a `degrade` breach (once), the rung serves the rest of `turn`:
   *   - single-model / `modelTiers` runs re-resolve the primary to the
   *     cheaper rung IN PLACE (mutating `adapter`, `providerId`,
   *     `wireModelId`; the tier router is bypassed from here on so the swap
   *     actually serves) and emit `model_failover` (reason
   *     `budget_degrade`) — the event is published only on this path, where
   *     the swap really takes effect;
   *   - `modelPool` runs latch `budgetDegraded` and leave the adapter alone:
   *     the pool branch then forces the pre-resolved `budgetDegradeRung`
   *     (`model_route` policy `forced`, reason `budget_degrade`). No
   *     `model_failover` is published — nothing failed over.
   * Every gate of that turn returns "continue" however far past the cap the
   * rung accrues; the first gate of the next turn stops (on the REPL that is
   * the pre-turn gate — a clean exit 0; a singleTurn run has no next turn,
   * so the rung serves the rest of the run).
   * Never throws — a re-resolution failure logs and stops.
   */
  const enforceBudget = async (turn: number): Promise<"continue" | "stop"> => {
    if (opts.budget === undefined || budgetMeter === undefined) return "continue";
    // 0.6.0 §6.2 — the judge_share read rides every gate, so the one-time
    // notice fires on ANY budgeted run once auxiliary spend crosses the
    // share — a compaction-only run, or a workflow whose `kind: judge` gates
    // run between steps on the shared meter — not only when an in-loop
    // `evaluation:` grade happens to read it. Accounting only: the share
    // never stops or degrades; the total cap below does.
    judgeShareExhausted();
    const spent = resumedCostUsdMicros + budgetMeter.getRunCost(bus.runId).totalUsdMicros;
    if (spent < opts.budget.usdMicros) return "continue";
    // Degraded in THIS turn: the rung serves every remaining call of it.
    if (budgetDegraded && turn === budgetDegradedAtTurn) return "continue";
    const spentUsd = (spent / 1_000_000).toFixed(4);
    const capUsd = (opts.budget.usdMicros / 1_000_000).toFixed(4);
    if (opts.budget.onExceed.kind === "stop" || budgetDegraded) {
      const why = budgetDegraded ? "degraded model also reached the cap" : "run budget reached";
      process.stderr.write(
        `[budget] $${spentUsd} spent ≥ $${capUsd} cap — ${why}; ending the run.\n`,
      );
      return "stop";
    }
    // degrade: re-resolve the primary model to the cheaper rung, once.
    const target = opts.budget.onExceed.model;
    if (poolRouter !== undefined) {
      // Pool-aware degrade — restrict eligibility to the rung; never swap.
      if (budgetDegradeRung === undefined) {
        process.stderr.write(
          `[budget] $${spentUsd} spent ≥ $${capUsd} cap — degrade to "${target}" failed (${
            budgetDegradeRungError ?? "rung unresolved"
          }); ending the run.\n`,
        );
        return "stop";
      }
      budgetDegraded = true;
      budgetDegradedAtTurn = turn;
      process.stderr.write(
        `[budget] $${spentUsd} spent ≥ $${capUsd} cap — restricting model_pool to ${target} (budget_degrade).\n`,
      );
      return "continue";
    }
    try {
      const degraded =
        opts._budgetDegradeAdapter !== undefined
          ? {
              adapter: opts._budgetDegradeAdapter,
              modelId: bestEffortWireModelId(target),
              providerId: opts._budgetDegradeAdapter.providerId,
            }
          : await resolveModel(target);
      const from = opts.model;
      adapter =
        opts.circuitBreaker !== undefined
          ? wrapWithCircuitBreaker(degraded.adapter, {
              ...opts.circuitBreaker,
              adapterName: degraded.adapter.providerId,
              bus,
            })
          : degraded.adapter;
      // The degraded model is now the serving one; keep the trace/pricing
      // identity coherent for the model_request/response events below.
      providerId = degraded.providerId;
      wireModelId = degraded.modelId;
      degradedSpecModel = target;
      // 0.6.0 §4.2 — the degrade rung serves on its OWN plan from here on:
      // the profile's pinned params replace the primary's, exactly as a pool
      // candidate's would. Built once (a degrade never re-enters), off the
      // primary plan so the toolset, permissions and rate buckets stay the
      // run's — only the model identity and the request params move.
      degradedPlan = degradePlanFrom(
        primaryPlan,
        target,
        degraded.modelId,
        opts.budget.onExceed.params,
      );
      // A degrade takes over from the failover chain: subsequent calls hit
      // the degraded adapter directly (v1 keeps one rung, no re-entry to the
      // chain). Null it so the request/response stamping stops consulting it.
      failoverChain = undefined;
      budgetDegraded = true;
      budgetDegradedAtTurn = turn;
      bus.publish({
        ...bus.envelope(),
        kind: "model_failover",
        from,
        to: target,
        reason: "budget_degrade",
      });
      process.stderr.write(
        `[budget] $${spentUsd} spent ≥ $${capUsd} cap — degrading ${from} → ${target}.\n`,
      );
      return "continue";
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[budget] $${spentUsd} spent ≥ $${capUsd} cap — degrade to "${target}" failed (${message}); ending the run.\n`,
      );
      return "stop";
    }
  };

  // Working-indicator spinner. Auto-enables only for an interactive REPL on a
  // TTY (see `isSpinnerEnabled`); `singleTurn`/injected-`input`/piped runs stay
  // byte-identical to before. `out.write` is the spinner-aware stdout sink:
  // every interactive write that can land while the animation is live goes
  // through it so the two never collide. `opts.spinner` overrides the auto
  // decision. `opts.stdout` redirects the whole human-facing surface (item 20
  // — concurrent eval samples each get their own sink instead of splicing
  // token deltas into one shared stdout).
  const spinnerEnabled =
    opts.spinner ?? (opts.singleTurn !== true && opts.input === undefined && isSpinnerEnabled());
  const out: CliOutput = createCliOutput({
    enabled: spinnerEnabled,
    ...(opts.stdout !== undefined ? { write: opts.stdout } : {}),
  });

  // M2.1 — CLI markdown renderer (env-gated). When CREWHAUS_CLI_MARKDOWN=1,
  // text-delta chunks flow through a streaming markdown → ANSI transform so
  // the user sees rendered bold/italic/headers/lists/code-fences instead of
  // raw asterisks. The renderer is line-buffered; chunks accumulate until a
  // `\n` arrives, then the rendered line writes to stdout. `end()` is
  // called after the per-turn `\n` to flush any tail content. Its sink is the
  // spinner-aware writer so a flushed line erases any live animation first.
  const mdRenderer: StreamRenderer | undefined = isCliMarkdownEnabled()
    ? createCliMarkdownRenderer({ write: (s) => out.write(s) })
    : undefined;
  const printText = (chunk: string): void => {
    if (mdRenderer) mdRenderer.push(chunk);
    else out.write(chunk);
  };
  // 0.8.0 (design §1 principle 2, §5.4) — under `provability:` a line of the
  // answer shaped like the gate's footer streams with a mark saying the model
  // wrote it (`./forged-footer`): the one verdict line the reader sees is the
  // gate's. Without the block the text streams exactly as before.
  const footerGuard = opts.provability !== undefined ? createFooterLineGuard(printText) : undefined;
  const writeText = (chunk: string): void => {
    // First real assistant text ends the "thinking" wait; clear the spinner
    // (idempotent on later chunks) before the answer streams.
    out.spinner.stop();
    if (footerGuard !== undefined) footerGuard.push(chunk);
    else printText(chunk);
  };
  const endTurn = (): void => {
    // Covers the no-text/no-tool case where the spinner is still up.
    out.spinner.stop();
    footerGuard?.end();
    if (mdRenderer) mdRenderer.end();
    out.write("\n");
  };

  const subjectRef = await runSubjectRef({
    runContext,
    opts,
    harnessRoot: opts.settingsDir,
    persistSession,
    ...(opts.people?.subjectRef !== undefined ? { seamRef: opts.people.subjectRef } : {}),
  });
  // What a conversation that used profile notes is held to (`./people-guard`), and the
  // audit sink its justifications go to, its sub-agents' too: sealed while it is touched.
  const peopleGuard = peopleGuardFor(opts);
  const peopleTurns =
    opts.people !== undefined ? createPeopleTurns(opts.people, peopleGuard?.records) : undefined;
  const justificationAuditSink: JustificationAuditSink | undefined =
    opts.justificationAuditSink !== undefined && peopleGuard !== undefined
      ? peopleGuard.auditSink(opts.justificationAuditSink, runContext.logger)
      : opts.justificationAuditSink;
  openRunRows({
    runContext,
    opts,
    harnessRoot: opts.settingsDir,
    sessionId,
    sessionRootDir,
    persistSession,
    bus,
    ...(subjectRef !== undefined ? { subjectRef } : {}),
  });
  refuseBlockedSeed(seed);
  if (opts.approvals !== undefined) {
    onCancelledRun(runContext, withdrawOnCancel(runContext, opts.approvals.store));
  }
  // Run records (`./run-records`): when this loop records, every line its
  // handle writes carries the run id.
  const runRecorded = recordsRun(runContext, persistSession);
  // Run spans (`./run-spans`): the loop's, its turns', model and tool calls'
  // spans and its checks' verdicts; every line its handle writes carries the
  // span it belongs to.
  const spans = createSpanRecorder({
    runContext,
    bus,
    records: runRecorded,
    write: createRecordEvent((event) => eventLog.append(event), runContext.logger),
    sessionTurnBase: resumedTurns,
    digests: actionDigests(sessionRootDir),
  });
  const eventLog: EventLog = stampLines(
    persistSession
      ? await openEventLog(sessionId, {
          rootDir: sessionRootDir,
          ...(runRecorded ? { run: runContext.runId } : {}),
        })
      : createMemoryEventLog(),
    () => spans.lineSpan(),
  );
  // Where each user-role message of this loop came from, for the ledger.
  const seedSourceOf = seedSourcesOf(opts, runContext);

  // #405 — reconcile the session's recorded toolset with THIS run's.
  //
  // The failure this closes: a session parked on build N enumerates its
  // toolset into the conversation; the daemon is rebuilt with tools added and
  // the session resumes with the new definitions attached to every request —
  // yet the transcript's own stale enumeration beats the live schema, and the
  // agent politely denies the new tools forever. A synthetic user message is
  // the established runtime-injected-turn convention (the control-plane poke
  // marker): the MODEL sees it on this and every later replay, while every
  // turn-deriving reader (feedback distill, eval digests, summarizers) skips
  // `synthetic: true`.
  //
  // The record is written only when the set CHANGED (or was never recorded),
  // so an unchanged fleet costs one `toolset` line per session, not one per
  // turn. Sessions from before this record exist get no marker on their first
  // resume — there is nothing to compare against — and are covered from then
  // on.
  // 0.6.0 §4.4 / §5 — the subset-only advertisement per pool candidate:
  // shape tools → profile `tools` subset → capability filter (a tool whose
  // `requiresModelFeatures` the candidate cannot satisfy is dropped), with the
  // auto-registered loop tools and the hybrid pair surviving `tools: []`
  // unless the profile's `permissions.deny` names them. Computed once here —
  // it depends only on the effective tool list, the candidate's profile and
  // its adapter's features — and consumed twice: by the `toolset` record just
  // below and by the plan table further down.
  const retainedToolNames: ReadonlyArray<string> = [
    ...RETAINED_LOOP_TOOL_NAMES,
    ...(opts.hybridTools ?? []).map((t) => t.name),
  ];
  const candidateFeatures = (
    candidate: PoolCandidate,
    cfg: PoolCandidateConfig | undefined,
  ): ProviderFeatures => {
    const declared = cfg?.capabilities;
    if (declared === undefined) return candidate.adapter.features;
    return {
      ...candidate.adapter.features,
      ...(declared.tool_use !== undefined ? { tool_use: declared.tool_use } : {}),
      ...(declared.vision !== undefined ? { vision: declared.vision } : {}),
      ...(declared.thinking !== undefined ? { thinking: declared.thinking } : {}),
      ...(declared.web_search !== undefined ? { web_search: declared.web_search } : {}),
      ...(declared.caching !== undefined ? { caching: declared.caching } : {}),
    };
  };
  const candidateAdvertisements = new Map<PoolCandidate, Advertisement<RegisteredTool>>();
  for (const candidate of poolRouter?.candidates() ?? []) {
    const cfg = poolCandidateConfigs.get(candidate);
    candidateAdvertisements.set(
      candidate,
      buildAdvertisement(
        effectiveTools,
        {
          ...(cfg?.tools !== undefined ? { tools: cfg.tools } : {}),
          ...(cfg?.permissions !== undefined ? { permissions: cfg.permissions } : {}),
        },
        {
          capabilities: {
            features: candidateFeatures(candidate, cfg),
            ...(cfg?.capabilities?.contextWindow !== undefined
              ? { contextWindow: cfg.capabilities.contextWindow }
              : {}),
            ...(cfg?.capabilities?.maxOutputTokens !== undefined
              ? { maxOutputTokens: cfg.capabilities.maxOutputTokens }
              : {}),
          },
          retain: retainedToolNames,
        },
      ),
    );
  }
  const armIdOf = (candidate: PoolCandidate): string =>
    poolCandidateConfigs.get(candidate)?.profile ?? candidate.modelString;
  // provider-limits#0 — each pool candidate against its provider's
  // per-request tool limit, counted on the subset IT is advertised. One over
  // its limit is left out of routing (the `tool-limit` eligibility exclusion
  // in preRoute); a pool none of whose candidates can accept its tools
  // cannot make one call, and stops here.
  if (poolRouter !== undefined) {
    const serving: ServingModel[] = [];
    for (const [candidate, ad] of candidateAdvertisements) {
      serving.push({
        model: candidate.modelString,
        toolCount: ad.names.size,
        role: "serves",
        label: `model_pool candidate "${armIdOf(candidate)}"`,
        whenOver: "routing leaves it out",
      });
    }
    if (budgetDegradeRung !== undefined && !candidateAdvertisements.has(budgetDegradeRung)) {
      serving.push({
        model: budgetDegradeRung.modelString,
        toolCount: effectiveTools.length,
        role: "degrade",
        label: `budget degrade model "${budgetDegradeRung.modelString}"`,
        whenOver: "a budget degrade to it would fail every call",
      });
    }
    reportToolLimits(checkServingToolLimits(serving, process.env));
  }
  {
    const currentToolNames = [...effectiveTools.map((t) => t.name)].sort();
    const prior = resumedToolNames === undefined ? undefined : [...resumedToolNames].sort();
    const changed =
      prior !== undefined &&
      (prior.length !== currentToolNames.length ||
        prior.some((name, i) => name !== currentToolNames[i]));
    if (changed && resumedMessages !== undefined) {
      const added = currentToolNames.filter((n) => !prior.includes(n));
      const removed = prior.filter((n) => !currentToolNames.includes(n));
      const delta = [...added.map((n) => `+${n}`), ...removed.map((n) => `−${n}`)].join(", ");
      const marker = `[system] The toolset changed while this session was idle: ${delta}. The tool schema attached to this request is the authoritative list — any toolset enumerated earlier in this conversation is stale. Call ListTools to verify.`;
      resumedMessages.push(markSynthetic({ role: "user", content: marker }));
      await eventLog.append({
        kind: "user_message",
        payload: { content: marker, synthetic: true, toolset: { added, removed } },
      });
    }
    if (prior === undefined || changed) {
      // 0.6.0 §5.3 — the record is keyed on the UNION the run advertises, so a
      // pool whose candidates see different subsets never fires "toolset
      // changed" on resume just because a different candidate served. The
      // per-candidate subsets ride along as `candidates` (arm id → sorted
      // names) only when at least one candidate is narrower than the union,
      // so a pool of bare candidates writes the pre-0.6.0 line byte-for-byte.
      const narrowed: Record<string, readonly string[]> = {};
      for (const [candidate, ad] of candidateAdvertisements) {
        if (ad.names.size === currentToolNames.length) continue;
        narrowed[armIdOf(candidate)] = [...ad.names].sort();
      }
      await eventLog.append({
        kind: "toolset",
        payload: {
          toolNames: currentToolNames,
          ...(opts.toolsetScope !== undefined ? { scope: opts.toolsetScope } : {}),
          ...(Object.keys(narrowed).length > 0 ? { candidates: narrowed } : {}),
        },
      });
    }
  }

  // Section 27 — mirror per-call cost_accrual events from the trace bus into
  // the session JSONL so `crewhaus cost-summary --session <id>` can sum spend
  // after the run. Gated on the same switch that attaches the cost-tracker
  // (CREWHAUS_COST_TRACKING): no tracker → no accruals to persist, and the
  // message-only transcript stays unchanged by default. Per-call accruals plus
  // (0.6.0 §10.2) the ROLE-bearing `summary` roll-ups a nested run re-publishes
  // on this bus (a sub-agent's `role: "subagent"` total — spend this log has no
  // per-call lines for); the FR-003 terminal role-less `summary` aggregate is
  // still skipped so a run total never double-counts. `append()` writes
  // synchronously, and a persist failure must never abort a turn, so the
  // result is logged rather than thrown. The line names no span of its own:
  // the cost tracker publishes accruals without knowing the loop's spans, so
  // the handle stamps it with the open turn's span, else the loop's.
  let costPersistUnsubscribe: Unsubscribe | undefined;
  if (subscribers.costTracker !== undefined || budgetSessionPersist) {
    costPersistUnsubscribe = bus.subscribe((event): void => {
      if (event.kind !== "cost_accrual") return;
      const ev = event as CostAccrualEvent;
      if (ev.summary === true && ev.role === undefined) return;
      void eventLog
        .append({
          kind: "cost_accrual",
          payload: {
            provider: ev.provider,
            modelId: ev.modelId,
            ...(ev.summary === true ? { summary: true } : {}),
            ...(ev.specModel !== undefined ? { specModel: ev.specModel } : {}),
            inputTokens: ev.inputTokens,
            outputTokens: ev.outputTokens,
            cachedReadTokens: ev.cachedReadTokens,
            // Optional on the event (older emitters may omit it) — persist
            // only when present so old-log parsing stays additive-safe.
            ...(ev.cacheCreationTokens !== undefined
              ? { cacheCreationTokens: ev.cacheCreationTokens }
              : {}),
            costUsdMicros: ev.costUsdMicros,
            // A call with no price records that it had none, so a reader of
            // this log answers "cost unknown" rather than a priced $0. A
            // priced line carries neither key and stays byte-identical.
            ...(ev.unpriced === true ? { unpriced: true } : {}),
            ...(typeof ev.unpricedCalls === "number" && ev.unpricedCalls > 0
              ? { unpricedCalls: ev.unpricedCalls }
              : {}),
            ...(ev.tenantId !== undefined ? { tenantId: ev.tenantId } : {}),
            // 0.6.0 (design §8.1) — attribution persists only when present,
            // so an unattributed run's cost lines stay byte-identical.
            ...(ev.role !== undefined ? { role: ev.role } : {}),
            ...(ev.stage !== undefined ? { stage: ev.stage } : {}),
            ...(ev.profile !== undefined ? { profile: ev.profile } : {}),
            ...(ev.paramsFingerprint !== undefined
              ? { paramsFingerprint: ev.paramsFingerprint }
              : {}),
            ...(ev.effectiveParams !== undefined ? { effectiveParams: ev.effectiveParams } : {}),
          },
        })
        .catch((err) => {
          runContext.logger.error("cost_accrual.persist_failed", {
            message: err instanceof Error ? err.message : String(err),
          });
        });
    });
  }

  // Advisor groundwork (item 14) — persist the trace-bus-only advisory
  // signals (recovery actions, per-call tool stats, resolved permission
  // decisions, model stop reasons) into the same session JSONL the
  // transcript already writes to, so `crewhaus advise` can mine sessions
  // offline. DEFAULT-ON (the lines are tiny and they are the advisor's
  // food); disable with CREWHAUS_ADVISOR_EVENTS=0. See observability.ts.
  const advisorPersist = attachAdvisorPersistence(bus, eventLog, runContext);

  // Ops item 38 — persist the trace-bus-only `mcp_call_end` events into the
  // session JSONL as the durable `mcp_stats` kind so `crewhaus mcp doctor` can
  // score per-server MCP health offline. Shares the advisor's DEFAULT-ON gate
  // (CREWHAUS_ADVISOR_EVENTS=0 disables both). See observability.ts.
  const mcpStatsPersist = attachMcpStatsPersistence(bus, eventLog, runContext);

  // 0.6.0 (design §8.1) — persist the routing decisions that were bus-only
  // (`model_failover` from the chain or a budget degrade, and the new
  // `model_stage` / `model_directive` / `judge_verdict` kinds) into the same
  // session JSONL as the `model_route` line, ungated, so `route explain` and
  // `--resume` read them offline. See observability.ts.
  const routingPersist = attachRoutingPersistence(bus, eventLog, runContext);

  // 0.6.0 (design §8.1) — the attribution stamped on every model_request /
  // model_response this loop publishes: pass-through of the caller's
  // `modelRole` / `modelStage` (a nested consult/guide/committee/shadow loop
  // or a sub-agent child); empty — and therefore byte-identical — on the
  // main loop, whose absent role reads as "primary".
  // 0.6.0 §7.3 — a cascade turn overrides the role / stage per ATTEMPT
  // (`draft` on the graded draft, `escalation` on the forced re-run and on the
  // rest of a turn after a self-`Escalate`); `runOneTurn` sets it on entry
  // and clears it on return, so the loop's own defaults stand otherwise.
  let turnAttributionOverride: {
    readonly role?: ModelRole;
    readonly stage?: string;
    readonly strategy?: string;
  } = {};
  const modelAttribution = (): { role?: ModelRole; stage?: string } => {
    const role = turnAttributionOverride.role ?? opts.modelRole;
    const stage = turnAttributionOverride.stage ?? opts.modelStage;
    return {
      ...(role !== undefined ? { role } : {}),
      ...(stage !== undefined ? { stage } : {}),
    };
  };

  // "Watch me" — live capture tap (CREWHAUS_WATCHME-gated, off by default):
  // append the bus-only TraceEvent kinds to the `sessions/<id>.events.jsonl`
  // sibling that `sessions export` already reads. Mirrored/ephemeral kinds are
  // skipped, so the sibling stays metadata-grade. See observability.ts.
  const watchmeCapture = persistSession
    ? attachWatchmeCapture(bus, sessionRootDir ?? DEFAULT_ROOT_DIR, sessionId)
    : undefined;

  // Per-run state container — coordination surface for hooks/skills/tools.
  // Shipped as plumbing in Section 10; v0.3.0 Goal 1 (§2.5) lands its first
  // consumer: plan-mutating tools set `PLAN_DIRTY_STATE_KEY` here (via the
  // RuntimeBridge's `runState`) and `buildContinuityTail` below re-reads it
  // before each model call to re-render the `<current_plan>` tail block.
  const runState: Store<Record<string, unknown>> = createStore({});

  // Section 13 — RuntimeBridge. Built once per run, handed to every
  // tool execution through the executor's ExecutionContext. Framework-
  // aware tools (only `Task` today) cast `ctx.bridge` to RuntimeBridge.
  // Built lazily inside executeOneToolUse so it captures the latest
  // permission-mode/-rules and tool list — the values themselves are
  // stable for the run, but the closure keeps the call-site at the
  // tool-execute boundary tidy.

  // Tight helper so call sites stay one line. Errors propagate so an I/O
  // failure on the audit trail surfaces rather than silently dropping.
  async function logEvent(kind: EventKind, payload: unknown, span?: string): Promise<void> {
    await eventLog.append(span !== undefined ? { kind, payload, span } : { kind, payload });
  }

  // Section 11 — fire matching hooks for `event` and aggregate the result.
  // No-ops when no hooks are configured. The aggregated decision exposes
  // `allowed` / `reason` / `mutate`; v1 callers honour `mutate` only for
  // `pre-slash` (the `expanded` field). For a gating event (`pre-tool`,
  // `pre-model`, `pre-slash`; see `isGatingHookEvent`) a hook that cannot run,
  // or a firing that fails, denies the call, and a deny another hook returned
  // in the same firing stands. For an observational event the failure is
  // logged and the run continues.
  const hooks = opts.hooks ?? [];
  // `at` names the span the hooks nest under and the tool call they fire for;
  // each hook that fires there writes a `hook` verdict (`./run-spans`).
  async function fireHook(
    event: HookEvent,
    payload: unknown,
    at?: HookAt,
  ): Promise<{ allowed: boolean; reason?: string; mutate?: Record<string, unknown> }> {
    if (hooks.length === 0) return { allowed: true };
    let results: Awaited<ReturnType<typeof runHooks>>;
    let decision: ReturnType<typeof aggregateDecisions>;
    try {
      results = await runHooks(event, payload, hooks, {
        logger: runContext.logger,
        eventBus: bus,
        ...(at !== undefined ? { parentSpanId: at.span } : {}),
        ...(at?.toolUseId !== undefined ? { toolUseId: at.toolUseId } : {}),
      });
      decision = aggregateDecisions(results);
    } catch (err) {
      runContext.logger.warn("hook firing failed", {
        event,
        error: (err as Error).message,
      });
      return isGatingHookEvent(event)
        ? { allowed: false, reason: "hook firing failed" }
        : { allowed: true };
    }
    // The decision is settled before verdicts are recorded; a recording failure is logged and never changes it.
    if (at !== undefined) {
      try {
        await spans.hookVerdicts(at, event, results);
      } catch (err) {
        runContext.logger.warn("hook verdict recording failed", {
          event,
          error: (err as Error).message,
        });
      }
    }
    return decision;
  }

  // Feature #53 — auto-capture at teardown. Runs in the same finally where the
  // `stop` hook fires, but is NOT a credential-stripped hook: the caller-
  // supplied `onCapture` (which writes to the memory-store from the CLI's full
  // environment) needs the process env, exactly like the feedback teardown.
  // Best-effort — a capture failure never turns a clean exit into an error.
  const maybeAutoCapture = async (): Promise<void> => {
    if (opts.memory?.autoCapture !== true || opts.memory.onCapture === undefined) return;
    try {
      await opts.memory.onCapture(runContext.turnNumber, sessionId);
    } catch (err) {
      runContext.logger.warn("memory auto-capture failed", { error: (err as Error).message });
    }
  };

  // Item 1 — how many turns produced a non-empty assistant answer. The exit
  // rating prompt's "this session actually said something worth rating" floor.
  let assistantAnswers = 0;

  /**
   * Item 1 — the exit rating prompt (spec `feedback:`). Runs in the REPL
   * teardown AFTER readline has released stdin (the read is raw-mode) and
   * BEFORE the event log closes, so the rating lands in this session's own
   * transcript. Best-effort by contract: a prompt/append failure must never
   * turn a clean session into a non-zero exit.
   */
  const maybeExitRating = async (cleanExit: boolean): Promise<void> => {
    await runExitRating({
      feedback: opts.feedback,
      // A caller-supplied `input` stream means the runtime does not own the
      // terminal (tests, piped hosts), so it is never a prompt target.
      stdinIsTTY: opts.input === undefined && process.stdin.isTTY === true,
      env: process.env,
      assistantTurns: assistantAnswers,
      cleanExit,
      sessionId,
      turnNumber: runContext.turnNumber,
      append: async (record) => {
        await eventLog.append({ kind: FEEDBACK_EVENT_KIND, payload: record });
      },
      write: (line) => out.write(line),
      onError: (err) =>
        runContext.logger.warn("exit rating prompt failed", { error: (err as Error).message }),
    });
  };

  // -------------------------------------------------------------------------
  // v0.3.0 Goal 1 — continuity wiring (§2.3 ledger, §2.5 tail, §2.8 handoff).
  // Everything below is inert when `opts.continuity` is absent: no tail
  // blocks, no `context_evicted` events, no ledger anchor, no handoff —
  // byte-identical request payloads to a pre-0.3.0 runtime.
  // -------------------------------------------------------------------------
  const continuity = opts.continuity;
  const continuityLedgerEnabled = continuity !== undefined && continuity.ledger !== false;
  // The in-run requirements ledger: evicted USER messages the runtime did not
  // write, oldest-first, verbatim. `ledgerTruncated` flags that oldest entries were dropped at
  // the CONTINUITY_LEDGER_MAX_CHARS cap so the rendered block says so.
  const ledgerEntries: ContinuityLedgerEntry[] = [];
  let ledgerTruncated = false;
  // The last rendered plan snapshot (loadPlan at boot, onPlanDirty on a
  // `plan.dirty` refresh) — also the deterministic handoff's plan field.
  let lastPlanText: string | null = null;
  // The last plan load, screened, with the refs of what it rendered.
  let lastTail: ContinuityTailRead | undefined;
  let handoffFired = false;

  /** Fold one evicted user message into the ledger. Dedupe (role, text) —
   *  a resume seed followed by a live re-eviction of the same replayed
   *  message must not double an entry — then evict oldest-first past the
   *  cap. A single over-cap entry is clipped to its newest chars. */
  const foldLedgerEntry = (entry: ContinuityLedgerEntry): void => {
    if (ledgerEntries.some((e) => e.role === entry.role && e.text === entry.text)) return;
    ledgerEntries.push(entry);
    let total = ledgerEntries.reduce((n, e) => n + e.text.length, 0);
    while (total > CONTINUITY_LEDGER_MAX_CHARS && ledgerEntries.length > 1) {
      const dropped = ledgerEntries.shift() as ContinuityLedgerEntry;
      total -= dropped.text.length;
      ledgerTruncated = true;
    }
    const sole = ledgerEntries[0];
    if (total > CONTINUITY_LEDGER_MAX_CHARS && ledgerEntries.length === 1 && sole !== undefined) {
      ledgerEntries[0] = {
        ...sole,
        text: sole.text.slice(sole.text.length - CONTINUITY_LEDGER_MAX_CHARS),
      };
      ledgerTruncated = true;
    }
  };
  for (const seeded of resumedLedgerSeed) foldLedgerEntry(seeded);

  /**
   * §2.3 — the eviction chokepoint, called by the compaction ladder with
   * the messages a step is ABOUT to drop, before the drop commits. Every
   * text-bearing record is appended verbatim to the session event log as
   * `context_evicted` (zero model trust — the recall integration comes in a
   * later PR); user records additionally fold into the in-run ledger for
   * per-call reinjection. A user record that came from elsewhere than the
   * run's own user (a crew role, a workflow step, a channel, API input)
   * names its `source`. A turn the runtime wrote (a grader's correction, a
   * retry or loop nudge) is logged with `synthetic: true` and stays out of the
   * ledger.
   */
  const externalizeEvicted = async (
    evicted: ReadonlyArray<Anthropic.MessageParam>,
  ): Promise<void> => {
    if (!continuityLedgerEnabled) return;
    for (const message of evicted) {
      const runtimeAuthored = isSyntheticMessage(message);
      const source = message.role === "user" ? seedSourceOf(message) : "user";
      for (const entry of extractEvictedEntries(message)) {
        const sourced: ContinuityLedgerEntry =
          entry.role === "user" && source !== "user" ? { ...entry, source } : entry;
        await logEvent("context_evicted", {
          role: entry.role,
          text: entry.text,
          ...(entry.turnNumber !== undefined ? { turnNumber: entry.turnNumber } : {}),
          ...(runtimeAuthored ? { synthetic: true } : {}),
          ...(sourced.source !== undefined ? { source: sourced.source } : {}),
        });
        if (entry.role === "user" && !runtimeAuthored) foldLedgerEntry(sourced);
      }
    }
  };

  /** §2.3 — the ledger text handed to the autocompact summarizer as an
   *  anchor. Evaluated lazily AFTER the current step's evictions folded, so
   *  the requirements at risk in THIS compaction anchor THIS summary. */
  const ledgerAnchorText = (): LedgerAnchor | undefined => {
    if (!continuityLedgerEnabled) return undefined;
    return ledgerAnchor(ledgerEntries);
  };

  /**
   * §2.5 — build the volatile tail for one model call. Re-reads the
   * `plan.dirty` flag from the per-run state-store (set by plan-mutating
   * tools through the RuntimeBridge) and re-renders the plan via
   * `onPlanDirty` (falling back to `loadPlan`) when set. The returned
   * blocks carry NO cache_control — they sit AFTER the cache-marked frozen
   * prefix, so per-call edits re-tokenize only the tail (the
   * prompt-cache-manager `volatile` contract).
   */
  const buildContinuityTail = async (): Promise<Anthropic.TextBlockParam[]> => {
    if (continuity === undefined) return [];
    if (runState.get()[PLAN_DIRTY_STATE_KEY] === true) {
      try {
        const read = await readContinuityTail(
          continuity.onPlanDirty ?? continuity.loadPlan,
          continuity.tailRefs,
          runContext.logger,
        );
        lastPlanText = read.text;
        lastTail = read;
        await knowledgeUsage.noteTail(read);
      } catch (err) {
        runContext.logger.warn("continuity plan refresh failed", {
          error: (err as Error).message,
        });
      }
      runState.set({ [PLAN_DIRTY_STATE_KEY]: false });
    }
    return renderContinuityTail({
      plan: lastPlanText,
      ledger: ledgerEntries,
      ledgerTruncated,
    }).map((text) => ({ type: "text" as const, text }));
  };

  /** §2.8 — the deterministic teardown handoff: fired exactly once, in the
   *  same finally slot as `memory.onCapture`, with no model calls.
   *  Best-effort — a handoff failure never turns a clean exit into an
   *  error. */
  const maybeHandoff = async (stopReason: HandoffInput["stopReason"]): Promise<void> => {
    if (continuity?.onHandoff === undefined || handoffFired) return;
    handoffFired = true;
    try {
      await continuity.onHandoff({
        plan: lastPlanText,
        ledger: [...ledgerEntries],
        sessionId,
        stopReason,
      });
    } catch (err) {
      runContext.logger.warn("continuity handoff failed", { error: (err as Error).message });
    }
  };

  // Boot-time plan snapshot. Best-effort: a store failure degrades to no
  // plan block rather than aborting the run (memory-backend failures
  // degrade; provider failures halt).
  if (continuity !== undefined) {
    try {
      const read = await readContinuityTail(
        continuity.loadPlan,
        continuity.tailRefs,
        runContext.logger,
      );
      lastPlanText = read.text;
      lastTail = read;
    } catch (err) {
      runContext.logger.warn("continuity loadPlan failed", { error: (err as Error).message });
    }
  }

  // Section 11 — `session-start` fires once after the persistence + run
  // context boot is complete. Observational only (no deny/block effect).
  await fireHook("session-start", {
    sessionId,
    model: opts.model,
    target: opts.sessionTarget ?? "cli",
    resumed: opts.resume !== undefined,
  });

  const contextLimit = opts.contextLimit ?? DEFAULT_CONTEXT_LIMIT;
  const compactionThreshold = opts.compactionThreshold ?? DEFAULT_COMPACTION_THRESHOLD;
  const snipKeepHead = opts.snipKeepHead ?? DEFAULT_SNIP_KEEP_HEAD;
  const snipKeepTail = opts.snipKeepTail ?? DEFAULT_SNIP_KEEP_TAIL;

  // Item 1 / G19 — active-context curation config (present ⇒ the pre-pass
  // runs, gated by the emitter on `ir.compaction.curate`) and the shared
  // extra `maybeCompact` args threaded at both call sites: the injected
  // curate config, the `curate`-event publisher, and the real-token trigger.
  const curateConfig: CurateConfig | undefined = opts.curate;
  const publishCurate = async (info: CurateInfo): Promise<void> => {
    bus.publish({
      ...bus.envelope(),
      kind: "curate",
      before: info.before,
      after: info.after,
      dropped: info.dropped,
      bytesSaved: info.bytesSaved,
      embedded: info.embedded,
    });
  };
  /** The extra `maybeCompact` args (Item 1 curation + Item 4 real tokens),
   *  recomputed per call so `realInputTokens` reflects the newest response. */
  // 0.6.0 §6.2 — the compaction slot's SPEC string, for the `specModel`
  // attribution on its metered side-calls (the wire id is
  // `compactionWireModelId`). With no explicit `compactionModel` the slot IS
  // the agent's own model.
  const compactionSpecModel = opts.compactionModel ?? opts.model;
  const compactionExtras = (): Pick<
    CompactArgs,
    | "realInputTokens"
    | "curate"
    | "onCurate"
    | "bus"
    | "compactionSpecModel"
    | "compactionParams"
    | "runContext"
  > => ({
    ...(lastModelInputTokens !== undefined ? { realInputTokens: lastModelInputTokens } : {}),
    ...(curateConfig !== undefined ? { curate: curateConfig, onCurate: publishCurate } : {}),
    // 0.6.0 §6.2 — the pre-turn autocompact summary publishes on the run bus
    // with role "compaction", so it is priced and counted toward `budget`.
    bus,
    compactionSpecModel,
    // 0.6.0 §4.2 — the compaction profile's pinned request params.
    ...(opts.compactionParams !== undefined ? { compactionParams: opts.compactionParams } : {}),
    // A kept summary is lineage-tagged into the run at `compaction`.
    runContext,
  });
  const permissionMode: PermissionMode = opts.permissionMode ?? "default";
  // #383 — merge the harness's `.crewhaus/settings.json` rules into the
  // `settings` layer. Compiled bundles emit `settings: []`, so without this
  // load an operator-persisted standing allow (`approvals grant --always`)
  // could never reach a daemon; interpreter paths (the CLI) already read the
  // same file themselves, which the (type, pattern) dedupe absorbs. Loaded
  // once per run — a park ends the run, so the re-driven run re-reads it.
  // `settingsDir: null` (sub-agent child loops) skips the load entirely.
  const permissionRules: RuleSet = (() => {
    const base = opts.permissionRules ?? {
      ...emptyRuleSet,
      builtin: BUILTIN_DEFAULT_RULES,
    };
    if (opts.settingsDir === null) return base;
    const diskSettings = loadSettingsRules(opts.settingsDir ?? process.cwd());
    if (diskSettings.length === 0) return base;
    const seen = new Set(base.settings.map((r: PermissionRule) => `${r.type}\u0000${r.pattern}`));
    return {
      ...base,
      settings: [
        ...base.settings,
        ...diskSettings.filter((r) => !seen.has(`${r.type}\u0000${r.pattern}`)),
      ],
    };
  })();

  const userInstructions: Anthropic.TextBlockParam = {
    type: "text",
    text: opts.instructions,
    cache_control: { type: "ephemeral" },
  };
  // Section 11 — append a "Available skills:" block to the system prompt
  // when skills are configured. The block lists names + descriptions only;
  // the model reaches each skill's body by calling the `Skill` tool (which
  // the caller is responsible for adding to the tools array).
  const skills = opts.skills ?? [];
  const skillsText = skills.length > 0 ? formatSkillsForPrompt(skills) : "";
  const skillsBlock: Anthropic.TextBlockParam[] =
    skillsText.length > 0
      ? [{ type: "text", text: skillsText, cache_control: { type: "ephemeral" } }]
      : [];
  // v0.3.0 §7.1 — child-seam projections for the RuntimeBridge, computed once
  // per run. The spawner threads these into child loops via the Task tool:
  //   - memory: RECALL-ONLY. `autoCapture`/`onCapture` are dropped at the
  //     projection so no write closure can reach a child (parents own memory
  //     writes; child findings arrive through the capture pass walking the
  //     sub_agent_start/end brackets). Projected only when a recall closure
  //     exists — a capture-only seam gives children nothing.
  //   - continuity: READ-ONLY. Only `loadPlan` crosses; `onPlanDirty` /
  //     `onHandoff` / the ledger stay parent-side so a child cannot mutate
  //     the parent's plan-store state through the seam.
  const bridgeMemorySeam =
    opts.memory?.recall !== undefined
      ? {
          ...(opts.memory.autoRecall !== undefined ? { autoRecall: opts.memory.autoRecall } : {}),
          ...(opts.memory.recallK !== undefined ? { recallK: opts.memory.recallK } : {}),
          ...(opts.memory.recallSeed !== undefined ? { recallSeed: opts.memory.recallSeed } : {}),
          recall: opts.memory.recall,
          ...(opts.memory.recallItems !== undefined
            ? { recallItems: opts.memory.recallItems }
            : {}),
        }
      : undefined;
  const bridgeContinuitySeam =
    opts.continuity !== undefined
      ? {
          loadPlan: opts.continuity.loadPlan,
          ...(opts.continuity.tailRefs !== undefined ? { tailRefs: opts.continuity.tailRefs } : {}),
          ...(opts.continuity.storeFiles !== undefined
            ? { storeFiles: opts.continuity.storeFiles }
            : {}),
        }
      : undefined;
  //   - provability: READ-ONLY (0.8.0 §8). The floor and the skill text cross;
  //     the verifier, the retry policy and the bundle store stay parent-side,
  //     so only this loop's final text is ever gated.
  const bridgeProvabilitySeam =
    opts.provability !== undefined
      ? {
          level: opts.provability.level,
          ...(opts.provability.skill !== undefined ? { skill: opts.provability.skill } : {}),
        }
      : undefined;
  // 0.7.1 — the models this run may name, so a sub-agent read from disk can
  // run on the parent's fallback or tier model, and on nothing unnamed.
  const bridgeSpecModels = specModelsOf(opts);
  // M3.1 — auto-load project memory files (AGENTS.md / CLAUDE.md /
  // CODE-COMPANION.md / AGENT.md) from cwd at session start. Follows the
  // vendor-neutral agents.md convention; compatible with Claude Code's
  // CLAUDE.md auto-load behaviour. Pillar 3 compliance: each file's content
  // is classified via boundary-classifier with origin "user" inside
  // loadProjectMemory() (the user's repo is developer-trusted).
  const projectMemory = await loadProjectMemory(
    opts.preferenceFiles !== undefined && opts.preferenceFiles.length > 0
      ? { extraFiles: opts.preferenceFiles }
      : {},
  );
  const projectMemoryBlock: Anthropic.TextBlockParam[] =
    projectMemory.prompt.length > 0
      ? [
          {
            type: "text",
            text: projectMemory.prompt,
            cache_control: { type: "ephemeral" },
          },
        ]
      : [];
  if (projectMemory.files.length > 0) {
    // Human-facing loop output → the same sink as everything else, so a
    // fanned-out caller (eval samples) can attribute the line (item 20).
    out.write(
      `[memory] loaded ${projectMemory.files.length} project memory file(s): ${projectMemory.files
        .map((f) => f.filename)
        .join(", ")}\n`,
    );
  }
  // The loop's digest key, one for its manifests and its knowledge usage alike.
  const digestKey = contextDigestKey(
    ledgerRoot(opts, opts.settingsDir),
    opts.runLedgerDir !== null,
  );
  // Run records (`./run-records`): what each main model call is given, by
  // reference, and the counts-only `context_assembled` event.
  const manifestRecorder = createManifestRecorder({
    runContext,
    bus,
    records: runRecorded,
    write: createRecordEvent((event) => eventLog.append(event), runContext.logger),
    digestKey,
    inSpec: effectiveTools.length,
    files: projectMemory.files,
  });
  // Which knowledge the run used (`./knowledge-usage`): `knowledge_read`
  // lines in the session log, and content-free usage lines beside the
  // loop's other control records.
  const knowledgeUsage = createKnowledgeUsage({
    runContext,
    records: runRecorded,
    write: manifestRecorder.write,
    usageRoot:
      opts.runLedgerDir !== null && currentTenantContext() === undefined
        ? ledgerRoot(opts, opts.settingsDir)
        : undefined,
    digestKey,
    sessionId,
    execution: () => runFactsOf(runContext, opts, sessionId).execution,
  });
  if (lastTail !== undefined) await knowledgeUsage.noteTail(lastTail);
  // Once per run and session log, before the first turn: what started the
  // run and what it runs under.
  await recordRunStamp({
    recorder: manifestRecorder,
    sessionId,
    facts: runFactsOf(runContext, opts, sessionId),
    shape: opts.sessionTarget ?? "cli",
    mode: opts.singleTurn === true ? "single-turn" : "repl",
    model: opts.model,
    sessionTurnBase: resumedTurns,
    specRevision: opts.specRevision,
    ...(opts.settingsDir !== null || permissionRules.settings.length > 0
      ? { settingsRules: permissionRules.settings }
      : {}),
    ...(poolPolicyVersion !== undefined ? { poolPolicyVersion } : {}),
    ...(opts.intake !== undefined ? { intake: opts.intake } : {}),
    recording: {
      advisorEvents: advisorPersist !== undefined,
      costTracking: subscribers.costTracker !== undefined,
      watchme: watchmeCapture !== undefined,
      runLedger: process.env["CREWHAUS_RUN_LEDGER"] !== "0" && opts.runLedgerDir !== null,
    },
  });
  /** One recall: structured items when the seam gives them, one store query either way. */
  const recallItems = async (query: string, k: number): Promise<readonly RecalledItem[]> => {
    const memory = opts.memory;
    if (memory?.recallItems !== undefined) return memory.recallItems(query, k);
    const lines = memory?.recall !== undefined ? await memory.recall(query, k) : [];
    return lines.map((text) => ({ text, ref: null }));
  };
  // Feature #53 / Item 2 (G21) — cross-session auto-recall. `recallMode`
  // decides WHERE the recalled evidence lives:
  //   - "session-start" (default): pull the top-K relevant memories ONCE at
  //     boot and inject them into the frozen, cache-marked system prefix
  //     below — the pre-0.4 behaviour.
  //   - "per-turn": leave the frozen prefix empty and instead refresh a
  //     VOLATILE recalled block every `refreshEvery` turns (see
  //     `maybePerTurnRecall`), so a long daemon's evidence tracks the
  //     conversation instead of drifting from a stale boot-time snapshot.
  // The caller supplies the `recall` seam (runtime-core stays independent of
  // memory-store). Best-effort: a recall failure never aborts the run.
  const recallMode = opts.memory?.recallMode ?? "session-start";
  const autoRecallOn = opts.memory?.autoRecall === true && opts.memory?.recall !== undefined;
  let memoryRecallBlock: Anthropic.TextBlockParam[] = [];
  if (autoRecallOn && recallMode !== "per-turn" && opts.memory?.recall !== undefined) {
    try {
      const seed = opts.memory.recallSeed ?? opts.instructions;
      const k = opts.memory.recallK ?? 5;
      // Pillar 3 — a recalled memory can embed content shaped by untrusted
      // tool output from an earlier session; `renderRecalledMemory` classifies
      // each line at TrustOrigin "memory" (redacting a malicious one),
      // lineage-tags the admitted lines, and neutralizes breakout delimiters.
      const items = await recallItems(seed, k);
      const lines = items.map((item) => item.text);
      const rendered = await renderRecalledMemory(lines, runContext);
      const recallNote = {
        at: "session-start" as const,
        query: seed,
        requested: k,
        items,
        outcomes: rendered?.outcomes ?? [],
      };
      manifestRecorder.noteRecall(recallNote);
      await knowledgeUsage.noteRecall(recallNote);
      if (rendered !== undefined) {
        const text = rendered.text;
        memoryRecallBlock = [{ type: "text", text, cache_control: { type: "ephemeral" } }];
        out.write(`[memory] recalled ${lines.length} memory(ies) into the prompt\n`);
      }
    } catch (err) {
      runContext.logger.warn("memory auto-recall failed", { error: (err as Error).message });
    }
  }

  // Item 2 (G21) — per-turn recall state. The volatile block sits in the
  // mutable tail region (never the frozen prefix), so swapping it each turn
  // re-tokenizes only the tail and never busts the cached system prefix. The
  // refresh cadence counter starts "due" so the first applicable turn recalls.
  const perTurnRecallEnabled = autoRecallOn && recallMode === "per-turn";
  const perTurnRefreshEvery = Math.max(1, opts.memory?.refreshEvery ?? 1);
  let volatileRecallBlocks: Anthropic.TextBlockParam[] = [];
  let turnsSinceRecall = perTurnRefreshEvery;
  const maybePerTurnRecall = async (msgs: ReadonlyArray<Anthropic.MessageParam>): Promise<void> => {
    if (!perTurnRecallEnabled) return;
    if (turnsSinceRecall < perTurnRefreshEvery) {
      turnsSinceRecall++;
      return;
    }
    turnsSinceRecall = 1;
    if (opts.memory?.recall === undefined) return;
    // Recall against the LATEST user message (the interactive cadence), falling
    // back to the seed/instructions when the tail carries no human text.
    const query = latestUserText(msgs) ?? opts.memory?.recallSeed ?? opts.instructions;
    const k = opts.memory?.recallK ?? 5;
    try {
      const items = await recallItems(query, k);
      const lines = items.map((item) => item.text);
      const rendered = await renderRecalledMemory(lines, runContext);
      volatileRecallBlocks = rendered !== undefined ? [{ type: "text", text: rendered.text }] : [];
      const recallNote = {
        at: "per-turn" as const,
        query,
        requested: k,
        items,
        outcomes: rendered?.outcomes ?? [],
      };
      manifestRecorder.noteRecall(recallNote);
      await knowledgeUsage.noteRecall(recallNote);
      if (lines.length > 0) {
        out.write(`[memory] refreshed ${lines.length} recalled memory(ies) for this turn\n`);
      }
    } catch (err) {
      // Keep the prior volatile block on a transient recall failure.
      runContext.logger.warn("per-turn memory recall failed", {
        error: (err as Error).message,
      });
    }
  };
  // Section 17 — runtime-core no longer prepends the Claude Code OAuth
  // prefix; `adapter-anthropic` handles that internally so each adapter
  // owns its provider-specific auth-shape requirements.
  let systemBlocks: Anthropic.TextBlockParam[] = [
    userInstructions,
    ...projectMemoryBlock,
    ...memoryRecallBlock,
    ...skillsBlock,
  ];
  // The kind of each frozen block, in order (`manageCacheMarkers` keeps the
  // blocks one to one, so it stays aligned).
  const systemBlockKinds: ContextBlockKind[] = [
    "instructions",
    ...projectMemoryBlock.map(() => "project-memory" as const),
    ...memoryRecallBlock.map(() => "recalled-memory" as const),
    ...skillsBlock.map(() => "skills" as const),
  ];

  // Section 27 — rotate cache markers on the system block array if the
  // last refresh is older than the rotation interval. Skips automatically
  // when the adapter doesn't support explicit caching (OpenAI / Bedrock
  // Llama / Mistral). This keeps long-running CHN/MGD/RES daemons under
  // Anthropic's 30-day TTL. A caller-supplied `promptCacheLastRotatedAt`
  // that is still fresh makes `manage()` skip — the run reuses the cached
  // prefix instead of force-rotating at every boot (§2.5 bookkeeping fix).
  if (adapter.features.caching === "explicit") {
    const cacheManaged = manageCacheMarkers(
      systemBlocks.map((b) => ({
        type: "text" as const,
        text: b.text,
        ...(b.cache_control !== undefined ? { cache_control: b.cache_control } : {}),
      })),
      {
        features: adapter.features,
        ...(opts.promptCacheLastRotatedAt !== undefined
          ? { lastRotatedAt: opts.promptCacheLastRotatedAt }
          : {}),
      },
    );
    if (cacheManaged.rotated) {
      systemBlocks = cacheManaged.blocks.map((b) => ({
        type: "text",
        text: b.text,
        ...(b.cache_control !== undefined ? { cache_control: b.cache_control } : {}),
      })) as Anthropic.TextBlockParam[];
      // v0.3.0 §2.5 — surface the rotation so the caller can persist
      // `rotatedAt` and thread it back next run. The trace event is the
      // observable half; `onPromptCacheRotated` is the persistence seam
      // (best-effort — a persist failure never aborts the run).
      bus.publish({
        ...bus.envelope(),
        kind: "cache_rotation",
        rotatedAt: cacheManaged.rotatedAt,
      });
      if (opts.onPromptCacheRotated !== undefined) {
        try {
          await opts.onPromptCacheRotated(cacheManaged.rotatedAt);
        } catch (err) {
          runContext.logger.warn("prompt-cache rotatedAt persist failed", {
            error: (err as Error).message,
          });
        }
      }
    }
  }

  const tools = effectiveTools;
  // (#386) — advertise each tool's model-facing schema, with the intent
  // gate's `justification` contract injected for `requireJustification`
  // tools whose own schema doesn't declare it (see `toAdvertisedTool`).
  const advertisedTools = tools.map((t) => ({ tool: t, advertised: toAdvertisedTool(t) }));
  // #405 — what ListTools reports: the exact list advertised on this request,
  // with the gate flag reflecting the ADVERTISED contract (a runtime-injected
  // justification is part of that contract even though the tool's own schema
  // never declared it).
  // 0.6.0 §4.4 — re-pointed at the SERVING candidate's summaries on every
  // plan selection below, so `ListTools` under a narrowed profile lists
  // exactly that profile's tools and never misreports.
  listToolsSummaries = advertisedTools.map(({ tool, advertised }) => ({
    name: tool.name,
    description: tool.description,
    readOnly: tool.readOnly,
    destructive: tool.destructive,
    gated: tool.requireJustification === true || advertised.justificationInjected === true,
  }));
  const anthropicTools: Anthropic.Tool[] | undefined =
    advertisedTools.length > 0
      ? advertisedTools.map(({ tool, advertised }) => ({
          name: tool.name,
          description: tool.description,
          input_schema: advertised.inputSchema,
        }))
      : undefined;
  // (#386) — tools whose advertised schema carries a RUNTIME-INJECTED
  // justification property. For exactly these, the field is gate metadata
  // rather than tool input — the underlying validator/server never declared
  // it (a remote MCP server with `additionalProperties: false` would reject
  // the call) — so every surface that reasons about WHAT THE TOOL DOES
  // consumes the OPERATIVE input (justification stripped) while the
  // surfaces that reason about WHAT THE MODEL DID keep the full input.
  // Operative-input consumers: permission-rule matching (arg-scoped
  // `Tool(argGlob)` rules must keep matching the way they did before the
  // field existed), the headless approval `inputHash` (a one-shot grant must
  // be consumable by a regenerated call whose operative args are identical
  // even though the re-worded justification is not), tool-loop detection
  // history (re-worded justifications must not make identical calls hash
  // apart), the egress classifier (scan what is actually transmitted), and
  // the tool executor itself. Full-input consumers: the event log, trace
  // bus, pre-tool hooks, the approval record's display `input`, the
  // justification gate, and the justification audit sink. Tools that
  // declare the field in their own schema are NOT in this set — for them
  // the field is genuine tool input everywhere.
  // #400 — approval ids this RUN has already replayed. Claimed synchronously
  // so two concurrent tool calls cannot both spend one one-shot grant.
  const replayedApprovalIds = new Set<string>();
  // Grants an approved call holds between the gate that honoured them and the
  // last gate that can still refuse it, the rate gate, after which it spends
  // them. A parallel call must not run under one meanwhile, as a spent grant
  // would not let it.
  const grantsInFlight = new Set<string>();
  const justificationInjectedTools: ReadonlySet<string> = new Set(
    advertisedTools
      .filter(({ advertised }) => advertised.justificationInjected)
      .map(({ tool }) => tool.name),
  );
  const operativeToolInput = (name: string, input: unknown): unknown =>
    justificationInjectedTools.has(name) ? stripJustificationField(input) : input;
  const toolByName = new Map(tools.map((t) => [t.name, t]));

  // G17 — per-tool rate limiter, built once at loop start from the lowered
  // `agent.rate_limits` map. One token bucket per entry: `rpm` is the
  // sustained refill (per-minute → per-second), `burst` the instantaneous
  // capacity (defaults to `rpm`, the standard token-bucket parameterization
  // where a full window's allowance may burst). The `"*"` key becomes the
  // limiter's per-dimension `tool:*` default, which `acquire` falls back to
  // for any tool without a named bucket — each such tool still gets its OWN
  // bucket instance (state keys on the specific `tool:<name>`), so the
  // default is a per-tool limit, not one shared pool. `hasToolRateBucket`
  // gates the acquire call site: tools outside the map (no named entry, no
  // `"*"`) are not rate-gated at all — the limiter itself is fail-closed on
  // unknown keys, so the guard is what keeps unlisted tools ungated.
  // 0.7.1 — MCP tools are registered as `mcp__<server>__<tool>`; a limit a
  // spec wrote against the old `<server>__<tool>` spelling is re-keyed onto
  // the registered name so it keeps applying.
  const toolNamesAtStart: ReadonlySet<string> = new Set(tools.map((t) => t.name));
  const runRateLimits = rekeyLegacyMcpToolKeys(opts.rateLimits, toolNamesAtStart);
  const rateLimitEntries = Object.entries(runRateLimits ?? {});
  let toolRateLimiter: RateLimiter | undefined;
  if (rateLimitEntries.length > 0) {
    const buckets = new Map<string, BucketConfig>();
    for (const [name, limit] of rateLimitEntries) {
      buckets.set(`tool:${name}`, {
        kind: "token-bucket",
        capacity: limit.burst ?? limit.rpm,
        refillPerSec: limit.rpm / 60,
      });
    }
    toolRateLimiter = createRateLimiter({ buckets });
  }
  const hasToolRateBucket = (toolName: string): boolean =>
    runRateLimits !== undefined &&
    (ownLimit(runRateLimits, toolName) || ownLimit(runRateLimits, "*"));

  // -------------------------------------------------------------------------
  // 0.6.0 §4.4 — the per-candidate plan table. One plan per enabled pool
  // candidate (plus the degrade rung when it sits outside the roster), built
  // ONCE here from the run-level seams above; `primaryPlan` is the
  // single-model path's plan and reproduces today's boot constants exactly.
  // `servingPlan` is the turn-scoped selection every hot path below reads —
  // set once per model call after the routing if-else chain.
  // -------------------------------------------------------------------------
  const namesFingerprint = (names: Iterable<string>): string => planFingerprint([...names].sort());
  const buildPlan = (
    candidate: PoolCandidate | undefined,
    cfg: PoolCandidateConfig | undefined,
  ): CandidatePlan => {
    const fromPool = candidate !== undefined && cfg !== undefined;
    const ad = candidate !== undefined ? candidateAdvertisements.get(candidate) : undefined;
    const planAdvertised =
      ad !== undefined
        ? advertisedTools.filter(({ tool }) => ad.names.has(tool.name))
        : advertisedTools;
    const planAnthropicTools: Anthropic.Tool[] | undefined =
      ad === undefined
        ? anthropicTools
        : planAdvertised.length > 0
          ? planAdvertised.map(({ tool, advertised }) => ({
              name: tool.name,
              description: tool.description,
              input_schema: advertised.inputSchema,
            }))
          : undefined;
    // Exclusivity (§4.1): `temperature` and `thinking` never ride one
    // request. A candidate that pins one drops the RUN's other; a candidate
    // pinning neither inherits both run-level values as before.
    const baseThinking =
      cfg?.temperature !== undefined && cfg.thinking === undefined ? undefined : opts.thinking;
    const baseTemperature =
      cfg?.thinking !== undefined && cfg.temperature === undefined ? undefined : opts.temperature;
    const params: RequestParams = fromPool
      ? buildRequestParams(
          cfg,
          {
            maxTokens,
            ...(baseThinking !== undefined ? { thinking: baseThinking } : {}),
            ...(baseTemperature !== undefined ? { temperature: baseTemperature } : {}),
          },
          cfg.capabilities?.maxOutputTokens !== undefined
            ? { maxOutputTokens: cfg.capabilities.maxOutputTokens }
            : {},
        )
      : {
          maxTokens,
          effectiveMaxTokens,
          ...(thinkingRequest !== undefined ? thinkingRequest : {}),
          ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        };
    const deny = cfg?.permissions?.deny ?? [];
    const ask = cfg?.permissions?.ask ?? [];
    const planRateLimits = rekeyLegacyMcpToolKeys(cfg?.rateLimits, toolNamesAtStart);
    const rateEntries = Object.entries(planRateLimits ?? {}) as ReadonlyArray<
      readonly [string, { readonly rpm: number; readonly burst?: number }]
    >;
    const armId = fromPool ? (cfg.profile ?? cfg.model) : (candidate?.modelString ?? opts.model);
    let planLimiter: RateLimiter | undefined;
    if (rateEntries.length > 0) {
      // Bucket ids `tool:<name>@<armId>` (the `"*"` entry becomes the
      // limiter's per-dimension default, so every unlisted tool the profile
      // caps still gets its OWN bucket keyed on `<name>@<armId>`).
      const buckets = new Map<string, BucketConfig>();
      for (const [name, limit] of rateEntries) {
        buckets.set(name === "*" ? "tool:*" : `tool:${name}@${armId}`, {
          kind: "token-bucket",
          capacity: limit.burst ?? limit.rpm,
          refillPerSec: limit.rpm / 60,
        });
      }
      planLimiter = createRateLimiter({ buckets });
    }
    const names = new Set(planAdvertised.map(({ tool }) => tool.name));
    return {
      armId,
      ...(cfg?.profile !== undefined ? { profile: cfg.profile } : {}),
      modelString: candidate?.modelString ?? opts.model,
      wireModelId: candidate?.modelId ?? wireModelId,
      fromPool,
      params,
      paramsFingerprint: planFingerprint(params),
      ...(cfg?.modelCallTimeoutMs !== undefined
        ? { modelCallTimeoutMs: cfg.modelCallTimeoutMs }
        : {}),
      anthropicTools: planAnthropicTools,
      advertisedNames: names,
      listToolsSummaries: planAdvertised.map(({ tool, advertised }) => ({
        name: tool.name,
        description: tool.description,
        readOnly: tool.readOnly,
        destructive: tool.destructive,
        gated: tool.requireJustification === true || advertised.justificationInjected === true,
      })),
      toolByName: new Map(planAdvertised.map(({ tool }) => [tool.name, tool])),
      toolsetFingerprint: namesFingerprint(names),
      excludedTools: ad?.excluded.map((e) => e.name) ?? [],
      permissionRules: fromPool ? narrowRuleSet(permissionRules, deny, ask) : permissionRules,
      ...(planLimiter !== undefined ? { toolRateLimiter: planLimiter } : {}),
      hasToolRateBucket: (toolName: string): boolean =>
        planRateLimits !== undefined &&
        (ownLimit(planRateLimits, toolName) || ownLimit(planRateLimits, "*")),
      // `$VAR` values in a candidate's tool_config are read from the
      // environment here, when the loop starts, as the boot registrations
      // read theirs — never compiled into the bundle. An unset one fails
      // the start and names the variable.
      ...(cfg?.toolConfigs !== undefined
        ? {
            toolConfigs: resolveToolConfigEnv(
              cfg.toolConfigs,
              `model_pool candidate ${cfg.profile ?? candidate?.modelString ?? opts.model} tool_config`,
              process.env,
            ).value as Readonly<Record<string, unknown>>,
          }
        : {}),
      ...(cfg?.overlay !== undefined
        ? { overlayBlock: { type: "text" as const, text: cfg.overlay } }
        : {}),
      cacheMode: cfg?.caching === "off" ? "off" : "prefer",
      features: candidate !== undefined ? candidateFeatures(candidate, cfg) : adapter.features,
      ...(cfg?.costCapUsdMicros !== undefined ? { costCapUsdMicros: cfg.costCapUsdMicros } : {}),
      spentUsdMicros: 0,
    };
  };
  const primaryPlan: CandidatePlan = buildPlan(undefined, undefined);
  const planByCandidate = new Map<PoolCandidate, CandidatePlan>();
  for (const candidate of poolRouter?.candidates() ?? []) {
    planByCandidate.set(candidate, buildPlan(candidate, poolCandidateConfigs.get(candidate)));
  }
  if (budgetDegradeRung !== undefined && !planByCandidate.has(budgetDegradeRung)) {
    planByCandidate.set(budgetDegradeRung, buildPlan(budgetDegradeRung, undefined));
  }
  const planFor = (candidate: PoolCandidate): CandidatePlan =>
    planByCandidate.get(candidate) ?? buildPlan(candidate, poolCandidateConfigs.get(candidate));
  let servingPlan: CandidatePlan = primaryPlan;
  // 0.6.0 §4.4 / §7.7 — the arm that SERVED the last model call, as projected
  // onto the bridge for children (`ParentRunHandle.routing.served`). Set beside
  // `servingPlan` on every model call; until the first call it is the primary.
  // A child inherits it only behind `inheritRouting: true` — `bridge.model`
  // stays the declared primary.
  let servedArm: ParentServedArm = {
    model: primaryPlan.modelString,
    wireModelId: primaryPlan.wireModelId,
    armId: primaryPlan.armId,
    fromPool: false,
  };
  for (const plan of planByCandidate.values()) {
    if (plan.excludedTools.length === 0 && plan.permissionRules === permissionRules) continue;
    runContext.logger.info("model_pool candidate plan", {
      arm: plan.armId,
      model: plan.modelString,
      advertised: [...plan.advertisedNames],
      excluded: plan.excludedTools,
      narrowedPermissions: plan.permissionRules !== permissionRules,
    });
  }
  /** The `model` / `profile` attribution stamped on tool + permission events while a pool candidate serves. */
  const toolAttribution = (): { model?: string; profile?: string } =>
    servingPlan.fromPool
      ? {
          model: servingPlan.wireModelId,
          ...(servingPlan.profile !== undefined ? { profile: servingPlan.profile } : {}),
        }
      : {};
  /** The `role` / `profile` / `paramsFingerprint` attribution on model events while a pool candidate serves. */
  const planAttribution = (
    plan: CandidatePlan,
  ): { role?: ModelRole; profile?: string; paramsFingerprint?: string } =>
    plan.fromPool
      ? {
          role: turnAttributionOverride.role ?? opts.modelRole ?? "primary",
          ...(plan.profile !== undefined ? { profile: plan.profile } : {}),
          paramsFingerprint: plan.paramsFingerprint,
        }
      : {};
  /**
   * 0.6.0 §7.3 / §8.1 — publish one hybrid-strategy stage transition (the
   * shape metrics / alerts count: an `escalation`-role stage with `outcome:
   * "started"` is ONE escalation — `isEscalationEvent`). A roster stage (the
   * cascade rung, a self-escalation) names its `candidate` and the profile is
   * read off the pool; a side-call stage (guide / shadow / committee, PR 9d)
   * names the wire `model` and its `profile` directly. Durable through the
   * loop's `attachRoutingPersistence` mirror into the session JSONL, so no
   * caller needs its own `logEvent`.
   */
  const publishStage = (stage: {
    readonly stage: string;
    readonly strategy: string;
    readonly role: ModelRole;
    readonly candidate?: PoolCandidate;
    readonly model?: string;
    readonly profile?: string;
    readonly outcome: "started" | "done" | "failed" | "skipped";
    readonly cause?: string;
    readonly costUsdMicros?: number;
  }): void => {
    const profile =
      stage.profile ??
      (stage.candidate !== undefined
        ? poolCandidateConfigs.get(stage.candidate)?.profile
        : undefined);
    bus.publish({
      ...bus.envelope(),
      kind: "model_stage",
      stage: stage.stage,
      strategy: stage.strategy,
      role: stage.role,
      model: stage.candidate?.modelId ?? stage.model ?? "",
      ...(profile !== undefined ? { profile } : {}),
      outcome: stage.outcome,
      ...(stage.cause !== undefined ? { cause: stage.cause } : {}),
      ...(stage.costUsdMicros !== undefined ? { costUsdMicros: stage.costUsdMicros } : {}),
    });
  };
  /** Fold a served wire model into the session's `models` provenance (one update per new model). */
  const recordServedModel = async (served: string): Promise<void> => {
    const merged = mergeSessionModels(sessionModels, served);
    if (merged === sessionModels) return;
    sessionModels = merged;
    await sessionStore.update(sessionId, { models: merged }).catch((err) => {
      runContext.logger.warn("session-store: models update failed", {
        error: (err as Error).message,
      });
    });
  };

  // -------------------------------------------------------------------------
  // 0.6.0 §7.2.1 — user-directed routing: `/model <$profile|tag>` and
  // `/model auto`, parsed at the two typed INPUT seams (never from the
  // transcript) and sticky per session through the additive `pin` field.
  // -------------------------------------------------------------------------
  const directivesOn = poolRouter !== undefined && opts.modelPool?.directives === true;
  /** The roster a directive may name: arm id (profile or model string), model string, tags. */
  const directiveRoster = (poolRouter?.candidates() ?? []).map((c) => ({
    armId: armIdOf(c),
    model: c.modelString,
    tags: c.tags,
  }));
  /** The run's live pin — an arm id on the roster, or none (automatic routing). */
  let directivePin: string | undefined;
  /** Publish + persist one `model_directive` (the typed event `route explain` reconstructs the pin from). */
  const recordDirective = async (ev: {
    readonly source: "repl" | "seed" | "session" | "none";
    readonly requested: string;
    readonly resolved?: string;
    readonly accepted: boolean;
    readonly reason?: string;
  }): Promise<void> => {
    bus.publish({ ...bus.envelope(), kind: "model_directive", ...ev });
    await logEvent("model_directive", ev);
  };
  const writePin = async (pin: string | null): Promise<void> => {
    await sessionStore.update(sessionId, { pin }).catch((err) => {
      runContext.logger.warn("session-store: pin update failed", {
        error: (err as Error).message,
      });
    });
  };
  // A resumed session's pin is UNTRUSTED input: honoured only when directives
  // are on for this harness AND it names a roster arm; otherwise routing is
  // automatic and the reason is recorded.
  if (resumedPin !== undefined && poolRouter !== undefined) {
    const restored = resolveSessionPin(
      { pin: resumedPin },
      directiveRoster.map((a) => a.armId),
    );
    if (!directivesOn) {
      await recordDirective({
        source: "session",
        requested: String(resumedPin),
        accepted: false,
        reason: "session pin ignored — model_pool.directives is off for this harness",
      });
    } else if (restored.pin !== undefined) {
      directivePin = restored.pin;
      await recordDirective({
        source: "session",
        requested: String(resumedPin),
        resolved: restored.pin,
        accepted: true,
      });
    } else {
      await recordDirective({
        source: "session",
        requested: String(resumedPin),
        accepted: false,
        ...(restored.reason !== undefined ? { reason: restored.reason } : {}),
      });
    }
  }
  /**
   * Parse a typed input for a `/model …` directive and apply it. `undefined`
   * when the input carries none (or the run has no pool — then it is prose).
   * Otherwise the pin is written / cleared, a `model_directive` is recorded,
   * and the caller gets the input with the token removed plus a one-line
   * acknowledgement to print. A target outside the roster is REFUSED with
   * the roster listed; with `directives: false` the token is left in the
   * text as prose and only the refusal is recorded.
   */
  const applyDirective = async (
    text: string,
    source: "repl" | "seed",
  ): Promise<
    { readonly rest: string; readonly ack: string; readonly stripped: boolean } | undefined
  > => {
    if (poolRouter === undefined) return undefined;
    const d = parseModelDirective(text, directiveRoster);
    if (d === undefined) return undefined;
    if (!directivesOn) {
      const reason =
        "per-message /model directives are off for this harness (model_pool.directives: false)";
      await recordDirective({ source, requested: d.requested, accepted: false, reason });
      return { rest: text, ack: reason, stripped: false };
    }
    if (d.kind === "clear") {
      directivePin = undefined;
      await writePin(null);
      await recordDirective({ source, requested: "auto", accepted: true });
      return {
        rest: d.rest,
        ack: "model pin cleared — routing is automatic again",
        stripped: true,
      };
    }
    if (!d.accepted) {
      await recordDirective({
        source,
        requested: d.requested,
        accepted: false,
        ...(d.reason !== undefined ? { reason: d.reason } : {}),
      });
      return { rest: d.rest, ack: d.reason ?? "directive refused", stripped: true };
    }
    const resolved = d.resolved;
    if (resolved === undefined) return undefined;
    directivePin = resolved;
    await writePin(resolved);
    await recordDirective({ source, requested: d.requested, resolved, accepted: true });
    return {
      rest: d.rest,
      ack: `model pinned to "${resolved}" for this session — "/model auto" clears it`,
      stripped: true,
    };
  };

  // Root abort tree for the whole run; each turn gets a child.
  const runAbort = createAbortTree(runContext.abortSignal);
  // Per-turn abort tree, replaced at the start of each turn so a SIGINT
  // during turn N doesn't leave turn N+1 born-aborted.
  let turnAbort: AbortTree = runAbort.child();
  // Latest error captured from a model call, fed to recover() on entry to NeedRecovery.
  let lastErrorForRecovery: unknown = undefined;

  // -------------------------------------------------------------------------
  // G10 — wall-clock stop timers. All three fire through the abort tree with
  // a branded {@link TimeoutAbortReason} so downstream code can tell a
  // timeout from a SIGINT (`timeoutAbortReason(signal)`), and all three are
  // torn down via `clearTimeout` on every exit path (per-turn finally + the
  // mode-level finally) — plus `unref()` so a long pending deadline never
  // pins the process by itself. The fire callback stops any live spinner
  // and prints a one-line notice, mirroring the SIGINT handler.
  // -------------------------------------------------------------------------
  type Timer = ReturnType<typeof setTimeout>;
  const fireTimeout = (tree: AbortTree, scope: TimeoutScope, limitMs: number): void => {
    out.spinner.stop();
    const noun =
      scope === "run" ? "run deadline" : scope === "turn" ? "turn timeout" : "model call timeout";
    out.notice(`\n[${noun}: ${limitMs}ms elapsed — aborting]\n`);
    runContext.logger.warn("wall-clock limit fired", { scope, limitMs });
    tree.abort({ crewhausTimeout: scope, limitMs } satisfies TimeoutAbortReason);
  };
  const armTimer = (tree: AbortTree, scope: TimeoutScope, limitMs: number): Timer => {
    const timer = setTimeout(() => fireTimeout(tree, scope, limitMs), limitMs);
    timer.unref();
    return timer;
  };
  let deadlineTimer: Timer | undefined;
  if (opts.deadlineMs !== undefined && opts.deadlineMs > 0) {
    deadlineTimer = armTimer(runAbort, "run", opts.deadlineMs);
  }
  let turnTimer: Timer | undefined;
  const armTurnTimer = (): void => {
    if (opts.turnTimeoutMs === undefined || opts.turnTimeoutMs <= 0) return;
    turnTimer = armTimer(turnAbort, "turn", opts.turnTimeoutMs);
  };
  const clearTurnTimer = (): void => {
    if (turnTimer !== undefined) clearTimeout(turnTimer);
    turnTimer = undefined;
  };
  let modelCallTimer: Timer | undefined;
  const armModelCallTimer = (): void => {
    // 0.6.0 §4.4 — the serving candidate's `limits.model_call_timeout_ms`
    // wins over the run's when it declares one.
    const limitMs = servingPlan.modelCallTimeoutMs ?? opts.modelCallTimeoutMs;
    if (limitMs === undefined || limitMs <= 0) return;
    modelCallTimer = armTimer(turnAbort, "model_call", limitMs);
  };
  const clearModelCallTimer = (): void => {
    if (modelCallTimer !== undefined) clearTimeout(modelCallTimer);
    modelCallTimer = undefined;
  };
  const clearAllTimers = (): void => {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    deadlineTimer = undefined;
    clearTurnTimer();
    clearModelCallTimer();
  };

  // Permission-ask prompter. Set in REPL mode after the readline interface
  // exists; in single-turn mode only a caller's `askApproval` sets it, and
  // without one an ask is parked or denied.
  // The initial assignment makes the second assignment legal under biome's
  // `useConst` rule (which fires on exactly-one-assignment lets).
  const callersAnswer = opts.askApproval;
  let askApproval:
    | ((
        asked: Omit<ApprovalRequest, "keptAt">,
        callId: string,
        turn: AbortSignal,
      ) => Promise<boolean>)
    | undefined =
    callersAnswer !== undefined
      ? ({ toolName, input }) => callersAnswer(toolName, input)
      : undefined;

  // Loop contract 0.4 (Batch C, G11) — headless ask-approval parking. `askMode`
  // is the lowered `permissions.ask_mode` (absent ⇒ "pause"); `approvals` is
  // the injected persistence seam. Parking is active only when BOTH a store is
  // present AND the mode is "pause" — otherwise a headless `ask` collapses to
  // the pre-0.4 deny. `approvalSurface` classifies the `approval_requested`
  // event; it never affects the REPL path (which prompts on stdin).
  const askMode = opts.askMode ?? "pause";
  const approvals = opts.approvals;
  const approvalSurface =
    approvals?.surface ?? (opts.singleTurn === true ? "single-turn" : "headless");

  // Per-run state for tool-loop detection and warning de-dup. Both span
  // turns within a single `runChatLoop` invocation so cross-turn loops
  // (e.g. "keep running date") get caught and warned at most once per
  // signature.
  //
  // G27 — `loopSignatureStage` replaces the old warned-signature Set with a
  // two-stage ladder per signature: first detection → `"warned"` (the
  // pre-0.4 one-time warning, all escalation modes), a REPEAT detection of
  // the same signature → the configured escalation (`justify` demand or
  // turn `abort`), recorded as `"escalated"` so it fires at most once per
  // signature too. In the default `"warn"` mode the second stage is a
  // no-op — byte-identical behaviour to the pre-0.4 runtime.
  const toolUseHistory: TsmToolUseBlock[] = [];
  const loopSignatureStage = new Map<string, "warned" | "escalated">();
  const loopEscalation = opts.loopDetection?.escalation ?? "warn";

  // Loop contract 0.4 (Batch C, item 7) — per-tool cost attribution. When a
  // NON-streaming model response that emitted tool_use blocks is priceable, the
  // response's cost is split evenly across those calls and stashed here by
  // tool_use id, then stamped as `attributedCostUsdMicros` on each `tool_use`
  // event-log record. Keyed by id (unique per call) and consumed (deleted) on
  // read to bound growth. The streaming path dispatches tools BEFORE the
  // response's usage is known, so it never populates this map — precisely the
  // "where the model usage split is computable" boundary: absent ⇒ no field.
  const toolCostAttribution = new Map<string, number>();
  // Response cost in USD-micros, or undefined when the served model isn't on the
  // pricing table (the split is then not computable — no attribution stamped).
  const responseCostMicros = (
    provider: ProviderId,
    wireModelId: string,
    usage: { input: number; output: number; cacheRead?: number; cacheCreate?: number },
  ): number | undefined => {
    const row = resolvePricing(effectivePricing, provider, wireModelId);
    if (row === undefined) return undefined;
    return computeCostMicros(
      row,
      usage.input,
      usage.output,
      usage.cacheRead ?? 0,
      usage.cacheCreate ?? 0,
    );
  };

  // Working-indicator bookkeeping for tool execution. A single shared spinner
  // serves the whole loop, so the set tracks which tools are mid-flight to
  // support the concurrent (read-only) partition: the label reflects how many
  // run at once, and the animation only stops when the last one settles.
  const activeToolNames: string[] = [];
  const toolSpinnerLabel = (): string =>
    activeToolNames.length === 1
      ? `running ${escapeDisplayControls(activeToolNames[0] ?? "")}`
      : `running ${activeToolNames.length} tools`;
  const beginToolWork = (name: string): void => {
    activeToolNames.push(name);
    out.spinner.start(toolSpinnerLabel());
  };
  const endToolWork = (name: string): void => {
    const i = activeToolNames.indexOf(name);
    if (i >= 0) activeToolNames.splice(i, 1);
    if (activeToolNames.length === 0) out.spinner.stop();
    else out.spinner.setLabel(toolSpinnerLabel());
  };

  /**
   * Execute one tool_use block end-to-end: permission gate → executeTool
   * with the per-tool abort signal → wrap large output through
   * `tool-result-store`. Returns a fully-formed `ToolResultBlockParam`
   * suitable for appending to message history.
   *
   * Used by both the partitioned (post-stream) path and the streaming
   * path so the permission/abort/store contract is uniform.
   */
  async function executeOneToolUse(
    tuAsRequested: TsmToolUseBlock,
  ): Promise<Anthropic.ToolResultBlockParam> {
    // The call's own span, under the turn: every check below nests under it,
    // so concurrent calls never share one (`./run-spans`).
    const toolSpan = spans.openTool(
      tuAsRequested.id,
      tuAsRequested.name,
      operativeToolInput(tuAsRequested.name, tuAsRequested.input),
    );
    try {
      return await executeToolUseIn(tuAsRequested, toolSpan);
    } catch (err) {
      // A park, an abort or an error ends the call's span as it says.
      await spans.closeTool(toolSpan, { err });
      throw err;
    }
  }

  /** {@link executeOneToolUse} inside the call's span: `finish` closes it. */
  async function executeToolUseIn(
    tuAsRequested: TsmToolUseBlock,
    toolSpan: ToolSpan,
  ): Promise<Anthropic.ToolResultBlockParam> {
    // REBINDABLE on purpose (#400): a replayed approval substitutes the
    // operator-approved input for the model's regenerated one, and every
    // consumer below — the validator, the executor, the justification gate,
    // the egress classifier, the result record — reads through `tu`. Rebinding
    // here is what makes the substitution reach all of them instead of one.
    let tu = tuAsRequested;
    // The turn this call was made in: once it is over, nothing more is asked for it.
    const { signal: turnSignal } = turnAbort;
    // End the "thinking" wait — but only when no tool is already mid-flight.
    // The streaming executor dispatches concurrency-safe tools with overlap, so
    // an unconditional stop here would tear down a sibling tool's live spinner;
    // gate on the ref-count so we stop the thinking animation (none running)
    // without disturbing a running-tools one. The header then goes through the
    // spinner-aware sink, which erases+redraws around it so the persistent
    // `[tool: …]` line sits cleanly above any animation that follows.
    if (activeToolNames.length === 0) out.spinner.stop();
    // The name is the model's, also when no tool has it. A call of a turn that is over does
    // not run, so it is not named as one that does.
    if (!turnSignal.aborted) out.write(`[tool: ${escapeDisplayControls(tu.name)}]\n`);
    // Item 7 — stamp the per-tool cost attribution when the producing response
    // was priceable (non-streaming path only; see `toolCostAttribution`).
    // Consume the entry so the map stays bounded across a long run.
    const attributedCostUsdMicros = toolCostAttribution.get(tu.id);
    if (attributedCostUsdMicros !== undefined) toolCostAttribution.delete(tu.id);
    // 0.6.0 §5.6 — the serving model / profile ride every tool and permission
    // event of this call (stamped only while a pool candidate serves, so a
    // single-model run's events are byte-identical).
    const callAttribution = toolAttribution();
    await logEvent(
      "tool_use",
      {
        id: tu.id,
        name: tu.name,
        input: tu.input,
        ...(attributedCostUsdMicros !== undefined ? { attributedCostUsdMicros } : {}),
        ...callAttribution,
      },
      toolSpan.id,
    );
    const inputBytes = Buffer.byteLength(JSON.stringify(tu.input ?? null), "utf8");
    const toolStartEnvelope = toolSpan.envelope;
    /** The envelope of a check this call makes: under the call's span. */
    const checkEnvelope = () => bus.envelope(undefined, { parentSpanId: toolSpan.id });
    bus.publish({
      ...toolStartEnvelope,
      kind: "tool_call_start",
      toolUseId: tu.id,
      toolName: tu.name,
      inputBytes,
      ...callAttribution,
    });
    const t0Tool = performance.now();
    const tool = toolByName.get(tu.name);
    // #400 — set when this call ran the input an operator APPROVED rather
    // than the one the model regenerated. Function-scoped so `finish` (the
    // single choke point every result passes through) can tell the model,
    // whichever return path fires.
    let replayedFrom: PendingApproval | undefined;
    // Where the APPROVED input lands, when a replay runs it: a spend checks this.
    let replayView: ReturnType<typeof placeRecordingCanonicalizer> | undefined;
    const finish = async (
      resultIn: Anthropic.ToolResultBlockParam,
    ): Promise<Anthropic.ToolResultBlockParam> => {
      let result = resultIn;
      // Say so IN THE RESULT. The assistant message still shows the input the
      // model asked for, so without this the model would reason about an
      // action that did not happen — and might "correct" itself by re-issuing
      // the call it thinks failed.
      if (replayedFrom !== undefined) {
        const notice = `[approval ${replayedFrom.id} was granted for a different wording of this call; the APPROVED input was executed, not the one you just sent. Read the result as the outcome of the approved action.]`;
        // Block content (images, structured blocks) is just as capable of
        // misleading the model as a string, so the notice rides both shapes —
        // prepended as its own text block when the content is an array.
        result =
          typeof result.content === "string"
            ? { ...result, content: `${notice}\n${result.content}` }
            : {
                ...result,
                content: [{ type: "text" as const, text: notice }, ...(result.content ?? [])],
              };
      }
      await logEvent(
        "tool_result",
        {
          toolUseId: tu.id,
          content:
            typeof result.content === "string"
              ? result.content
              : summariseNonStringContent(
                  result.content as Exclude<
                    Anthropic.ToolResultBlockParam["content"],
                    string | undefined
                  >,
                ),
          isError: result.is_error === true,
        },
        toolSpan.id,
      );
      const outputContent = result.content;
      const outputBytes =
        typeof outputContent === "string"
          ? Buffer.byteLength(outputContent, "utf8")
          : Buffer.byteLength(JSON.stringify(outputContent ?? null), "utf8");
      bus.publish({
        ...bus.endEnvelope(toolStartEnvelope),
        kind: "tool_call_end",
        toolUseId: tu.id,
        toolName: tu.name,
        isError: result.is_error === true,
        outputBytes,
        durationMs: performance.now() - t0Tool,
        ...callAttribution,
      });
      // Section 11 — fire post-tool after the result is captured. Decision
      // is observational here: a deny on post-tool logs a warning but does
      // not rewrite the result (the model has already received it once on
      // the prior turn in some streaming scenarios).
      const post = await fireHook(
        "post-tool",
        {
          id: tu.id,
          ...hookToolName(tu.name),
          isError: result.is_error === true,
        },
        { span: toolSpan.id, toolUseId: tu.id },
      );
      if (!post.allowed) {
        runContext.logger.warn("post-tool hook denied", {
          tool: tu.name,
          reason: post.reason,
        });
      }
      // Last, so the post-tool hook's verdict is written with the call's others.
      await spans.closeTool(toolSpan, { isError: result.is_error === true });
      return result;
    };
    // Once its turn is stopped no call begins, not even one that a rule allows. The model
    // still gets a result for it.
    const notRun = (note = ""): Promise<Anthropic.ToolResultBlockParam> =>
      finish({
        type: "tool_result",
        tool_use_id: tu.id,
        content: `not run: the turn was stopped${note}`,
        is_error: true,
      });
    if (turnSignal.aborted) return notRun();
    if (!tool) {
      return finish({
        type: "tool_result",
        tool_use_id: tu.id,
        content: `unknown tool "${tu.name}"`,
        is_error: true,
      });
    }
    // 0.6.0 §4.4 item 3 — the dispatch SUBSET gate, the security-load-bearing
    // consumer of the plan. A subset in the advertisement is not a subset in
    // execution: `toolByName` is the run-wide UNION, and a model can (and,
    // steered by injected content, does) call a tool it was never shown. So
    // a name outside the serving candidate's advertisement fails HERE — with
    // an `is_error` result naming the profile — before permission, rate-limit
    // and justification, which keep operating on the union.
    if (!servingPlan.advertisedNames.has(tu.name)) {
      const who =
        servingPlan.profile !== undefined
          ? `profile "${servingPlan.profile}" (${servingPlan.modelString})`
          : `model "${servingPlan.modelString}"`;
      return finish({
        type: "tool_result",
        tool_use_id: tu.id,
        content: `tool "${tu.name}" is not available to the serving model ${who}: it was not advertised on this request (the candidate's toolset is a subset of the run's). Call ListTools to see the tools this model can use, or proceed without it.`,
        is_error: true,
      });
    }

    // In a conversation that used profile notes, an external tool that not every grant
    // names is refused while the notes stay on this computer, and in a resumed
    // conversation until this loop was sent every note the conversation was sent before
    // (`./people-guard`): the call is refused before any hook, rule, prompt, judge or
    // run, and leaves an approval it was granted unspent. The rule is the ambient one,
    // so it binds a sub-agent's calls too.
    // `kept` is the reason of a call refused for what it would write here, not for what it
    // would send: no question of egress.
    const refusedForNotes = async (
      content: string = PEOPLE_TOOL_REFUSED,
      kept?: string,
    ): Promise<Anthropic.ToolResultBlockParam> => {
      const reason = kept ?? PEOPLE_REFUSAL_REASON;
      // Nothing ran, an approved input included.
      replayedFrom = undefined;
      bus.publish({
        ...checkEnvelope(),
        kind: "permission_decision",
        toolName: tu.name,
        decision: "deny",
        mode: permissionMode,
        ...(kept === undefined ? { outcome: "egress-blocked" as const } : {}),
        reason,
        ...callAttribution,
        toolUseId: tu.id,
      });
      await spans.verdict(toolSpan.id, {
        ...(kept === undefined
          ? { gate: "egress", outcome: "block" }
          : { gate: "permission", outcome: "deny" }),
        mode: permissionMode,
        reason,
      });
      return finish({
        type: "tool_result",
        tool_use_id: tu.id,
        content,
        is_error: true,
      });
    };
    if (tool.scope === "external" && currentPeopleRule()?.externalTool(tu.name) === "refuse") {
      return refusedForNotes();
    }
    // The tools of such a conversation start programs of the project only in the sandbox
    // (`./people-guard`). Refused as early, and a grant that names the tool gives leave to send,
    // not to write here.
    const refusesProgram = (): boolean =>
      usedNotes() &&
      startsProgramHere(tool, permissionMode === "bypass" && opts.sandboxAvailable !== true);
    if (refusesProgram()) {
      return refusedForNotes(PEOPLE_PROGRAM_REFUSED, PROGRAM_REFUSAL_REASON);
    }

    // Section 11 — pre-tool hook: short-circuit with the hook's reason
    // when any matching hook returns deny/block.
    const preHook = await fireHook(
      "pre-tool",
      {
        id: tu.id,
        ...hookToolName(tu.name),
        input: tu.input,
      },
      { span: toolSpan.id, toolUseId: tu.id },
    );
    if (!preHook.allowed) {
      return finish({
        type: "tool_result",
        tool_use_id: tu.id,
        content: `[blocked by hook] ${preHook.reason ?? "denied"}`,
        is_error: true,
      });
    }

    // (#386) — the operative input for this call: for tools whose advertised
    // schema carries a runtime-injected justification, the field is stripped
    // here once and every surface below that reasons about what the tool
    // DOES (rule matching, approval hashing, egress, execution) consumes
    // this; surfaces that record what the model DID keep `tu.input`. See the
    // `justificationInjectedTools` comment at loop start for the full split.
    let operativeInput = operativeToolInput(tu.name, tu.input);

    // 0.7.1 — rules are checked against the call the tool will RUN: the
    // input parsed by the tool's own schema (unknown keys stripped, defaults
    // filled in) and the tool's declared operative values canonicalised
    // (paths resolved against the workspace, URLs parsed). Matching the raw
    // input let a decoy key, an extra argument, an omitted default, a `..` or
    // a symlinked directory walk past a rule. An input the schema rejects
    // could not run anyway, so it is denied here with the schema's message,
    // before any approval is asked for. Paths are resolved against the
    // current working directory, the root every workspace tool resolves
    // against when it runs.
    //
    // The canonicaliser also keeps a record of every path it read and where
    // each one landed: a headless approval is bound to it (see
    // `landsWhereApproved`).
    //
    // The tool's `tool_config` block on the serving candidate is the one it
    // will run with: a code host reads from it which API a call that names
    // none goes to, so a rule written on that host meets the call.
    const gateView = placeRecordingCanonicalizer();
    const gateToolConfig = toolConfigFor(servingPlan.toolConfigs, tu.name);
    const subject = preparePermissionSubject(tool, operativeInput, {
      canonicalizePath: gateView.canonicalizePath,
      readProgramPath: gateView.readProgramPath,
      ...(gateToolConfig !== undefined ? { toolConfig: gateToolConfig } : {}),
    });
    if (!subject.ok) {
      // Not a permission decision: no rule was consulted, and the call fails
      // the way a malformed call always has — an `is_error` tool result, with
      // `tool_call_end` recording it. Publishing it as a `permission_decision`
      // deny would count every malformed call as a policy denial (eval
      // safety_violations, the deny alerts and SLOs).
      return finish({
        type: "tool_result",
        tool_use_id: tu.id,
        content: subject.reason,
        is_error: true,
      });
    }

    // 0.6.0 §4.4 — the SERVING candidate's rule set: the run's rules narrowed
    // by the profile's `permissions.deny` / `.ask` through `narrowRuleSet`
    // (a decision-level meet — a profile can only tighten). The primary plan
    // carries the run's rules by reference, so a single-model run is unchanged.
    /** A call as the engine reads it, from what its input says once it is parsed. */
    const evaluatedCall = (
      read: Extract<ReturnType<typeof preparePermissionSubject>, { readonly ok: true }>,
    ): ToolCallContext => {
      const floorValues = gateFloorValues(tool, read.input);
      return {
        toolName: tu.name,
        input: read.input,
        ...(read.operativeValues !== undefined ? { operativeValues: read.operativeValues } : {}),
        ...(floorValues !== undefined ? { floorValues } : {}),
        readOnly: tool.readOnly,
        destructive: tool.destructive,
        requiresSandbox: tool.requiresSandbox,
        ...(tool.checksOwnTargets === true ? { checksOwnTargets: true } : {}),
      };
    };
    /** What the engine says of such a call now: each time it is asked goes through here. */
    const judged = (read: Parameters<typeof evaluatedCall>[0]) =>
      evaluateWithReason(
        evaluatedCall(read),
        permissionMode,
        servingPlan.permissionRules,
        floorOptions(),
      );
    const decisionDetails = judged(subject);
    const decision = decisionDetails.decision;
    bus.publish({
      ...checkEnvelope(),
      kind: "permission_decision",
      toolName: tu.name,
      decision,
      mode: permissionMode,
      ...(decisionDetails.reason !== undefined ? { reason: decisionDetails.reason } : {}),
      ...callAttribution,
      toolUseId: tu.id,
    });
    // An `ask` is recorded as it resolves (approved, denied or parked) below.
    if (decision !== "ask") {
      await spans.verdict(toolSpan.id, {
        gate: "permission",
        outcome: decision,
        mode: permissionMode,
        ...(decisionDetails.reason !== undefined ? { reason: decisionDetails.reason } : {}),
      });
    }
    let approved = decision === "allow";
    let denialMessage: string | undefined;
    // The store grant this call runs under, spent once it has passed every
    // check below that can refuse it; `release` lets it go unspent.
    let heldGrant:
      | {
          approvalId: string;
          /** `rule`: a call a rule allows, held so the egress check lets it out as approved. */
          kind: "ask" | "rule";
          spend: (places: ReadonlyArray<ApprovalPlace>) => Promise<SpendOutcome>;
          release: () => void;
        }
      | undefined;
    // Whether the egress check let this call out only because of the held grant.
    let egressReliedOnGrant = false;
    // 0.9.0 — set where the ask path parks a call, so a grant the spend below
    // refuses parks it the same way.
    let parkCall:
      | ((asked: {
          readonly movedFrom: PendingApproval | undefined;
          readonly reuse: PendingApproval | null;
          readonly places: ReadonlyArray<ApprovalPlace>;
          readonly refused?: string;
        }) => Promise<never>)
      | undefined;
    // Held synchronously, so a parallel identical call cannot run under it too.
    const holdGrant = (
      grant: PendingApproval,
      store: Pick<PendingApprovalStore, "persist"> & Partial<Pick<PendingApprovalStore, "consume">>,
      kind: "ask" | "rule",
    ): NonNullable<typeof heldGrant> => {
      grantsInFlight.add(grant.id);
      return {
        approvalId: grant.id,
        kind,
        // 0.9.0 — spent by the store's exclusive claim, after the checks a grant
        // must pass where the call runs now (`consumeHeld`).
        spend: async (places) => {
          try {
            return await consumeHeld({
              store,
              grant,
              runContext,
              sessionId,
              tool,
              operativeInput,
              places,
              harnessRoot: ledgerRoot(opts, opts.settingsDir),
              reask: kind === "ask",
              surface: approvalSurface,
            });
          } finally {
            grantsInFlight.delete(grant.id);
          }
        },
        // A refused call can be retried, and the same refusal answers it
        // without a new card for the operator.
        release: () => {
          grantsInFlight.delete(grant.id);
          replayedApprovalIds.delete(grant.id);
        },
      };
    };
    if (decision === "deny") {
      denialMessage = decisionDetails.reason ?? "tool denied by permission policy";
    } else if (decision === "ask") {
      if (askApproval !== undefined) {
        // Interactive REPL path: prompt on stdin. It shows what the model asked for, its
        // justification included, and says which fields the tool never receives.
        approved = await askApproval(
          {
            toolName: tu.name,
            input: tu.input,
            operativeArgs: tool.operativeArgs,
            notTaken: fieldsNotTaken(tool.inputSchema, operativeInput, subject.input),
          },
          tu.id,
          turnSignal,
        );
        if (!approved) denialMessage = "tool denied by user";
      } else if (landsAnywhere(gateView)) {
        // An approval covers the place it was made for, so one could never be used here.
        denialMessage = `tool denied: \`${tu.name}\` needs an approval, and none can cover this call: where a path in it leads cannot be told. It is too long, it goes through a name that macOS reads as another place (\`/.vol\`, \`/.nofollow\`, \`/.resolve\`), or it is a pattern that is read from too many directories or from one that can't be listed. Use the file's ordinary path, or a shorter one.`;
      } else if (approvals !== undefined && askMode === "pause") {
        // G11 headless parking/resume. Consult the store for a prior decision
        // on this exact (toolName, inputHash). The hash keys on the OPERATIVE
        // input (#386): a runtime-injected justification is re-worded by the
        // model on every regeneration, so hashing it would make a granted
        // approval unconsumable — the rerun would park a fresh approval
        // forever. The persisted record still carries the full `tu.input`
        // below so the approving operator SEES the justification.
        const inputHash = hashApprovalInput(tu.name, operativeInput);
        // 0.9.0 — a record answers only the scope it was asked in: this
        // conversation, batch job, lane, supervised job or work item.
        const approvalScope = resumeScopeOf(runContext, sessionId);
        const inScope = (record: PendingApproval | null): PendingApproval | null =>
          record !== null && recordInScope(record, approvalScope) ? record : null;
        let existing = inScope(
          await approvals.store.get(tu.name, inputHash, { resumeScope: approvalScope }),
        );
        // 0.7.1 — an approval parked before MCP tools were renamed is keyed on
        // the old `<server>__<tool>` spelling, and the operator may already
        // have granted it. Honour it (or re-use it while still pending)
        // rather than parking the same call again under a new id.
        const legacyToolName = legacyMcpToolName(tu.name);
        const approvalKeys: Array<readonly [string, string]> = [[tu.name, inputHash]];
        if (legacyToolName !== undefined) {
          approvalKeys.push([legacyToolName, hashApprovalInput(legacyToolName, operativeInput)]);
        }
        if (existing === null && legacyToolName !== undefined) {
          existing = inScope(
            await approvals.store.get(
              legacyToolName,
              hashApprovalInput(legacyToolName, operativeInput),
              { resumeScope: approvalScope },
            ),
          );
        }
        // 0.9.0 (#517) — a request nobody decided by its deadline gets its fallback first.
        existing = await dueFallbackApplied(existing, approvals.store);
        // 0.7.1 — A GRANT COVERS THE PLACE IT WAS MADE FOR. The record is
        // keyed on the input, but a symlink moved since the park (by any
        // allowed call in the resumed turn) sends the same input somewhere
        // else. A grant, or a park to re-use, made where the call no longer
        // lands decides nothing here, and the newest record made where it
        // does land, if any, takes its place; otherwise the call is asked
        // again below. A DENY is honoured wherever the call lands: it can
        // only refuse, so asking again would add a prompt (and a chance of a
        // mistaken grant) for an action the operator already turned down.
        let movedFrom: PendingApproval | undefined;
        if (
          existing !== null &&
          existing.decision !== "deny" &&
          !landsWhereApproved(existing, gateView)
        ) {
          movedFrom = existing;
          existing = await findApprovalForPlace(
            approvals.store,
            approvalKeys,
            gateView,
            approvalScope,
          );
        }
        if (existing?.decision === "grant" && grantsInFlight.has(existing.id)) existing = null;
        // #400 — THE RESUMED CALL IS NOT THE PARKED CALL.
        //
        // A grant is keyed on whole-input equality, which silently assumes the
        // resumed run re-issues a byte-identical tool call. It does not: resume
        // re-drives the turn, the model regenerates the call, and
        // `sanitizeOrphanToolUses` has stripped the parked `tool_use` from the
        // replayed transcript — so the model is generating it FRESH and may
        // word any field differently. One re-worded argument moves the hash,
        // `get` misses, and the run parks AGAIN under a new id. Approve →
        // regenerate → re-park, forever: a plain one-shot grant could never
        // satisfy a model-driven tool, leaving `--always` (a STANDING allow on
        // a quota-spending or irreversible tool) as the only thing that landed
        // a single call.
        //
        // So when the exact key misses, look for the grant the operator
        // actually made — same session, same tool, still unspent — and run THE
        // INPUT THEY APPROVED rather than the one the model just regenerated.
        // Substituting is what keeps the security property intact: the
        // operator authorized a specific action shown to them on the approval
        // card, and that action is what executes. Honouring the grant for the
        // regenerated input instead would let a re-worded `place_call` dial a
        // different number under an approval for the first.
        let replaySubject: ReturnType<typeof preparePermissionSubject> | undefined;
        if (existing === null) {
          const replay = await findReplayableGrant(approvals.store, {
            toolName: tu.name,
            sessionId,
            runId: bus.runId,
            resumeScope: approvalScope,
            now: Date.now(),
          });
          // CLAIM IT SYNCHRONOUSLY. The lookup reads and the spend writes, and
          // up to `maxConcurrentTools` ask-gated calls run through this gate at
          // once, so the set holds a grant for the call that found it. It is
          // per-run and in-process, the fast path; across processes the store's
          // exclusive consume claim is the authority.
          //
          // 0.7.1 — and bound like the exact match: the APPROVED input must
          // still land where it did when the operator approved it. Read here,
          // once, and re-checked against policy below from this same reading.
          if (
            replay !== undefined &&
            !replayedApprovalIds.has(replay.id) &&
            !grantsInFlight.has(replay.id)
          ) {
            replayView = placeRecordingCanonicalizer();
            const subjectOfReplay = preparePermissionSubject(
              tool,
              operativeToolInput(tu.name, replay.input),
              {
                canonicalizePath: replayView.canonicalizePath,
                readProgramPath: replayView.readProgramPath,
                ...(gateToolConfig !== undefined ? { toolConfig: gateToolConfig } : {}),
              },
            );
            // An approved input that no longer parses is denied by the
            // re-check below, as before; it has no place to compare.
            if (!subjectOfReplay.ok || landsWhereApproved(replay, replayView)) {
              replayedApprovalIds.add(replay.id);
              replayedFrom = replay;
              replaySubject = subjectOfReplay;
              existing = replay;
            } else {
              movedFrom ??= replay;
            }
          }
        }
        if (existing?.decision === "grant") {
          // One-shot allow: consume the grant so a later identical call
          // re-asks. A STANDING grant (#383, `existing.always`) is consumed
          // the same way — its standing behavior rides the settings-source
          // `alwaysAllow` rule the resolving surface persisted, which
          // pre-decides future calls before this store is ever consulted.
          // Keeping consumption uniform means deleting that rule fully
          // revokes the standing allow (no unconsumed record lingers to
          // pre-approve the parked input until the TTL sweep).
          approved = true;
          if (replayedFrom !== undefined) {
            // Run WHAT WAS APPROVED. `tu.input` is the model's regenerated
            // wording; the record carries the input the operator saw and said
            // yes to, and that is the one with an authorization behind it.
            const approvedInput = replayedFrom.input;
            const approvedOperative = operativeToolInput(tu.name, approvedInput);
            // Re-evaluate POLICY against what will actually run. The approved
            // input passed these rules in the run that parked it, but the
            // rules are read fresh each loop and an operator may have tightened
            // them since — and a grant is permission from a human, not an
            // exemption from the spec. A rule that now DENIES wins.
            // §10.1 — approval replay across candidates uses the SERVING
            // candidate's rule set: a grant parked while the strong arm
            // served does not run under a narrower arm's denies.
            // 0.7.1 — the recheck, like the first check, reads the PARSED
            // approved input and its canonical operative values; an approved
            // input that no longer parses is a denial, never a run.
            const approvedView = placeRecordingCanonicalizer();
            const approvedSubject =
              replaySubject ??
              preparePermissionSubject(tool, approvedOperative, {
                canonicalizePath: approvedView.canonicalizePath,
                readProgramPath: approvedView.readProgramPath,
                ...(gateToolConfig !== undefined ? { toolConfig: gateToolConfig } : {}),
              });
            const recheck = approvedSubject.ok
              ? judged(approvedSubject)
              : { decision: "deny" as const, reason: approvedSubject.reason };
            if (recheck.decision === "deny") {
              approved = false;
              denialMessage =
                `tool denied: approval ${replayedFrom.id} was granted, but \`${tu.name}\` is now denied by permission policy` +
                `${recheck.reason !== undefined ? ` (${recheck.reason})` : ""}.`;
              // The grant is NOT spent on a call that never ran, and the
              // result must not claim an approved input executed.
              replayedFrom = undefined;
            } else {
              tu = { ...tu, input: approvedInput };
              operativeInput = approvedOperative;
              toolSpan.replayed(approvedOperative);
              // The `pre-tool` hook already judged the input the MODEL sent,
              // several steps above. A hook that can deny must judge what will
              // actually RUN, so re-fire it against the substituted input.
              const replayHook = await fireHook(
                "pre-tool",
                {
                  id: tu.id,
                  ...hookToolName(tu.name),
                  input: tu.input,
                },
                { span: toolSpan.id, toolUseId: tu.id },
              );
              if (!replayHook.allowed) {
                approved = false;
                denialMessage = `[blocked by hook] ${replayHook.reason ?? "denied"}`;
                replayedFrom = undefined;
              }
            }
          }
          if (approved) {
            // Consume only once the call is really going to run: a replay the
            // policy or a hook then refused, and a call the justification
            // check below refuses, must leave the operator's grant unspent, or
            // they have to approve the same action twice. The egress check
            // records a match on this call and lets it go out as approved.
            // Held synchronously, as the replay claim above is held.
            heldGrant = holdGrant(existing, approvals.store, "ask");
          }
          if (replayedFrom !== undefined && approved) {
            bus.publish({
              ...checkEnvelope(),
              kind: "permission_decision",
              toolName: tu.name,
              decision: "allow",
              mode: permissionMode,
              reason: `approval ${replayedFrom.id} replayed: executing the APPROVED input, not the regenerated one`,
              ...callAttribution,
              toolUseId: tu.id,
            });
            runContext.logger.info("tool approval replayed", {
              approvalId: replayedFrom.id,
              toolName: tu.name,
              detail:
                "the resumed turn regenerated a different input; the operator-approved input was executed instead",
            });
            // The durable `tool_use` record holds what the MODEL asked for —
            // correct, that is what the model did — but nothing yet recorded
            // what RAN, and an audit trail showing only the discarded input is
            // worse than one showing both.
            await logEvent(
              "tool_use",
              {
                id: tu.id,
                name: tu.name,
                input: replayedFrom.input,
                approvalReplayedFrom: replayedFrom.id,
                requestedInput: tuAsRequested.input,
              },
              toolSpan.id,
            );
          }
        } else if (existing?.decision === "deny") {
          approved = false;
          // 0.9.0 — fixed text naming a role: no text a deciding surface recorded
          // reaches the model.
          denialMessage =
            fallbackDenial(existing, tu.name) ??
            `tool denied: \`${tu.name}\` approval ${existing.id} was denied by ${deniedByPhrase(
              existing.requiredClass,
            )}.`;
        }
        // No decision yet. Reuse an existing pending record for this key
        // (idempotent re-park across resumed runs) or persist a fresh one,
        // fire the out-of-band notification, publish `approval_requested`,
        // and PARK: throw the classified `approval_pending` report. The
        // NeedTools catch (non-streaming) publishes `run_failed` + rethrows;
        // the streaming path reaches the same halt through recovery's
        // classified-report passthrough. On the next execution the store
        // carries a grant/deny and the call re-resolves pre-decided.
        // 0.9.0 — a closure: a grant the spend refuses (after every gate below)
        // parks the call here too, re-using the request the store asked in its
        // place (`reuse`), so no second request is made.
        parkCall = async ({ movedFrom, reuse, places, refused }) => {
          // A fresh park records who may decide it and what a grant on it is
          // good for; the store seals the binding's keyed part as it writes it.
          const parkedAt = new Date().toISOString();
          const park: ApprovalToPersist | null =
            reuse !== null
              ? null
              : {
                  id: generateApprovalId(),
                  toolName: tu.name,
                  inputHash: hashApprovalInput(tu.name, operativeInput),
                  input: tu.input,
                  // 0.7.1 — what this park covers: where the call lands now, and
                  // the approval it asks in place of, so a card can say both.
                  places,
                  ...(movedFrom !== undefined ? { supersedes: supersededBy(movedFrom) } : {}),
                  runId: bus.runId,
                  sessionId,
                  surface: approvalSurface,
                  createdAt: parkedAt,
                  ...stampsAtPark(
                    tool,
                    withWrittenValues(tool, subject),
                    approvals.policy,
                    parkedAt,
                  ),
                  binding: await bindingFor({ runContext, sessionId, tool, operativeInput }),
                  // What it holds may come from private profile notes: no reader shows the input.
                  ...peopleStamp(),
                };
          if (park !== null) await approvals.store.persist(park);
          // A request re-used under a supervised job's root scope follows the run
          // that waits on it now, the run `crewhaus runs resume` continues.
          // One whose conversation or run has read a person's records since is marked, in the
          // same line.
          const rebound = reuse !== null ? reboundToParkingRun(reuse, runContext) : null;
          const stamp = reuse !== null && reuse.sensitivity !== "people" ? peopleStamp() : {};
          const renewed: ApprovalToPersist | null =
            reuse !== null && stamp.sensitivity !== undefined
              ? { ...(rebound ?? reuse), ...stamp }
              : rebound;
          if (renewed !== null) await approvals.store.persist(renewed);
          const pending: PendingApproval =
            (renewed as PendingApproval | null) ?? reuse ?? (park as PendingApproval);
          recordRunPark(runContext, pending.id);
          if (approvals.notify !== undefined) {
            await approvals.notify(pending).catch((err) => {
              runContext.logger.warn("approvals.notify failed", {
                approvalId: pending.id,
                error: (err as Error).message,
              });
            });
          }
          bus.publish({
            ...checkEnvelope(),
            kind: "approval_requested",
            approvalId: pending.id,
            toolName: tu.name,
            surface: approvalSurface,
            toolUseId: tu.id,
          });
          await spans.verdict(toolSpan.id, {
            gate: "permission",
            outcome: "ask:parked",
            mode: permissionMode,
          });
          await spans.verdict(toolSpan.id, {
            gate: "approval",
            outcome: "parked",
            refs: { approval: pending.id },
          });
          runContext.logger.info("tool approval parked", {
            approvalId: pending.id,
            toolName: tu.name,
            surface: approvalSurface,
            ...(movedFrom !== undefined ? { supersedes: movedFrom.id } : {}),
          });
          // Asked again because the call moved: say where it was approved
          // and where it lands now, so the operator decides on the new place.
          // Asked again because its grant could not be used: say which, and why.
          const moved =
            movedFrom === undefined
              ? ""
              : refused !== undefined
                ? `; approval ${movedFrom.id} was granted but could not be used here (${refusedPhrase(refused)}), so it is asked again`
                : `; approval ${movedFrom.id} was ${
                    movedFrom.decision === "grant" ? "granted" : "requested"
                  } for ${describePlaces(movedFrom.places)}, and the call now lands at ${describePlaces(
                    places,
                  )}, so it is asked again`;
          throw new RunFailedError({
            class: "approval_pending",
            title: "awaiting tool approval",
            detail: `\`${tu.name}\` requires approval on a non-interactive surface (${approvalSurface})${moved}; the run is parked as approval ${pending.id}`,
            // A request about people is allowed once, never from now on.
            remediation: `grant or deny approval ${pending.id} out of band (e.g. \`crewhaus approvals grant ${pending.id}\`${pending.sensitivity === "people" ? "" : `; add \`--always\` to allow \`${tu.name}\` from now on`}), then resume the run: \`crewhaus runs resume ${sessionId}\``,
            exitCode: EXIT_CODES.approval_pending,
          });
        };
        if (existing?.decision !== "grant" && existing?.decision !== "deny") {
          await parkCall({ movedFrom, reuse: existing, places: gateView.places() });
        }
      } else {
        // Pre-0.4 collapse-to-deny: no interactive surface, and either
        // `ask_mode: "deny"` or no approvals store is wired to park against.
        denialMessage =
          `tool denied: \`${tu.name}\` defaulted to "ask" and this non-interactive surface has no way to prompt` +
          `${approvals === undefined ? " (no approvals store wired)" : ' (ask_mode: "deny")'}. ` +
          `Add an explicit rule to permissions.rules in your spec, e.g. \`{ type: alwaysAllow, pattern: ${tu.name} }\`, run in REPL mode where "ask" can prompt, or set ask_mode: pause with an approvals store to park for out-of-band approval.`;
      }
      // Advisor groundwork (item 14) — event the ask RESOLUTION. The publish
      // above fired BEFORE the approval resolved (decision "ask", no outcome);
      // this one fires after the REPL prompt / store decision / collapse
      // resolves — so offline advice mining can measure how each tool's prompts
      // are actually answered. The advisor persistence subscriber
      // (observability.ts) keys on `askOutcome` to persist exactly this resolved
      // form. Unreached on the PARK path, which throws above.
      bus.publish({
        ...checkEnvelope(),
        kind: "permission_decision",
        toolName: tu.name,
        decision: "ask",
        mode: permissionMode,
        askOutcome: approved ? "approved" : "denied",
        ...callAttribution,
        toolUseId: tu.id,
      });
      await spans.verdict(toolSpan.id, {
        gate: "permission",
        outcome: approved ? "ask:approved" : "ask:denied",
        mode: permissionMode,
      });
    }
    /**
     * A call a rule allows may be the one a person approved on a parked
     * approval: `--always` and Slack's "Always allow" save a settings rule
     * beside the grant, and that rule decides the resumed call before the
     * store is asked. The grant for this exact call, made where it lands and
     * not yet spent, is held as the ask branch holds it, so the call goes out
     * as approved and the grant is spent once. Any later call under the rule
     * alone meets every check as any call does. The egress check asks for it
     * only when its verdict for the call is `block`, where a held grant changes
     * the outcome. A lookup that fails finds no grant: the call meets the
     * egress check as any call a rule allows does.
     */
    const holdRuleAllowedGrant = async (): Promise<void> => {
      if (decision !== "allow" || approvals === undefined) return;
      let grant: PendingApproval | null = null;
      const approvalScope = resumeScopeOf(runContext, sessionId);
      try {
        grant = await approvals.store.get(tu.name, hashApprovalInput(tu.name, operativeInput), {
          resumeScope: approvalScope,
        });
        const legacyToolName = legacyMcpToolName(tu.name);
        if (grant === null && legacyToolName !== undefined) {
          grant = await approvals.store.get(
            legacyToolName,
            hashApprovalInput(legacyToolName, operativeInput),
            { resumeScope: approvalScope },
          );
        }
      } catch (err) {
        runContext.logger.warn("approval lookup failed", {
          toolUseId: tu.id,
          toolName: tu.name,
          error: (err as Error).message,
        });
        grant = null;
      }
      if (
        grant !== null &&
        grant.decision === "grant" &&
        grant.consumedAt === undefined &&
        !grantsInFlight.has(grant.id) &&
        recordInScope(grant, approvalScope) &&
        landsWhereApproved(grant, gateView)
      ) {
        heldGrant = holdGrant(grant, approvals.store, "rule");
      }
    };
    if (!approved) {
      return finish({
        type: "tool_result",
        tool_use_id: tu.id,
        content: denialMessage ?? "tool denied",
        is_error: true,
      });
    }

    // Pillar 3 intent gate — when the tool descriptor demands a justification,
    // require the model to include one in the input and evaluate it via the
    // configured judge (rule-based by default; runtime callers can pass an
    // LLM-backed judge for production). The justification is captured to
    // audit-log verbatim (sealed in a conversation that used profile notes,
    // `./people-guard`). The session goal we compare against is the spec's
    // `instructions` field — fixed at compile time, not influenced by runtime
    // input, so an attacker who controls the user prompt cannot also
    // re-define the goal under which their justification gets scored.
    if (tool.requireJustification === true) {
      const input = tu.input as Record<string, unknown> | undefined;
      const rawJustification = input?.["justification"];
      const justification = typeof rawJustification === "string" ? rawJustification : "";
      const judge = opts.justificationJudge ?? ruleBasedJustificationJudge;
      const verdict = await evaluateJustification(
        {
          toolName: tu.name,
          justification,
          sessionGoal: opts.instructions ?? "",
          input: tu.input,
        },
        judge,
      );
      bus.publish({
        ...checkEnvelope(),
        kind: "permission_decision",
        toolName: tu.name,
        decision: verdict.allow ? "allow" : "deny",
        mode: permissionMode,
        // The judge may quote the notes: a conversation that used them publishes no
        // word of it, as its audit record holds the reason sealed.
        reason: `justification: ${
          currentPeopleRule()?.touched() === true ? "[sealed]" : verdict.reason
        } [judge=${verdict.judgeModel}]`,
        // FR-004 — promote the judge identity (and confidence) to
        // first-class fields on the canonical permission_decision event so
        // the `permission_justification_evaluated` audit story records WHO
        // judged, not just an embedded substring of `reason`. Absent on
        // ordinary (non-justification) permission decisions.
        judgeModel: verdict.judgeModel,
        ...(verdict.confidence !== undefined
          ? { justificationConfidence: verdict.confidence }
          : {}),
        ...callAttribution,
        toolUseId: tu.id,
      });
      runContext.logger.info("justification evaluated", {
        toolUseId: tu.id,
        toolName: tu.name,
        allow: verdict.allow,
        judgeModel: verdict.judgeModel,
        confidence: verdict.confidence,
      });
      // FR-004 — emit the durable `permission_justification_evaluated` audit
      // record. The trace event above is ephemeral; THIS is the hash-chained,
      // tamper-evident artifact the AuditKind was created for. We append one
      // record per justification-evaluated call (allow OR deny — the audit
      // trail must capture denials too), storing the justification VERBATIM
      // alongside the verdict and the judge identity, exactly the payload
      // shape `@crewhaus/audit-log` documents for this kind. In a conversation
      // that used profile notes the sink seals the justification and the
      // reason first (`./people-guard`). Best-effort but
      // surfaced: an I/O failure on the audit trail is logged and swallowed so
      // a full audit disk does not crash a governed run, mirroring how the
      // egress fabric treats its own audit surface. Absent sink → no-op.
      // The record names its run, session and tool call, and the action's
      // keyed digest, so it joins the call's verdict lines by id.
      let justificationAudited = false;
      if (justificationAuditSink !== undefined) {
        try {
          const actionDigest = await spans.toolDigest(toolSpan);
          await justificationAuditSink.append({
            kind: "permission_justification_evaluated",
            payload: {
              toolName: tu.name,
              justification,
              verdict: verdict.allow ? "allow" : "deny",
              reason: verdict.reason,
              judgeModel: verdict.judgeModel,
              ...(verdict.confidence !== undefined ? { confidence: verdict.confidence } : {}),
              runId: runContext.runId,
              sessionId,
              toolUseId: tu.id,
              ...(actionDigest !== undefined ? { actionDigest } : {}),
            },
          });
          justificationAudited = true;
        } catch (err) {
          runContext.logger.warn("justification audit append failed", {
            toolUseId: tu.id,
            toolName: tu.name,
            error: (err as Error).message,
          });
        }
      }
      // The judge's identity, never its words: a model wrote the reason.
      await spans.verdict(toolSpan.id, {
        gate: "justification",
        outcome: verdict.allow ? "allow" : "deny",
        mode: permissionMode,
        judge: {
          model: verdict.judgeModel,
          ...(verdict.confidence !== undefined ? { confidence: verdict.confidence } : {}),
        },
        ...(justificationAudited
          ? { refs: { audit: { kind: "permission_justification_evaluated" } } }
          : {}),
      });
      if (!verdict.allow) {
        heldGrant?.release();
        return finish({
          type: "tool_result",
          tool_use_id: tu.id,
          content: `[justification denied] ${verdict.reason}. Reformulate the call with a \`justification\` string field in the tool input that ties to the session's declared goal, or omit this tool from the call.`,
          is_error: true,
        });
      }
    }

    // Pillar 3 sink-side fabric — for tools that transmit to an external
    // sink, scan the input payload against the run-context's data-lineage
    // map. A `block` verdict means the payload contains content that was
    // tagged from a non-`"user"` origin and policy disallows transmission;
    // we deny the call before it fires. `warn` logs but proceeds.
    // `notesHeldTo` is what the people rule answered when the payload was checked.
    //
    // Resolve the sink-scope so the egress block tier is actually reachable
    // (#144): runtime-joined MCP sinks and tools that send to a destination
    // the model chose default to `"external-dynamic"` (block non-user-origin
    // content); other spec-declared sinks stay `"external-configured"`
    // (warn). Callers can override via `opts.resolveSinkScope`.
    let notesHeldTo: ReturnType<PeopleRule["externalTool"]>;
    if (tool.scope === "external") {
      // (#386) — scan the OPERATIVE payload: for injected-justification
      // tools this is what `executeTool` actually transmits to the sink.
      const payload = JSON.stringify(operativeInput ?? null);
      const sinkScope = (opts.resolveSinkScope ?? defaultSinkScope)(tu.name, tool);
      // Asked again: a grant that named this tool may have ended while a person or
      // a judge was deciding.
      const notesRule = currentPeopleRule()?.externalTool(tu.name);
      if (notesRule === "refuse") {
        heldGrant?.release();
        return refusedForNotes();
      }
      notesHeldTo = notesRule;
      const classified = await classifyEgress(payload, runContext, {
        sinkId: tu.name,
        sinkScope,
        // Notes may leave through a tool that every grant the conversation used
        // names: there they warn, and are recorded. Anywhere else they block.
        ...(notesRule === "warn" ? { override: { people: "warn" } as const } : {}),
        // FR-006: forward the caller-selected matcher when present. Absent
        // (every existing caller) → classifyEgress defaults to the
        // substring matcher, so the scope gate / sinkScope / policy fold
        // below are byte-for-byte unchanged.
        ...(opts.egressMatcher !== undefined ? { matcher: opts.egressMatcher } : {}),
      });
      // A person's profile notes leave only as their own grant says: no
      // approval turns a block that found them into a warn.
      const carriesPeople = classified.originsFound.includes("people") && notesRule !== "warn";
      // An ordinary call, whose verdict is `pass` or `warn`, reads no approval.
      if (classified.verdict === "block" && heldGrant === undefined) {
        await holdRuleAllowedGrant();
      }
      // A call that runs under a grant a person gave on a parked approval goes
      // out as approved: for this call alone a `block` is a `warn`, and its
      // records name the approval. A live approval, and every other call in the
      // run, keep the policy's verdict.
      const approvedOver =
        classified.verdict === "block" && heldGrant !== undefined && !carriesPeople
          ? heldGrant.approvalId
          : undefined;
      egressReliedOnGrant = approvedOver !== undefined;
      const egress: typeof classified =
        approvedOver !== undefined ? { ...classified, verdict: "warn" } : classified;
      const approvedReason =
        approvedOver !== undefined
          ? `approval ${approvedOver} granted by a person: sent as approved`
          : undefined;
      const egressOutcome =
        egress.verdict === "pass"
          ? "egress-passed"
          : egress.verdict === "warn"
            ? "egress-warned"
            : "egress-blocked";
      const egressReason =
        egress.originsFound.length > 0
          ? `egress: ${summarizeEgress(egress)}${
              approvedReason !== undefined ? `; ${approvedReason}` : ""
            }`
          : undefined;
      bus.publish({
        ...checkEnvelope(),
        kind: "permission_decision",
        toolName: tu.name,
        decision: egress.verdict === "block" ? "deny" : "allow",
        mode: permissionMode,
        outcome: egressOutcome,
        ...(egressReason !== undefined ? { reason: egressReason } : {}),
        ...callAttribution,
        toolUseId: tu.id,
      });
      let egressAudited = false;
      if (egress.verdict !== "pass") {
        runContext.logger.warn("egress classification non-clean", {
          toolUseId: tu.id,
          toolName: tu.name,
          verdict: egress.verdict satisfies EgressVerdict,
          originsFound: egress.originsFound,
          matchCount: egress.matchCount,
          ...(approvedOver !== undefined ? { approvalId: approvedOver } : {}),
        });
        // Item 20 — emit the durable `egress_decision` audit record for every
        // non-pass verdict so egress history is triageable offline (the
        // trace-bus event above is ephemeral). Only the lineage SUMMARY is
        // stored — never the raw outbound payload (which is sensitive and
        // often carries the very tagged content that tripped the classifier),
        // matching the payload shape `@crewhaus/audit-log` documents for this
        // kind. Best-effort but surfaced: an I/O failure on the audit trail is
        // logged and swallowed so a full audit disk does not crash a governed
        // run, mirroring the justification sink above. Absent sink → no-op.
        if (opts.egressAuditSink !== undefined) {
          try {
            const actionDigest = await spans.toolDigest(toolSpan);
            await opts.egressAuditSink.append({
              kind: "egress_decision",
              payload: {
                sinkId: egress.sinkId,
                sinkScope: egress.sinkScope,
                verdict: egress.verdict,
                originsFound: egress.originsFound,
                matchCount: egress.matchCount,
                ...(approvedOver !== undefined
                  ? { approvalId: approvedOver, reason: approvedReason }
                  : {}),
                runId: runContext.runId,
                sessionId,
                toolUseId: tu.id,
                ...(actionDigest !== undefined ? { actionDigest } : {}),
              },
            });
            egressAudited = true;
          } catch (err) {
            runContext.logger.warn("egress audit append failed", {
              toolUseId: tu.id,
              toolName: tu.name,
              error: (err as Error).message,
            });
          }
        }
      }
      const egressRefs = {
        ...(approvedOver !== undefined ? { approval: approvedOver } : {}),
        ...(egressAudited ? { audit: { kind: "egress_decision" } } : {}),
      };
      await spans.verdict(toolSpan.id, {
        gate: "egress",
        outcome: egress.verdict,
        mode: permissionMode,
        ...(egressReason !== undefined ? { reason: egressReason } : {}),
        ...(Object.keys(egressRefs).length > 0 ? { refs: egressRefs } : {}),
      });
      if (egress.verdict === "block") {
        heldGrant?.release();
        return finish({
          type: "tool_result",
          tool_use_id: tu.id,
          content: EGRESS_DENIED_RESULT,
          is_error: true,
        });
      }
    }

    // G17 — per-tool rate gate. Sits AFTER every deny-capable gate
    // (permission / justification / egress) so a denied call never burns a
    // token, and BEFORE dispatch so the pacing wait is what the model
    // experiences as tool latency. Only tools with a named bucket or under
    // a `"*"` default are gated (the limiter is fail-closed on unknown
    // keys, so the guard is what keeps unlisted tools ungated). Exhausting
    // the limiter's wait budget fails just THIS call with an `is_error`
    // result the model can adapt to — never the run.
    // 0.6.0 §4.4 — the serving candidate's own bucket (`tool:<name>@<armId>`)
    // wins when its profile declares `rate_limits` for the tool; otherwise
    // the run-level `tool:<name>` bucket applies exactly as before.
    const planLimiter = servingPlan.toolRateLimiter;
    const planGated = planLimiter !== undefined && servingPlan.hasToolRateBucket(tu.name);
    if (planGated || (toolRateLimiter !== undefined && hasToolRateBucket(tu.name))) {
      try {
        if (planGated && planLimiter !== undefined) {
          await planLimiter.acquire(
            [{ dimension: "tool", id: `${tu.name}@${servingPlan.armId}` }],
            1,
          );
        } else if (toolRateLimiter !== undefined) {
          await toolRateLimiter.acquire([{ dimension: "tool", id: tu.name }], 1);
        }
      } catch (err) {
        heldGrant?.release();
        runContext.logger.warn("tool rate limit exhausted", {
          toolUseId: tu.id,
          toolName: tu.name,
          error: (err as Error).message,
        });
        await spans.verdict(toolSpan.id, { gate: "rate-limit", outcome: "deny" });
        return finish({
          type: "tool_result",
          tool_use_id: tu.id,
          content: `[rate-limited] ${(err as Error).message}. Wait before retrying "${tu.name}", or proceed another way.`,
          is_error: true,
        });
      }
    }

    // The people rule, asked once more when nothing else is left to wait for: a grant
    // that named this tool may have ended while the call waited, or the conversation
    // may have used its first notes.
    if (tool.scope === "external") {
      const notesRule = currentPeopleRule()?.externalTool(tu.name);
      const refuse = notesRule === "refuse";
      if (refuse || (notesRule === "block" && notesHeldTo !== "block")) {
        const carriesNotes =
          refuse ||
          (
            await classifyEgress(JSON.stringify(operativeInput ?? null), runContext, {
              sinkId: tu.name,
              sinkScope: "external-dynamic",
            })
          ).originsFound.includes("people");
        if (carriesNotes) {
          heldGrant?.release();
          return refusedForNotes(refuse ? PEOPLE_TOOL_REFUSED : EGRESS_DENIED_RESULT);
        }
      }
    }

    if (refusesProgram()) {
      heldGrant?.release();
      return refusedForNotes(PEOPLE_PROGRAM_REFUSED, PROGRAM_REFUSAL_REASON);
    }
    // And the rules, in a conversation that used notes: the call may have waited, so what will
    // run is read once more, as it lies now. Only a `deny` counts, since anything else was
    // decided above.
    if (!tool.readOnly && usedNotes()) {
      const lastView = placeRecordingCanonicalizer();
      const last = preparePermissionSubject(tool, operativeInput, {
        canonicalizePath: lastView.canonicalizePath,
        readProgramPath: lastView.readProgramPath,
        ...(gateToolConfig !== undefined ? { toolConfig: gateToolConfig } : {}),
      });
      const verdict = last.ok ? judged(last) : { decision: "deny" as const, reason: last.reason };
      if (verdict.decision === "deny") {
        heldGrant?.release();
        const reason = verdict.reason ?? "tool denied by permission policy";
        return refusedForNotes(reason, reason);
      }
    }

    // The turn may have been stopped while the call waited at a gate.
    if (turnSignal.aborted) {
      heldGrant?.release();
      replayedFrom = undefined;
      return notRun();
    }

    // The call has passed every gate that can refuse it, so the grant it runs
    // under is spent here; a call a gate above refused left it unspent.
    // 0.9.0 — the spend is the last check: where the call lands now (the
    // approved input's places on a replay), the scope and revisions it runs
    // under, and whether the person who granted it may still decide at its
    // class. A refusal leaves the grant unspent and the call does not run.
    const held = heldGrant;
    if (held !== undefined) {
      const spendView =
        replayedFrom !== undefined && replayView !== undefined ? replayView : gateView;
      const spent = await held.spend(spendView.places());
      await spans.verdict(toolSpan.id, {
        gate: "approval",
        outcome: spent.outcome,
        ...(spent.outcome === "refused" ? { reason: spent.reason } : {}),
        refs: { approval: held.approvalId },
      });
      // The turn may have been stopped while the approval was spent, too.
      if (turnSignal.aborted) {
        replayedFrom = undefined;
        return notRun(spent.outcome === "consumed" ? " (its approval is already used)" : "");
      }
      if (spent.outcome === "refused") {
        runContext.logger.info("tool approval not used", {
          approvalId: held.approvalId,
          reason: spent.reason,
        });
        if (held.kind === "rule") {
          // A rule allows the call; the grant only let it out past an egress
          // `block`. Without the grant, the egress check's verdict stands.
          if (egressReliedOnGrant) {
            const blockStands = `approval ${held.approvalId} not used (${spent.reason}): the egress check's block stands`;
            bus.publish({
              ...checkEnvelope(),
              kind: "permission_decision",
              toolName: tu.name,
              decision: "deny",
              mode: permissionMode,
              outcome: "egress-blocked",
              reason: blockStands,
              ...callAttribution,
              toolUseId: tu.id,
            });
            await spans.verdict(toolSpan.id, {
              gate: "egress",
              outcome: "block",
              mode: permissionMode,
              reason: blockStands,
              refs: { approval: held.approvalId },
            });
            return finish({
              type: "tool_result",
              tool_use_id: tu.id,
              content: EGRESS_DENIED_RESULT,
              is_error: true,
            });
          }
        } else {
          bus.publish({
            ...checkEnvelope(),
            kind: "permission_decision",
            toolName: tu.name,
            decision: "ask",
            mode: permissionMode,
            reason: `approval ${held.approvalId} not used (${spent.reason}): asked again`,
            ...callAttribution,
            toolUseId: tu.id,
          });
          replayedFrom = undefined;
          if (parkCall === undefined) {
            return finish({
              type: "tool_result",
              tool_use_id: tu.id,
              content: `tool denied: approval ${held.approvalId} could not be used (${spent.reason})`,
              is_error: true,
            });
          }
          await parkCall({
            movedFrom: spent.record,
            reuse: spent.fresh ?? null,
            places: spendView.places(),
            refused: spent.reason,
          });
        }
      }
    }

    const toolAbort = turnAbort.child();
    // Build the bridge for this call. Built on EVERY run (#160 follow-up):
    // it carries `runContext`, which Pillar-3 boundary-site tools (tool-mcp,
    // skills-registry) read to tag their external content's provenance under
    // the precise "mcp"/"skill" origin. Previously the bridge was skipped
    // unless `spawnSubAgent`/`crewMailbox` was injected, so a plain top-level
    // run gave those tools no RunContext and their content fell back to the
    // coarse "tool" origin. The Task-tool-only fields (`spawnSubAgent`,
    // `crewMailbox`, `subAgents`) stay conditional — they're omitted when not
    // wired, and the Task tool already checks for undefined before using them.
    //
    // 0.6.0 §4.4 — the bridge is built from the SERVING plan, not the run:
    // `permissionRules` is the candidate's narrowed meet and `tools` is the
    // run catalog intersected with the candidate's advertisement. `Task`
    // survives a profile's `tools: []` (RETAINED_LOOP_TOOL_NAMES), and
    // tool-task derives the child's catalog (`buildChildCatalog(bridge.tools)`)
    // and rules (`resolveChildPermissions({ rules: bridge.permissionRules })`)
    // from exactly these two fields — so a `$fast` candidate denied `Bash`
    // must not be able to reach it by spawning a child that inherits the
    // run's un-narrowed catalog and rules ("a subset in the advertisement is
    // not a subset in execution" applies to the one retained tool too).
    // `resolveChildPermissions` narrows from what it is handed, never widens.
    // Without a pool `servingPlan` is `primaryPlan`, whose rules ARE the run's
    // and whose advertisement is the whole catalog, so the bridge is
    // byte-identical to today's. (Full child routing — a child served by its
    // own candidate — is PR 11's.)
    const bridgeTools: ReadonlyArray<RegisteredTool> = servingPlan.fromPool
      ? tools.filter((t) => servingPlan.advertisedNames.has(t.name))
      : tools;
    const bridge: RuntimeBridge = {
      runContext,
      // A stop of this turn reaches a sub-agent the call starts, too.
      abortSignal: toolAbort.signal,
      // What the tool (and a sub-agent it starts) writes belongs to this call.
      eventLog: stampLines(eventLog, () => toolSpan.id),
      parentSpanId: toolSpan.id,
      ...(spans.records
        ? { recordSpanClosed: (payload) => spans.writeSpanClosed(payload, tu.id) }
        : {}),
      // 0.8.0 — the runtime-state roots, for the tools that write beneath a
      // directory they name and must not reach one (see RuntimeBridge).
      ...(protectedRoots.length + protectedFiles.length > 0
        ? { protectedRoots: [...protectedRoots, ...protectedFiles] }
        : {}),
      // And the state directories, once the conversation used notes: a field of their own, as
      // they don't hold their worktrees.
      ...(usedNotes() ? { notesKeptOut: stateDirectories.dirs } : {}),
      // The files a `channel` or `managed` run keeps from its tools, for the tools
      // RuntimeBridge names.
      ...(credentialRoots !== undefined ? { credentialRoots } : {}),
      permissionMode,
      permissionRules: servingPlan.permissionRules,
      tools: bridgeTools,
      model: opts.model,
      maxTokens,
      ...(sessionRootDir !== undefined ? { sessionRootDir } : {}),
      // 0.6.0 §4.4 / §10.2 — the routing projection for children: the arm
      // that served this call (a child runs on it only behind
      // `inheritRouting: true`) and the run cap (`budgetShare` takes a share
      // of it). `model` above stays `opts.model`, the declared primary.
      routing: {
        served: servedArm,
        ...(opts.budget !== undefined ? { budgetUsdMicros: opts.budget.usdMicros } : {}),
      },
      hooks,
      // v0.3.0 §2.5 — the per-run state-store, so plan-mutating tools can
      // set PLAN_DIRTY_STATE_KEY and the loop re-renders the plan tail
      // before the next model call.
      runState,
      ...(opts.subAgents !== undefined ? { subAgents: opts.subAgents } : {}),
      ...(opts.spawnSubAgent !== undefined ? { spawnSubAgent: opts.spawnSubAgent } : {}),
      ...(opts.crewMailbox !== undefined ? { crewMailbox: opts.crewMailbox } : {}),
      // v0.3.0 §7.1 — the four child seams (projected above: recall-only
      // memory, skills list, failure taxonomy, read-only continuity) so the
      // Task tool can hand them to the spawner. All conditional: a run
      // without them builds the exact pre-0.3.0 bridge shape.
      ...(bridgeMemorySeam !== undefined ? { memory: bridgeMemorySeam } : {}),
      ...(skills.length > 0 ? { skills } : {}),
      ...(opts.failureTaxonomy !== undefined ? { failureTaxonomy: opts.failureTaxonomy } : {}),
      ...(bridgeContinuitySeam !== undefined ? { continuity: bridgeContinuitySeam } : {}),
      // 0.8.0 §8 — the read-only provability seam (projected above).
      ...(bridgeProvabilitySeam !== undefined ? { provability: bridgeProvabilitySeam } : {}),
      // Loop contract 0.4 (G11) — the approval seam, so a Task child's
      // headless `ask` parks against the SAME store the parent parks against
      // instead of collapsing to a denial. `askMode` is spread only when the
      // caller set it, so an unset parent leaves the child on this loop's own
      // `"pause"` default — identical resolution, no double-defaulting.
      ...(opts.askMode !== undefined ? { askMode: opts.askMode } : {}),
      ...(opts.approvals !== undefined ? { approvals: opts.approvals } : {}),
      // 0.7.1 — a Task child runs against this process's sandbox backend, so
      // it passes the sandbox floor exactly when this loop does.
      ...(opts.sandboxAvailable === true ? { sandboxAvailable: true as const } : {}),
      // 0.7.1 — and judges a justification-gated call with this loop's judge,
      // writing its verdicts and egress warnings to this loop's audit log.
      ...(opts.justificationJudge !== undefined
        ? { justificationJudge: opts.justificationJudge }
        : {}),
      ...(justificationAuditSink !== undefined ? { justificationAuditSink } : {}),
      ...(opts.egressAuditSink !== undefined ? { egressAuditSink: opts.egressAuditSink } : {}),
      // A child spends from this run's meter live, and prices as this run does. It
      // names the call that dispatched this tool as an ancestor: that call settles
      // only after the tool returns, so the child never waits on it.
      ...(spendMeter !== undefined ? { spend: spendMeter.within(inFlightReservation) } : {}),
      ...(opts.pricing !== undefined || opts.declaredPricing !== undefined
        ? { pricing: effectivePricing }
        : {}),
      specModels: bridgeSpecModels,
    };
    // Spin "running <tool>…" for exactly the execution window — started after
    // every gate (permission/justification/egress) so it never overlaps the
    // approval prompt, and torn down in `.finally` on success or throw.
    beginToolWork(tu.name);
    // 0.6.0 §4.4 — the serving model and this tool's per-candidate
    // `tool_config` block, threaded through tool-executor into the tool's
    // `ToolExecuteContext.model` / `.toolConfig`. Both presence-gated.
    const planToolConfig = toolConfigFor(servingPlan.toolConfigs, tu.name);
    const planModel: ToolExecuteModel | undefined = servingPlan.fromPool
      ? {
          armId: servingPlan.armId,
          wireModelId: servingPlan.wireModelId,
          specModel: servingPlan.modelString,
          ...(servingPlan.profile !== undefined ? { profile: servingPlan.profile } : {}),
        }
      : undefined;
    // The knowledge items this call returns, as the tool reports them
    // (`./knowledge-usage`); only from the built-in knowledge tools, and only
    // when the loop records.
    const reads = reportsKnowledge(tool) ? knowledgeUsage.collector() : undefined;
    const raw = await executeTool(tool, operativeInput, {
      toolUseId: tu.id,
      signal: toolAbort.signal,
      ...(reads !== undefined ? { recordReads: reads.recordReads } : {}),
      ...(planModel !== undefined ? { model: planModel } : {}),
      ...(planToolConfig !== undefined ? { toolConfig: planToolConfig } : {}),
      // #160 follow-up — the bridge (built on every run, above) carries
      // `runContext`, which boundary-site tools (tool-mcp, skills-registry)
      // read to tag their external content under the precise "mcp"/"skill"
      // origin. `tool-executor` forwards `bridge` verbatim; those tools read
      // `ctx.runContext` first and fall back to `ctx.bridge.runContext`, so
      // the bridge is what activates the precise tag today. (Threading
      // `runContext` as a first-class field on this call would also require
      // adding it to `tool-executor`'s `ExecutionContext`, which is owned
      // elsewhere; the bridge path needs no such change.)
      bridge,
      // Section 18 — runtime-core wires this so streaming tools
      // (`tool-code-execution`) can publish `tool_stream_chunk` events as
      // they pipe stdout/stderr from the sandbox container.
      onStreamChunk: (stream, chunk) => {
        bus.publish(
          {
            ...bus.envelope(),
            spanId: toolStartEnvelope.spanId,
            kind: "tool_stream_chunk",
            toolUseId: tu.id,
            toolName: tu.name,
            stream,
            bytes: Buffer.byteLength(chunk, "utf8"),
          },
          { ephemeral: true },
        );
      },
    }).finally(() => endToolWork(tu.name));
    const toolResultRoot = resolveToolResultRoot();
    const stored = await storeAndPreview(
      { toolUseId: raw.toolUseId, content: raw.content, isError: raw.isError },
      {
        runId: runContext.runId,
        toolUseId: tu.id,
        ...(toolResultRoot !== undefined ? { rootDir: toolResultRoot } : {}),
      },
    );
    if (stored.persisted) {
      // A retried call whose bytes were already on disk wrote nothing.
      runContext.logger.info(
        stored.reused === true ? "tool result already persisted" : "tool result persisted",
        { toolUseId: tu.id, toolName: tu.name, fullPath: stored.fullPath },
      );
    } else if (stored.unsaved !== undefined) {
      runContext.logger.warn("tool result could not be persisted; the model sees the preview", {
        toolUseId: tu.id,
        toolName: tu.name,
        reason: stored.unsaved,
      });
    }
    // Section 18 — post-tool prompt-injection classifier. Runs after the
    // tool result has been stored but before the model sees it. On a
    // malicious verdict the previewContent is replaced with a redaction
    // notice; on suspicious it's kept but the trace event records a
    // warning. Tools opt out by setting `classifyOutput: false` (only the
    // in-process Task wrapper does today).
    const checked: { status: "included" | "warned" | "redacted" } = { status: "included" };
    const finalPreview = await applyInjectionClassification(
      tool,
      tu,
      stored.previewContent,
      toolSpan,
      checked,
    );
    // Pillar 3 sink-side fabric — tag the (post-classification) tool result
    // into run-context's dataLineage so the egress classifier can detect
    // exfiltration of this content on a subsequent external-tool call.
    // Skipped for the in-process Task wrapper (`classifyOutput: false`)
    // because the sub-agent's finalMessage is already tagged at the
    // sub-agent-spawner boundary with the more-specific "subagent" origin.
    // MCP tools additionally tag their FULL response under the more-precise
    // "mcp" origin inside tool-mcp; since #160 follow-up the runtime threads
    // a RunContext (via `bridge`/`ctx.runContext`) on EVERY run, so that
    // precise tag now fires unconditionally. This coarse "tool" tag of the
    // (possibly truncated) preview still fires for them as a redundant
    // backstop so the content has lineage even if the precise tag is missed.
    // ERROR results are tagged too: an `is_error` tool result is just as
    // attacker-controllable and just as exfiltratable as a successful one, so
    // it must carry lineage (the `!raw.isError` skip here used to let the
    // egress fabric lose track of error-sourced content entirely).
    if (tool.classifyOutput !== false) {
      const taggable =
        typeof finalPreview === "string"
          ? finalPreview
          : finalPreview.map((b) => (b.type === "text" ? b.text : "")).join("\n");
      if (taggable.length > 0) {
        tagContent(runContext, taggable, "tool");
      }
    }
    await knowledgeUsage.noteToolRead({
      tool: tu.name,
      toolUseId: tu.id,
      span: toolSpan.id,
      collector: reads,
      status: checked.status,
      isError: raw.isError === true,
      classified: tool.classifyOutput !== false,
    });
    return finish({
      type: "tool_result",
      tool_use_id: tu.id,
      // Section 14 — pass non-string content (image content arrays) through
      // verbatim so the model sees the image. Anthropic's ToolResultBlockParam
      // already accepts string | Array<TextBlockParam | ImageBlockParam>.
      content:
        typeof finalPreview === "string"
          ? finalPreview
          : (finalPreview as ReadonlyArray<
              Anthropic.TextBlockParam | Anthropic.ImageBlockParam
            > as Anthropic.ToolResultBlockParam["content"]),
      is_error: raw.isError,
    });
  }

  /**
   * Section 18 — classify the previewContent we are about to hand to the
   * model. Returns the (possibly rewritten) content. Publishes
   * `permission_decision { outcome }` for any non-clean classification so
   * the audit trail records exactly what was redacted/warned.
   */
  let injectionWarningEmitted = false;
  async function applyInjectionClassification(
    tool: RegisteredTool,
    tu: TsmToolUseBlock,
    previewContent: string | ReadonlyArray<Anthropic.TextBlockParam | Anthropic.ImageBlockParam>,
    toolSpan: ToolSpan,
    checked?: { status: "included" | "warned" | "redacted" },
  ): Promise<string | ReadonlyArray<Anthropic.TextBlockParam | Anthropic.ImageBlockParam>> {
    // Runs on ALL tool results, including `is_error` ones: an error preview is
    // just as prompt-injectable as a successful one (e.g. an MCP error string),
    // so it must be scrubbed before the model sees it.
    if (tool.classifyOutput === false) return previewContent;
    // Concatenate text-only content for classification. Image blocks are
    // never injection vectors at the byte level we examine here.
    const textForClassification =
      typeof previewContent === "string"
        ? previewContent
        : previewContent.map((b) => (b.type === "text" ? b.text : "")).join("\n");
    if (textForClassification.length === 0) return previewContent;

    const llmEnabled =
      opts.promptInjectionLlmClassifier !== undefined && llmClassifierEnabled(process.env);
    const verdict = await classifyText(
      textForClassification,
      llmEnabled ? { llmClassifier: opts.promptInjectionLlmClassifier } : {},
    );
    if (verdict.classification === "clean") return previewContent;

    const ruleIds = [...new Set(verdict.hits.map((h) => h.rule))];
    if (verdict.classification === "malicious") {
      const notice = buildRedactionNotice(verdict.hits);
      bus.publish({
        ...bus.envelope(undefined, { parentSpanId: toolSpan.id }),
        kind: "permission_decision",
        toolName: tu.name,
        decision: "allow",
        mode: permissionMode,
        outcome: "redacted",
        rules: ruleIds,
        reason: `prompt injection in tool output (${ruleIds.slice(0, 3).join(", ")})`,
        toolUseId: tu.id,
      });
      await spans.verdict(toolSpan.id, { gate: "post-tool", outcome: "redacted", rules: ruleIds });
      if (checked !== undefined) checked.status = "redacted";
      runContext.logger.warn("tool output redacted (prompt injection detected)", {
        toolUseId: tu.id,
        toolName: tu.name,
        rules: ruleIds,
      });
      return notice;
    }
    // suspicious — keep content but emit a once-per-session warning.
    bus.publish({
      ...bus.envelope(undefined, { parentSpanId: toolSpan.id }),
      kind: "permission_decision",
      toolName: tu.name,
      decision: "allow",
      mode: permissionMode,
      outcome: "warned",
      rules: ruleIds,
      reason: `suspicious tool output (${ruleIds.slice(0, 3).join(", ")})`,
      toolUseId: tu.id,
    });
    await spans.verdict(toolSpan.id, { gate: "post-tool", outcome: "warned", rules: ruleIds });
    if (checked !== undefined) checked.status = "warned";
    if (!injectionWarningEmitted) {
      injectionWarningEmitted = true;
      runContext.logger.warn(
        "suspicious tool output — kept but flagged (further suspicious outputs in this session will not be re-warned)",
        { toolUseId: tu.id, toolName: tu.name, rules: ruleIds },
      );
    }
    return previewContent;
  }

  /**
   * Section 14 — short summary used in the audit-log payload when a tool
   * returns a non-string content array (e.g. ReadImage's image block). The
   * full content still reaches the model via tool_result.content above; the
   * audit log just gets a length-aware tag.
   */
  // Takes the non-string member of ToolResultBlockParam["content"] — the
  // sole caller (`finish`) only invokes this on the non-string branch of a
  // `typeof result.content === "string"` ternary, so the string/undefined
  // case is statically excluded here and no dead guard is needed.
  function summariseNonStringContent(
    content: Exclude<Anthropic.ToolResultBlockParam["content"], string | undefined>,
  ): string {
    let images = 0;
    let texts = 0;
    let other = 0;
    let totalChars = 0;
    for (const block of content) {
      if (block.type === "image") {
        images++;
        if (block.source.type === "base64") totalChars += block.source.data.length;
      } else if (block.type === "text") {
        texts++;
        totalChars += block.text.length;
      } else {
        other++;
      }
    }
    const parts: string[] = [];
    if (images > 0) parts.push(`${images} image block${images > 1 ? "s" : ""}`);
    if (texts > 0) parts.push(`${texts} text block${texts > 1 ? "s" : ""}`);
    if (other > 0) parts.push(`${other} other block${other > 1 ? "s" : ""}`);
    return `[${parts.join(", ")}, ${totalChars} chars]`;
  }

  /**
   * Run a list of tool calls honouring the orchestrator's partition, group
   * by group in the order the model issued them: a run of concurrency-safe
   * calls in parallel (up to `maxConcurrentTools`), every other call alone.
   * A read issued after a write therefore sees the write. Results are
   * returned in the original `toolUses` order so they line up with the
   * assistant turn's tool_use blocks.
   */
  async function runToolBatch(
    toolUses: ReadonlyArray<TsmToolUseBlock>,
  ): Promise<Anthropic.ToolResultBlockParam[]> {
    // Pass the full catalog so per-call classifiers (Task) can resolve a
    // dispatch's child tool set; without it, classifier-based tools stay
    // serial (fail-closed).
    // 0.6.0 §4.4 — partition over the SERVING candidate's advertised tools; a
    // name outside them resolves to nothing here and is refused by the
    // dispatch gate inside `executeOneToolUse`.
    const partition = partitionToolCalls(toolUses, (n) => servingPlan.toolByName.get(n), [
      ...servingPlan.toolByName.values(),
    ]);
    const maxConcurrentTools = opts.maxConcurrentTools ?? DEFAULT_MAX_CONCURRENT_TOOLS;
    runContext.logger.debug("tool partition", {
      // In order: a number is a concurrent group of that many calls, "S" one
      // serial call.
      groups: partition.groups.map((g) => (g.kind === "serial" ? "S" : g.calls.length)),
      maxConcurrentTools,
    });
    // Map each tool_use's identity to its slot in the original order so
    // results can be placed back in order regardless of the
    // concurrent/serial execution shape. `partitionToolCalls` is total —
    // every input block lands in exactly one group — and
    // `executeOneToolUse` always resolves to a result, so every slot is
    // filled; there is no missing-result case to defend against.
    const indexByBlock = new Map<TsmToolUseBlock, number>();
    toolUses.forEach((tu, idx) => indexByBlock.set(tu, idx));
    const results = new Array<Anthropic.ToolResultBlockParam>(toolUses.length);
    for (const group of partition.groups) {
      if (group.kind === "serial") {
        // biome-ignore lint/style/noNonNullAssertion: every block came from toolUses, so its index is registered.
        results[indexByBlock.get(group.call)!] = await executeOneToolUse(group.call);
        continue;
      }
      const settled = await mapWithConcurrency(group.calls, maxConcurrentTools, (tu) =>
        executeOneToolUse(tu),
      );
      group.calls.forEach((tu, i) => {
        // biome-ignore lint/style/noNonNullAssertion: every block came from toolUses, so its index is registered.
        results[indexByBlock.get(tu)!] = settled[i] as Anthropic.ToolResultBlockParam;
      });
    }
    return results;
  }

  /**
   * G27 — evaluate the per-run tool-use history against the loop detector
   * and walk the escalation ladder. Outcomes:
   *   - `none` — no loop, or this signature already exhausted its ladder.
   *   - `message` — a synthetic user message to inject: the one-time
   *     warning (`stage: "warn"`, all modes — the pre-0.4 behaviour), or
   *     the justification demand (`stage: "justify"`) when a warned
   *     signature trips again under `escalation: "justify"`.
   *   - `abort` — a warned signature tripped again under
   *     `escalation: "abort"`: the caller aborts the TURN,
   *     ToolLoopLimit-style (error event + Aborted transition).
   * The near-duplicate tier flows through the same ladder; its warning copy
   * names the volatile-stripped grouping so the model understands why
   * "different" inputs were counted together.
   */
  type LoopOutcome =
    | { readonly kind: "none" }
    | {
        readonly kind: "message";
        readonly stage: "warn" | "justify";
        readonly message: Anthropic.MessageParam;
        readonly detection: LoopDetection;
      }
    | { readonly kind: "abort"; readonly detection: LoopDetection };

  function evaluateToolLoop(): LoopOutcome {
    const detection: LoopDetection | null = detectLoop(
      toolUseHistory,
      opts.loopDetection?.window,
      opts.loopDetection?.threshold,
    );
    if (detection === null) return { kind: "none" };
    const stage = loopSignatureStage.get(detection.signature);
    if (stage === undefined) {
      loopSignatureStage.set(detection.signature, "warned");
      runContext.logger.warn("tool loop detected", {
        signature: detection.signature,
        toolName: detection.toolName,
        count: detection.count,
        tier: detection.tier,
        escalation: loopEscalation,
      });
      const how =
        detection.tier === "exact"
          ? "with the same input"
          : "with near-identical inputs (differing only in numbers/ids)";
      return {
        kind: "message",
        stage: "warn",
        detection,
        message: {
          role: "user",
          content: `[runtime] possible loop detected: tool "${detection.toolName}" has been called ${detection.count} times ${how} within the last ${detection.windowSize} calls. Reconsider before repeating; respond with a different approach or final text.`,
        },
      };
    }
    if (stage !== "warned") return { kind: "none" };
    if (loopEscalation === "justify") {
      loopSignatureStage.set(detection.signature, "escalated");
      runContext.logger.warn("tool loop persists — demanding justification", {
        signature: detection.signature,
        toolName: detection.toolName,
        count: detection.count,
        tier: detection.tier,
      });
      return {
        kind: "message",
        stage: "justify",
        detection,
        message: {
          role: "user",
          content: `[runtime] the loop on tool "${detection.toolName}" persists after a warning. Before calling "${detection.toolName}" again you MUST state, in one sentence, a justification tying the repeat to the session goal and the NEW outcome you expect (the same discipline requireJustification-gated tools demand). If you cannot, do not repeat the call — take a different approach or answer with final text.`,
        },
      };
    }
    if (loopEscalation === "abort") {
      loopSignatureStage.set(detection.signature, "escalated");
      return { kind: "abort", detection };
    }
    // escalation "warn" — the warning already fired once; stay quiet.
    return { kind: "none" };
  }

  /** The loop detector's verdict, about the newest call the detection counted. */
  async function loopVerdict(outcome: LoopOutcome): Promise<void> {
    if (outcome.kind === "none") return;
    await spans.loopVerdict(outcome.detection, outcome.kind === "abort" ? "abort" : outcome.stage);
  }

  /**
   * G27 `escalation: "abort"` bookkeeping — the ToolLoopLimit-style
   * classified error record (named `error` event + logger line), shared by
   * the streaming and non-streaming tool-batch call sites. The caller takes
   * the `Aborted` state transition itself (the two sites sit at different
   * points in the state machine).
   */
  async function recordLoopAbort(detection: LoopDetection): Promise<void> {
    await logEvent("error", {
      name: "ToolLoopAbort",
      message: `aborting turn: tool "${detection.toolName}" still looping (${detection.count}x in the last ${detection.windowSize} calls) after a warning — limits.loop_detection.escalation is "abort"`,
    });
    runContext.logger.error("tool loop escalation — aborting turn", {
      toolName: detection.toolName,
      signature: detection.signature,
      tier: detection.tier,
    });
  }

  /**
   * Run one user→assistant turn through the state machine. Mutates
   * `messages` in place (pushes the assistant turn and any tool_results).
   * Returns the final assistant content blocks so callers can extract
   * text. Closes over client/model/maxTokens/etc.
   */
  // v0.3.0 Goal 6 — one structured report on every terminal path, published
  // to the bus AND appended to the session event log BEFORE the throw (a
  // throw is invisible to structured consumers; the event is what the UI
  // host, printers, exporters, and incident capture render). Used by the
  // recovery `halt`/`fail` arms, the §7.1 sub-agent escalation path in
  // `NeedTools`, and (G10) the wall-clock timeout stops — including the REPL
  // deadline-at-prompt path, which is why this lives at run scope rather
  // than inside `runOneTurn`.
  const publishRunFailed = async (report: FailureReport): Promise<void> => {
    const failureMessage = `${report.title}: ${report.detail}`;
    bus.publish({
      ...bus.envelope(),
      kind: "run_failed",
      class: report.class,
      message: failureMessage,
      ...(report.remediation !== undefined ? { remediation: report.remediation } : {}),
      exitCode: report.exitCode,
    });
    await logEvent("run_failed", {
      class: report.class,
      message: failureMessage,
      ...(report.remediation !== undefined ? { remediation: report.remediation } : {}),
      exitCode: report.exitCode,
    });
  };

  /**
   * G10 — convert a fired wall-clock limit into the classified terminal
   * stop: publish + log the `run_failed` report (class `"timeout"`), then
   * throw the matching `RunFailedError`. Callers invoke this only on the
   * paths where a timeout IS terminal (any scope in `singleTurn` mode; the
   * run deadline everywhere).
   */
  const throwTimeout = async (timeout: TimeoutAbortReason): Promise<never> => {
    const report = buildTimeoutFailureReport(timeout);
    await publishRunFailed(report);
    throw new RunFailedError(report);
  };

  /**
   * 0.6.0 §7.3 — the per-call options of one `runOneTurn`: `force` pins the
   * pool decision to a roster candidate (`policy: "forced"`, the cascade's
   * escalation rung or a `forcedCandidate` run); `role` / `stage` override
   * the attribution on the turn's model events; `defer` buffers the turn's
   * SUCCESSFUL pool observations onto the returned attempt instead of
   * recording them, so the strategy turn can stamp its judged quality on
   * them (§7.10). Failed calls are never deferred — `computeReward`
   * short-circuits on `!success` before reading quality, and deferring them
   * would disarm the misroute latch.
   */
  type TurnRunOptions = {
    readonly force?: PoolCandidate;
    readonly forceReason?: string;
    readonly role?: ModelRole;
    readonly stage?: string;
    /**
     * 0.6.0 §7.9 — the `model_pool.strategy` member the attempt belongs to
     * (`"cascade"`, `"model_directed"`). Stamped beside `stage` on the
     * attempt's `model_route` lines so `watchme report --feed-routing` can
     * join delayed quality PER STAGE rather than to the turn's first route.
     */
    readonly strategy?: string;
    readonly defer?: boolean;
    /**
     * §7.13 — the caller holds a standing answer to fall back to (the
     * cascade's graded draft): a generic terminal `fail` verdict from the
     * recovery ladder throws WITHOUT publishing `run_failed`, because the run
     * is not failing — the caller recovers. Classified halts (billing, auth,
     * a spent rate-limit budget) still publish and throw `RunFailedError`.
     */
    readonly fallible?: boolean;
  };
  type PendingPoolObservation = {
    readonly turn: {
      readonly modelString: string;
      readonly routeKey: string;
      readonly armId?: string;
    };
    readonly obs: RouteObservation;
  };
  type TurnAttempt = {
    terminalContent: Anthropic.ContentBlock[];
    usage: ModelUsage;
    /** The pool observations `defer` buffered (empty otherwise). */
    observations: PendingPoolObservation[];
    /** Priced spend of this attempt's main-turn calls, USD (0 when unpriced). */
    costUsd: number;
    /** Wire model id of the attempt's last main-turn response, when any. */
    servedModel?: string;
    /** The serving pool candidate's profile, when any. */
    profile?: string;
  };
  /**
   * 0.8.0 (design §5.1) — what a gated turn hands its caller: the answer, the
   * attempt's usage, and (when the attempt knows them) the arm that served it.
   * `runEvaluatedTurn` returns a full {@link TurnAttempt}; a committee turn
   * returns the first two. The provability gate reads the optional pair so
   * its verifier sees the same `servedModel` / `profile` the judge does.
   */
  type ServedTurn = {
    terminalContent: Anthropic.ContentBlock[];
    usage: ModelUsage;
    servedModel?: string;
    profile?: string;
  };
  /**
   * 0.8.0 (design §5.1, §5.4) — a turn the provability gate already ran its
   * ladder over (`gated`), with the standing pass's footer when the run
   * returns it (`footerTarget: "reply"`). The evaluated turn verifies its own
   * attempts (provability before the judge), so the wrapper around it only
   * hands such a turn on.
   */
  type GatedTurn = ServedTurn & { readonly footer?: string; readonly gated?: true };

  // -------------------------------------------------------------------------
  // 0.6.0 PR 9d — the side-call lifecycle (guide / shadow / committee). The
  // closures in `opts.sideCalls` make the model calls; this block decides
  // WHEN they run, what their text does, and publishes one `model_stage`
  // event per lifecycle transition (`started` | `done` | `failed` |
  // `skipped`, §8.1). `attachRoutingPersistence` mirrors every `model_stage`
  // into the session JSONL, so nothing here needs its own `logEvent`.
  // -------------------------------------------------------------------------
  /**
   * §7.12 / §14(2) — the classified `crewhaus_budget` stop, shared by the
   * per-model-call gate inside `runOneTurn` and the committee gate (a
   * committee REPLACES the primary turn, so nothing after it would gate the
   * run). `where` names the call the cap stopped.
   */
  /** The classified `crewhaus_budget` report a stop before `where` carries. */
  const budgetStopReport = (
    where: string,
    scope: "run" | "share" | "period" | "period_held" = "run",
    /**
     * A refusal by the spend meter (else the per-call cap check). `inFlight`: the
     * cap is reached counting the call still in progress that this loop runs inside.
     */
    meter?: { readonly inFlight?: boolean },
  ): FailureReport => {
    const usd = (micros: number): string => `$${(micros / 1_000_000).toFixed(4)}`;
    const counting = meter?.inFlight === true ? ", counting the call still in progress," : "";
    const runDetail = (): string => {
      if (meter === undefined) {
        const spentMicros =
          resumedCostUsdMicros + (budgetMeter?.getRunCost(bus.runId).totalUsdMicros ?? 0);
        return `${usd(spentMicros)} spent ≥ ${usd(opts.budget?.usdMicros ?? 0)} cap before ${where}${
          budgetDegraded ? " (degraded rung also reached the cap)" : ""
        }`;
      }
      // A loop on a meter it was handed (a sub-agent's) holds no figure of the run's cap.
      if (opts.spendMeter !== undefined || spendMeter === undefined) {
        return `the run's budget is used up${counting} before ${where}`;
      }
      const capText = usd(opts.budget?.usdMicros ?? 0);
      if (meter.inFlight === true) {
        return `the run's ${capText} budget is used up${counting} before ${where}`;
      }
      const snap = spendMeter.snapshot();
      // A worst case counted for a call that failed after it was sent is not money known spent.
      if (snap.assumedMicros > 0) {
        return `the run's ${capText} budget is used up before ${where}, counting calls that failed after they were sent at their worst case`;
      }
      return `${usd(snap.spentMicros)} spent ≥ ${capText} cap before ${where}`;
    };
    return {
      class: BUILTIN_FAILURE_CLASSES.crewhaus_budget.class,
      title: BUILTIN_FAILURE_CLASSES.crewhaus_budget.title,
      detail:
        scope === "period"
          ? `the harness's budget for this period is used up${counting} before ${where}`
          : scope === "period_held"
            ? `the harness's budget for this period is held by calls that never finished before ${where}`
            : scope === "share"
              ? `this sub-agent's share of the budget is used up${counting} before ${where}`
              : runDetail(),
      remediation: BUILTIN_FAILURE_CLASSES.crewhaus_budget.remediation,
      exitCode: BUILTIN_FAILURE_CLASSES.crewhaus_budget.exitCode,
    };
  };
  const failBudgetStop = async (where: string): Promise<never> => {
    const report = budgetStopReport(where);
    await publishRunFailed(report);
    throw new RunFailedError(report);
  };
  const sideCallContext = (
    messages: ReadonlyArray<Anthropic.MessageParam>,
    signal: AbortSignal,
  ): SideCallTurnContext => ({
    runContext,
    bus,
    turnNumber: runContext.turnNumber,
    instructions: opts.instructions,
    // A snapshot: the turn keeps appending to the live array after the side
    // call returns (and the shadow runs while it does).
    messages: [...messages],
    signal,
    // The side call nests under the turn it serves.
    ...(spans.turnSpan !== undefined ? { parentSpanId: spans.turnSpan } : {}),
    ...(poolScope !== undefined ? { scope: poolScope } : {}),
    // §7.12 — a multi-call closure re-reads the total cap between its calls.
    ...(opts.budget !== undefined
      ? { budgetGate: () => enforceBudget(runContext.turnNumber) }
      : {}),
    // Fixed now: a shadow that runs after a later call has started never adopts it.
    ...(spendMeter !== undefined ? { spend: spendMeter.within(inFlightReservation) } : {}),
  });

  // §7.4 — the guide block. Runs ONCE per strategy turn (keyed on the turn
  // number, so an evaluation retry or a cascade stage inside the same turn
  // never re-plans), before the turn's first model call. `first_turn` keeps
  // its block for the rest of the run (plan-execute); `turn` replaces it each
  // turn — and a `turn` guide that fails, returns nothing, is skipped or is
  // boundary-blocked leaves the turn UNGUIDED (§7.13): the previous turn's
  // block is dropped before the call, never re-injected beside a stage line
  // that says the guide did not run. Volatile by construction: never
  // persisted, never replayed on resume.
  let guideBlocks: Anthropic.TextBlockParam[] = [];
  let guideRanForTurn = 0;
  const maybeRunGuide = async (messages: ReadonlyArray<Anthropic.MessageParam>): Promise<void> => {
    const guide = opts.sideCalls?.guide;
    if (guide === undefined) return;
    if (guideRanForTurn === runContext.turnNumber) return;
    guideRanForTurn = runContext.turnNumber;
    if (guide.every === "turn") guideBlocks = [];
    if (guide.every === "first_turn" && runContext.turnNumber !== 1) return;
    const stage = {
      stage: "guide",
      strategy: "guide",
      role: "guide" as const,
      model: guide.model,
      ...(guide.profile !== undefined ? { profile: guide.profile } : {}),
    };
    // §6.2 — the guide is auxiliary spend: past the judge_share it is skipped
    // (never silently — the stage line says so) and the turn runs unguided.
    if (judgeShareExhausted()) {
      publishStage({ ...stage, outcome: "skipped", cause: "judge_share_exhausted" });
      return;
    }
    // §7.12 — the total cap gates every model call, the guide's included.
    // Same gate, same turn as the primary's first `NeedModel` gate a moment
    // later, so a `degrade` fired here is the one that gate would have fired;
    // on "stop" the guide is skipped and that gate ends the run.
    if ((await enforceBudget(runContext.turnNumber)) === "stop") {
      publishStage({ ...stage, outcome: "skipped", cause: "budget" });
      return;
    }
    publishStage({ ...stage, outcome: "started" });
    out.spinner.start("guide");
    let reply: GuideReply;
    try {
      reply = await guide.run(sideCallContext(messages, turnAbort.signal));
    } catch (err) {
      // §7.13 — a guide failure is non-fatal: the turn proceeds unguided.
      const message = err instanceof Error ? err.message : String(err);
      runContext.logger.warn("guide side call failed — turn proceeds unguided", { message });
      publishStage({ ...stage, outcome: "failed", cause: message });
      return;
    } finally {
      out.spinner.stop();
    }
    const text = reply.text?.trim() ?? "";
    if (text.length === 0) {
      publishStage({ ...stage, outcome: "skipped", cause: reply.cause ?? "empty" });
      return;
    }
    // Pillar 3 — the guide text enters the parent's own system region, so it
    // is classified HERE at TrustOrigin "consult" (the same tier as a Consult
    // reply) and lineage-tagged for the egress fabric. A malicious verdict
    // drops the block outright rather than injecting a redaction notice
    // into the system prompt.
    const boundary = await classifyBoundary(text, { origin: "consult" });
    if (boundary.action === "redact") {
      runContext.logger.warn(
        "guide text blocked by the boundary classifier — turn proceeds unguided",
      );
      publishStage({ ...stage, outcome: "failed", cause: "boundary-blocked" });
      return;
    }
    tagContent(runContext, text, "consult");
    guideBlocks = [{ type: "text", text: `<guide>\n${text}\n</guide>` }];
    publishStage({ ...stage, outcome: "done" });
    // Plan-execute: the plan also lands in the continuity plan store when the
    // seam is wired, and the `<current_plan>` tail re-renders from it.
    if (guide.every === "first_turn" && opts.continuity?.savePlan !== undefined) {
      try {
        await opts.continuity.savePlan(text, { sessionId: runContext.sessionId });
        runState.set({ [PLAN_DIRTY_STATE_KEY]: true });
      } catch (err) {
        runContext.logger.warn("guide plan write to the continuity store failed", {
          error: (err as Error).message,
        });
      }
    }
  };

  // §7.8 — the shadow (audition) lane. Scheduled AFTER the turn's answer is
  // final, so nothing the shadow does can change what the user gets; runs
  // on a deterministic sampled share of turns (seeded by the pool seed and
  // the turn number, so a replay samples the same turns); one shadow at a
  // time; awaited at teardown so a singleTurn host never drops it.
  let shadowInFlight: Promise<void> | undefined;
  let shadowFailures = 0;
  const sampleDraw = (turn: number): number => {
    // FNV-1a over `<seed>|shadow|<turn>` → [0, 1). Deterministic per run.
    let h = 0x811c9dc5;
    for (const ch of `${poolSeed}|shadow|${turn}`) {
      h ^= ch.charCodeAt(0);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h / 0x1_0000_0000;
  };
  const maybeScheduleShadow = (
    messagesBefore: ReadonlyArray<Anthropic.MessageParam>,
    primaryText: string,
  ): void => {
    const shadow = opts.sideCalls?.shadow;
    if (shadow === undefined) return;
    const turn = runContext.turnNumber;
    const served = lastPoolOutcome;
    const stage = {
      stage: "shadow",
      strategy: "shadow",
      role: "shadow" as const,
      model: shadow.candidate,
      ...(shadow.profile !== undefined ? { profile: shadow.profile } : {}),
    };
    // §7.9 — the shadow arm records under its ARM ID (the profile name when
    // the shadow candidate is a profile, else its model string), like every
    // live arm.
    const shadowArm = shadow.profile ?? shadow.candidate;
    if (
      served !== undefined &&
      (served.armId === shadowArm || served.modelString === shadow.candidate)
    ) {
      publishStage({ ...stage, outcome: "skipped", cause: "same-as-primary" });
      return;
    }
    if (sampleDraw(turn) >= shadow.sampleRate) {
      publishStage({ ...stage, outcome: "skipped", cause: "sample_rate" });
      return;
    }
    if (judgeShareExhausted()) {
      publishStage({ ...stage, outcome: "skipped", cause: "judge_share_exhausted" });
      return;
    }
    // §7.12 — the total cap gates the audition lane too (read-only: see
    // `totalCapReached` for why the shadow never fires `enforceBudget`).
    if (totalCapReached(turn)) {
      publishStage({ ...stage, outcome: "skipped", cause: "budget" });
      return;
    }
    if (primaryText.trim().length === 0) {
      publishStage({ ...stage, outcome: "skipped", cause: "empty-primary" });
      return;
    }
    const primaryModel = lastResponseWireModel ?? wireModelId;
    const seed = [...messagesBefore];
    publishStage({ ...stage, outcome: "started" });
    // Built now, while the turn it audits is open, so it nests under it.
    const shadowContext = sideCallContext(seed, runAbort.signal);
    const prior = shadowInFlight ?? Promise.resolve();
    shadowInFlight = prior.then(async () => {
      try {
        const v = await shadow.run({
          ...shadowContext,
          turnNumber: turn,
          primaryText,
          primaryModel,
        });
        const shadowCost = poolCostUsd(v.provider, v.model, v.usage);
        // Both arms record into the observe-only shadow lane under the
        // primary's band: the router never reads `shadow:` keys, so this
        // steers nothing until `route promote` folds it (PR 14).
        const sb = scoreboard;
        const rc = rewardConfig;
        if (served !== undefined && sb !== undefined && rc !== undefined) {
          // The primary's key is already `<scope>/<band>` under a scoped pool
          // (§7.9); the lane re-scopes the bare band as `shadow:<scope>/<band>`.
          const key = shadowRouteKey(unscopedRouteKey(served.routeKey), poolScope);
          const q = shadowLaneQuality(v.verdict);
          // §6.3 / §7.10 — each side of the audition is STAMPED, because the
          // two lines are not the same kind of evidence: the shadow arm never
          // served, while the primary already recorded this very turn live
          // through `recordPoolOutcome`. `route promote` folds the shadow side
          // and skips the primary one on this stamp; without it the promotion
          // could not tell them apart even in principle.
          const shadowObs = {
            success: true,
            latencyMs: v.latencyMs,
            ...(shadowCost !== undefined ? { costUsd: shadowCost } : {}),
            quality: q.shadow,
            attributedTo: SHADOW_LANE_SHADOW_ARM,
          };
          const primaryObs = {
            success: true,
            ...(served.latencyMs !== undefined ? { latencyMs: served.latencyMs } : {}),
            ...(served.costUsd !== undefined ? { costUsd: served.costUsd } : {}),
            quality: q.primary,
            attributedTo: SHADOW_LANE_PRIMARY_ARM,
          };
          sb.record(key, shadowArm, computeReward(shadowObs, rc), {
            ...shadowObs,
            ...routeProvenance(),
          });
          sb.record(key, served.armId, computeReward(primaryObs, rc), {
            ...primaryObs,
            ...routeProvenance(),
          });
        }
        publishStage({
          ...stage,
          model: v.model,
          outcome: "done",
          cause: v.agreed ? v.verdict : `${v.verdict} (orders disagreed)`,
          ...(shadowCost !== undefined ? { costUsdMicros: Math.round(shadowCost * 1e6) } : {}),
        });
      } catch (err) {
        // §7.13 — a shadow failure is silently dropped and counted.
        shadowFailures += 1;
        const message = err instanceof Error ? err.message : String(err);
        runContext.logger.warn("shadow side call failed — dropped", { message, shadowFailures });
        publishStage({ ...stage, outcome: "failed", cause: message });
      }
    });
  };
  const awaitShadow = async (): Promise<void> => {
    if (shadowInFlight === undefined) return;
    try {
      await shadowInFlight;
    } catch {
      // Every failure is caught inside the chain; this only guards teardown.
    }
  };

  async function runOneTurn(
    messages: Anthropic.MessageParam[],
    turnOpts: TurnRunOptions = {},
  ): Promise<TurnAttempt> {
    // 0.6.0 §7.4 — the guide runs once per strategy turn, before the turn's
    // first model call (a no-op without `sideCalls.guide`).
    await maybeRunGuide(messages);
    let state: TurnState = initialState;
    let terminalContent: Anthropic.ContentBlock[] = [];
    turnAttributionOverride = {
      ...(turnOpts.role !== undefined ? { role: turnOpts.role } : {}),
      ...(turnOpts.stage !== undefined ? { stage: turnOpts.stage } : {}),
      ...(turnOpts.strategy !== undefined ? { strategy: turnOpts.strategy } : {}),
    };
    const pendingObservations: PendingPoolObservation[] = [];
    let attemptCostUsd = 0;
    let attemptServedModel: string | undefined;
    let attemptServedProfile: string | undefined;
    /** §7.10 — defer a successful pool observation to the strategy-turn boundary, or fold it now. */
    const foldOutcome = (
      turn: { readonly modelString: string; readonly routeKey: string; readonly armId?: string },
      obs: RouteObservation,
    ): void => {
      if (turnOpts.defer === true && obs.success) {
        pendingObservations.push({
          turn: {
            modelString: turn.modelString,
            routeKey: turn.routeKey,
            ...(turn.armId !== undefined ? { armId: turn.armId } : {}),
          },
          obs,
        });
        return;
      }
      recordPoolOutcome(turn, obs);
    };
    // G02 — aggregate token usage across every MAIN-turn model call this
    // turn makes (each tool iteration streams once). Handed to the in-loop
    // evaluator so a judge can weigh cost/verbosity; side-calls (compaction,
    // the injected judge itself) publish no accumulation here.
    const turnUsage: { input: number; output: number; cacheRead: number; cacheCreate: number } = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheCreate: 0,
    };
    const accrueTurnUsage = (u: {
      readonly input: number;
      readonly output: number;
      readonly cacheRead?: number;
      readonly cacheCreate?: number;
    }): void => {
      turnUsage.input += u.input;
      turnUsage.output += u.output;
      turnUsage.cacheRead += u.cacheRead ?? 0;
      turnUsage.cacheCreate += u.cacheCreate ?? 0;
    };
    let recovery: RecoveryState = initialRecoveryState;
    const maxToolIterations = opts.maxToolIterations ?? DEFAULT_MAX_TOOL_ITERATIONS;
    let toolIterations = 0;
    // Item 26 — tool_use blocks THIS turn produced (fed to the NEXT turn's
    // tier decision) and the misroute-recovery escalation latch (a fast-tier
    // failure forces `default` for the rest of this turn). `servedFastTier`
    // records whether the LAST attempt streamed on the fast tier, so the
    // error catch only escalates a genuine fast-tier misroute.
    let thisTurnToolUseCount = 0;
    const thisTurnToolNames: string[] = [];
    let escalateTier = false;
    let servedFastTier = false;
    // Adaptive model routing — once a pool candidate fails, stick with the
    // strongest candidate for the rest of the run (misroute recovery, mirroring
    // the tier router's fast→default escalation latch).
    let escalatePool = false;
    // 0.6.0 §7.2.4 — the model's own `Escalate` request, once consumed: the
    // latch above is armed and the decision below names its target + receipt.
    let selfEscalation: HybridEscalationRequest | undefined;
    // 0.6.0 §7.2.3 — the classifier is budgeted as ONE model call per TURN:
    // every inner model call of a tool loop re-runs `preRoute` over the same
    // human message, so the verdict is memoised on that message object for
    // the rest of the turn (a new turn, or a new human message, classifies
    // afresh). Persisted on every route line either way.
    let turnClassifierVerdict:
      | {
          readonly message: Anthropic.MessageParam | undefined;
          readonly verdict: PreRouteClassifierVerdict;
        }
      | undefined;

    while (state.kind !== "Done") {
      if (turnAbort.signal.aborted) {
        state = transition(state, { kind: "Aborted" });
        continue;
      }

      switch (state.kind) {
        case "NeedModel": {
          // 0.6.0 §7.12 — the per-model-call budget gate: EVERY model call,
          // tool iterations included, on every host (the singleTurn path
          // never reached the REPL's pre-turn check, so a workflow step,
          // channel message or managed request was uncapped, and a runaway
          // tool loop could not be stopped by `budget` anywhere). A breach
          // here is the classified `crewhaus_budget` stop: it lands BEFORE
          // the request opens, so every tool result already obtained is
          // committed and no `tool_use` is left unanswered — the transcript
          // stays resumable. A `degrade` breach latches the rung, and the
          // call below AND every remaining call of this turn serve on it —
          // the second breach is the next turn boundary, so a degraded tool
          // loop finishes and a single-turn host gets one complete degraded
          // reply. (Sanctioned change §14(2).)
          if ((await enforceBudget(runContext.turnNumber)) === "stop") {
            await failBudgetStop(
              `model call ${toolIterations + 1} of turn ${runContext.turnNumber}`,
            );
          }
          out.write("agent> ");
          // Section 11 — pre-model hook. Deny short-circuits the turn with
          // a synthetic "[blocked by hook]" assistant message so the loop
          // exits cleanly (state transitions through ModelReturnedText →
          // Done(no_tools)).
          const preModel = await fireHook(
            "pre-model",
            {
              model: opts.model,
              streaming: opts.streaming === true,
              messageCount: messages.length,
            },
            spans.turnAt(),
          );
          // 0.6.0 §7.4 — the hook's `mutate.systemAppend` is HONOURED: a
          // string is appended to this call's system prompt in the volatile
          // region (after the cache-marked prefix, beside the candidate
          // overlay), so the same seam a guide model would use is open to a
          // hook. Accepted-then-discarded before this release.
          const hookSystemAppend =
            typeof preModel.mutate?.["systemAppend"] === "string" &&
            preModel.mutate["systemAppend"].length > 0
              ? (preModel.mutate["systemAppend"] as string)
              : undefined;
          if (!preModel.allowed) {
            const blockedText = `[blocked by hook] ${preModel.reason ?? "denied"}`;
            out.write(`${blockedText}\n`);
            const blockedBlock: Anthropic.TextBlock = {
              type: "text",
              text: blockedText,
              citations: null,
            };
            messages.push({ role: "assistant", content: [blockedBlock] });
            await logEvent("assistant_message", { content: [blockedBlock] });
            terminalContent = [blockedBlock];
            state = transition(state, { kind: "ModelReturnedText" });
            break;
          }
          // Animate "thinking…" through the model wait. The `agent> ` prefix
          // is kept across redraws and left behind when the spinner stops on
          // the first text delta (`writeText`) or tool header — so the silent
          // gap before the model responds now shows live progress. Cleared in
          // the catch below on any model-call error.
          out.spinner.start("thinking", { prefix: "agent> " });
          // Adaptive model routing — declared OUTSIDE the try so the catch can
          // read the chosen candidate + start time to record a failure reward.
          let poolTurn:
            | {
                readonly modelString: string;
                /** §7.9 — the arm id (profile name, else the model string). */
                readonly armId: string;
                readonly routeKey: string;
                readonly plan: CandidatePlan;
                readonly candidate: PoolCandidate;
              }
            | undefined;
          // The call's span, so the catch can close it (`./run-spans`).
          let modelSpanId: string | undefined;
          // The call's spend reservation until it settles, so the catch can let it go.
          let spendHeld: string | undefined;
          // Whether the call was handed to the provider: from then on it is counted.
          let spendSent = false;
          // What the call was reserved as, and the usage its stream reported in full.
          let spendHeldAs: { provider: ProviderId; model: string } | undefined;
          const spendReport: StreamReport = {};
          let modelCallStartMs = performance.now();
          try {
            // Section 27 — rate-limit the model call before opening the
            // stream. The keys are caller-configured (typically
            // `[provider, tenant?]`); a missing bucket fails closed and
            // surfaces the RateLimitError up to recovery-engine.
            if (opts.rateLimiter && opts.rateLimitKeys && opts.rateLimitKeys.length > 0) {
              await opts.rateLimiter.acquire(opts.rateLimitKeys, 1);
            }
            const modelStartEnv = bus.envelope(undefined, { parentSpanId: spans.turnSpan });
            modelSpanId = modelStartEnv.spanId;
            const modelAttempt = spans.openModel(modelStartEnv);
            // Section 27 — `model` carries the WIRE model id (the stripped
            // form the provider bills against, e.g. `bedrock/us.anthropic.…`
            // → `us.anthropic.…`) so cost-tracker pricing lookups and the
            // OTel `gen_ai.request.model` attribute match; the original
            // spec string rides along as `specModel` when it differs.
            // Item 22 — with a failover chain the serving candidate may not
            // be the primary: stamp the request with the chain's routing
            // plan (best-effort; the response event below uses lastServed(),
            // which is exact, so cost-tracker pricing always keys on the
            // model that actually served).
            const plannedCandidate = failoverChain?.plan();
            let reqWireModelId = plannedCandidate?.modelId ?? wireModelId;
            let reqProviderId = plannedCandidate?.providerId ?? providerId;
            // Item 27 — after a budget degrade, `failoverChain` is null and
            // `degradedSpecModel` is the running spec model.
            let reqSpecModel = plannedCandidate?.modelString ?? degradedSpecModel ?? opts.model;
            // The adapter this turn streams through: the primary/chain by
            // default, or a tier adapter when the two-tier router is active.
            let turnAdapter: ProviderAdapter = adapter;
            // Adaptive model routing — the PolicyRouter picks a pool candidate
            // this turn (static / heuristic / learned) from the SAME
            // deterministic signals as the tier router. `escalatePool` forces
            // the strongest candidate after a prior pool failure (misroute
            // recovery). Publish a `model_route` event and stream through the
            // chosen candidate; the outcome is folded into the reward
            // scoreboard post-turn. Takes precedence over the tier router (the
            // two are mutually exclusive in the spec).
            // 0.6.0 §7.2.4 — the `Escalate` tool's request (recorded during the
            // preceding tool iteration) is consumed HERE, exactly once, with the
            // transcript length snapshotted onto the receipt. With a pool it
            // arms the escalation latch so the rest of this turn is served by
            // the request's target; without one there is nothing to escalate
            // to — the request is consumed and logged, never silently kept.
            if (opts.escalation !== undefined && opts.escalation.pending() !== undefined) {
              const consumed = opts.escalation.consume({ transcriptLength: messages.length });
              if (consumed !== undefined) {
                if (poolRouter !== undefined) {
                  escalatePool = true;
                  selfEscalation = consumed;
                  // §7.2.4 — the self-escalation is a hybrid stage: one
                  // `started` line (what metrics count as the escalation),
                  // and the rest of the turn carries `role: "escalation"`.
                  turnAttributionOverride = {
                    ...turnAttributionOverride,
                    role: "escalation",
                    stage: "escalate",
                    strategy: "model_directed",
                  };
                  publishStage({
                    stage: "escalate",
                    strategy: "model_directed",
                    role: "escalation",
                    candidate:
                      poolRouter
                        .candidates()
                        .find((c) => c.modelString === consumed.target.modelString) ??
                      poolRouter.escalation(),
                    outcome: "started",
                    cause: "self",
                  });
                } else {
                  runContext.logger.warn(
                    "Escalate requested but no model_pool is active — nothing to escalate to",
                    { receipt: consumed.receipt, reason: consumed.reason },
                  );
                }
              }
            }
            if (poolRouter !== undefined) {
              // 0.6.0 §7.2 — the preRoute decision phase. The deterministic
              // signals (the tier router's four, plus the 0.6.0 additions:
              // the latest HUMAN user text — input only, never persisted —
              // image presence, last turn's tool names, the budget ratio and
              // the host's channel hint) feed the forced → directive → rules →
              // classifier → eligibility ladder; the resulting hint goes INTO
              // the synchronous `route()` and is persisted on the route line.
              const humanMessage = latestHumanUserMessage(messages);
              const humanText = humanMessage !== undefined ? messageText(humanMessage) : undefined;
              const budgetSpentRatio =
                opts.budget !== undefined && budgetMeter !== undefined && opts.budget.usdMicros > 0
                  ? Math.min(
                      1,
                      (resumedCostUsdMicros + budgetMeter.getRunCost(bus.runId).totalUsdMicros) /
                        opts.budget.usdMicros,
                    )
                  : undefined;
              const turnHasImages = transcriptHasImages(messages);
              const toolsInPlay = (anthropicTools?.length ?? 0) > 0;
              const routeSignals: RouteSignals = {
                contextTokens: contextTokenSignal(messages),
                toolsInPlay,
                turnIndex: Math.max(0, runContext.turnNumber - 1),
                priorTurnToolUseCount,
                ...(humanText !== undefined && humanText.length > 0 ? { userText: humanText } : {}),
                hasImages: turnHasImages,
                ...(priorTurnToolNames.length > 0 ? { toolNamesLastTurn: priorTurnToolNames } : {}),
                ...(budgetSpentRatio !== undefined ? { budgetSpentRatio } : {}),
                ...(opts.channelHint !== undefined ? { channelHint: opts.channelHint } : {}),
              };
              const roster = poolRouter.candidates();
              // N1 — each arm's eligibility inputs: the plan's (declared-
              // override-folded) features, the declared or table-known
              // context window / output cap, its own `requires`, and the
              // per-profile cost cap against what this run has spent on it.
              const preRouteArmOf = (c: PoolCandidate): PreRouteArm => {
                const plan = planFor(c);
                const cfg = poolCandidateConfigs.get(c);
                const table = resolveCapabilities(
                  DEFAULT_CAPABILITIES,
                  c.adapter.providerId,
                  c.modelId,
                );
                const contextWindow = cfg?.capabilities?.contextWindow ?? table?.contextWindow;
                const maxOutputTokens =
                  cfg?.capabilities?.maxOutputTokens ?? table?.maxOutputTokens;
                const breakerState = c.breaker?.state();
                const toolLimit = providerToolLimit(c.modelString, process.env);
                return {
                  armId: armIdOf(c),
                  modelString: c.modelString,
                  tags: c.tags,
                  ...(breakerState !== undefined ? { breakerState } : {}),
                  ...(toolLimit !== undefined
                    ? {
                        toolLimit: {
                          toolCount: plan.advertisedNames.size,
                          maxTools: toolLimit.maxTools,
                        },
                      }
                    : {}),
                  capabilities: {
                    features: plan.features,
                    ...(contextWindow !== undefined ? { contextWindow } : {}),
                    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
                  },
                  ...(cfg?.requires !== undefined ? { requires: cfg.requires } : {}),
                  ...(plan.costCapUsdMicros !== undefined
                    ? {
                        costCapUsdMicros: plan.costCapUsdMicros,
                        spentUsdMicros: plan.spentUsdMicros,
                      }
                    : {}),
                };
              };
              const preRouteArms: PreRouteArm[] = roster.map(preRouteArmOf);
              // The forced lane (§7.12 / §7.2.4 / §7.3) — a budget degrade
              // restricts the pool to its rung for the rest of the turn it
              // fired in (outranking everything below: escalating to the
              // strongest would defeat the cap); the cascade's escalation rung
              // (`runOneTurn(messages, { force })`, or a `forcedCandidate`
              // run) is pinned for the whole turn, outranking the misroute
              // latch; the escalation latch — a prior pool failure or the
              // model's own `Escalate` — names its target. All three reach
              // `preRoute` as the forced source, so a `/model` pin can never
              // disarm them and the N1 check covers the forced arm too
              // (§7.11). An off-roster rung hands `preRoute` its own
              // eligibility inputs.
              const cascadeForce = turnOpts.force;
              const cascadeForceReason =
                turnOpts.forceReason ?? "forced onto the cascade's escalation rung";
              const escalationTarget: PoolCandidate | undefined =
                cascadeForce !== undefined
                  ? cascadeForce
                  : escalatePool
                    ? ((selfEscalation !== undefined
                        ? roster.find((c) => c.modelString === selfEscalation?.target.modelString)
                        : undefined) ?? poolRouter.escalation())
                    : undefined;
              const forced: PreRouteForced | undefined =
                budgetDegraded && budgetDegradeRung !== undefined
                  ? {
                      ...(roster.includes(budgetDegradeRung)
                        ? { armId: armIdOf(budgetDegradeRung) }
                        : { candidate: preRouteArmOf(budgetDegradeRung) }),
                      lane: "budget",
                      reason: "budget_degrade",
                    }
                  : escalationTarget !== undefined
                    ? {
                        ...(roster.includes(escalationTarget)
                          ? { armId: armIdOf(escalationTarget) }
                          : { candidate: preRouteArmOf(escalationTarget) }),
                        lane: "escalation",
                        reason:
                          cascadeForce !== undefined
                            ? cascadeForceReason
                            : selfEscalation !== undefined
                              ? `Escalate receipt ${selfEscalation.receipt}`
                              : "pool failure",
                      }
                    : undefined;
              const pool = opts.modelPool;
              const classifierLabels = Object.keys(pool?.classifier?.labels ?? {});
              const routeClassifier = opts.routeClassifier;
              const classifierSkipReason =
                pool?.policy === "classifier" && judgeShareExhausted()
                  ? "judge_share_exhausted"
                  : undefined;
              const pre = await preRoute({
                roster: preRouteArms,
                signals: routeSignals,
                turn: {
                  hasImages: turnHasImages,
                  contextTokens: routeSignals.contextTokens,
                  toolsInPlay,
                },
                policy: pool?.policy ?? "static",
                ...(forced !== undefined ? { forced } : {}),
                ...(directivePin !== undefined ? { pin: directivePin } : {}),
                ...(pool?.rules !== undefined ? { rules: pool.rules } : {}),
                ...(pool?.policy === "classifier" && routeClassifier !== undefined
                  ? {
                      classifier: async (): Promise<PreRouteClassifierVerdict> => {
                        // Once per turn: a later inner call of the same turn
                        // (a tool iteration) reuses the verdict for the same
                        // human message instead of re-classifying it.
                        if (
                          turnClassifierVerdict !== undefined &&
                          turnClassifierVerdict.message === humanMessage
                        ) {
                          return turnClassifierVerdict.verdict;
                        }
                        // The classifier is its own metered model call: it
                        // takes the run's model-call limiter like the main
                        // call (§7.2.3) and publishes on the run bus under
                        // `role: "classifier"` so `judge_share` counts it.
                        if (
                          opts.rateLimiter &&
                          opts.rateLimitKeys &&
                          opts.rateLimitKeys.length > 0
                        ) {
                          await opts.rateLimiter.acquire(opts.rateLimitKeys, 1);
                        }
                        const verdict = await routeClassifier({
                          userText: humanText ?? "",
                          labels: classifierLabels,
                          bus,
                          signal: turnAbort.signal,
                          ...(spendMeter !== undefined ? { spend: spendMeter } : {}),
                        });
                        turnClassifierVerdict = { message: humanMessage, verdict };
                        return verdict;
                      },
                      classifierLabels,
                    }
                  : {}),
                ...(classifierSkipReason !== undefined ? { classifierSkipReason } : {}),
                ...(pool?.routing?.strongTag !== undefined
                  ? { strongTag: pool.routing.strongTag }
                  : {}),
              });
              const base = poolRouter.route(
                routeSignals,
                poolSeed,
                // Monotonic exploration sequence: the transcript length keeps
                // advancing across `--resume` (and a channel-bot's resume-per-
                // message), so ε-greedy draws a fresh coin per decision instead
                // of freezing on the reset-to-0 turnIndex. Deterministic on
                // replay (the same transcript reconstructs the same length).
                messages.length,
                pre.hint,
              );
              // The loop substitutes the forced lanes itself (the degrade rung
              // may sit outside the roster); everything else the router
              // already applied from the hint. The band (`routeKey`) is kept
              // so the arm is still keyed on the turn's difficulty. When
              // `preRoute` found the forced arm ineligible, its result names
              // the eligible roster arm served in its place (§7.11).
              const forcedCandidate: PoolCandidate | undefined =
                forced === undefined
                  ? undefined
                  : ((pre.forcedIneligible?.served !== undefined
                      ? roster.find((c) => armIdOf(c) === pre.forcedIneligible?.served)
                      : undefined) ??
                    (forced.lane === "budget" ? budgetDegradeRung : escalationTarget));
              let decision: PolicyDecision =
                forced?.lane === "budget" && forcedCandidate !== undefined
                  ? {
                      ...base,
                      candidate: forcedCandidate,
                      reason: "budget_degrade",
                      policy: "forced" as const,
                      explored: false,
                    }
                  : forced?.lane === "escalation" && forcedCandidate !== undefined
                    ? cascadeForce !== undefined
                      ? {
                          // 0.6.0 §7.3 — the cascade's escalation rung (or a
                          // `forcedCandidate` run): pinned for the whole turn,
                          // outranking the misroute latch, the directive pin
                          // and the policy (`preRoute` may have swapped in the
                          // strongest eligible arm when the rung failed N1).
                          ...base,
                          candidate: forcedCandidate,
                          reason: cascadeForceReason,
                          policy: "forced" as const,
                          explored: false,
                        }
                      : {
                          ...base,
                          candidate: forcedCandidate,
                          policy: "escalation" as const,
                          reason:
                            selfEscalation !== undefined
                              ? `escalated on the model's own Escalate request (receipt ${selfEscalation.receipt}: ${selfEscalation.reason}; was: ${base.reason})`
                              : `escalated to strongest candidate after a pool failure (was: ${base.reason})`,
                          explored: false,
                        }
                    : base;
              // §7.13 — an empty eligible set: the pick stands, the reason
              // says so, and a warning fires (the primary is always the
              // router's fallback here, so the run never halts on it). Under
              // a forced lane the same applies when the forced arm itself is
              // ineligible and no eligible arm remained to serve instead.
              const exclusionNotes = pre.excluded.map((e) => `${e.armId} ineligible (${e.reason})`);
              const reasonNotes = [...pre.notes, ...exclusionNotes];
              const nothingEligible =
                forced === undefined
                  ? pre.eligible.length === 0
                  : pre.forcedIneligible !== undefined && pre.forcedIneligible.served === undefined;
              if (nothingEligible) {
                reasonNotes.push(`no-eligible-candidate (served ${armIdOf(decision.candidate)})`);
                runContext.logger.warn("model_pool: no eligible candidate for this turn", {
                  picked: armIdOf(decision.candidate),
                  excluded: pre.excluded,
                });
              }
              if (reasonNotes.length > 0) {
                decision = { ...decision, reason: `${decision.reason}; ${reasonNotes.join("; ")}` };
              }
              const poolPlan = planFor(decision.candidate);
              turnAdapter = decision.candidate.adapter;
              reqWireModelId = decision.candidate.modelId;
              reqProviderId = decision.candidate.adapter.providerId;
              reqSpecModel = decision.candidate.modelString;
              poolTurn = {
                modelString: decision.candidate.modelString,
                armId: armIdOf(decision.candidate),
                routeKey: decision.routeKey,
                plan: poolPlan,
                candidate: decision.candidate,
              };
              // §5.3 / §8.1 — the routing attribution every route line gains:
              // the candidate's profile, its advertised-toolset fingerprint,
              // the eligible arms, the preRoute hint, the matched rule, the
              // classifier verdict and the pool's scope (each absent when the
              // pool declares nothing of the kind, so a bare pool's route
              // events keep their pre-0.6.0 shape — `eligible` and `hint` are
              // the two always present, since the phase always runs).
              const signalRecord = deriveSignalRecord(routeSignals);
              const { userTextHash, ...signalRest } = signalRecord;
              // §7.9 — the hybrid stage the decision serves. Present only on a
              // cascade / self-escalation attempt or a nested side call, so a
              // bare pool's route lines keep their pre-0.6.0 shape — and it is
              // what lets `watchme report --feed-routing` fold one delayed
              // quality onto EACH stage instead of the turn's first route.
              const routeStage = turnAttributionOverride.stage ?? opts.modelStage;
              const routeStrategy = turnAttributionOverride.strategy;
              const routeAttribution = {
                ...(routeStage !== undefined ? { stage: routeStage } : {}),
                ...(routeStrategy !== undefined ? { strategy: routeStrategy } : {}),
                ...(poolPlan.profile !== undefined ? { profile: poolPlan.profile } : {}),
                ...(poolPlan.fromPool ? { toolsetFingerprint: poolPlan.toolsetFingerprint } : {}),
                eligible: pre.eligible,
                hint: {
                  source: pre.hint.source,
                  ...(pre.hint.forcedArm !== undefined ? { forcedArm: pre.hint.forcedArm } : {}),
                  ...(pre.hint.excludedArms !== undefined
                    ? { excludedArms: pre.hint.excludedArms }
                    : {}),
                  ...(pre.hint.routeKeySuffix !== undefined
                    ? { routeKeySuffix: pre.hint.routeKeySuffix }
                    : {}),
                  ...(Object.keys(pre.hint.evidence).length > 0
                    ? { evidence: describeHintEvidence(pre.hint.evidence) }
                    : {}),
                },
                ...(pre.ruleId !== undefined ? { ruleId: pre.ruleId } : {}),
                ...(pre.classifierVerdict !== undefined
                  ? { classifierVerdict: pre.classifierVerdict }
                  : {}),
                ...(poolScope !== undefined ? { scope: poolScope } : {}),
              };
              // Derived values only — never the user's text (§7.2.2).
              const persistedSignals = {
                ...signalRest,
                ...(userTextHash !== undefined ? { textHash: userTextHash } : {}),
              };
              // 0.6.0 (design §8.1) — `specModel` (when it differs from the
              // wire id) closes the wire/spec identity split: scoreboard arms
              // key on the SPEC string, so this is what lets `route explain`
              // name the same arm `route status` shows.
              const routeSpecModel =
                decision.candidate.modelString !== decision.candidate.modelId
                  ? { specModel: decision.candidate.modelString }
                  : {};
              // §7.10 / §7.9 — the floor verdict and the scoped-arm backoff
              // (each present only when the learned policy produced one).
              const learnedAttribution = {
                ...(decision.floor !== undefined ? { floor: decision.floor } : {}),
                ...(decision.backedOffTo !== undefined
                  ? { backedOffTo: decision.backedOffTo }
                  : {}),
              };
              bus.publish({
                ...bus.envelope(),
                kind: "model_route",
                routeKey: decision.routeKey,
                model: decision.candidate.modelId,
                policy: decision.policy,
                reason: decision.reason,
                ...(decision.explored ? { explored: true } : {}),
                ...(poolPolicyVersion !== undefined ? { policyVersion: poolPolicyVersion } : {}),
                ...routeSpecModel,
                signals: persistedSignals,
                ...routeAttribution,
                ...learnedAttribution,
              });
              // Persist the decision so `crewhaus route explain <session>` can
              // replay per-turn routing after the fact. Non-conversational, so
              // `replayMessageHistory` ignores it and `--resume` is unaffected.
              await logEvent("model_route", {
                turnNumber: runContext.turnNumber,
                routeKey: decision.routeKey,
                model: decision.candidate.modelId,
                policy: decision.policy,
                reason: decision.reason,
                explored: decision.explored,
                ...(poolPolicyVersion !== undefined ? { policyVersion: poolPolicyVersion } : {}),
                ...routeSpecModel,
                signals: persistedSignals,
                ...routeAttribution,
                ...learnedAttribution,
              });
            } else if (tierRouter !== undefined && !budgetDegraded) {
              // Item 26 — two-tier turn-difficulty router. Pick a tier from
              // (0.6.0 §7.12 — bypassed once a budget degrade has swapped
              // `adapter`: both tiers collapse to the rung, which the default
              // path below now serves, so the `model_failover` the swap
              // published is true.)
              // DETERMINISTIC per-turn signals (context size, tools-in-play,
              // turn index, prior-turn tool_use density); a fast-tier misroute
              // recovery forces `default` (see the catch below). Publish the
              // decision as a `model_tier_route` event, then stream through the
              // chosen tier's already-resolved adapter.
              const decision = escalateTier
                ? { tier: "default" as const, reason: "escalated after fast-tier failure" }
                : tierRouter.route({
                    contextTokens: contextTokenSignal(messages),
                    toolsInPlay: (anthropicTools?.length ?? 0) > 0,
                    // `turnNumber` is 1-based (incremented before the turn
                    // runs); the router wants a 0-based index so its
                    // first-turn check keys on the opening turn.
                    turnIndex: Math.max(0, runContext.turnNumber - 1),
                    priorTurnToolUseCount,
                  });
              const chosen = tierRouter.tier(decision.tier);
              turnAdapter = chosen.adapter;
              reqWireModelId = chosen.modelId;
              reqProviderId = chosen.adapter.providerId;
              reqSpecModel = chosen.modelString;
              servedFastTier = decision.tier === "fast";
              bus.publish({
                ...bus.envelope(),
                kind: "model_tier_route",
                tier: decision.tier,
                model: chosen.modelId,
                reason: decision.reason,
                ...(escalateTier ? { escalated: true } : {}),
              });
              // 0.6.0 (design §8.1) — the tier twin of the durable
              // `model_route` line: persisted beside the publish so `route
              // explain` covers tiers too. Non-conversational, so
              // `replayMessageHistory` ignores it and `--resume` is unaffected.
              await logEvent("model_tier_route", {
                turnNumber: runContext.turnNumber,
                tier: decision.tier,
                model: chosen.modelId,
                reason: decision.reason,
                ...(escalateTier ? { escalated: true } : {}),
              });
            }
            // 0.6.0 §4.4 — SELECT the plan: once per model call, after the
            // whole routing if-else chain (pool / tier / default / degraded
            // primary) and before the request is built. The pool branch chose
            // its candidate's plan; every other branch serves on the primary
            // plan, whose settings ARE the run's — so nothing below changes
            // for a single-model run. `servingPlan` is what the dispatch
            // gate, the permission / rate / tool_config seams and `ListTools`
            // read for every tool call this model call produces.
            const plan: CandidatePlan = poolTurn?.plan ?? degradedPlan ?? primaryPlan;
            servingPlan = plan;
            // The served arm for children: the pool candidate's identity when
            // one serves, else whatever this call is going to (a tier, the
            // degrade rung, or the primary — `reqSpecModel` is that model).
            servedArm = {
              model: reqSpecModel,
              wireModelId: reqWireModelId,
              ...(plan.profile !== undefined ? { profile: plan.profile } : {}),
              armId: plan.fromPool ? plan.armId : reqSpecModel,
              fromPool: plan.fromPool,
            };
            listToolsSummaries = plan.listToolsSummaries;
            const t0Model = performance.now();
            modelCallStartMs = t0Model;
            let streamChunkIndex = 0;

            // Section 17 — `adapter.stream(req)` returns
            // `AsyncIterable<StreamEvent>`; we accumulate via
            // `consumeStream` (callbacks for stdout streaming + token
            // telemetry) and pull the final canonical message at the
            // end. The canonical content blocks are wire-compatible
            // with `Anthropic.ContentBlock` so existing message-history
            // bookkeeping continues to work.
            // Note: `messages` is `Anthropic.MessageParam[]` whose
            // content union is structurally a superset of canonical
            // (it includes `document`, deprecated `tool_result`
            // shapes, etc.). Cast to the canonical surface — the
            // bookkeeping is wire-compatible for the block kinds we
            // actually consume (text / image / tool_use / tool_result
            // / thinking).
            // Item 22 — the failover chain rewrites `model` per serving
            // candidate internally; the planned id here is the single-adapter
            // value and the chain's best-effort prediction otherwise.
            // v0.3.0 §2.5 — the volatile continuity tail is rebuilt for
            // EVERY model call and appended AFTER the frozen cache-marked
            // prefix, so a plan/ledger edit re-tokenizes only the tail.
            // `[]` when the seam is absent — the request payload is then
            // byte-identical to a pre-0.3.0 runtime.
            const continuityTail = await buildContinuityTail();
            // Item 9 / G79 — cache the settled transcript prefix when the
            // serving adapter supports explicit caching. A request-local copy;
            // the persisted `messages` array never carries the marker.
            // 0.6.0 §4.4 — a candidate declared `caching: off` carries no
            // marker anywhere (system markers are stripped below too).
            const keepCacheMarkers = plan.cacheMode !== "off";
            const reqMessages =
              turnAdapter.features.caching === "explicit" && keepCacheMarkers
                ? withMessageCacheBreakpoint(messages)
                : messages;
            // 0.6.0 §4.4 item 1 — the request is built from the SERVING plan
            // and hoisted into a const so `model_request` can echo what the
            // adapter will actually send (`effectiveParams`, PR 5's SPI).
            // G01 — every MAIN-turn request (and only these: compaction /
            // judge side-calls build their own requests) carries the plan's
            // resolved thinking fields, and the token ceiling is the
            // thinking-aware `effectiveMaxTokens` — per candidate now.
            // The people block: rebuilt for every model call, after the volatile
            // recalled block and before the continuity tail, with no cache marker.
            // `[]` with no seam, so the request is byte-identical.
            const peopleBlocks =
              peopleTurns !== undefined
                ? await peopleTurns({
                    rc: runContext,
                    sessionId,
                    runId: runContext.runId,
                    // The run the sensitivity mark goes on, in the ledger that holds it.
                    markPlace: runMarkPlaceOf(runContext, opts, opts.settingsDir, persistSession),
                    logEvent: (kind, payload) => logEvent(kind, payload),
                    publish: (event) =>
                      bus.publish({ ...bus.envelope(), kind: "people_context", ...event }),
                  })
                : [];
            const req: ProviderRequest = {
              model: reqWireModelId,
              system: [
                ...systemBlocks.map((b) => ({
                  type: "text" as const,
                  text: b.text,
                  ...(b.cache_control !== undefined && keepCacheMarkers
                    ? { cache_control: b.cache_control }
                    : {}),
                })),
                // Item 2 / G21 — the volatile recalled-memory block: rebuilt
                // per-turn in per-turn recall mode, NO cache marker, sits in
                // the mutable tail so a swap never busts the frozen prefix.
                ...volatileRecallBlocks.map((b) => ({ type: "text" as const, text: b.text })),
                ...peopleBlocks,
                ...continuityTail.map((b) => ({ type: "text" as const, text: b.text })),
                // 0.6.0 §7.4 — the `<guide>` block: volatile like the tail it
                // follows (after the cache marker, so a per-turn guide re-writes
                // only the transcript cache entry, never the frozen prefix),
                // and before the candidate overlay.
                ...guideBlocks.map((b) => ({ type: "text" as const, text: b.text })),
                // 0.6.0 §4.4 — the candidate's instructions overlay: appended
                // in the VOLATILE region after the continuity tail, never
                // before the cache marker, so switching candidates re-writes
                // only the tail and the frozen system prefix stays cached.
                ...(plan.overlayBlock !== undefined
                  ? [{ type: "text" as const, text: plan.overlayBlock.text }]
                  : []),
                // 0.6.0 §7.4 — the `pre-model` hook's `mutate.systemAppend`,
                // volatile like the overlay (never cache-marked).
                ...(hookSystemAppend !== undefined
                  ? [{ type: "text" as const, text: hookSystemAppend }]
                  : []),
              ],
              messages: reqMessages as Parameters<ProviderAdapter["stream"]>[0]["messages"],
              tools:
                plan.anthropicTools !== undefined
                  ? plan.anthropicTools.map((t) => ({
                      name: t.name,
                      description: t.description ?? "",
                      input_schema: t.input_schema as Record<string, unknown>,
                    }))
                  : undefined,
              maxTokens: plan.params.effectiveMaxTokens,
              ...(plan.params.thinking !== undefined ? { thinking: plan.params.thinking } : {}),
              ...(plan.params.reasoningEffort !== undefined
                ? { reasoningEffort: plan.params.reasoningEffort }
                : {}),
              ...(plan.params.temperature !== undefined
                ? { temperature: plan.params.temperature }
                : {}),
              signal: turnAbort.signal,
            };
            // The adapter's own echo of what it will send after its parameter
            // gating (Claude 5 drops `temperature`, …) — set only when the
            // serving adapter implements the projection and can project it
            // (a wrapper reports `undefined` for "cannot project").
            const effectiveParams = turnAdapter.effectiveParams?.(req);
            // Run records (`./run-records`): `context_assembled` (counts) on
            // the bus, then the call's `context_manifest` in the session log.
            const assembledReq = manifestRecorder.assembled(req, {
              frozen: systemBlockKinds,
              volatileRecall: volatileRecallBlocks.length,
              ...(peopleBlocks.length > 0 ? { people: peopleBlocks.length } : {}),
              tail: tailRegions(continuityTail, lastTail?.refs),
              guide: guideBlocks.length,
              overlay: plan.overlayBlock !== undefined,
              hookAppend: hookSystemAppend !== undefined,
            });
            bus.publish({
              ...modelStartEnv,
              kind: "model_request",
              model: reqWireModelId,
              ...(reqSpecModel !== reqWireModelId ? { specModel: reqSpecModel } : {}),
              provider: reqProviderId,
              messageCount: messages.length,
              toolCount: plan.anthropicTools?.length ?? 0,
              streaming: opts.streaming === true,
              ...modelAttribution(),
              ...planAttribution(plan),
              ...(effectiveParams !== undefined ? { effectiveParams } : {}),
              ...(modelAttempt.retryOf !== undefined ? { retryOf: modelAttempt.retryOf } : {}),
            });
            const manifestCall = await manifestRecorder.manifest(assembledReq, {
              span: modelStartEnv.spanId,
              turn: { run: runContext.turnNumber, session: resumedTurns + runContext.turnNumber },
              ...(modelAttempt.attempt !== undefined ? { attempt: modelAttempt.attempt } : {}),
              model: {
                wire: reqWireModelId,
                ...(reqSpecModel !== reqWireModelId ? { spec: reqSpecModel } : {}),
                provider: reqProviderId,
                ...(plan.profile !== undefined ? { profile: plan.profile } : {}),
              },
              ...(effectiveParams !== undefined ? { effective: effectiveParams } : {}),
            });
            spans.noteCall(modelStartEnv.spanId, manifestCall);
            // G10 — arm the per-model-call watchdog for exactly the stream's
            // lifetime: cleared right after each drain below and (throw
            // paths) at the top of the catch.
            // The spend meter (`./spend-wiring`): this call's worst case is reserved before it
            // is sent. A refusal on spend ends the run as a cap does; its report is published
            // once, by the recovery halt this throw reaches, and nothing of the call is logged.
            if (spendMeter !== undefined) {
              const reservation = `rsv_${modelStartEnv.spanId}`;
              const held = await reserveModelCall(
                spendMeter,
                reservation,
                estimateRequestMicros(spendMeter, req, reqProviderId, reqWireModelId),
                { run: runContext.runId, model: reqWireModelId },
                turnAbort.signal,
              );
              if (!held.admitted) {
                throw new RunFailedError(
                  budgetStopReport(
                    `model call ${toolIterations + 1} of turn ${runContext.turnNumber}`,
                    held.held === true ? "period_held" : held.scope,
                    { inFlight: held.inFlight === true },
                  ),
                );
              }
              spendHeld = reservation;
              spendHeldAs = { provider: reqProviderId, model: reqWireModelId };
              inFlightReservation = reservation;
            }
            armModelCallTimer();
            spendSent = true;
            const reqStream = turnAdapter.stream(req);
            const callStream =
              spendMeter !== undefined ? notingUsage(reqStream, spendReport) : reqStream;

            if (opts.streaming) {
              // Streaming path: dispatch tools mid-stream via the
              // refactored streaming-tool-executor (now consumes
              // AsyncIterable<StreamEvent> directly).
              void modelStartEnv;
              // 0.6.0 §7.9 — union of the mid-stream tool spans, so the pool
              // reward's latency term below is the MODEL's latency, not the
              // tools'. Wall time (`durationMs`, `turn_end`) is untouched.
              const toolSpans = createSpanUnionTracker();
              const onTextDelta = (chunk: string): void => {
                writeText(chunk);
                bus.publish(
                  {
                    ...bus.envelope(undefined, { parentSpanId: modelStartEnv.spanId }),
                    kind: "model_stream_token",
                    chunkIndex: streamChunkIndex++,
                    deltaChars: chunk.length,
                  },
                  { ephemeral: true },
                );
              };
              const { finalContent, toolResults, stopReason, usage } = await executeStreaming(
                callStream,
                {
                  // 0.6.0 §4.4 — the serving candidate's advertised tools; a
                  // name outside them still reaches `runTool`, where the
                  // dispatch gate refuses it naming the profile.
                  toolByName: plan.toolByName,
                  abortSignal: turnAbort.signal,
                  onTextDelta,
                  // Honor the same concurrency bound as the non-streaming
                  // path — otherwise `maxConcurrentTools` would be silently
                  // ignored under `streaming: true`.
                  maxConcurrent: opts.maxConcurrentTools ?? DEFAULT_MAX_CONCURRENT_TOOLS,
                  runTool: async (block) => {
                    toolSpans.enter();
                    try {
                      return await executeOneToolUse({
                        id: block.id,
                        name: block.name,
                        input: block.input,
                      });
                    } finally {
                      toolSpans.exit();
                    }
                  },
                  onEvent: (e) => {
                    runContext.logger.debug("streaming-tool", { ...e });
                  },
                },
              );
              clearModelCallTimer();
              endTurn();
              accrueTurnUsage(usage);

              // On `stop_reason: "max_tokens"` the model may have been cut off
              // mid-`tool_use`; the streaming executor only runs a call once its
              // input JSON closes, so a truncated call has no `tool_result`.
              // Strip such orphans before they enter history — an unanswered
              // `tool_use` 400s every later request (see the non-streaming path
              // and `sanitizeOrphanToolUses`).
              const answeredStreamIds = new Set(
                toolResults
                  .map((r) => (r as { tool_use_id?: unknown }).tool_use_id)
                  .filter((id): id is string => typeof id === "string"),
              );
              const committedStreamContent =
                stopReason === "max_tokens"
                  ? finalContent.filter(
                      (b) =>
                        b.type !== "tool_use" ||
                        ((b as { id?: unknown }).id !== undefined &&
                          answeredStreamIds.has((b as { id: string }).id)),
                    )
                  : finalContent;

              if (committedStreamContent.length > 0) {
                messages.push({
                  role: "assistant",
                  content: committedStreamContent as Anthropic.MessageParam["content"],
                });
                await logEvent(
                  "assistant_message",
                  { content: committedStreamContent },
                  modelStartEnv.spanId,
                );
              }
              terminalContent = [...committedStreamContent] as Anthropic.ContentBlock[];
              // Item 22 — lastServed() is exact: the candidate that actually
              // streamed this response. Cost-tracker prices off this pair.
              const servedStreaming = failoverChain?.lastServed();
              // With a pool, the served identity is the chosen candidate — or,
              // when the candidate is a per-profile failover chain (§4.4), the
              // chain member `lastServed()` names, so cost-tracker prices the
              // member that streamed and never bills a fallback's tokens to
              // the profile's primary. The ARM stays the candidate.
              const poolServedS = poolTurn?.candidate.lastServed?.();
              const respModelIdS =
                poolTurn !== undefined
                  ? (poolServedS?.modelId ?? reqWireModelId)
                  : (servedStreaming?.modelId ?? wireModelId);
              const respSpecModelS =
                poolTurn !== undefined
                  ? (poolServedS?.modelString ?? poolTurn.modelString)
                  : (servedStreaming?.modelString ?? degradedSpecModel ?? opts.model);
              const respProviderS =
                poolTurn !== undefined
                  ? (poolServedS?.providerId ?? reqProviderId)
                  : (servedStreaming?.providerId ?? providerId);
              bus.publish({
                ...bus.endEnvelope(modelStartEnv),
                kind: "model_response",
                // Wire model id, NOT the spec string — cost-tracker resolves
                // pricing on this field (see the model_request publish above).
                model: respModelIdS,
                ...(respSpecModelS !== respModelIdS ? { specModel: respSpecModelS } : {}),
                provider: respProviderS,
                stopReason: stopReason ?? "end_turn",
                usage,
                durationMs: performance.now() - t0Model,
                ...modelAttribution(),
                ...planAttribution(plan),
              });
              if (spendMeter !== undefined && spendHeld !== undefined) {
                const id = spendHeld;
                spendHeld = undefined;
                inFlightReservation = undefined;
                await settleModelCall({
                  meter: spendMeter,
                  id,
                  runContext,
                  bus,
                  budgeted: opts.budget !== undefined,
                  provider: respProviderS,
                  wireModelId: respModelIdS,
                  role: opts.modelRole,
                  // A stream that ended without its final counts (an abort ends some
                  // silently) is counted at its reserved worst case.
                  usage: spendReport.usage === undefined ? undefined : usage,
                  meta: { run: runContext.runId, model: respModelIdS },
                });
              }
              await spans.closeModel(modelStartEnv.spanId);
              await recordServedModel(respModelIdS);
              // Item 4 / G28 — record the provider's real input_tokens for the
              // next pre-turn compaction trigger + routing signal. A response
              // that reports NO usage (sum 0) means "unknown", not "empty":
              // keep the last known count (undefined pre-first-call) so both the
              // trigger and the router fall back to the chars/4 estimate instead
              // of reading the context as empty and silently disabling compaction.
              const reportedInputTokens = responseInputTokens(usage);
              if (reportedInputTokens > 0) lastModelInputTokens = reportedInputTokens;
              lastResponseWireModel = respModelIdS;
              attemptServedModel = respModelIdS;
              // Adaptive model routing — fold this successful turn into the
              // reward scoreboard so the learned policy improves next run.
              if (poolTurn !== undefined) {
                const costUsd = poolCostUsd(respProviderS, respModelIdS, usage);
                // §4.4 — the arm's own spend, read by the per-profile cost cap.
                if (costUsd !== undefined)
                  poolTurn.plan.spentUsdMicros += Math.round(costUsd * 1e6);
                if (costUsd !== undefined) attemptCostUsd += costUsd;
                attemptServedProfile = poolTurn.plan.profile;
                foldOutcome(poolTurn, {
                  success: true,
                  // §7.9 — model latency excluding the runTool spans (the
                  // non-streaming fold below is already tool-free).
                  latencyMs: modelLatencyMs(t0Model, performance.now(), toolSpans.busyMs()),
                  ...(costUsd !== undefined ? { costUsd } : {}),
                });
              }
              await fireHook(
                "post-model",
                {
                  streaming: true,
                  contentBlocks: finalContent.length,
                },
                { span: modelStartEnv.spanId },
              );

              const toolUses = committedStreamContent.filter(
                (b): b is Extract<typeof b, { type: "tool_use" }> => b.type === "tool_use",
              );
              if (toolUses.length === 0) {
                state = transition(state, { kind: "ModelReturnedText" });
                break;
              }

              // Item 26 — accrue this turn's tool_use count (next-turn tier signal).
              thisTurnToolUseCount += toolUses.length;
              for (const tu of toolUses) thisTurnToolNames.push(tu.name);
              for (const tu of toolUses) {
                // (#386) — loop detection compares OPERATIVE inputs: a
                // runtime-injected justification is re-worded every call, so
                // recording it would make identical gated calls hash apart
                // and hide exactly the loops the detector exists to catch.
                toolUseHistory.push({
                  id: tu.id,
                  name: tu.name,
                  input: operativeToolInput(tu.name, tu.input),
                });
              }
              messages.push({ role: "user", content: [...toolResults] });
              await logEvent("user_message", { content: [...toolResults] });
              const loopOutcome = evaluateToolLoop();
              await loopVerdict(loopOutcome);
              if (loopOutcome.kind === "message") {
                messages.push(markSynthetic(loopOutcome.message));
                await logEvent("user_message", {
                  content: loopOutcome.message.content,
                  synthetic: true,
                });
              }

              // Synthesize the two transitions the state machine expects:
              // tools have already executed during the stream so we
              // collapse ModelReturnedToolUse → ToolsExecuted into a
              // single hop back to NeedModel. (G27: on an `abort` loop
              // escalation the second hop is the Aborted transition — the
              // NeedTools state accepts it — ending the turn instead.)
              const tsmBlocks: TsmToolUseBlock[] = toolUses.map((t) => ({
                id: t.id,
                name: t.name,
                input: t.input,
              }));
              state = transition(state, { kind: "ModelReturnedToolUse", toolUses: tsmBlocks });
              if (loopOutcome.kind === "abort") {
                await recordLoopAbort(loopOutcome.detection);
                state = transition(state, { kind: "Aborted" });
                break;
              }
              state = transition(state, { kind: "ToolsExecuted" });
              break;
            }

            // Non-streaming path: drain the AsyncIterable into a final
            // `ProviderMessage` while emitting text deltas to stdout.
            const final = await consumeStream(callStream, {
              onTextDelta: (chunk) => {
                writeText(chunk);
                bus.publish(
                  {
                    ...bus.envelope(undefined, { parentSpanId: modelStartEnv.spanId }),
                    kind: "model_stream_token",
                    chunkIndex: streamChunkIndex++,
                    deltaChars: chunk.length,
                  },
                  { ephemeral: true },
                );
              },
            });
            clearModelCallTimer();
            endTurn();
            accrueTurnUsage(final.usage);

            // Item 22 — lastServed() is exact: the candidate that actually
            // streamed this response. Cost-tracker prices off this pair.
            const servedCandidate = failoverChain?.lastServed();
            // With a pool, the served identity is the chosen candidate — or the
            // member its per-profile chain actually served (§4.4, see the
            // streaming site above).
            const poolServed = poolTurn?.candidate.lastServed?.();
            const respWireModelId =
              poolTurn !== undefined
                ? (poolServed?.modelId ?? reqWireModelId)
                : (servedCandidate?.modelId ?? wireModelId);
            const respSpecModel =
              poolTurn !== undefined
                ? (poolServed?.modelString ?? poolTurn.modelString)
                : (servedCandidate?.modelString ?? degradedSpecModel ?? opts.model);
            const respProvider =
              poolTurn !== undefined
                ? (poolServed?.providerId ?? reqProviderId)
                : (servedCandidate?.providerId ?? providerId);
            bus.publish({
              ...bus.endEnvelope(modelStartEnv),
              kind: "model_response",
              // Wire model id, NOT the spec string — cost-tracker resolves
              // pricing on this field (see the model_request publish above).
              model: respWireModelId,
              ...(respSpecModel !== respWireModelId ? { specModel: respSpecModel } : {}),
              provider: respProvider,
              stopReason: final.stopReason,
              usage: final.usage,
              durationMs: performance.now() - t0Model,
              ...modelAttribution(),
              ...planAttribution(plan),
            });
            if (spendMeter !== undefined && spendHeld !== undefined) {
              const id = spendHeld;
              spendHeld = undefined;
              inFlightReservation = undefined;
              await settleModelCall({
                meter: spendMeter,
                id,
                runContext,
                bus,
                budgeted: opts.budget !== undefined,
                provider: respProvider,
                wireModelId: respWireModelId,
                role: opts.modelRole,
                // A stream that ended without its final counts is counted at its worst case.
                usage: spendReport.usage === undefined ? undefined : final.usage,
                meta: { run: runContext.runId, model: respWireModelId },
              });
            }
            await spans.closeModel(modelStartEnv.spanId);
            await recordServedModel(respWireModelId);
            // Item 4 / G28 — record the provider's real input_tokens for the
            // next pre-turn compaction trigger + routing signal. A response that
            // reports NO usage (sum 0) means "unknown", not "empty": keep the
            // last known count (undefined pre-first-call) so both the trigger and
            // the router fall back to the chars/4 estimate instead of reading the
            // context as empty and silently disabling compaction.
            const reportedInputTokens = responseInputTokens(final.usage);
            if (reportedInputTokens > 0) lastModelInputTokens = reportedInputTokens;
            lastResponseWireModel = respWireModelId;
            attemptServedModel = respWireModelId;
            // Adaptive model routing — fold this successful turn into the
            // reward scoreboard so the learned policy improves next run.
            if (poolTurn !== undefined) {
              const costUsd = poolCostUsd(respProvider, respWireModelId, final.usage);
              // §4.4 — the arm's own spend, read by the per-profile cost cap.
              if (costUsd !== undefined) poolTurn.plan.spentUsdMicros += Math.round(costUsd * 1e6);
              if (costUsd !== undefined) attemptCostUsd += costUsd;
              attemptServedProfile = poolTurn.plan.profile;
              foldOutcome(poolTurn, {
                success: true,
                latencyMs: performance.now() - t0Model,
                ...(costUsd !== undefined ? { costUsd } : {}),
              });
            }

            // Persist the assistant turn. On a clean stop the FULL content-block
            // array is committed so subsequent `tool_result` references resolve.
            //
            // On `stop_reason: "max_tokens"` the model was cut off mid-reply, so
            // any `tool_use` it emitted is necessarily un-executed — the
            // truncation routes to recovery below, BEFORE the `NeedTools` state
            // runs a tool — and its input is truncated / `__parse_error`
            // garbage. Committing such an orphan `tool_use` would make every
            // later request 400 ("tool_use ids ... without tool_result blocks
            // immediately after"); the recovery loop cannot clear that by
            // appending a text nudge, so the run bricks once the tombstone
            // budget is spent. Strip the orphan here, before it enters either
            // in-memory history OR the resumable event log.
            const truncatedTurn = final.stopReason === "max_tokens";
            const committedContent = truncatedTurn
              ? final.content.filter((b) => b.type !== "tool_use")
              : final.content;
            if (committedContent.length > 0) {
              messages.push({
                role: "assistant",
                content: committedContent as Anthropic.MessageParam["content"],
              });
              await logEvent(
                "assistant_message",
                { content: committedContent },
                modelStartEnv.spanId,
              );
            }
            terminalContent = [...committedContent] as Anthropic.ContentBlock[];
            await fireHook(
              "post-model",
              {
                streaming: false,
                stopReason: final.stopReason,
                contentBlocks: final.content.length,
              },
              { span: modelStartEnv.spanId },
            );

            // Synthetic max_output_tokens recovery: route the truncation through
            // the recovery state machine so we ask the model to continue. The
            // orphan `tool_use` (if any) was stripped above, so the `continue`
            // nudge produces an API-valid next request.
            if (truncatedTurn) {
              lastErrorForRecovery = {
                name: "MaxTokensError",
                error: { type: "max_output_tokens" },
                message: "stop_reason: max_tokens",
              };
              state = transition(state, {
                kind: "RecoverableError",
                error: { name: "MaxTokensError", message: "stop_reason: max_tokens" },
              });
              break;
            }

            const toolUses = final.content.filter(
              (b): b is Extract<typeof b, { type: "tool_use" }> => b.type === "tool_use",
            );
            if (toolUses.length === 0) {
              state = transition(state, { kind: "ModelReturnedText" });
            } else {
              const tsmBlocks: TsmToolUseBlock[] = toolUses.map((t) => ({
                id: t.id,
                name: t.name,
                input: t.input,
              }));
              // (#386) — history records the OPERATIVE input (injected
              // justification stripped) so re-worded justifications don't
              // hide loops; `tsmBlocks` itself stays full-input because it
              // flows on to `executeOneToolUse`, whose gate reads the field.
              for (const tu of tsmBlocks) {
                toolUseHistory.push({ ...tu, input: operativeToolInput(tu.name, tu.input) });
              }
              // Item 7 — the response fully drained (usage known) before these
              // calls dispatch in `NeedTools`, so the split IS computable here:
              // split the priceable response cost evenly across its tool_use
              // blocks, keyed by id for `executeOneToolUse` to stamp. Skipped
              // (no attribution) when the model isn't on the pricing table.
              const respCost = responseCostMicros(respProvider, respWireModelId, final.usage);
              if (respCost !== undefined) {
                const perTool = Math.round(respCost / toolUses.length);
                for (const tu of tsmBlocks) toolCostAttribution.set(tu.id, perTool);
              }
              state = transition(state, { kind: "ModelReturnedToolUse", toolUses: tsmBlocks });
            }
          } catch (err) {
            // G10 — the watchdog must not outlive the call it watched.
            clearModelCallTimer();
            // A call that reached no provider spends nothing; one the provider refused
            // outright counts $0. Any other call that was sent is counted: at the usage
            // its stream reported, else at its reserved worst case (each recovery attempt
            // holds and settles its own).
            if (spendMeter !== undefined && spendHeld !== undefined) {
              const id = spendHeld;
              spendHeld = undefined;
              inFlightReservation = undefined;
              const counted =
                !spendSent || spendHeldAs === undefined
                  ? "release"
                  : spendReport.usage !== undefined
                    ? "reported"
                    : failedCallSpend(err, spendReport.started === true);
              if (counted === "release" || spendHeldAs === undefined) {
                await spendMeter.release(id);
              } else {
                const served =
                  poolTurn !== undefined
                    ? poolTurn.candidate.lastServed?.()
                    : failoverChain?.lastServed();
                const model = served?.modelId ?? spendHeldAs.model;
                await settleModelCall({
                  meter: spendMeter,
                  id,
                  runContext,
                  bus,
                  budgeted: opts.budget !== undefined,
                  provider: served?.providerId ?? spendHeldAs.provider,
                  wireModelId: model,
                  role: opts.modelRole,
                  usage:
                    counted === "reported"
                      ? spendReport.usage
                      : counted === "zero"
                        ? { input: 0, output: 0 }
                        : undefined,
                  meta: { run: runContext.runId, model },
                });
              }
            }
            // A call that failed is the one recovery retries next.
            if (modelSpanId !== undefined) await spans.closeModel(modelSpanId, err);
            // A classified stop (a refused spend reservation) is not a model failure:
            // it teaches the router nothing and escalates nothing.
            const classifiedStop = isRunFailedError(err);
            // Tear down the "thinking" animation before any error/abort output.
            out.spinner.stop();
            if (isAbortError(err)) {
              state = transition(state, { kind: "Aborted" });
              break;
            }
            lastErrorForRecovery = err;
            // Item 26 — a fast-tier turn that FAILED is a MISROUTE: latch the
            // escalation so the recovery retry re-runs on the `default` tier
            // (the loop re-enters NeedModel via the recovery ladder, which
            // then picks `default`). Composes with the existing recovery
            // actions — a retry/continue now streams on the sturdier tier.
            if (tierRouter !== undefined && servedFastTier && !classifiedStop) {
              escalateTier = true;
            }
            // Adaptive model routing — record the failed candidate as a
            // negative reward (drops the cost term: no usage on a throw) and
            // latch the escalation so the recovery retry re-runs on the
            // strongest candidate, unless the failed candidate WAS already the
            // strongest (then escalation buys nothing).
            if (poolRouter !== undefined && poolTurn !== undefined && !classifiedStop) {
              recordPoolOutcome(poolTurn, {
                success: false,
                latencyMs: performance.now() - modelCallStartMs,
              });
              if (poolTurn.modelString !== poolRouter.escalation().modelString) {
                escalatePool = true;
              }
            }
            const errObj = err as { name?: unknown; message?: unknown };
            const errorName = typeof errObj.name === "string" ? errObj.name : "Error";
            const errorMessage = typeof errObj.message === "string" ? errObj.message : String(err);
            await logEvent("error", { name: errorName, message: errorMessage });
            state = transition(state, {
              kind: "RecoverableError",
              error: { name: errorName, message: errorMessage },
            });
          }
          break;
        }

        case "NeedTools": {
          toolIterations += 1;
          if (toolIterations > maxToolIterations) {
            // Enforcing loop bound — the advisory loop-detector can't stop a
            // runaway tool loop (it only warns and is defeated by argument
            // churn), so fail closed here.
            await logEvent("error", {
              name: "ToolLoopLimit",
              message: `aborting turn: exceeded maxToolIterations (${maxToolIterations}) — possible runaway tool loop`,
            });
            runContext.logger.error("tool-iteration cap exceeded — aborting turn", {
              maxToolIterations,
            });
            state = transition(state, { kind: "Aborted" });
            break;
          }
          // Item 26 — accrue this turn's tool_use count (a next-turn tier
          // signal): a dense tool turn marks an active multi-step task.
          thisTurnToolUseCount += state.toolUses.length;
          for (const tu of state.toolUses) thisTurnToolNames.push(tu.name);
          let toolResults: Anthropic.ToolResultBlockParam[];
          try {
            toolResults = await runToolBatch(state.toolUses);
          } catch (err) {
            // v0.3.0 §7.1 — a RunFailedError escaping the tool batch is a
            // sub-agent's terminal report escalated through the spawner
            // (tool-executor deliberately lets it pass). Publish the same
            // structured run_failed surface as the recovery halt path, then
            // rethrow: both the singleTurn and REPL paths propagate non-abort
            // errors to the caller's catch-wrapper, which renders the
            // child's report and exits with its coded status. (The streaming
            // path reaches the identical halt through recovery — the
            // streaming executor rethrows after its drain and `recover()`
            // passes an already-classified report through verbatim.)
            if (isRunFailedError(err)) await publishRunFailed(err.report);
            throw err;
          }
          messages.push({ role: "user", content: toolResults });
          await logEvent("user_message", { content: toolResults });
          const loopOutcome = evaluateToolLoop();
          await loopVerdict(loopOutcome);
          if (loopOutcome.kind === "message") {
            messages.push(markSynthetic(loopOutcome.message));
            await logEvent("user_message", {
              content: loopOutcome.message.content,
              synthetic: true,
            });
          } else if (loopOutcome.kind === "abort") {
            // G27 escalation "abort" — the warned signature tripped again:
            // end the TURN, ToolLoopLimit-style (see recordLoopAbort).
            await recordLoopAbort(loopOutcome.detection);
            state = transition(state, { kind: "Aborted" });
            break;
          }
          state = transition(state, { kind: "ToolsExecuted" });
          break;
        }

        // NOTE: there is no `case "NeedCompaction"` here, and it is
        // unreachable by construction: the turn-state-machine only enters
        // `NeedCompaction` on a `BudgetExceeded` event, and this loop never
        // emits one — pre-turn compaction runs outside the state machine (see
        // `maybeCompact`) and in-turn reactive compaction is handled inline by
        // the `compact` recovery action below. If a future change starts
        // emitting `BudgetExceeded` from `runOneTurn`, restore a
        // `NeedCompaction` → `CompactionDone` arm (and cover it) here.

        case "NeedRecovery": {
          // Item 23 / Section 55 — consult the spec's failure_taxonomy first
          // (named classes take precedence over the built-in flow), so a
          // matched `switch-model` (or retry/compact/…) entry wins.
          const action = recover(lastErrorForRecovery, recovery, opts.failureTaxonomy);
          recovery = advanceState(recovery, action);
          runContext.logger.info("recovery.action", {
            kind: action.kind,
            errorName: state.error.name,
            recoveryDepth: recovery.retryCount + recovery.compactCount + recovery.continueCount,
          });
          bus.publish({
            ...bus.envelope(),
            kind: "error_recovered",
            // v0.3.0 Goal 6 — `halt` is published first-class now that the
            // action union carries it (PR 1 mapped it to "fail" as a
            // stopgap). alert-watchdog and the SLO monitor count BOTH
            // `fail` and `halt` as unrecovered, so terminal-failure
            // accounting is unchanged.
            action: action.kind,
            errorName: state.error.name,
            depth: recovery.retryCount + recovery.compactCount + recovery.continueCount,
          });
          // Non-terminal actions publish no run_failed report here — only
          // the terminal `fail`/`halt` arms below call `publishRunFailed`
          // (hoisted to runOneTurn scope; also used by the §7.1 sub-agent
          // escalation path in `NeedTools`).
          switch (action.kind) {
            case "compact": {
              const before = messages.length;
              const compaction = spans.openChild("compaction");
              await fireHook("pre-compact", { kind: "reactive", before }, spans.turnAt());
              // Reactive compaction summarizes via a model call — show the wait.
              out.spinner.start("compacting context");
              const compacted = await forceCompact({
                messages,
                adapter: compactionAdapter,
                model: compactionWireModelId,
                contextLimit,
                snipKeepHead,
                snipKeepTail,
                logger: runContext.logger,
                onEvict: externalizeEvicted,
                getLedgerText: ledgerAnchorText,
                // 0.6.0 §6.2 — the reactive summary is metered too.
                bus,
                compactionSpecModel,
                // 0.6.0 §4.2 — and carries the profile's pinned params.
                ...(opts.compactionParams !== undefined
                  ? { compactionParams: opts.compactionParams }
                  : {}),
                // A kept summary is lineage-tagged into the run at `compaction`.
                runContext,
              }).finally(() => out.spinner.stop());
              // §2.3 — persist the summary text alongside the counts (the
              // reactive path always ends in autocompact's [marker, summary,
              // final user turn]; the summary is the second message).
              const reactiveSummary = summaryTextOf(compacted);
              messages.length = 0;
              messages.push(...compacted);
              await logEvent(
                "compaction",
                {
                  kind: "reactive",
                  before,
                  after: messages.length,
                  ...(reactiveSummary !== undefined ? { summary: reactiveSummary } : {}),
                },
                compaction.id,
              );
              manifestRecorder.noteCompaction();
              bus.publish({
                ...compaction.envelope,
                kind: "compaction_fired",
                subKind: "reactive",
                before,
                after: messages.length,
                phase: "reactive",
              });
              await compaction.close();
              await fireHook(
                "post-compact",
                {
                  kind: "reactive",
                  before,
                  after: messages.length,
                },
                spans.turnAt(),
              );
              state = transition(state, { kind: "RecoveryDone" });
              break;
            }
            case "retry":
              // Surface the back-off wait instead of stalling silently.
              out.spinner.start("retrying");
              // A stopped turn waits no longer: the next model call finds it stopped.
              await waitOrStop(action.delayMs, turnAbort.signal);
              out.spinner.stop();
              state = transition(state, { kind: "RecoveryDone" });
              break;
            case "continue": {
              // Runtime-injected user_message events (this nudge, the tombstone
              // retry, and loop warnings) are marked `synthetic: true` in the
              // event log. They are NOT human turns, so they do not increment
              // runContext.turnNumber — and `crewhaus distill`'s deriveTurns
              // skips them so its turn ordinal matches the runtime + web UI.
              const continueMsg = "Please continue from where you left off.";
              messages.push(markSynthetic({ role: "user", content: continueMsg }));
              await logEvent("user_message", { content: continueMsg, synthetic: true });
              state = transition(state, { kind: "RecoveryDone" });
              break;
            }
            case "tombstone": {
              // A tombstone fires on an `invalid_request` (400) from the model
              // call. The dominant cause is a dangling `tool_use` with no
              // answering `tool_result` — an orphan the model left when a
              // `stop_reason: "max_tokens"` cut it off mid-call. (The earlier
              // claim that the assistant stream is "atomic w.r.t. history" was
              // wrong: the `max_tokens` path commits the assistant turn and THEN
              // routes here. The non-streaming path now strips orphans at the
              // source, but a streaming truncation or a resumed pre-fix session
              // can still surface one.) Appending a text nudge alone does NOT
              // clear that 400 — the orphan stays in history and every retry
              // 400s again until the tombstone budget is spent and the run
              // bricks. So reconcile FIRST: drop any orphan `tool_use`, then
              // append the retry nudge. No-op on a healthy history, where the
              // nudge handles a genuinely malformed block as before.
              const reconciled = sanitizeOrphanToolUses(messages);
              if (reconciled.removed > 0) {
                messages.length = 0;
                messages.push(...reconciled.messages);
                runContext.logger.info("recovery.tombstone reconciled orphan tool_use", {
                  removed: reconciled.removed,
                });
              }
              const tombstoneMsg =
                "[previous assistant turn was rejected as invalid; please retry]";
              messages.push(markSynthetic({ role: "user", content: tombstoneMsg }));
              await logEvent("user_message", { content: tombstoneMsg, synthetic: true });
              state = transition(state, { kind: "RecoveryDone" });
              break;
            }
            case "switch-model": {
              // Item 23 — a `switch-model` failure_taxonomy verdict: abandon
              // the active provider candidate FOR THIS TURN and re-issue the
              // same request onto the next failover candidate. Mechanism:
              // force the active candidate's breaker open so the chain
              // reroutes on the next `stream()`; the chain publishes the
              // `model_failover` (reason breaker_open) itself. No message
              // mutation and no backoff sleep — a switch is instant. Without
              // a failover chain (no `modelFallbacks`) there is nothing to
              // switch to: this degrades to a plain re-issue against the same
              // adapter, which the per-turn budget bounds. RecoveryDone loops
              // back to NeedModel, which re-streams.
              const tripped = failoverChain?.tripActive("switch-model recovery");
              if (tripped !== undefined) {
                out.spinner.start("switching model");
                out.spinner.stop();
                runContext.logger.info("recovery.switch-model tripped candidate", {
                  from: tripped,
                });
              } else {
                runContext.logger.warn(
                  "recovery.switch-model: no failover chain — re-issuing on the same model",
                );
              }
              state = transition(state, { kind: "RecoveryDone" });
              break;
            }
            case "fail": {
              // Generic terminal fail — synthesize a best-effort report
              // (class "unknown", exit 1) so even the unclassified path
              // leaves a structured `run_failed` behind, then throw the
              // byte-identical pre-0.3.0 RuntimeError (die()'s one-liner
              // for non-RunFailedError CrewhausErrors is unchanged).
              // §7.13 — a `fallible` turn (the cascade's escalation stage)
              // has a caller that recovers with the draft: no `run_failed`.
              if (turnOpts.fallible !== true) {
                await publishRunFailed({
                  class: "unknown",
                  title: "recovery failed",
                  detail: action.reason,
                  exitCode: EXIT_CODES.generic,
                });
              }
              throw new RuntimeError(`recovery failed: ${action.reason}`);
            }
            case "halt":
              // v0.3.0 Goal 6 — classified terminal stop (billing / auth /
              // rate-limit exhaustion / hinted taxonomy entries). The report
              // carries title, raw provider text, remediation, and the coded
              // exit status; RunFailedError extends RuntimeError so existing
              // CrewhausError catch sites (e.g. `crewhaus run`'s die())
              // still work. Every terminal surface renders the SAME report:
              // die() and the bundle catch-wrappers print formatRunFailure()
              // and exit with report.exitCode.
              await publishRunFailed(action.report);
              throw new RunFailedError(action.report, lastErrorForRecovery);
          }
          break;
        }
      }
    }

    // Item 26 — hand this turn's tool_use count to the next turn's tier
    // decision (the prior-tool-density signal).
    priorTurnToolUseCount = thisTurnToolUseCount;
    priorTurnToolNames = [...new Set(thisTurnToolNames)];

    // G10 — the turn wound down through the Aborted transition; if a
    // wall-clock timer (not a SIGINT) is what aborted it, classify the stop.
    // The abort tree propagates reasons parent→child, so a run-deadline
    // reason is readable off the TURN signal too; checking both covers the
    // window where the deadline fires between turns. Terminal when the
    // deadline fired (any mode) or in `singleTurn` mode (the turn IS the
    // run); in REPL mode a turn/model-call timeout already printed its
    // notice at fire time — record the named error and hand control back to
    // the prompt, mirroring the first-SIGINT semantics.
    const timedOut = timeoutAbortReason(turnAbort.signal) ?? timeoutAbortReason(runAbort.signal);
    if (timedOut !== undefined) {
      if (timedOut.crewhausTimeout === "run" || opts.singleTurn === true) {
        await throwTimeout(timedOut);
      }
      await logEvent("error", {
        name: timedOut.crewhausTimeout === "turn" ? "TurnTimeout" : "ModelCallTimeout",
        message: `turn aborted: the configured ${TIMEOUT_SPEC_KEYS[timedOut.crewhausTimeout]} (${timedOut.limitMs}ms) elapsed`,
      });
    }
    turnAttributionOverride = {};
    return {
      terminalContent,
      usage: turnUsage,
      observations: pendingObservations,
      costUsd: attemptCostUsd,
      ...(attemptServedModel !== undefined ? { servedModel: attemptServedModel } : {}),
      ...(attemptServedProfile !== undefined ? { profile: attemptServedProfile } : {}),
    };
  }

  /** Concatenated text of a terminal content-block array (the same
   *  projection the `singleTurn` return value uses). */
  const terminalText = (blocks: ReadonlyArray<Anthropic.ContentBlock>): string =>
    blocks
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");

  /**
   * G02 — one COMPLETED turn plus its in-loop evaluation gate. Wraps
   * `runOneTurn` so evaluation fires only at turn completion (the tool
   * inner-loop lives INSIDE `runOneTurn`, so tool-only intermediate
   * iterations can never reach the grader by construction), on both the
   * `singleTurn` and REPL paths. Without `opts.evaluation` this is exactly
   * `runOneTurn` — zero behaviour change.
   *
   * The retry ladder: grade attempt 0 (`retryIndex` 0); a failing verdict
   * with `onFail: "retry"` appends the grader rationale as a synthetic
   * corrective user message and re-runs the turn, re-grading each re-run
   * (`retryIndex` n) up to `maxRetries`. Every re-run streams real model
   * calls through the normal `NeedModel` path, so its spend is metered by
   * the always-on budget cost path exactly like any other call. `halt`
   * publishes + logs the classified `run_failed` (class `"evaluation"`)
   * and throws; `note` and an exhausted retry cap leave the last attempt
   * standing. An ABORTED (SIGINT / wall-clock) attempt never completed —
   * it is returned un-graded.
   *
   * 0.6.0 §7.3 — the CASCADE (`onFail: "escalate"` over a pool): the first
   * attempt is the DRAFT (`role: "draft"`, its pool observations DEFERRED);
   * a failing grade re-runs the turn on the escalation rung through
   * `runOneTurn(messages, { force })`, from the pre-draft snapshot under
   * `cleanPrompt` (the draft is truncated out of the request) or after the
   * synthetic correction otherwise, wrapped in a `model_stage{escalate}`
   * `started` / `done` pair; the escalation is re-graded, bounded by
   * `maxEscalations`. At the turn boundary every deferred member-arm line is
   * recorded with its stage's judged quality (`attributedTo: "draft" |
   * "escalation"`, the draft's `wouldPass` counterfactual) plus ONE
   * `strategy:cascade` line (§7.10); a grader that throws records no line
   * for the attempt it was grading and increments `ungraded` instead. Past
   * `budget.judge_share` the strong rung serves directly, un-judged, with the
   * reason on the route and the stage. A `forcedCandidate` run (the workflow
   * / graph retry closure) runs its whole turn as the escalation stage.
   */
  type CascadePlan = {
    readonly target: PoolCandidate;
    readonly cleanPrompt: boolean;
    readonly maxEscalations: number;
  };
  type StageRecord = {
    readonly stage: "draft" | "escalate";
    readonly attributedTo: "draft" | "escalation";
    observations: PendingPoolObservation[];
    costUsd: number;
    score?: number;
  };
  let warnedEscalateWithoutPool = false;
  const resolveCascade = (): CascadePlan | undefined => {
    const evaluation = opts.evaluation;
    if (evaluation === undefined || evaluation.onFail !== "escalate") return undefined;
    if (poolRouter === undefined) {
      if (!warnedEscalateWithoutPool) {
        warnedEscalateWithoutPool = true;
        runContext.logger.warn(
          "evaluation.on_fail: escalate needs a model_pool to escalate to — no pool is active, so a failing grade leaves the answer standing (note semantics)",
        );
      }
      return undefined;
    }
    const declared = evaluation.escalateTo ?? opts.modelPool?.strategy?.cascade?.escalateTo;
    const resolved = declared !== undefined ? resolveRosterArm(declared) : undefined;
    if (declared !== undefined && resolved === undefined) {
      runContext.logger.warn(
        "evaluation.escalateTo names no roster arm — escalating to the strongest candidate",
        { escalateTo: declared },
      );
    }
    return {
      target: resolved ?? poolRouter.escalation(),
      cleanPrompt:
        evaluation.cleanPrompt ?? opts.modelPool?.strategy?.cascade?.cleanPrompt ?? false,
      maxEscalations: Math.max(
        0,
        Math.floor(evaluation.maxEscalations ?? opts.modelPool?.strategy?.maxEscalations ?? 1),
      ),
    };
  };
  /** §7.10 — fold a cascade turn's deferred observations, then the strategy-arm line. */
  const flushCascade = (
    stages: ReadonlyArray<StageRecord>,
    final: { readonly success: boolean; readonly score?: number },
    wallMs: number,
  ): void => {
    if (scoreboard === undefined) return;
    const draft = stages.find((st) => st.stage === "draft");
    const escalation = stages.find((st) => st.stage === "escalate");
    // The draft's counterfactual: did it score at least as well as the
    // escalation the judge then graded? (`true` ⇒ escalating bought nothing.)
    const wouldPass =
      draft?.score !== undefined && escalation?.score !== undefined
        ? draft.score >= escalation.score
        : undefined;
    for (const st of stages) {
      for (const { turn, obs } of st.observations) {
        recordPoolOutcome(turn, {
          ...obs,
          ...(st.score !== undefined ? { quality: st.score } : {}),
          stage: st.stage,
          strategy: "cascade",
          attributedTo: st.attributedTo,
          ...(st.stage === "draft" && wouldPass !== undefined ? { wouldPass } : {}),
        });
      }
    }
    const routeKey = stages.flatMap((st) => st.observations)[0]?.turn.routeKey;
    if (routeKey === undefined) return;
    // §7.10 / §7.13 — the strategy line folds the turn's FINAL quality. A
    // successful turn whose standing answer was never graded (its grader
    // threw, or the strong rung served directly past the judge share) has no
    // final quality to fold: no strategy line, rather than one an
    // `in_loop` reader would score as a perfect 1.0.
    if (final.success && final.score === undefined) return;
    const costUsd = stages.reduce((acc, st) => acc + st.costUsd, 0);
    recordPoolOutcome(
      { modelString: "strategy:cascade", routeKey },
      {
        success: final.success,
        latencyMs: wallMs,
        ...(costUsd > 0 ? { costUsd } : {}),
        ...(final.score !== undefined ? { quality: final.score } : {}),
        strategy: "cascade",
        attributedTo: "strategy",
      },
    );
  };
  /** §7.13 — the grader threw: the attempt's arms served but cannot be graded. */
  const discardUngraded = (attempt: TurnAttempt): void => {
    for (const { turn } of attempt.observations) {
      scoreboard?.ungraded(turn.routeKey, turn.armId ?? turn.modelString);
    }
  };
  /** Pillar 3 — grader text entering the transcript is screened at `consult` (./grader-feedback). */
  const admitGraderText = (text: string | undefined, field: "correction" | "rationale") =>
    admitJudgeFeedback(runContext, text, field);
  /** Run one turn on a forced rung as an `escalate` stage (started → done | failed). */
  const runEscalationStage = async (
    messages: Anthropic.MessageParam[],
    target: PoolCandidate,
    cause: string | undefined,
    forceReason: string,
    defer: boolean,
    fallible = false,
  ): Promise<TurnAttempt> => {
    publishStage({
      stage: "escalate",
      strategy: "cascade",
      role: "escalation",
      candidate: target,
      outcome: "started",
      ...(cause !== undefined ? { cause } : {}),
    });
    let served: TurnAttempt;
    try {
      served = await runOneTurn(messages, {
        force: target,
        forceReason,
        role: "escalation",
        stage: "escalate",
        strategy: "cascade",
        defer,
        ...(fallible ? { fallible } : {}),
      });
    } catch (err) {
      publishStage({
        stage: "escalate",
        strategy: "cascade",
        role: "escalation",
        candidate: target,
        outcome: "failed",
        cause: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    publishStage({
      stage: "escalate",
      strategy: "cascade",
      role: "escalation",
      candidate: target,
      outcome: "done",
      ...(served.costUsd > 0 ? { costUsdMicros: Math.round(served.costUsd * 1e6) } : {}),
    });
    return served;
  };

  async function runEvaluatedTurn(messages: Anthropic.MessageParam[]): Promise<GatedTurn> {
    const evaluation = opts.evaluation;
    const provability = opts.provability;
    const cascade = resolveCascade();
    const turnStartMs = performance.now();
    // The pre-draft snapshot is a COPY of the messages, not a length: the
    // draft turn can rewrite `messages` in place (reactive compaction leaves
    // `[marker, summary]`, the tombstone reconciliation rebuilds it), so a
    // remembered length would extend a shorter array with holes instead of
    // reproducing the prompt the strong rung is promised under `cleanPrompt`.
    const preDraft = messages.slice();
    // §6.3 item 2 — under `in_loop` EVERY evaluated turn defers its
    // successful observations so the grade can be stamped on them; without
    // a judge the line count is unchanged and nothing is deferred.
    const deferForGrade = qualityIntoReward && evaluation !== undefined;
    // 0.8.0 (design/0.8.0-provability-release.md §5.1) — provability FIRST
    // (it is free and deterministic), then the judge (which may spend). Under
    // `provability:` every attempt this turn produces — the first, an
    // evaluation retry, a cascade escalation — is verified BEFORE the judge
    // grades it: a failing verdict retries, halts or escalates without a
    // judge call, and the judge grades only an answer the gate accepted (or
    // ran out of retries on). The ladder is the turn's (`runProvableTurn`
    // opened it); each gate keeps its own `maxRetries`, and both draw on one
    // `max_escalations`.
    const ladder = provability === undefined ? undefined : (activeLadder ?? newProvabilityLadder());
    /** The turn's escalations: the ladder's under `provability:`, so both gates count them. */
    const turnEscalations: { escalations: number } = ladder ?? { escalations: 0 };
    /**
     * The rung the turn was handed to — by a provability escalation, by the
     * cascade's, or by the judge share serving the strong rung directly. A
     * later re-run of THIS turn stays on it instead of going back to the
     * router (the escalated answer is the one being corrected).
     */
    let heldRung: PoolCandidate | undefined;
    const heldRungTurn = (rung: PoolCandidate): TurnRunOptions => ({
      force: rung,
      forceReason: `the turn stays on ${armIdOf(rung)}, the rung it was escalated to`,
      role: "escalation",
      stage: "escalate",
      strategy: "cascade",
      defer: cascade !== undefined || deferForGrade,
    });
    /** An attempt handed back to the call site — with its proof footer under `provability:`. */
    const served = (a: TurnAttempt): GatedTurn =>
      provability === undefined || ladder === undefined ? a : finishGated(provability, ladder, a);
    /** Fold a non-cascade attempt's deferred lines with the grade it earned (none ⇒ the §6.3 gate). */
    const foldGraded = (a: TurnAttempt, quality?: number): void => {
      for (const { turn, obs } of a.observations) {
        recordPoolOutcome(turn, quality !== undefined ? { ...obs, quality } : obs);
      }
    };
    // §6.2 — past the judge share a cascade serves the strong rung DIRECTLY:
    // the draft it cannot afford to grade is not drafted, the judge is not
    // skipped silently — the route reason and the stage cause both say why.
    const judgeShareServes =
      cascade !== undefined && forcedRunCandidate === undefined && judgeShareExhausted();
    let attempt: TurnAttempt;
    if (judgeShareServes && cascade !== undefined) {
      attempt = await runEscalationStage(
        messages,
        cascade.target,
        "judge_share_exhausted",
        "judge_share_exhausted",
        true,
      );
      heldRung = cascade.target;
    } else {
      attempt =
        forcedRunCandidate !== undefined
          ? await runEscalationStage(
              messages,
              forcedRunCandidate,
              "retry_previous",
              `forced onto ${armIdOf(forcedRunCandidate)} (forcedCandidate)`,
              cascade !== undefined || deferForGrade,
            )
          : await runOneTurn(
              messages,
              cascade !== undefined
                ? { role: "draft", stage: "draft", strategy: "cascade", defer: true }
                : deferForGrade
                  ? { defer: true }
                  : {},
            );
    }
    const stages: StageRecord[] = [];
    let current: StageRecord | undefined;
    if (cascade !== undefined) {
      current = {
        stage: judgeShareServes ? "escalate" : "draft",
        attributedTo: judgeShareServes ? "escalation" : "draft",
        observations: attempt.observations,
        costUsd: attempt.costUsd,
      };
      stages.push(current);
    }
    /** A provability retry: the turn again, in the lane its current attempt ran in. */
    const rerunTurn = async (): Promise<TurnAttempt> => {
      if (heldRung !== undefined) return runOneTurn(messages, heldRungTurn(heldRung));
      if (forcedRunCandidate !== undefined) {
        return runEscalationStage(
          messages,
          forcedRunCandidate,
          "retry_previous",
          `forced onto ${armIdOf(forcedRunCandidate)} (forcedCandidate)`,
          cascade !== undefined || deferForGrade,
        );
      }
      if (cascade !== undefined) {
        return runOneTurn(messages, {
          role: "draft",
          stage: "draft",
          strategy: "cascade",
          defer: true,
        });
      }
      return runOneTurn(messages, deferForGrade ? { defer: true } : {});
    };
    /**
     * §5.1 — the provability ladder over `attempt`, before any judge call.
     * `"stands"`: the answer goes on (to the judge, when there is one) — it
     * passed, failed under `note`, ran out of retries, or had no rung to
     * escalate to. `"stopped"`: the abort tree stopped the turn while the
     * gate worked, and the attempt is handed back as it is. A retry or an
     * escalation re-runs the turn right here; the rejected answer never
     * reaches the judge, and its deferred routing lines fold ungraded (the
     * §6.3 gate). A `halt` folds what the turn holds and throws the
     * classified stop.
     */
    const provabilityFirst = async (): Promise<"stands" | "stopped"> => {
      if (provability === undefined || ladder === undefined) return "stands";
      for (;;) {
        const step = await provabilityPass(
          provability,
          ladder,
          messages,
          attempt,
          current?.stage ?? (heldRung !== undefined ? "escalate" : undefined),
        );
        if (step.kind === "stopped") return "stopped";
        if (step.kind === "stands") return step.aborted ? "stopped" : "stands";
        if (step.kind === "halt") {
          if (cascade !== undefined) {
            flushCascade(stages, { success: false }, performance.now() - turnStartMs);
          } else {
            foldGraded(attempt);
          }
          return haltOnProvability(provability, step);
        }
        const rejected = attempt;
        const rejectedStage = current;
        ladder.reruns += 1;
        spans.beginAttempt(step.kind === "escalate" ? "escalation" : "provability");
        if (step.kind === "escalate") {
          turnEscalations.escalations += 1;
          const escalated = await escalateOnProvability(
            messages,
            step,
            cascade !== undefined || deferForGrade,
          );
          // The rung unavailable: the verified answer stands with its failing
          // verdict (note semantics) and goes on to the judge.
          if (escalated === undefined) return "stands";
          attempt = escalated;
          heldRung = step.target;
          if (cascade !== undefined) {
            current = {
              stage: "escalate",
              attributedTo: "escalation",
              observations: attempt.observations,
              costUsd: attempt.costUsd,
            };
            stages.push(current);
          }
        } else {
          messages.push(markSynthetic({ role: "user", content: step.nudge }));
          await logEvent("user_message", { content: step.nudge, synthetic: true });
          attempt = await rerunTurn();
          if (current !== undefined) current.costUsd += attempt.costUsd;
        }
        // The rejected answer's lines fold ungraded; its stage keeps its
        // spend (the strategy line counts it) and, on a retry, takes the new
        // attempt's lines.
        foldGraded(rejected);
        if (rejectedStage !== undefined) {
          rejectedStage.observations = rejectedStage === current ? attempt.observations : [];
        }
      }
    };
    if (judgeShareServes) {
      // 0.8.0 §5.1 — what the judge share cannot afford to grade, the free
      // gate still verifies.
      await provabilityFirst();
      // §6.3 — folded through the same quality gate as every cascade line:
      // the calls are un-judged, so under `in_loop` the strong arm is counted
      // `ungraded` rather than credited a perfect 1.0 for the rest of the
      // run; no strategy line (there is no final quality to fold).
      flushCascade(stages, { success: true }, performance.now() - turnStartMs);
      return served(attempt);
    }
    if (evaluation === undefined) {
      await provabilityFirst();
      return served(attempt);
    }
    const maxRetries = Math.max(0, Math.floor(evaluation.maxRetries));
    const gradedStages = (): StageRecord[] => stages.filter((st) => st.score !== undefined);
    /**
     * A stop (the turn's or the run's abort, or an abort out of the judge's own
     * wait) kept the answer from being graded. The deferred lines fold without a
     * quality (exactly what an un-deferred call would have recorded — under
     * `in_loop` the §6.3 gate counts them `ungraded`), and the stop is
     * classified: a fired wall-clock limit that is terminal ends the run as
     * `timeout` under every `on_fail` (`stoppedByAbort`). Otherwise a gate that
     * blocks (`retry`, `halt`, `escalate`) never serves the ungraded answer: the
     * turn ends as stopped, with an `AbortError`. Only a `note` gate, which
     * never blocks, hands the answer back as it stands. `firedInGate` — the
     * abort landed in the judge's own work or wait, so a REPL timer's named
     * `error` line is this gate's to write.
     */
    const stoppedUngraded = async (firedInGate: boolean, err?: unknown): Promise<GatedTurn> => {
      if (cascade !== undefined) {
        flushCascade(stages, { success: false }, performance.now() - turnStartMs);
      } else {
        foldGraded(attempt);
      }
      await stoppedByAbort(firedInGate);
      if (evaluation.onFail === "note") return served(attempt);
      if (err !== undefined && isAbortError(err)) throw err;
      const stop = new Error("the evaluation was stopped before it graded the answer");
      stop.name = "AbortError";
      throw stop;
    };
    for (let retryIndex = 0; ; retryIndex += 1) {
      // A turn the abort tree stopped (SIGINT, turn/model-call/run timer)
      // did not COMPLETE — grading its partial output would be noise, and
      // a retry would fight the very signal that stopped it. An abort is not
      // a judge outage: the gate decides the outcome (`stoppedUngraded`).
      // `runOneTurn` already classified the stop and wrote any REPL line.
      if (turnAbort.signal.aborted || runAbort.signal.aborted) {
        return stoppedUngraded(false);
      }
      // 0.8.0 §5.1 — the free gate before the judge: a failing verdict is
      // retried, escalated or halted here, without a judge call. A stop that
      // lands while it works is handled as above (`provabilityPass` already
      // classified it and wrote any REPL line).
      if ((await provabilityFirst()) === "stopped") {
        return stoppedUngraded(false);
      }
      let graded: EvaluationResult;
      // The grade is a span of its turn; its verdict names it.
      const judgeSpan = spans.openChild("judge");
      out.spinner.start("evaluating");
      try {
        graded = await evaluation.evaluate({
          finalText: terminalText(attempt.terminalContent),
          messages,
          // The runtime owns the synthetic marker; a transcript judge that
          // cannot see it grades its own retry nudge as a user turn.
          isSynthetic: isSyntheticMessage,
          usage: attempt.usage,
          // 0.6.0 §6.2 — the judge publishes its model calls on THIS bus, so
          // the budget meter above (and any attached cost-tracker) sees them.
          bus,
          // The judge's call reserves on this run's spend meter, as a model call does;
          // its wait for room ends on the turn's stop, deadline or timeout.
          ...(spendMeter !== undefined ? { spend: spendMeter } : {}),
          signal: turnAbort.signal,
          ...(attempt.servedModel !== undefined ? { servedModel: attempt.servedModel } : {}),
          ...(attempt.profile !== undefined ? { profile: attempt.profile } : {}),
          ...(current !== undefined ? { stage: current.stage } : {}),
        });
      } catch (err) {
        // A stop is not a grader outage: an abort that lands while the judge
        // works or waits for budget room (the turn's timer, the run deadline,
        // a host stop) never lets the ungraded answer through a gate that
        // blocks, and a terminal timer ends the run as `timeout`.
        if (turnAbort.signal.aborted || runAbort.signal.aborted || isAbortError(err)) {
          await judgeSpan.close({ err });
          return stoppedUngraded(true, err);
        }
        // A judge call the budget refused is not a grader outage: a gate that
        // blocks (`retry`, `halt`, `escalate`) never serves an answer it could
        // not grade. The run ends as any refused call ends it (exit 33).
        const refused = judgeBudgetRefusal(err);
        if (refused !== undefined && evaluation.onFail !== "note") {
          await judgeSpan.close({ err });
          discardUngraded(attempt);
          if (cascade !== undefined) {
            flushCascade(gradedStages(), { success: false }, performance.now() - turnStartMs);
          }
          const report = budgetStopReport(
            `the evaluation of turn ${runContext.turnNumber}`,
            refused.held === true ? "period_held" : refused.scope,
            { inFlight: refused.inFlight === true },
          );
          await publishRunFailed(report);
          throw new RunFailedError(report);
        }
        // A grader outage (judge model down, evaluator bug) is not a
        // verdict. Fail open: record it and let the turn stand — a flaky
        // judge must not kill an otherwise healthy run. A stop never reaches
        // this branch (it is handled above). §7.13 — a
        // cascade records NO arm line for the ungraded attempt (an omitted
        // quality would read as a perfect 1.0 through the reward) and counts
        // it as `ungraded`; stages already graded still fold.
        await judgeSpan.close({ err });
        const errObj = err as { name?: unknown; message?: unknown };
        const name = typeof errObj.name === "string" ? errObj.name : "EvaluationError";
        const message = typeof errObj.message === "string" ? errObj.message : String(err);
        runContext.logger.warn("evaluation: grader threw — turn stands un-graded", {
          name,
          message,
        });
        await logEvent("error", { name, message: `evaluation grader failed: ${message}` });
        // A no-op for an un-deferred attempt (its lines already folded).
        discardUngraded(attempt);
        if (cascade !== undefined) {
          // Stages already graded still fold; with no final quality the
          // strategy line is withheld (see `flushCascade`).
          flushCascade(gradedStages(), { success: true }, performance.now() - turnStartMs);
        }
        return served(attempt);
      } finally {
        out.spinner.stop();
      }
      // A verdict that settled after the turn or the run stopped is discarded: the
      // stop decides the outcome, as one that lands in the judge's wait does.
      if (turnAbort.signal.aborted || runAbort.signal.aborted) {
        await judgeSpan.close();
        return stoppedUngraded(true);
      }
      await judgeSpan.close();
      // A rogue evaluator returning NaN/±Infinity must not poison the
      // trace surface; treat non-finite as 0 (an unambiguous fail).
      const score = Number.isFinite(graded.score) ? graded.score : 0;
      const rationale = graded.rationale;
      const verdict: "pass" | "fail" = score >= evaluation.threshold ? "pass" : "fail";
      if (current !== undefined) current.score = score;
      // §6.3 item 2 — a non-cascade attempt folds with ITS grade right here
      // (each retry attempt is graded on its own); a cascade folds at the
      // strategy-turn boundary through `flushCascade`.
      if (cascade === undefined) foldGraded(attempt, score);
      // 0.6.0 §6.2 — read AFTER the grade so the judge call that just ran is
      // in the meter: the signal says "this grade was produced past the share".
      const shareExhausted = judgeShareExhausted();
      // §7.3 — decided BEFORE the publish so the failing grade names the rung
      // the turn is handed to (`escalatedTo`).
      const willEscalate =
        verdict === "fail" &&
        evaluation.onFail === "escalate" &&
        cascade !== undefined &&
        turnEscalations.escalations < cascade.maxEscalations;
      bus.publish({
        ...bus.envelope(),
        kind: "eval_graded",
        score,
        threshold: evaluation.threshold,
        verdict,
        graderType: evaluation.graderType,
        retryIndex,
        // The cap is only knowable HERE. Without it a downstream reader
        // (`dataset mine`'s eval-fail signal) cannot distinguish a ladder that
        // was fully spent from one cut short, and over-claims "exhausted".
        maxRetries,
        // 0.6.0 §8.1 — attribution: the arm that produced the graded text, the
        // judge that scored it and what that judge call cost (grader-reported,
        // absent for deterministic graders), and the judge-share signal.
        ...(attempt.servedModel !== undefined
          ? { model: attempt.servedModel }
          : lastResponseWireModel !== undefined
            ? { model: lastResponseWireModel }
            : {}),
        ...(attempt.profile !== undefined ? { profile: attempt.profile } : {}),
        ...(graded.judge !== undefined ? { judgeModel: graded.judge.model } : {}),
        ...(graded.judge?.costUsdMicros !== undefined
          ? { judgeCostUsdMicros: graded.judge.costUsdMicros }
          : {}),
        ...(willEscalate && cascade !== undefined
          ? { escalatedTo: cascade.target.modelString }
          : {}),
        ...(shareExhausted ? { reason: "judge_share_exhausted" as const } : {}),
      });
      // The judge's identity and cost, never its rationale.
      await spans.verdict(judgeSpan.id, {
        gate: "eval",
        outcome: verdict,
        score: { value: score, threshold: evaluation.threshold },
        ...(graded.judge !== undefined
          ? {
              judge: {
                model: graded.judge.model,
                ...(graded.judge.costUsdMicros !== undefined
                  ? { costUsdMicros: graded.judge.costUsdMicros }
                  : {}),
              },
            }
          : {}),
        ...(willEscalate
          ? { next: "escalate" as const }
          : verdict === "fail" && evaluation.onFail === "retry" && retryIndex < maxRetries
            ? { next: "retry" as const }
            : {}),
      });
      const standing = (): typeof attempt => {
        if (cascade !== undefined) {
          flushCascade(
            stages,
            { success: verdict === "pass", score },
            performance.now() - turnStartMs,
          );
        }
        return attempt;
      };
      if (verdict === "pass" || evaluation.onFail === "note") return served(standing());
      // `escalate` without a pool has nothing to escalate to (warned once at
      // resolve time): the verdict stands, note semantics.
      if (evaluation.onFail === "escalate" && cascade === undefined) return served(standing());
      const rationaleNote =
        rationale !== undefined && rationale.trim().length > 0 ? ` — ${rationale.trim()}` : "";
      if (evaluation.onFail === "halt") {
        const detail = `the ${evaluation.graderType} grader scored the final answer ${score.toFixed(2)}, below the required ${evaluation.threshold} threshold${rationaleNote}`;
        const report: FailureReport = {
          class: "evaluation",
          title: "in-loop evaluation gate failed",
          detail,
          remediation:
            "improve the agent (instructions/model), lower evaluation.threshold, or soften evaluation.on_fail to retry/note",
          exitCode: EXIT_CODES.evaluation,
        };
        standing();
        await publishRunFailed(report);
        throw new RunFailedError(report);
      }
      // §7.3 draft-verify — the grader's own correction (a strong verifier's
      // `edits`) replaces the default rationale nudge; either way it is
      // APPENDED as a synthetic user message, never written into the draft.
      // Pillar 3 — whichever grader text is about to enter the transcript is
      // admitted through the `consult` boundary first; blocked ⇒ score-only.
      const admittedCorrection = await admitGraderText(graded.correction, "correction");
      const admittedRationale =
        admittedCorrection.kind === "empty"
          ? await admitGraderText(rationale, "rationale")
          : { kind: "empty" as const };
      const feedback =
        admittedRationale.kind === "admitted" ? ` Grader feedback: ${admittedRationale.text}` : "";
      const correction =
        admittedCorrection.kind === "admitted"
          ? `[evaluation failed: scored ${score.toFixed(2)}, threshold ${evaluation.threshold}]\nRequired correction: ${admittedCorrection.text}\nRevise your previous answer to apply the correction, then give the corrected answer in full.`
          : `[evaluation failed: scored ${score.toFixed(2)}, threshold ${evaluation.threshold}]${feedback}\nPlease revise your previous answer to address the feedback, then give the corrected answer in full.`;
      if (evaluation.onFail === "escalate" && cascade !== undefined) {
        if (!willEscalate) {
          // §7.13 — `max_escalations` reached: the last rung's answer stands.
          publishStage({
            stage: "escalate",
            strategy: "cascade",
            role: "escalation",
            candidate: cascade.target,
            outcome: "skipped",
            cause: "max_escalations",
          });
          return served(standing());
        }
        turnEscalations.escalations += 1;
        // The transcript as graded — restored should the escalation rung be
        // unavailable (§7.13: the draft answer stands).
        const draftTranscript = messages.slice();
        if (cascade.cleanPrompt) {
          // The pre-draft snapshot: the strong rung answers the ORIGINAL
          // prompt, never seeing the rejected draft. The session log keeps
          // the draft's lines (they are already on disk); the durable
          // `model_stage` line marks the cut for `route explain`.
          messages.splice(0, messages.length, ...preDraft);
        } else {
          messages.push(markSynthetic({ role: "user", content: correction }));
          await logEvent("user_message", { content: correction, synthetic: true });
        }
        const stage: StageRecord = {
          stage: "escalate",
          attributedTo: "escalation",
          observations: [],
          costUsd: 0,
        };
        try {
          spans.beginAttempt("escalation");
          attempt = await runEscalationStage(
            messages,
            cascade.target,
            undefined,
            `cascade: escalated after a failing grade (${score.toFixed(2)} < ${evaluation.threshold})`,
            true,
            true,
          );
        } catch (err) {
          // A classified halt (billing, auth, a spent rate-limit budget, a
          // fired run deadline) or an abort is terminal for the RUN, not for
          // the rung: the graded stages fold and the error propagates.
          if (isAbortError(err) || isRunFailedError(err)) {
            flushCascade(gradedStages(), { success: false }, performance.now() - turnStartMs);
            throw err;
          }
          // §7.13 — "cascade escalation target unavailable": fall back to
          // the draft answer with its failing grade attached; `on_fail`
          // behaves as `note`. The `model_stage{failed}` line already marks
          // the attempt; the draft transcript is restored (a `cleanPrompt`
          // cut re-appends the draft, the appended correction is withdrawn)
          // and the draft's arms fold with the grade they earned.
          const message = err instanceof Error ? err.message : String(err);
          runContext.logger.warn(
            "cascade: escalation rung unavailable — the draft answer stands with its failing grade (note semantics)",
            { escalateTo: cascade.target.modelString, message },
          );
          messages.splice(0, messages.length, ...draftTranscript);
          return served(standing());
        }
        stage.observations = attempt.observations;
        stage.costUsd = attempt.costUsd;
        stages.push(stage);
        current = stage;
        // A provability retry of the escalated answer stays on the rung.
        heldRung = cascade.target;
        continue;
      }
      // onFail: "retry" — bounded by the resolved cap; when spent, the last
      // attempt stands (the failing eval_graded trail tells the story).
      if (retryIndex >= maxRetries) return served(attempt);
      messages.push(markSynthetic({ role: "user", content: correction }));
      await logEvent("user_message", { content: correction, synthetic: true });
      spans.beginAttempt("eval");
      // An answer a provability escalation produced is corrected on its rung.
      attempt =
        heldRung !== undefined
          ? await runOneTurn(messages, heldRungTurn(heldRung))
          : await runOneTurn(messages, deferForGrade ? { defer: true } : {});
    }
  }

  /**
   * 0.6.0 §7.6 — a committee turn on a single-turn host. N tool-less nested
   * member calls, a judge pick (order-controlled), and the strong tie-breaker
   * only on disagreement — all inside the injected closure; this wrapper owns
   * the lifecycle: the `judge_share` gate, the `model_stage` events, the
   * transcript / event-log append of the served text, and the fall-back to
   * the plain evaluated turn when the committee cannot decide at all
   * (§7.13). Without `sideCalls.committee` this IS `runEvaluatedTurn`.
   */
  // §7.10 (PR 10 decision) — committee MEMBER arms do NOT fold into the live
  // scoreboard, and neither do shadow member arms until `route promote`
  // (PR 14). The committee's judge PICKS a winner: that is a pairwise
  // preference between members, not a per-member judged score on the same
  // instrument the floor and the live arms read, and "agreement" is an
  // acceptor signal that is never a reward (§7.6). So a committee turn
  // records no `model_route` and no arm line — its members carry cost only,
  // like the judge, guide, classifier and consult calls (§7.10). The winner's
  // identity rides the committee `model_stage` line for attribution.
  async function runCommitteeOrTurn(messages: Anthropic.MessageParam[]): Promise<GatedTurn> {
    const committee = opts.sideCalls?.committee;
    if (committee === undefined) return runEvaluatedTurn(messages);
    const stage = {
      stage: "committee",
      strategy: "committee",
      role: "committee" as const,
      model: committee.judge,
    };
    if (judgeShareExhausted()) {
      publishStage({ ...stage, outcome: "skipped", cause: "judge_share_exhausted" });
      return runEvaluatedTurn(messages);
    }
    // §7.12 / §14(2) — the committee bypasses `runOneTurn`, so the total cap
    // is gated HERE: a "stop" is the classified `crewhaus_budget` failure the
    // per-model-call gate would have raised (a committee replaces the primary
    // turn — no later gate would see the breach); a `degrade` latches the
    // rung for this turn and the members run. The closure re-reads the gate
    // between its members through `SideCallTurnContext.budgetGate`.
    if ((await enforceBudget(runContext.turnNumber)) === "stop") {
      publishStage({ ...stage, outcome: "skipped", cause: "budget" });
      await failBudgetStop(`the committee of turn ${runContext.turnNumber}`);
    }
    publishStage({ ...stage, outcome: "started" });
    out.spinner.start("committee");
    let verdict: CommitteeVerdict;
    try {
      verdict = await committee.run(sideCallContext(messages, turnAbort.signal));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      runContext.logger.warn("committee side call failed — falling back to the primary turn", {
        message,
      });
      publishStage({ ...stage, outcome: "failed", cause: message });
      out.spinner.stop();
      return runEvaluatedTurn(messages);
    }
    out.spinner.stop();
    const block: Anthropic.TextBlock = { type: "text", text: verdict.text, citations: null };
    messages.push({ role: "assistant", content: [block] });
    await logEvent("assistant_message", { content: [block] });
    // §5.4 — printed as the stream prints an answer: no footer-shaped line of
    // it passes for the gate's verdict under `provability:`.
    out.write(
      `agent> ${opts.provability !== undefined ? neutralizeFooterLines(verdict.text) : verdict.text}\n`,
    );
    lastResponseWireModel = verdict.winner.model;
    await recordServedModel(verdict.winner.model);
    publishStage({
      ...stage,
      model: verdict.winner.model,
      ...(verdict.winner.profile !== undefined ? { profile: verdict.winner.profile } : {}),
      outcome: "done",
      cause:
        verdict.cause ??
        (verdict.escalated ? "escalated" : verdict.agreed ? "agreed" : "disagreement"),
    });
    return { terminalContent: [block], usage: verdict.usage };
  }

  // -------------------------------------------------------------------------
  // 0.8.0 (design/0.8.0-provability-release.md §5.1, §5.3, §5.4) — the
  // provability gate. §5.1 orders the two gates: provability FIRST (it is
  // free and deterministic), then `evaluation:` (which may spend). So the
  // evaluated turn above runs the ladder on every attempt BEFORE its judge
  // (`provabilityFirst`): a failing verdict retries, halts or escalates
  // without a judge call, a re-run the judge asks for is verified again
  // first, an escalated answer goes on to the judge like any other, and both
  // gates draw on one `max_escalations`. `runProvableTurn` verifies what no
  // evaluated turn produced: a committee verdict. The verifier is injected
  // (`@crewhaus/evaluation-service` builds it); runtime-core only decides what
  // a verdict does, and builds the fail-open bundle when the verifier throws.
  // -------------------------------------------------------------------------
  let warnedProvabilityEscalateWithoutPool = false;
  /**
   * §5.1 — `on_fail: escalate`: the roster arm a failing verdict hands the
   * turn to — `escalateTo` (a spec model string, `$profile` or tag; the
   * compiler already folded `strategy.cascade.escalate_to` into it, the pool's
   * own cascade target is the fallback for a hand-wired caller), else the
   * pool's strongest candidate. Without a pool there is nothing to escalate
   * to: warned once per run, and the verdict stands (note semantics) — how
   * `resolveCascade` treats `evaluation.on_fail: escalate`.
   */
  const resolveProvabilityEscalation = (provability: RunProvability): PoolCandidate | undefined => {
    if (poolRouter === undefined) {
      if (!warnedProvabilityEscalateWithoutPool) {
        warnedProvabilityEscalateWithoutPool = true;
        runContext.logger.warn(
          "provability.on_fail: escalate needs a model_pool to escalate to — no pool is active, so a failing verdict leaves the answer standing (note semantics)",
        );
      }
      return undefined;
    }
    const declared = provability.escalateTo ?? opts.modelPool?.strategy?.cascade?.escalateTo;
    const resolved = declared !== undefined ? resolveRosterArm(declared) : undefined;
    if (declared !== undefined && resolved === undefined) {
      runContext.logger.warn(
        "provability.escalateTo names no roster arm — escalating to the strongest candidate",
        { escalateTo: declared },
      );
    }
    return resolved ?? poolRouter.escalation();
  };
  /** A thrown value's name and message, whatever was thrown. */
  const describeThrown = (
    err: unknown,
    fallbackName: string,
  ): { name: string; message: string } => {
    const errObj = (typeof err === "object" && err !== null ? err : {}) as {
      name?: unknown;
      message?: unknown;
    };
    return {
      name: typeof errObj.name === "string" ? errObj.name : fallbackName,
      message: typeof errObj.message === "string" ? errObj.message : String(err),
    };
  };
  /**
   * A verifier result is only trusted as a verdict when every field the gate
   * reads is there and well-typed: the summary the `provability_graded` line,
   * the event-log twin and the audit record carry (all required fields of
   * `ProvabilityGradedEvent`), and each claim's `bindings` the halt detail
   * tallies. Anything less — a bare `{ verdict, claims }`, a NaN score, a
   * claim without bindings — is not a verdict to act on: it fails open as
   * `unverified`, exactly like a verifier that threw (a halt on it would
   * print `undefined/NaN claims` or crash on `claim.bindings`).
   */
  const isGradedBundle = (value: unknown): value is ProofBundle => {
    if (typeof value !== "object" || value === null) return false;
    const bundle = value as Partial<Record<keyof ProofBundle, unknown>>;
    const finite = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
    const isObject = (v: unknown): boolean => typeof v === "object" && v !== null;
    return (
      (bundle.verdict === "pass" || bundle.verdict === "fail" || bundle.verdict === "unverified") &&
      isProvabilityLevel(bundle.level) &&
      (bundle.achieved === "none" || isProvabilityLevel(bundle.achieved)) &&
      finite(bundle.score) &&
      finite(bundle.threshold) &&
      finite(bundle.claimCount) &&
      finite(bundle.met) &&
      finite(bundle.unmet) &&
      finite(bundle.assumptions) &&
      (bundle.assumptionsRefused === undefined || finite(bundle.assumptionsRefused)) &&
      (bundle.judgeModel === undefined || typeof bundle.judgeModel === "string") &&
      (bundle.spentUsdMicros === undefined || finite(bundle.spentUsdMicros)) &&
      typeof bundle.bundleHash === "string" &&
      Array.isArray(bundle.claims) &&
      bundle.claims.every(
        (claim: unknown) =>
          isObject(claim) &&
          Array.isArray((claim as { bindings?: unknown }).bindings) &&
          (claim as { bindings: unknown[] }).bindings.every(isObject),
      )
    );
  };
  /**
   * §5.1 — the classified terminal stop of `on_fail: halt`, mirroring the
   * evaluation halt: class `"provability"`, exit {@link EXIT_CODES.provability}.
   * The detail names the score, every refused assumption and the reasons the
   * unmet claims fell short (stable `UnmetReason` tokens, tallied), so the
   * operator reads why without opening the bundle — and where the bundle is.
   */
  const provabilityFailureReport = (bundle: ProofBundle, bundlePath?: string): FailureReport => {
    const counted = Math.max(0, bundle.claimCount - bundle.assumptions);
    const parts = [
      `${bundle.met}/${counted} ${counted === 1 ? "claim" : "claims"} met the ${bundle.level} floor (threshold ${bundle.threshold})`,
    ];
    const refused = bundle.assumptionsRefused ?? 0;
    if (refused > 0) {
      parts.push(
        `${refused} declared ${refused === 1 ? "assumption was" : "assumptions were"} refused`,
      );
    }
    const tally = new Map<UnmetReason, number>();
    for (const claim of bundle.claims) {
      for (const reason of claimReasons(claim)) tally.set(reason, (tally.get(reason) ?? 0) + 1);
    }
    if (tally.size > 0) {
      const reasons = [...tally].map(([reason, n]) => (n > 1 ? `${reason} ×${n}` : reason));
      parts.push(`unmet: ${reasons.join(", ")}`);
    }
    if (bundlePath !== undefined) parts.push(`proof bundle: ${bundlePath}`);
    return {
      class: "provability",
      title: "provability gate failed",
      detail: parts.join("; "),
      remediation:
        "cite the evidence each claim rests on, lower provability.threshold, or soften provability.on_fail to retry/note",
      exitCode: EXIT_CODES.provability,
    };
  };

  /**
   * 0.8.0 (design §5.1) — one turn's provability ladder. Every attempt the
   * turn produces is verified against it, whichever gate re-ran the turn:
   *
   *  - `passes` — the verification passes recorded so far: the next pass's
   *    `retryIndex` (0 = the turn's first answer, one more per re-run);
   *  - `reruns` — the re-runs THIS gate asked for (retry or escalate), the
   *    ones its `maxRetries` caps. Each gate keeps its own: a re-run the
   *    judge asks for is verified, but is not provability's to count;
   *  - `escalations` — the turn's escalations, the evaluation cascade's
   *    included: `escalate` shares the cascade's `max_escalations`;
   *  - `escalation` — the rung a failing verdict hands the turn to,
   *    resolved once per turn;
   *  - `standing` — the last recorded pass and the attempt it graded. Only
   *    that attempt's bundle is ever rendered beside the answer.
   */
  type ProvabilityLadder = {
    passes: number;
    reruns: number;
    escalations: number;
    escalation?: { readonly target: PoolCandidate | undefined };
    standing?: {
      readonly attempt: ServedTurn;
      readonly bundle: ProofBundle;
      readonly bundlePath?: string;
    };
    /** The rejected pass whose ✗ is already on the output (`markRejected`): never rendered twice. */
    marked?: ProofBundle;
    /**
     * The last message of the latest failing pass's attempt: the streamed
     * text graded in a claimless final message's place starts after it
     * (`streamedTurnText`), so an attempt already graded — and, where it
     * streamed, already marked ✗ — is not graded again.
     */
    rejectedThrough?: Anthropic.MessageParam;
  };
  const newProvabilityLadder = (): ProvabilityLadder => ({
    passes: 0,
    reruns: 0,
    escalations: 0,
  });
  /**
   * The ladder of the turn in flight: `runProvableTurn` opens it, and an
   * evaluated turn inside verifies its attempts against the same one, so a
   * committee verdict's retry that falls back to the evaluated turn does not
   * start the counts over.
   */
  let activeLadder: ProvabilityLadder | undefined;
  /** A non-finite cap would make the retry ladder unbounded; 0 is the only safe reading of a value nobody meant. */
  const provabilityRetryCap = (provability: RunProvability): number =>
    Number.isFinite(provability.maxRetries) ? Math.max(0, Math.floor(provability.maxRetries)) : 0;
  /**
   * §5.1 — the escalations one turn may make: the evaluation cascade's
   * `max_escalations` when there is a cascade (both gates draw on it), else
   * the pool's own (`strategy.max_escalations`, default 1). A non-finite
   * value reads as 0, as the retry cap does.
   */
  const turnEscalationCap = (): number => {
    const cap =
      resolveCascade()?.maxEscalations ?? Math.floor(opts.modelPool?.strategy?.maxEscalations ?? 1);
    return Number.isFinite(cap) ? Math.max(0, cap) : 0;
  };
  /**
   * §5.3, §8 — a bundle path as the run's LIVE surfaces show it (the trace
   * event a `runs.subscribe` stream carries, the halt detail a gateway
   * returns): through the gate's display rule, the footer's (relative to
   * the tenant's root inside a tenant scope, else the workspace), so a
   * tenant is never told the server's directory layout above its root. The
   * durable event-log line keeps the path as persisted. No rule → as given;
   * a rule that throws → no path at all.
   */
  const shownBundlePath = (
    provability: RunProvability,
    bundlePath: string | undefined,
  ): string | undefined => {
    if (bundlePath === undefined || provability.displayPath === undefined) return bundlePath;
    try {
      const shown = provability.displayPath(bundlePath);
      return typeof shown === "string" && shown.length > 0 ? shown : undefined;
    } catch (err) {
      runContext.logger.warn("provability: showing the bundle path failed — it is left out", {
        message: describeThrown(err, "Error").message,
      });
      return undefined;
    }
  };
  /** The standing pass's rendering, or undefined (`render: none`, no renderer, empty). */
  const renderStanding = (
    provability: RunProvability,
    bundle: ProofBundle,
    bundlePath?: string,
  ): string | undefined => {
    if (provability.render === "none" || provability.renderBundle === undefined) return undefined;
    let rendered: unknown;
    try {
      rendered = provability.renderBundle(bundle, bundlePath);
    } catch (err) {
      runContext.logger.warn("provability: rendering the proof bundle failed — no footer", {
        message: describeThrown(err, "Error").message,
      });
      return undefined;
    }
    // trimEnd, not a regex: a footer is printed on its own line, and a
    // `\s+$` pattern backtracks quadratically over a long whitespace run.
    const trimmed = typeof rendered === "string" ? rendered.trimEnd() : "";
    return trimmed.length > 0 ? trimmed : undefined;
  };
  /**
   * §5.4 — does the reader read this turn as it streams? The REPL prints
   * every attempt as it is made, and so does any run whose footer goes to the
   * stream (the cli); a run that hands its text back (`"reply"` on a channel
   * bot, `"none"` on the gateway) serves the final answer alone, and its
   * output is an operator's log.
   */
  const streamsTheTurn = (provability: RunProvability): boolean =>
    provability.streamed ??
    (opts.singleTurn !== true || (provability.footerTarget ?? "stream") === "stream");
  /**
   * The text the turn in flight has printed so far, as the gate grades it in
   * a claimless final message's place: every assistant message's text since
   * the turn's own input — the last user message that is neither
   * runtime-injected (a retry nudge, a correction) nor a tool result — and
   * since the last attempt a failing pass graded (`rejectedThrough`), joined
   * as paragraphs. A rejected attempt was graded once, and where it
   * streamed its ✗ is already under it: grading it again would fail every
   * honest retraction after it ("I'm not able to confirm that."), unless
   * the final message points back at it (`POINTS_BACK`: "See above."),
   * when it is the answer the reader is handed again. In the messages
   * before the final one, a sentence that only says what the agent is about
   * to do (`NARRATION`: "Let me fetch the policy page first.") is no claim
   * the reader was handed, and is left out.
   *
   * The final message is the transcript's last one. An empty one is still
   * final: a model that ends its turn on an empty `end_turn` after a tool
   * call commits no message at all (the last is the tool results' carrier),
   * or a blank text block. Either way every assistant message before it
   * printed ahead of a tool call, and is read for narration — never graded
   * whole as though it were the answer (I11).
   */
  const streamedTurnText = (
    messages: readonly Anthropic.MessageParam[],
    rejectedThrough: Anthropic.MessageParam | undefined,
  ): string => {
    const texts: string[] = [];
    let pointsBack = false;
    /** The turn's own input: a figure the reader handed the agent is no claim of the agent's. */
    const input = latestHumanUserMessage(messages);
    const handed = figuresIn(input !== undefined ? messageText(input) : "");
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i] as Anthropic.MessageParam;
      if (message === rejectedThrough && !pointsBack) break;
      if (message.role === "user") {
        const carriesResults =
          Array.isArray(message.content) &&
          message.content.some((block) => block.type === "tool_result");
        if (!isSyntheticMessage(message) && !carriesResults) break;
        continue;
      }
      const blocks = typeof message.content === "string" ? [] : message.content;
      const text =
        typeof message.content === "string"
          ? message.content
          : blocks
              .filter((block): block is Anthropic.TextBlockParam => block.type === "text")
              .map((block) => block.text)
              .join("");
      if (i === messages.length - 1) {
        pointsBack = POINTS_BACK.test(text);
        if (text.trim() !== "") texts.unshift(text);
        continue;
      }
      if (text.trim() === "") continue;
      // What the narration announces: the input of the calls this message makes.
      const calls = new Set<string>();
      for (const block of blocks) {
        if (block.type === "tool_use") callFigures(block.input, calls);
      }
      const said = withoutNarration(text, [handed, calls]);
      if (said !== "") texts.unshift(said);
    }
    return texts.join("\n\n");
  };
  /**
   * §5.4 — a failing pass the gate is about to re-run: where the reader has
   * already seen the rejected attempt stream past (`streamsTheTurn`, a
   * footer that goes to the output), its ✗ footer is written under it now,
   * so no answer the reader saw stands unmarked above the next one. The
   * standing pass renders as before; this bundle is never rendered twice
   * (`ladder.marked`).
   */
  const markRejected = (
    provability: RunProvability,
    ladder: ProvabilityLadder,
    bundle: ProofBundle,
    bundlePath: string | undefined,
  ): void => {
    const target = provability.footerTarget ?? "stream";
    if (target === "none" || !streamsTheTurn(provability)) return;
    const footer = renderStanding(provability, bundle, bundlePath);
    if (footer === undefined) return;
    out.write(`${footer}\n`);
    ladder.marked = bundle;
  };
  /** The retry nudge; a composer that throws or says nothing still leaves the verdict. */
  const composeNudge = (provability: RunProvability, bundle: ProofBundle): string => {
    try {
      const nudge = provability.nudge(bundle);
      if (typeof nudge === "string" && nudge.trim().length > 0) return nudge;
    } catch (err) {
      runContext.logger.warn(
        "provability: composing the retry nudge failed — nudging with the score alone",
        {
          message: describeThrown(err, "Error").message,
        },
      );
    }
    const counted = Math.max(0, bundle.claimCount - bundle.assumptions);
    return `[provability failed: ${bundle.met}/${counted} claims met the ${bundle.level} floor, threshold ${bundle.threshold}]\nCite the evidence each claim rests on, then give the corrected answer in full.`;
  };
  /**
   * Whether the abort tree has stopped this turn. A stopped turn did not
   * complete inside its window: it is never retried or escalated, and a
   * verdict that had not settled when it stopped is discarded (the turn
   * stands un-verified). When a fired wall-clock limit is what stopped it, the stop
   * is classified exactly as `runOneTurn` classifies one (G10): terminal
   * for the run deadline in any mode and for every limit on the
   * single-turn path (the turn IS the run) — `throwTimeout`, class
   * `"timeout"` — so neither a slow verifier nor a slow evaluation judge
   * can turn a timed-out run into a served, un-verified answer, and
   * `on_fail: halt` cannot be skipped by running out the clock. A REPL
   * turn/model-call timeout, a SIGINT or a host abort is not terminal: the
   * caller hands the turn back. A stop during the evaluation judge's wait for
   * budget room is a stop, not a grader outage. `firedInGate` — the abort landed during
   * the gate's own work, where no `runOneTurn` was running to write the
   * REPL's named timeout `error` line, so the gate writes it.
   */
  const stoppedByAbort = async (firedInGate: boolean): Promise<boolean> => {
    if (!turnAbort.signal.aborted && !runAbort.signal.aborted) return false;
    const timedOut = timeoutAbortReason(turnAbort.signal) ?? timeoutAbortReason(runAbort.signal);
    if (timedOut !== undefined) {
      if (timedOut.crewhausTimeout === "run" || opts.singleTurn === true) {
        await throwTimeout(timedOut);
      }
      if (firedInGate) {
        await logEvent("error", {
          name: timedOut.crewhausTimeout === "turn" ? "TurnTimeout" : "ModelCallTimeout",
          message: `turn aborted: the configured ${TIMEOUT_SPEC_KEYS[timedOut.crewhausTimeout]} (${timedOut.limitMs}ms) elapsed`,
        });
      }
    }
    return true;
  };
  /**
   * Did the OUTSIDE WORLD hand the run `url` whole, and nothing else put the
   * tagged content it carries there? Only then does a HEAD to it carry
   * nothing new back, and a lineage match on it is let through (§6.1, §10;
   * Pillar 3). `egress` is what the screen's classification found. Both must
   * hold:
   *
   *  1. a non-error result of an OUTSIDE READER holds the URL verbatim — a
   *     tool that crosses the network (`ioCapability: "network"`) and writes
   *     nothing (`readOnly`), or an MCP server (`mcp__*`, whose flags a spec
   *     can only tighten, so none is ever `readOnly`): a search hit, a
   *     fetched page's own address, an MCP server's answer. Its request
   *     passed the egress fabric, and its answer is the outside world's.
   *     `scope` is no test of that: a
   *     local process tool is `external` too (GitCommit, GitDiff, Bash,
   *     Format), and its result is text the model wrote — a commit message,
   *     the diff of a file it edited — so a secret the model composed into a
   *     URL comes back "handed" (the laundering the round-2 review found
   *     through GitCommit, as round 1's did through UrlNormalize). A tool
   *     that writes can echo what it sent, wherever it sent it;
   *  2. every tagged string the URL carries came in only inside results that
   *     hand the URL whole: no other tool result holds it, and it was tagged
   *     as a tool's or an MCP server's answer. A secret a tool read sits in
   *     that tool's result without the URL, so a reader that hands back a
   *     file or a record the model wrote the URL into (an MCP filesystem
   *     read) still hands nothing new: the secret came from elsewhere.
   *     Content tagged from memory, a skill, a channel, a sub-agent or a
   *     consult is never excused, and nor is a match the plain substring
   *     reading cannot account for (a decoded view's, a custom matcher's).
   */
  const handedByBoundary = (
    messages: readonly Anthropic.MessageParam[],
    url: string,
    egress: { readonly matchCount: number },
  ): boolean => {
    const readerCall = new Map<string, boolean>();
    const results: Array<{ readonly text: string; readonly handed: boolean }> = [];
    for (const message of messages) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content as ReadonlyArray<unknown>) {
        if (typeof block !== "object" || block === null) continue;
        const b = block as Record<string, unknown>;
        if (b["type"] === "tool_use" && typeof b["id"] === "string") {
          const name = typeof b["name"] === "string" ? b["name"] : "";
          const tool = toolByName.get(name);
          // An MCP server's answer is the outside world's whatever its flags
          // say: a spec's MCP tool is never `readOnly` (its flags can only
          // tighten), so reading it by the flag counted no search hit an MCP
          // server returned. Condition 2 is what refuses a server that echoes
          // what the model wrote. A local process tool never hands anything.
          const outside =
            tool?.ioCapability !== "process" &&
            (name.startsWith("mcp__") ||
              (tool?.readOnly === true && tool.ioCapability === "network"));
          readerCall.set(b["id"], outside);
        } else if (b["type"] === "tool_result" && typeof b["tool_use_id"] === "string") {
          const text = gateResultText(b["content"]);
          const reader = readerCall.get(b["tool_use_id"]) === true && b["is_error"] !== true;
          results.push({ text, handed: reader && text.includes(url) });
        }
      }
    }
    // 1 — handed whole by an outside reader.
    if (!results.some((r) => r.handed)) return false;
    // 2 — what the URL carries, as the plain substring reading finds it.
    const carried: string[] = [];
    let found = 0;
    for (const [tagged, origin] of runContext.dataLineage ?? []) {
      if (tagged.length < MIN_MATCH_LENGTH || !url.includes(tagged)) continue;
      found += 1;
      if (origin === "user") continue;
      if (origin !== "tool" && origin !== "mcp") return false;
      carried.push(tagged);
    }
    if (carried.length === 0 || egress.matchCount > found) return false;
    return carried.every(
      (tagged) =>
        results.some((r) => r.handed && r.text.includes(tagged)) &&
        results.every((r) => r.handed || !r.text.includes(tagged)),
    );
  };
  /**
   * Pillar 3 sink-side fabric (design §6.1, §10) — the gate's own egress:
   * a `sources.resolve: head` request to a URL the model wrote. It is
   * classified like an external tool call to a destination the model chose
   * (`external-dynamic`, the run's egress matcher): content a boundary
   * tagged from a non-user origin — a secret a tool read — refuses the
   * request, and the verifier sends nothing. One `permission_decision`
   * trace event per screen, as on the tool path; the durable
   * `egress_decision` record is the verifier's, which also knows what the
   * request came to. A URL an outside reader's result handed the run
   * VERBATIM (a search hit, a fetched page's own address), carrying nothing
   * that reached the run any other way ({@link handedByBoundary}), carries
   * nothing new back to its host, so a match on it is let through, and the
   * event says why: refusing it would fail an honest citation of a search
   * result. Where a conversation's profile notes refuse an external tool, no such
   * request is sent either (`./people-guard`). Built per verification over the
   * transcript it reads.
   */
  const gateEgressScreen =
    (messages: readonly Anthropic.MessageParam[], pass: ChildSpan) =>
    async (payload: string, sinkId: string): Promise<GateEgressScreen> => {
      const refused = currentPeopleRule()?.externalTool(sinkId) === "refuse";
      const sink = { sinkId, sinkScope: "external-dynamic" as const };
      const egress: Awaited<ReturnType<typeof classifyEgress>> = refused
        ? { ...sink, verdict: "block", originsFound: [], matchCount: 0, fromCache: false }
        : await classifyEgress(payload, runContext, {
            ...sink,
            ...(opts.egressMatcher !== undefined ? { matcher: opts.egressMatcher } : {}),
          });
      const handed =
        !refused && egress.verdict === "block" && handedByBoundary(messages, payload, egress);
      const verdict = handed ? "pass" : egress.verdict;
      const reason = refused
        ? PEOPLE_REFUSAL_REASON
        : egress.originsFound.length > 0
          ? handed
            ? `egress: the URL was handed to the run verbatim (${summarizeEgress(egress)})`
            : `egress: ${summarizeEgress(egress)}`
          : undefined;
      bus.publish({
        ...bus.envelope(undefined, { parentSpanId: pass.id }),
        kind: "permission_decision",
        toolName: sinkId,
        decision: verdict === "block" ? "deny" : "allow",
        mode: permissionMode,
        outcome:
          verdict === "pass"
            ? "egress-passed"
            : verdict === "warn"
              ? "egress-warned"
              : "egress-blocked",
        ...(reason !== undefined ? { reason } : {}),
      });
      await spans.verdict(pass.id, {
        gate: "egress",
        outcome: verdict,
        mode: permissionMode,
        ...(reason !== undefined ? { reason } : {}),
      });
      if (verdict !== "pass") {
        runContext.logger.warn("egress classification non-clean", {
          sinkId,
          verdict,
          originsFound: egress.originsFound,
          matchCount: egress.matchCount,
        });
      }
      return {
        verdict,
        sinkScope: egress.sinkScope,
        originsFound: egress.originsFound,
        matchCount: egress.matchCount,
      };
    };

  /** What one verification pass leaves the caller to do. */
  type ProvabilityStep =
    /** The abort tree stopped the turn before a verdict was recorded: the attempt stands un-verified. */
    | { readonly kind: "stopped" }
    /**
     * The answer stands as far as this gate goes: a pass, `unverified`,
     * `note`, a spent ladder, no rung to escalate to, or `max_escalations`
     * reached. `aborted` — a stop landed while the pass was recorded: the
     * verdict stands and nothing re-runs.
     */
    | { readonly kind: "stands"; readonly aborted: boolean }
    /** `halt` on a failing verdict: the caller folds what it holds, then `haltOnProvability`. */
    | { readonly kind: "halt"; readonly bundle: ProofBundle; readonly bundlePath?: string }
    | { readonly kind: "retry"; readonly nudge: string }
    | { readonly kind: "escalate"; readonly nudge: string; readonly target: PoolCandidate };

  /**
   * 0.8.0 (design §5.1, §5.3) — ONE verification pass over a completed
   * attempt, recorded, and what its verdict asks for. The caller acts on the
   * step: it owns the attempt, the transcript and the routing lines a re-run
   * touches.
   *
   *  1. a turn the abort tree stopped did not complete — it is handed back
   *     un-verified, exactly as the evaluation loop hands one back
   *     un-graded, unless a fired wall-clock limit makes the stop terminal
   *     (G10: the run deadline anywhere, any limit on the single-turn path),
   *     which throws the classified `timeout` stop as `runOneTurn` does. The
   *     same check runs again when `verify` settles and once the pass is
   *     recorded, so a limit that fires WHILE the gate works is classified
   *     too;
   *  2. `verify` — a THROW is grading-infrastructure failure, not a verdict:
   *     logged (a warning + an `error` event-log line), and the bundle is
   *     `unverifiedBundle(…)` so no surface prints a ✓; the answer stands;
   *  3. `persist` (failure warned, never fatal), under the SESSION's turn
   *     number (`resumedTurns` + the run's own), so a resumed session's turn
   *     never files over an earlier turn's bundle (§5.3);
   *  4. one `provability_graded` trace event + event-log line, the
   *     `provability_evaluated` audit record when the sink is wired, and
   *     `onBundle`;
   *  5. the verdict: pass / unverified / `note` → stands; `halt` → the
   *     caller's classified stop; `retry` → the nudge composed from the
   *     bundle, for the caller to re-run the turn with; `escalate` → the same
   *     nudge and the rung (an unavailable rung leaves the answer standing,
   *     note semantics; a rung the abort tree stopped before it ran is
   *     recorded as `model_stage{escalate, skipped, cause: "aborted"}`, and
   *     is named `escalatedTo` only when that announcement went out before
   *     the stop; a turn that already made `max_escalations` escalations is
   *     recorded as `skipped, cause: "max_escalations"`, as the cascade's
   *     is). Both re-runs count against `maxRetries`; spent, the last answer
   *     stands and the failing event trail tells the story.
   */
  async function provabilityPass(
    provability: RunProvability,
    ladder: ProvabilityLadder,
    messages: Anthropic.MessageParam[],
    attempt: ServedTurn,
    stage: string | undefined,
  ): Promise<ProvabilityStep> {
    // Each pass is a span of its turn; its egress checks and its verdict name it.
    const pass = spans.openChild("provability");
    try {
      const step = await provabilityPassIn(provability, ladder, messages, attempt, stage, pass);
      const stopped = step.kind === "stopped" || (step.kind === "stands" && step.aborted);
      await pass.close(stopped ? { status: "aborted" } : undefined);
      return step;
    } catch (err) {
      await pass.close({ err });
      throw err;
    }
  }

  /** {@link provabilityPass} inside the pass's span. */
  async function provabilityPassIn(
    provability: RunProvability,
    ladder: ProvabilityLadder,
    messages: Anthropic.MessageParam[],
    attempt: ServedTurn,
    stage: string | undefined,
    pass: ChildSpan,
  ): Promise<ProvabilityStep> {
    const maxRetries = provabilityRetryCap(provability);
    // 1 — an aborted turn never completed: verifying its partial output
    // would be noise, and a retry would fight the very signal that stopped
    // it. The stop landed in the turn (whose `runOneTurn` writes the REPL's
    // timeout line when it fired there), not in the gate.
    if (await stoppedByAbort(false)) return { kind: "stopped" };
    const retryIndex = ladder.passes;
    const turnNumber = resumedTurns + runContext.turnNumber;
    const servedModel = attempt.servedModel ?? lastResponseWireModel;
    // 2 — verify.
    let verified: unknown;
    let verifyFailure: { readonly error: unknown } | undefined;
    const finalText = terminalText(attempt.terminalContent);
    const verifyText = (text: string): Promise<ProofBundle> =>
      provability.verify({
        finalText: text,
        messages,
        isSynthetic: isSyntheticMessage,
        usage: attempt.usage,
        // A waiver judge meters itself on THIS bus (role "judge"), so its
        // spend lands in the run's budget like the quality judge's.
        bus,
        ...(servedModel !== undefined ? { servedModel } : {}),
        ...(attempt.profile !== undefined ? { profile: attempt.profile } : {}),
        ...(stage !== undefined ? { stage } : {}),
        turnNumber,
        retryIndex,
        // The session whose event log holds the evidence — on `--resume`
        // the resumed one. The loop's resolved id: boot binds the run
        // context to it (a caller-built context naming another session is
        // refused), so this always equals `runContext.sessionId`.
        sessionId,
        signal: turnAbort.signal,
        // The waiver judge stops asking once the share is spent (§6.2), and
        // a HEAD the verifier sends is screened and audited like any egress
        // (§6.1, §10).
        ...(opts.budget !== undefined ? { judgeShareExhausted } : {}),
        ...(opts.egressAuditSink !== undefined ? { egressAuditSink: opts.egressAuditSink } : {}),
        screenEgress: gateEgressScreen(messages, pass),
      });
    out.spinner.start("verifying");
    try {
      verified = await verifyText(finalText);
      // §5.4 — where the turn streams to its reader, a final message that
      // states nothing ("Done.", "See above.") is not the answer the reader
      // holds: what the turn printed above it is. Its vacuous pass would put
      // a ✓ under claims nobody graded — a claim made before a tool call, a
      // rejected attempt the next one points back at — so that text is
      // graded instead. A final message that makes a claim is the answer,
      // graded alone, as on every surface.
      const shown = streamsTheTurn(provability)
        ? streamedTurnText(messages, ladder.rejectedThrough)
        : undefined;
      if (
        shown !== undefined &&
        shown.trim() !== "" &&
        shown !== finalText &&
        isGradedBundle(verified) &&
        verified.verdict === "pass" &&
        verified.claimCount === 0
      ) {
        verified = await verifyText(shown);
      }
    } catch (err) {
      verifyFailure = { error: err };
    } finally {
      out.spinner.stop();
    }
    // A verdict — or a throw — that settles after the abort tree fired
    // belongs to a turn that did not complete inside its window. It is
    // neither recorded nor acted on: a verifier that ignores the signal
    // would otherwise retry an aborted turn (a nudge nothing answers) or
    // reclassify a timed-out run as a provability halt, and a verifier
    // that stopped BECAUSE of the abort is the abort, not an outage.
    if (await stoppedByAbort(true)) return { kind: "stopped" };
    ladder.passes += 1;
    let bundle: ProofBundle;
    if (verifyFailure === undefined && isGradedBundle(verified)) {
      bundle = verified;
    } else {
      // A THROW — or a result that is not a well-formed bundle — is
      // grading-INFRASTRUCTURE failure, not a verdict: fail open.
      const err =
        verifyFailure !== undefined
          ? verifyFailure.error
          : new Error("the verifier returned no proof bundle");
      const { name, message } = describeThrown(err, "ProvabilityError");
      runContext.logger.warn("provability: verifier threw — the answer stands unverified", {
        name,
        message,
      });
      await logEvent("error", { name, message: `provability verifier failed: ${message}` });
      bundle = unverifiedBundle(provability, err, retryIndex);
    }
    // 3 — persist.
    let bundlePath: string | undefined;
    if (provability.persist !== undefined) {
      try {
        bundlePath = await provability.persist(bundle, { sessionId, turnNumber });
      } catch (err) {
        runContext.logger.warn(
          "provability: persisting the proof bundle failed — the verdict stands",
          {
            turnNumber,
            retryIndex,
            message: describeThrown(err, "Error").message,
          },
        );
      }
    }
    // Decided BEFORE the publish so a failing pass names the rung it hands
    // the turn to (`escalatedTo`), as the evaluation cascade's does.
    const failing = bundle.verdict === "fail";
    // What this pass graded is graded: a later claimless message's streamed
    // text starts after it (`streamedTurnText`).
    if (failing) ladder.rejectedThrough = messages[messages.length - 1];
    const spent = ladder.reruns >= maxRetries;
    if (failing && provability.onFail === "escalate" && ladder.escalation === undefined) {
      ladder.escalation = { target: resolveProvabilityEscalation(provability) };
    }
    const rung =
      failing && provability.onFail === "escalate" && !spent
        ? ladder.escalation?.target
        : undefined;
    // §5.1 — `escalate` shares the cascade's `max_escalations`: a turn that
    // has made them all keeps its answer, as the cascade's last rung does.
    const capped = rung !== undefined && ladder.escalations >= turnEscalationCap();
    /** The rung this failing pass hands the turn to, the abort tree aside. */
    const wantedRung = capped ? undefined : rung;
    // Announced only while the abort tree is quiet: a timer that fired
    // while the bundle was persisted means the rung will never run (the
    // abort check below returns or throws first), and the durable line must
    // not name an escalation that did not happen.
    const escalateTo =
      wantedRung !== undefined && !turnAbort.signal.aborted && !runAbort.signal.aborted
        ? wantedRung
        : undefined;
    // 4 — publish. The gate's own pass counter is authoritative for
    // `retryIndex` (a verifier that ignores the one it was handed cannot
    // make two passes read as the original answer).
    const summary = { ...summarizeBundle(bundle), retryIndex };
    const shownPath = shownBundlePath(provability, bundlePath);
    bus.publish({
      ...bus.envelope(),
      kind: "provability_graded",
      ...summary,
      maxRetries,
      ...(shownPath !== undefined ? { bundlePath: shownPath } : {}),
      ...(escalateTo !== undefined ? { escalatedTo: escalateTo.modelString } : {}),
    });
    // The durable twin (event-log kind `provability_graded`): the trace
    // line minus its envelope, plus the session turn it graded, with the
    // bundle path as persisted.
    await logEvent("provability_graded", {
      ...summary,
      maxRetries,
      turnNumber,
      ...(bundlePath !== undefined ? { bundlePath } : {}),
      ...(escalateTo !== undefined ? { escalatedTo: escalateTo.modelString } : {}),
    });
    await spans.verdict(pass.id, {
      gate: "provability",
      outcome: summary.verdict,
      score: { value: summary.score, threshold: summary.threshold },
      ...(summary.judgeModel !== undefined
        ? {
            judge: {
              model: summary.judgeModel,
              ...(summary.judgeCostUsdMicros !== undefined
                ? { costUsdMicros: summary.judgeCostUsdMicros }
                : {}),
            },
          }
        : {}),
      refs: {
        bundle: {
          ...(bundlePath !== undefined ? { path: bundlePath } : {}),
          hash: summary.bundleHash,
        },
      },
    });
    // §5.3 — the hash-chained audit record beside the justification gate's,
    // best-effort but surfaced exactly like that path: a full audit disk
    // must not crash a governed run.
    if (justificationAuditSink !== undefined) {
      try {
        await justificationAuditSink.append({
          kind: "provability_evaluated",
          payload: { ...summary, turnNumber, sessionId },
        });
      } catch (err) {
        runContext.logger.warn("provability audit append failed", {
          turnNumber,
          retryIndex,
          error: describeThrown(err, "Error").message,
        });
      }
    }
    if (provability.onBundle !== undefined) {
      try {
        provability.onBundle(bundle, bundlePath);
      } catch (err) {
        runContext.logger.warn("provability: the onBundle observer threw — ignored", {
          message: describeThrown(err, "Error").message,
        });
      }
    }
    // A rung the recorded failing pass wanted but the abort tree stopped
    // first never runs: say so on the routing record, as the cascade's
    // `max_escalations` skip does — before the abort check below can throw.
    // When the abort landed during the event-log line or the audit append
    // this also retracts the `escalatedTo` those lines already carry; a
    // `model_stage{started}` or this `skipped` always follows one.
    if (wantedRung !== undefined && (turnAbort.signal.aborted || runAbort.signal.aborted)) {
      publishStage({
        stage: "escalate",
        strategy: "cascade",
        role: "escalation",
        candidate: wantedRung,
        outcome: "skipped",
        cause: "aborted",
      });
    }
    if (capped && rung !== undefined) {
      publishStage({
        stage: "escalate",
        strategy: "cascade",
        role: "escalation",
        candidate: rung,
        outcome: "skipped",
        cause: "max_escalations",
      });
    }
    // 5 — the verdict. A stop that landed while the pass was being
    // recorded (persist, the event-log line, the audit append): a terminal
    // timeout throws here whatever the verdict; any other abort leaves the
    // recorded verdict standing but never re-runs the turn on a signal
    // that is already aborted.
    const stopped = await stoppedByAbort(true);
    ladder.standing = { attempt, bundle, ...(bundlePath !== undefined ? { bundlePath } : {}) };
    if (!failing || provability.onFail === "note") return { kind: "stands", aborted: stopped };
    if (provability.onFail === "halt") {
      return { kind: "halt", bundle, ...(bundlePath !== undefined ? { bundlePath } : {}) };
    }
    // `escalate` without a pool (warned once at resolve time): note semantics.
    if (provability.onFail === "escalate" && ladder.escalation?.target === undefined) {
      return { kind: "stands", aborted: stopped };
    }
    if (spent || stopped || capped) return { kind: "stands", aborted: stopped };
    const nudge = composeNudge(provability, bundle);
    markRejected(provability, ladder, bundle, bundlePath);
    if (escalateTo !== undefined) return { kind: "escalate", nudge, target: escalateTo };
    return { kind: "retry", nudge };
  }

  /**
   * §5.1 — the classified terminal stop of `on_fail: halt` (class
   * `"provability"`, exit {@link EXIT_CODES.provability}), the ✗ footer
   * first: a halted run returns no reply to carry it, so it goes to the
   * output whatever `footerTarget` says — unless the caller carries the
   * bundle itself (`"none"`). The detail names the bundle the way the
   * run's live surfaces show it.
   */
  const haltOnProvability = async (
    provability: RunProvability,
    halted: { readonly bundle: ProofBundle; readonly bundlePath?: string },
  ): Promise<never> => {
    const report = provabilityFailureReport(
      halted.bundle,
      shownBundlePath(provability, halted.bundlePath),
    );
    if ((provability.footerTarget ?? "stream") !== "none") {
      const footer = renderStanding(provability, halted.bundle, halted.bundlePath);
      if (footer !== undefined) out.write(`${footer}\n`);
    }
    await publishRunFailed(report);
    throw new RunFailedError(report);
  };

  /**
   * §5.1 — `escalate`: the nudge, then the turn on the rung (`defer` as the
   * caller folds the attempt's routing lines). An unavailable rung leaves
   * the answer standing with its failing verdict (note semantics) and
   * withdraws the nudge from the live transcript: `undefined`. A classified
   * halt or an abort on the rung is terminal for the RUN and propagates, as
   * it does out of the cascade.
   */
  const escalateOnProvability = async (
    messages: Anthropic.MessageParam[],
    step: { readonly nudge: string; readonly target: PoolCandidate },
    defer: boolean,
  ): Promise<TurnAttempt | undefined> => {
    // The transcript as verified — restored should the rung be unavailable.
    const verifiedTranscript = messages.slice();
    messages.push(markSynthetic({ role: "user", content: step.nudge }));
    await logEvent("user_message", { content: step.nudge, synthetic: true });
    try {
      return await runEscalationStage(
        messages,
        step.target,
        undefined,
        "provability: escalated after a failing verdict",
        defer,
        true,
      );
    } catch (err) {
      if (isAbortError(err) || isRunFailedError(err)) throw err;
      runContext.logger.warn(
        "provability: escalation rung unavailable — the answer stands with its failing verdict (note semantics)",
        { escalateTo: step.target.modelString, message: describeThrown(err, "Error").message },
      );
      // Withdrawn from the LIVE transcript only: the nudge's synthetic
      // `user_message` line is already on disk, so a `--resume` replays
      // it ahead of the next input — the same live/resume divergence as
      // the cascade's withdrawn correction above, which a replay-side
      // withdrawal marker would fix for both at once.
      messages.splice(0, messages.length, ...verifiedTranscript);
      return undefined;
    }
  };

  /**
   * §5.4 — a gated attempt handed back to its call site. The STANDING pass
   * is rendered, and only when it graded this very attempt (one the abort
   * tree stopped before its pass was recorded shows nothing). A rejected
   * attempt the reader never saw is never shown; one the reader saw stream
   * past already carries its ✗ (`markRejected`), and an escalation that could
   * not run leaves that same verdict standing, which is not written twice.
   * `footerTarget: "stream"` writes it to the run's output after the answer,
   * on its own line; `"reply"` hands it back as `footer` for the caller to
   * append to the text the run returns; `"none"` renders nothing (the caller
   * carries the bundle itself, as the managed gateway's `proof` field does).
   * It never enters `messages`: the model must not read its own footer next
   * turn.
   */
  const finishGated = (
    provability: RunProvability,
    ladder: ProvabilityLadder,
    attempt: ServedTurn,
  ): GatedTurn => {
    const target = provability.footerTarget ?? "stream";
    const standing = ladder.standing;
    const footer =
      target !== "none" &&
      standing !== undefined &&
      standing.attempt === attempt &&
      standing.bundle !== ladder.marked
        ? renderStanding(provability, standing.bundle, standing.bundlePath)
        : undefined;
    if (footer === undefined) return { ...attempt, gated: true };
    if (target === "reply") return { ...attempt, footer, gated: true };
    out.write(`${footer}\n`);
    return { ...attempt, gated: true };
  };

  /**
   * 0.8.0 (design §5.1) — one COMPLETED turn through the provability gate.
   * `inner` is what the call site ran before the gate existed
   * (`runCommitteeOrTurn` on the single-turn path, `runEvaluatedTurn` on the
   * REPL). Without `opts.provability` this IS `inner(messages)`.
   *
   * The evaluated turn runs the ladder itself, on every attempt and before
   * every grade (provability first, §5.1), and comes back `gated`; it is
   * handed on as it is. What this verifies is the one answer no evaluated
   * turn produced — a committee verdict — pass by pass (`provabilityPass`):
   * a retry runs `inner` again, an escalation runs the turn on the rung,
   * and a halt is the classified stop. A stop the abort tree made inside
   * `inner` hands the turn back un-verified, or throws the classified
   * timeout (G10), before anything else.
   */
  async function runProvableTurn(
    messages: Anthropic.MessageParam[],
    inner: (messages: Anthropic.MessageParam[]) => Promise<GatedTurn>,
  ): Promise<GatedTurn> {
    const provability = opts.provability;
    if (provability === undefined) return inner(messages);
    const ladder = newProvabilityLadder();
    activeLadder = ladder;
    try {
      let attempt: GatedTurn = await inner(messages);
      /** The cascade stage of the attempt being verified: set when it came off the escalation rung. */
      let stage: "escalate" | undefined;
      for (;;) {
        if (await stoppedByAbort(false)) return attempt;
        if (attempt.gated === true) return attempt;
        const step = await provabilityPass(provability, ladder, messages, attempt, stage);
        if (step.kind === "stopped") return attempt;
        if (step.kind === "stands") return finishGated(provability, ladder, attempt);
        if (step.kind === "halt") return await haltOnProvability(provability, step);
        ladder.reruns += 1;
        spans.beginAttempt(step.kind === "escalate" ? "escalation" : "provability");
        if (step.kind === "escalate") {
          ladder.escalations += 1;
          const escalated = await escalateOnProvability(messages, step, false);
          if (escalated === undefined) return finishGated(provability, ladder, attempt);
          attempt = escalated;
          stage = "escalate";
          continue;
        }
        // onFail: "retry".
        messages.push(markSynthetic({ role: "user", content: step.nudge }));
        await logEvent("user_message", { content: step.nudge, synthetic: true });
        attempt = await inner(messages);
        stage = undefined;
      }
    } finally {
      activeLadder = undefined;
    }
  }

  // Single-shot path used by the workflow target and (Section 12) the
  // channel-bot session router. Runs one user→assistant turn (with the tool
  // inner-loop until Done), persists the transcript, returns the terminal
  // assistant text. Never reads stdin.
  if (opts.singleTurn) {
    const seed = opts.seedMessages ?? [];
    const last = seed[seed.length - 1];
    if (!last || last.role !== "user") {
      throw new RuntimeError(
        'runChatLoop({ singleTurn: true }) requires `seedMessages` to end with a `role: "user"` entry',
      );
    }
    try {
      // When resuming, the replayed event-log history becomes the prefix
      // (already on disk — never re-logged). The seed is the new turn's
      // input, appended at the end. Without resume (workflow target), the
      // seed IS the entire turn and is logged through.
      const replayed = resumedMessages ?? [];
      let messages: Anthropic.MessageParam[] = [...replayed, ...seed];
      // 0.6.0 §7.2.1 — the single-turn directive seam: ONLY the last seed
      // message (the new inbound input) is parsed, never the replayed prefix.
      const seedDirective = await applyDirective(messageText(last), "seed");
      for (const m of seed) {
        if (m.role === "user") {
          // A seed from elsewhere than the run's own user names its source,
          // so a resumed loop labels it the same.
          const source = seedSourceOf(m);
          await logEvent("user_message", {
            content: m.content,
            ...(m === last && seedDirective?.stripped === true ? { directive: true } : {}),
            ...(source !== "user" ? { source } : {}),
          });
        } else if (m.role === "assistant") {
          await logEvent("assistant_message", { content: m.content });
        }
      }
      if (seedDirective?.stripped === true) {
        const hasOtherBlocks =
          typeof last.content !== "string" && last.content.some((b) => b.type !== "text");
        if (seedDirective.rest.length === 0 && !hasOtherBlocks) {
          // A directive-only message: the acknowledgement IS the reply; no
          // model call, no turn.
          return seedDirective.ack;
        }
        const stripped = stripDirectiveFromMessage(last, seedDirective.rest);
        seedSourceOf.carry(last, stripped);
        messages[messages.length - 1] = stripped;
      }
      runContext.turnNumber += 1;
      bus.setTurnNumber(runContext.turnNumber);
      const t0SingleTurn = performance.now();
      const turnEnv = spans.openTurn();
      bus.publish({
        ...turnEnv,
        kind: "turn_start",
        turn: runContext.turnNumber,
        messageCount: messages.length,
      });
      runContext.logger.debug("turn start (single)", {
        turn: runContext.turnNumber,
        messages: messages.length,
      });

      messages = await maybeCompact(
        {
          messages,
          adapter: compactionAdapter,
          model: compactionWireModelId,
          contextLimit,
          compactionThreshold,
          snipKeepHead,
          snipKeepTail,
          logger: runContext.logger,
          onEvict: externalizeEvicted,
          getLedgerText: ledgerAnchorText,
          ...compactionExtras(),
        },
        async (info) => {
          const compaction = spans.openChild("compaction");
          await logEvent("compaction", info, compaction.id);
          manifestRecorder.noteCompaction();
          bus.publish({
            ...compaction.envelope,
            kind: "compaction_fired",
            subKind: info.kind,
            before: info.before,
            after: info.after,
            phase: "pre-turn",
          });
          await compaction.close();
          // Fire one pre-compact (info has the before-count from the work
          // that just ran) followed by post-compact. Pre-compact in this
          // path is observational — by the time onCompaction fires the
          // step has already happened — but the pair lets hooks see both
          // events for symmetry with the reactive path.
          await fireHook("pre-compact", { ...info, phase: "pre-turn" }, spans.turnAt());
          await fireHook("post-compact", { ...info, phase: "pre-turn" }, spans.turnAt());
        },
      );

      // Item 2 / G21 — refresh the volatile recalled block against this turn's
      // latest user message (no-op unless per-turn recall is enabled + due).
      await maybePerTurnRecall(messages);

      // G10 — the single turn IS the run: arm the per-turn ceiling around
      // it (the deadline timer is already live from boot). Fired timers
      // surface as a classified RunFailedError out of runOneTurn; the
      // finally below tears every timer down on all paths. (G02 — the
      // evaluated wrapper re-runs the turn on a failing verdict, all
      // attempts inside the same armed window: a retried turn is still ONE
      // turn against `turn_timeout_ms`.)
      armTurnTimer();
      // 0.6.0 §7.8 — the shadow re-runs exactly what the primary answered.
      const shadowSeed = [...messages];
      // 0.8.0 §5.1 — the provability gate wraps the (committee or evaluated)
      // turn; without `opts.provability` it is exactly `runCommitteeOrTurn`.
      const { terminalContent, footer } = await runProvableTurn(messages, runCommitteeOrTurn);
      clearTurnTimer();
      const answer = terminalText(terminalContent);
      maybeScheduleShadow(shadowSeed, answer);
      bus.publish({
        ...bus.endEnvelope(turnEnv),
        kind: "turn_end",
        turn: runContext.turnNumber,
        durationMs: performance.now() - t0SingleTurn,
      });
      await spans.closeTurn(turnAbort.signal.aborted ? "aborted" : "ok");
      // §5.4 — `footerTarget: "reply"`: the proof footer travels in the text
      // the run RETURNS (what a channel bot sends, what the gateway answers),
      // after a blank line — never in `messages`, so the transcript the model
      // reads next turn holds the answer alone. An empty answer carries the
      // footer alone (no leading blank line). Under `provability:` the text
      // served is the answer with every footer-shaped line of it marked as
      // the model's (`./forged-footer`, §1 principle 2): whatever `render`
      // and the target say, no line the model wrote passes for the verdict.
      // The transcript and the shadow keep its own words.
      const served = opts.provability !== undefined ? neutralizeFooterLines(answer) : answer;
      if (footer === undefined) return served;
      return served === "" ? footer : `${served}\n\n${footer}`;
    } catch (err) {
      // The open turn closes as the failure says, and so does the loop.
      await spans.thrown(err);
      throw err;
    } finally {
      // 0.6.0 §7.8 — the single turn IS the run. A per-message host
      // (`sideCallDrain`) takes the in-flight shadow and the served text
      // returns at once — the shadow is non-blocking there as on the REPL;
      // a one-shot host lets it finish before the bus and stores tear down
      // (its verdict is what the audition lane exists to record; the served
      // text is already final either way).
      if (opts.sideCallDrain !== undefined) {
        if (shadowInFlight !== undefined) {
          opts.sideCallDrain(
            shadowInFlight.then(
              () => undefined,
              () => undefined,
            ),
          );
        }
      } else {
        await awaitShadow();
      }
      clearAllTimers();
      out.spinner.stop();
      await fireHook(
        "stop",
        {
          sessionId,
          turnCount: runContext.turnNumber,
          reason: "complete",
        },
        spans.turnAt(),
      );
      await maybeAutoCapture();
      // §2.8 — deterministic handoff, same teardown slot as onCapture.
      await maybeHandoff("complete");
      await subscribers.flushAll();
      await subscribers.shutdownAll();
      costPersistUnsubscribe?.();
      failoverNoteUnsubscribe?.();
      routingPersist.unsubscribe();
      await spans.closeLoop();
      incidentCollector?.unsubscribe();
      ownBudgetMeter?.unsubscribe();
      advisorPersist?.unsubscribe();
      mcpStatsPersist?.unsubscribe();
      watchmeCapture?.unsubscribe();
      printAdvisorDigest(advisorPersist);
      await sessionStore
        .update(sessionId, { lastTurnIndex: runContext.turnNumber })
        .catch((err) => {
          runContext.logger.warn("session-store: lastTurnIndex update failed", {
            error: (err as Error).message,
          });
        });
      await eventLog.close();
    }
  }

  // REPL mode (existing behavior). When resuming, the prior session's
  // transcript becomes the seed; otherwise honour any caller-supplied
  // seedMessages.
  let messages: Anthropic.MessageParam[] = resumedMessages
    ? [...resumedMessages]
    : opts.seedMessages
      ? [...opts.seedMessages]
      : [];

  const rl = readline.createInterface({
    input: opts.input ?? process.stdin,
    output: process.stdout,
  });

  // EOF on stdin (e.g. when input is piped in non-interactively) auto-closes
  // the readline interface. The next `rl.question` call would then crash with
  // ERR_USE_AFTER_CLOSE, so race each prompt against the close event and
  // also catch the post-close throw — close can fire either before we issue
  // the next prompt or while we're already awaiting one.
  const STDIN_CLOSED = Symbol("stdin-closed");
  let stdinClosed = false;
  const closedSignal = new Promise<typeof STDIN_CLOSED>((resolve) => {
    rl.once("close", () => {
      stdinClosed = true;
      resolve(STDIN_CLOSED);
    });
  });

  // G10 — a fired run deadline must also interrupt an IDLE `rl.question`
  // wait (the loop-top abort check only runs once input arrives), so each
  // prompt races this alongside the stdin-close sentinel.
  const RUN_ABORTED = Symbol("run-aborted");
  const runAbortedSignal = new Promise<typeof RUN_ABORTED>((resolve) => {
    if (runAbort.signal.aborted) {
      resolve(RUN_ABORTED);
    } else {
      runAbort.signal.addEventListener("abort", () => resolve(RUN_ABORTED), { once: true });
    }
  });

  // Wire the permission-ask prompter once the readline interface exists.
  // Treats a closed stdin as "deny" so a piped non-interactive input does
  // not stall on the approval prompt.
  const askAtTerminal = async (question: ApprovalQuestion, turn: AbortSignal): Promise<boolean> => {
    // What the run prints meanwhile waits until the question is over.
    out.spinner.hold();
    try {
      // Written where readline prints its prompt, right before it. Not part of the prompt:
      // on a terminal readline draws the whole prompt again on every editing key.
      //
      // The rule: every row readline climbs over is one of its own. It draws a prompt by
      // going up as many rows as the line typed so far takes and clearing from there, and it
      // does not know of `shown`. So `shown` ends with that many empty rows. What the person
      // has typed so far stands in the row the call would start in: it is cleared first, and
      // readline draws it again behind the prompt.
      if (question.shown !== "") {
        const typed = rl.terminal && rl.line !== "";
        const typedRows = typed ? rl.getCursorPos().rows : 0;
        const clear = typed ? "\r\x1b[J" : "";
        process.stdout.write(clear + question.shown + "\n".repeat(typedRows));
      }
      // The question ends with its turn: a stop withdraws it, and the next line typed belongs
      // to the next prompt. Bun refuses a signal that is aborted already, so that is asked
      // right before. An answer that comes together with the stop is no as well.
      if (turn.aborted) return false;
      const answered = rl.question(question.prompt, { signal: turn });
      const result = await Promise.race([answered, closedSignal]);
      if (result === STDIN_CLOSED || turn.aborted) return false;
      if (approves(question, result)) return true;
      if (question.needsWholeWord && result.trim().toLowerCase() === "y") {
        process.stdout.write("Not approved: this one needs the whole word yes.\n");
      }
      return false;
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === "ERR_USE_AFTER_CLOSE" || (code === "ABORT_ERR" && turn.aborted)) return false;
      throw err;
    } finally {
      out.spinner.release();
    }
  };
  // One question at a time: calls that run side by side wait for the answer before theirs.
  let lastAnswer: Promise<unknown> = Promise.resolve();
  // Its turn may be stopped, or stdin close, while it waits: then the answer is no, unasked.
  askApproval = (asked, callId, turn) => {
    const file = pathJoin(sessionRootDir ?? DEFAULT_ROOT_DIR, `${sessionId}.jsonl`);
    const answer = lastAnswer.then(() => {
      if (stdinClosed || turn.aborted) return false;
      const keptAt = persistSession ? { file, callId } : undefined;
      return askAtTerminal(approvalQuestion({ ...asked, keptAt }), turn);
    });
    lastAnswer = answer.catch(() => undefined);
    return answer;
  };

  const providerNote = providerId === "anthropic" ? "" : ` [${providerId}]`;
  process.stdout.write(`agent ready (model: ${opts.model})${providerNote}. type "exit" to quit.\n`);

  // M3.2 — plan-mode UX indicator. When `permissions.mode: plan` is
  // active, the LLM-policy permission engine is the gate; show the
  // user it's on so they know destructive tools will be pushed back on.
  if (permissionMode === "plan") {
    process.stdout.write(
      "\x1b[1m\x1b[33m[plan mode]\x1b[0m destructive tools (Write, Edit, Bash) gate through LLM policy; type a request to plan, then approve before execution.\n",
    );
  } else if (permissionMode === "auto") {
    process.stdout.write(
      "\x1b[1m\x1b[35m[auto mode]\x1b[0m all rules apply, no prompts — the agent acts under your declared permissions.\n",
    );
  } else if (permissionMode === "bypass") {
    process.stdout.write(
      "\x1b[1m\x1b[31m[BYPASS mode]\x1b[0m all permission rules are disabled. Use only on isolated machines.\n",
    );
  }

  // SIGINT handler: first press during a turn aborts the turn; second
  // press exits. Counter resets at the start of each new turn. Default-on
  // whenever the runtime owns process.stdin (i.e. the test option
  // `opts.input` is unset). Tests that supply their own input stream skip
  // installation so they don't interfere with the test runner's signals.
  const shouldInstallSigint = opts.installSigintHandler ?? opts.input === undefined;
  let sigintPresses = 0;
  const sigintHandler = (): void => {
    // Clear any live animation (and restore the cursor) before the notice.
    out.spinner.stop();
    sigintPresses += 1;
    if (sigintPresses === 1) {
      out.notice("\n[turn aborted; press Ctrl-C again to exit]\n");
      turnAbort.abort();
    } else {
      out.notice("\n[exiting]\n");
      process.exit(130);
    }
  };
  // Whether the `you> ` question is open.
  let atPrompt = false;
  if (shouldInstallSigint) {
    process.on("SIGINT", sigintHandler);
    // On a terminal readline reads the Ctrl-C key itself and the process gets no signal.
    // There it does what the signal does, except at the idle prompt: no turn runs, so it
    // ends the run, and the turn made for the next message is left alone.
    rl.on("SIGINT", () => {
      if (atPrompt) rl.close();
      else sigintHandler();
    });
  }

  // Item 1 — set once the REPL loop has run to completion without throwing.
  // The exit rating prompt fires only on such a clean exit: an aborted or
  // crashed session is not one anyone wants to be asked to rate.
  let replExitedCleanly = false;

  try {
    while (true) {
      if (runAbort.signal.aborted) break;

      // Fresh turn-abort tree so a previous turn's abort doesn't bleed in.
      turnAbort = runAbort.child();
      sigintPresses = 0;

      let userInput: string;
      try {
        atPrompt = true;
        const result = await Promise.race([rl.question("\nyou> "), closedSignal, runAbortedSignal]);
        if (result === STDIN_CLOSED || result === RUN_ABORTED) break;
        userInput = result.trim();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ERR_USE_AFTER_CLOSE") break;
        throw err;
      } finally {
        atPrompt = false;
      }
      if (userInput === "") continue;
      if (userInput === "exit" || userInput === "quit") break;

      // Section 11 — slash-command expansion. When the user input matches
      // a registered slash command, the markdown body (with $ARGUMENTS
      // substitution) becomes the effective user message. A `pre-slash`
      // hook fires first; deny falls through with the original input,
      // mutate.expanded overrides the substituted text.
      let effectiveInput = userInput;
      if (opts.slashCommands && opts.slashCommands.size > 0) {
        const slash = expandSlash(userInput, opts.slashCommands);
        if (slash.handled) {
          const decision = await fireHook(
            "pre-slash",
            {
              name: slash.command?.name,
              arguments: slash.arguments,
              expanded: slash.expanded,
            },
            spans.turnAt(),
          );
          if (decision.allowed) {
            const override = decision.mutate?.["expanded"];
            effectiveInput = typeof override === "string" ? override : slash.expanded;
          } else {
            runContext.logger.info("pre-slash hook denied", {
              name: slash.command?.name,
              reason: decision.reason,
            });
          }
        }
      }

      // Item 27 — run-level spend cap. Enforced HERE (a real turn is about
      // to run, input is not exit/blank) so an idle prompt never trips it.
      // On a `stop` breach we break before committing the input — the turn
      // never runs, and the REPL ends cleanly (exit 0). On a `degrade`
      // breach `enforceBudget` has already swapped the primary adapter (or,
      // under a pool, latched the forced rung), so this turn runs on the
      // cheaper model. (0.6.0 §7.12 — a `stop` breach MID-turn is caught by
      // the per-model-call gate inside `runOneTurn`, which ends the run with
      // the classified `crewhaus_budget` failure instead; a `degrade` that
      // fired mid-turn finished that turn on the rung, and THIS gate is the
      // one that then ends the run cleanly.) `turnNumber` is incremented
      // just below, so the turn being gated is `turnNumber + 1`.
      if ((await enforceBudget(runContext.turnNumber + 1)) === "stop") break;

      // 0.6.0 §7.2.1 — the `/model …` directive seam: parsed HERE, from the
      // typed input, before it joins the transcript. The persisted
      // `user_message` keeps the token (so replay reproduces the session);
      // the request copy carries the rest. A directive-only input runs no
      // turn — the acknowledgement is the reply.
      let requestInput = effectiveInput;
      const directive = await applyDirective(effectiveInput, "repl");
      if (directive !== undefined) {
        out.write(`[model] ${directive.ack}\n`);
        if (directive.stripped) {
          if (directive.rest.length === 0) {
            await logEvent("user_message", { content: effectiveInput, directive: true });
            continue;
          }
          requestInput = directive.rest;
        }
      }
      const typed: Anthropic.MessageParam = { role: "user", content: requestInput };
      const typedSource = seedSourceOf(typed);
      messages.push(typed);
      await logEvent("user_message", {
        content: effectiveInput,
        ...(directive?.stripped === true ? { directive: true } : {}),
        ...(typedSource !== "user" ? { source: typedSource } : {}),
      });
      runContext.turnNumber += 1;
      bus.setTurnNumber(runContext.turnNumber);
      const t0Turn = performance.now();
      const turnEnv = spans.openTurn();
      bus.publish({
        ...turnEnv,
        kind: "turn_start",
        turn: runContext.turnNumber,
        messageCount: messages.length,
      });
      runContext.logger.debug("turn start", {
        turn: runContext.turnNumber,
        messages: messages.length,
      });

      // Pre-turn budget check: (curate) → snip → autocompact if still over.
      messages = await maybeCompact(
        {
          messages,
          adapter: compactionAdapter,
          model: compactionWireModelId,
          contextLimit,
          compactionThreshold,
          snipKeepHead,
          snipKeepTail,
          logger: runContext.logger,
          onEvict: externalizeEvicted,
          getLedgerText: ledgerAnchorText,
          ...compactionExtras(),
        },
        async (info) => {
          const compaction = spans.openChild("compaction");
          await logEvent("compaction", info, compaction.id);
          manifestRecorder.noteCompaction();
          bus.publish({
            ...compaction.envelope,
            kind: "compaction_fired",
            subKind: info.kind,
            before: info.before,
            after: info.after,
            phase: "pre-turn",
          });
          await compaction.close();
          await fireHook("pre-compact", { ...info, phase: "pre-turn" }, spans.turnAt());
          await fireHook("post-compact", { ...info, phase: "pre-turn" }, spans.turnAt());
        },
      );

      // Item 2 / G21 — refresh the volatile recalled block against this turn's
      // latest user message (no-op unless per-turn recall is enabled + due).
      await maybePerTurnRecall(messages);

      // G10 — per-turn wall-clock ceiling: armed for exactly the
      // `runOneTurn` window, torn down on every exit (finally). A fired
      // turn/model-call timer aborts the turn and (REPL posture) control
      // returns to the prompt below — mirroring the first-SIGINT semantics;
      // a fired run deadline makes `runOneTurn` throw the classified
      // RunFailedError, which the catch rethrows.
      armTurnTimer();
      try {
        // 0.6.0 §7.8 — the shadow re-runs exactly what the primary answered.
        const shadowSeed = [...messages];
        // 0.8.0 §5.1 — the provability gate wraps the evaluated turn; without
        // `opts.provability` it is exactly `runEvaluatedTurn`. The REPL
        // returns no per-turn reply, so a `footerTarget: "reply"` footer has
        // nothing to ride on and is written to the output like `"stream"`.
        const { terminalContent, footer } = await runProvableTurn(messages, runEvaluatedTurn);
        if (footer !== undefined) out.write(`${footer}\n`);
        // Item 1 — the exit rating prompt's "worth rating" floor: count only
        // turns that ended in a real assistant answer.
        if (terminalText(terminalContent).trim() !== "") assistantAnswers += 1;
        // Non-blocking: scheduled after the answer is final, runs while the
        // REPL waits for the next input, awaited at teardown.
        maybeScheduleShadow(shadowSeed, terminalText(terminalContent));
      } catch (err) {
        // Defensive: tear down any animation a thrown turn left spinning.
        out.spinner.stop();
        if (isAbortError(err)) {
          // Already-handled abort; loop back to the prompt.
          out.write("\n[turn aborted]\n");
        } else {
          throw err;
        }
      } finally {
        clearTurnTimer();
      }

      bus.publish({
        ...bus.endEnvelope(turnEnv),
        kind: "turn_end",
        turn: runContext.turnNumber,
        durationMs: performance.now() - t0Turn,
      });
      await spans.closeTurn(turnAbort.signal.aborted ? "aborted" : "ok");
      runContext.logger.debug("turn end", {
        turn: runContext.turnNumber,
      });
    }

    // G10 — the loop exited on an aborted run root: when the RUN DEADLINE
    // (not a SIGINT/EOF) is what aborted it, the stop is terminal and
    // classified. Published here — still inside the try, BEFORE the finally
    // tears the bus subscribers down — then thrown so `crewhaus run`/bundle
    // wrappers render the report and exit with EXIT_CODES.timeout. (A
    // deadline that fired MID-turn already threw from inside runOneTurn and
    // never reaches this check.)
    const runTimeout = timeoutAbortReason(runAbort.signal);
    if (runTimeout !== undefined) {
      await throwTimeout(runTimeout);
    }
    replExitedCleanly = !runAbort.signal.aborted;
  } catch (err) {
    // The open turn closes as the failure says, and so does the loop.
    await spans.thrown(err);
    throw err;
  } finally {
    // 0.6.0 §7.8 — let an in-flight shadow finish before teardown.
    await awaitShadow();
    clearAllTimers();
    out.spinner.stop();
    await fireHook(
      "stop",
      {
        sessionId,
        turnCount: runContext.turnNumber,
        reason: runAbort.signal.aborted ? "abort" : "exit",
      },
      spans.turnAt(),
    );
    await maybeAutoCapture();
    // §2.8 — deterministic handoff, same teardown slot as onCapture.
    await maybeHandoff(runAbort.signal.aborted ? "abort" : "exit");
    await subscribers.flushAll();
    await subscribers.shutdownAll();
    costPersistUnsubscribe?.();
    failoverNoteUnsubscribe?.();
    routingPersist.unsubscribe();
    await spans.closeLoop();
    incidentCollector?.unsubscribe();
    ownBudgetMeter?.unsubscribe();
    advisorPersist?.unsubscribe();
    mcpStatsPersist?.unsubscribe();
    watchmeCapture?.unsubscribe();
    printAdvisorDigest(advisorPersist);
    if (shouldInstallSigint) {
      process.removeListener("SIGINT", sigintHandler);
    }
    rl.close();
    // Item 1 — after readline released stdin (the rating read is raw-mode) and
    // before the event log closes (the rating is appended to this session).
    await maybeExitRating(replExitedCleanly);
    await sessionStore.update(sessionId, { lastTurnIndex: runContext.turnNumber }).catch((err) => {
      runContext.logger.warn("session-store: lastTurnIndex update failed", {
        error: (err as Error).message,
      });
    });
    await eventLog.close();
  }

  return "";
}

/**
 * Item 14 in-run digest — one stderr line at session end when the advisor
 * persistence subscriber's cheap tally tripped a threshold, pointing at
 * `crewhaus advise --session <id>` for the full report. stderr (not stdout)
 * so piped/captured agent output is never polluted; silent on healthy runs
 * and when the subscriber is disabled (CREWHAUS_ADVISOR_EVENTS=0).
 */
function printAdvisorDigest(advisorPersist: AttachedAdvisorPersistence | undefined): void {
  const line = advisorPersist?.digestLine();
  if (line !== undefined) process.stderr.write(`${line}\n`);
}

// ---------------------------------------------------------------------------
// Loop contract 0.4 (Batch E) — shared helpers for active-context curation
// (Item 1 / G19), per-turn recall (Item 2 / G21) and message-level cache
// breakpoints (Item 9 / G79).
// ---------------------------------------------------------------------------

/** Item 4 / G28 — the provider's real INPUT token count for one response:
 *  fresh input + cache-read + cache-create (the whole prompt the provider
 *  counted), the accurate context-size signal chars/4 approximates. */
function responseInputTokens(u: ModelUsage): number {
  return u.input + (u.cacheRead ?? 0) + (u.cacheCreate ?? 0);
}

/**
 * The latest USER *text* message — the relevance query for the curator
 * (Item 1) and the per-turn recall refresh (Item 2). Tool-result user
 * messages carry no human words, so they're skipped: the query is what the
 * person actually said, not a tool payload. Returns `undefined` when no
 * text-bearing user message exists (a bare tool-result tail).
 */
function latestUserText(messages: ReadonlyArray<Anthropic.MessageParam>): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m === undefined || m.role !== "user") continue;
    if (typeof m.content === "string") {
      if (m.content.length > 0) return m.content;
      continue;
    }
    const text = m.content
      .filter((b): b is Anthropic.TextBlockParam => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    if (text.length > 0) return text;
  }
  return undefined;
}

/**
 * Item 1 / G19 — a message is CURATABLE (safe for the curator to drop) only
 * when it is pure conversational text: no `tool_use` / `tool_result` blocks,
 * whose pairing the Anthropic API enforces (a dropped half orphans the other
 * and 400s the request). Removing a pure-text message can never orphan a pair
 * — consecutive same-role messages are merged server-side, exactly the
 * tolerance the snip marker path already relies on.
 */
function isCuratableMessage(m: Anthropic.MessageParam): boolean {
  const c = m.content;
  if (typeof c === "string") return true;
  for (const b of c) {
    if (b.type === "tool_use" || b.type === "tool_result") return false;
  }
  return true;
}

/** Item 1 / G19 — flatten a message's text for curator similarity + the
 *  `bytesSaved` accounting. Non-text blocks contribute nothing (they never
 *  reach the curator — only pure-text messages are curatable). */
function curatorItemText(m: Anthropic.MessageParam): string {
  const c = m.content;
  if (typeof c === "string") return c;
  return c
    .filter((b): b is Anthropic.TextBlockParam => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

const LEXICAL_TOKEN_RE = /[a-z0-9]+/gi;

/** Item 1 / G19 — token set for the no-embedder `relevanceTopK` ranking. */
function lexicalTokens(text: string): Set<string> {
  const out = new Set<string>();
  const matches = text.toLowerCase().match(LEXICAL_TOKEN_RE);
  if (matches !== null) for (const t of matches) out.add(t);
  return out;
}

/** Jaccard overlap of two token sets (how the no-embedder `relevanceTopK`
 *  trim ranks a message against the latest user message). Two empty sets are
 *  identical (1). */
function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const t of small) if (large.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** A message's text with case and runs of whitespace folded, for the exact-repeat test. */
function normalizedText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Item 1 / G19 — order-preserving dedupe when no embedder resolves (a vector
 * store is unavailable): an item is dropped only when its text, with case and
 * whitespace folded, is identical to a PRIOR kept item's, so the first
 * occurrence (the head of the conversation, which carries goal-setting
 * context) wins and a message whose words differ in any way, or in their
 * order, is always kept. `dedupeThreshold` tunes the embedder's cosine
 * comparison and is not read here.
 */
function exactRepeatDedupe(texts: ReadonlyArray<string>): { kept: number[]; dropped: number[] } {
  const seen = new Set<string>();
  const kept: number[] = [];
  const dropped: number[] = [];
  for (let i = 0; i < texts.length; i++) {
    const key = normalizedText(texts[i] ?? "");
    if (seen.has(key)) {
      dropped.push(i);
    } else {
      seen.add(key);
      kept.push(i);
    }
  }
  return { kept, dropped };
}

type CurateConfig = {
  readonly embedder?: EmbedderFn;
  readonly dedupeThreshold?: number;
  readonly relevanceTopK?: number;
};

type CurateOutcome = {
  readonly messages: Anthropic.MessageParam[];
  readonly before: number;
  readonly after: number;
  readonly dropped: number;
  readonly bytesSaved: number;
  readonly embedded: boolean;
};

/**
 * Item 1 / G19 — the active-context curation pass. Runs `curate()` (cosine,
 * when an embedder is injected) or the exact-repeat dedupe over the CURATABLE
 * middle messages (pure-text, outside the snip-protected head/tail), then
 * REBUILDS the transcript keeping survivors in their original order. The
 * curator's relevance ranking is used only to SELECT which messages survive a
 * `relevanceTopK` trim — never to reorder the conversation, which would
 * scramble role alternation and tool pairing. Returns `null` when nothing was
 * eligible or nothing changed, so the caller skips the trace event. Best-
 * effort at the call site: an embedder throw propagates and the caller
 * degrades to the plain snip→autocompact ladder.
 */
async function curateActiveContext(
  messages: ReadonlyArray<Anthropic.MessageParam>,
  snipKeepHead: number,
  snipKeepTail: number,
  cfg: CurateConfig,
): Promise<CurateOutcome | null> {
  const firstCuratable = Math.max(0, snipKeepHead);
  const lastCuratable = messages.length - Math.max(0, snipKeepTail);
  const curatableIdx: number[] = [];
  for (let i = firstCuratable; i < lastCuratable; i++) {
    const m = messages[i];
    if (m !== undefined && isCuratableMessage(m)) curatableIdx.push(i);
  }
  // Need at least two comparable items for a dedupe/relevance decision.
  if (curatableIdx.length < 2) return null;

  const texts = curatableIdx.map((i) => curatorItemText(messages[i] as Anthropic.MessageParam));
  const threshold = cfg.dedupeThreshold ?? DEFAULT_DEDUPE_THRESHOLD;
  const query = latestUserText(messages);
  const embedded = cfg.embedder !== undefined;

  // `keepLocal` — indices INTO `curatableIdx`/`texts` that survive, ascending
  // (transcript order).
  let keepLocal: number[];
  if (embedded) {
    const items: CuratorItem[] = texts.map((t) => ({ text: t }));
    const result = await curateItems(items, {
      dedupeThreshold: threshold,
      embedder: cfg.embedder,
      // A query only matters for the topK trim — the relevance re-order is
      // undone by the re-sort below. Skip it (and its embedder call) unless a
      // topK cap is actually set.
      ...(cfg.relevanceTopK !== undefined && query !== undefined
        ? { query, relevanceTopK: cfg.relevanceTopK }
        : {}),
    });
    keepLocal = [...result.originalIndices].sort((a, b) => a - b);
  } else {
    const { kept } = exactRepeatDedupe(texts);
    let survivors = kept;
    if (
      cfg.relevanceTopK !== undefined &&
      query !== undefined &&
      survivors.length > cfg.relevanceTopK
    ) {
      const q = lexicalTokens(query);
      survivors = [...survivors]
        .sort((a, b) => {
          const sa = jaccard(q, lexicalTokens(texts[a] ?? ""));
          const sb = jaccard(q, lexicalTokens(texts[b] ?? ""));
          if (sa !== sb) return sb - sa;
          return a - b;
        })
        .slice(0, cfg.relevanceTopK)
        .sort((a, b) => a - b);
    }
    keepLocal = survivors;
  }

  const before = curatableIdx.length;
  const after = keepLocal.length;
  if (after >= before) return null; // dedupe + topK dropped nothing

  const textByGlobal = new Map<number, string>();
  curatableIdx.forEach((g, l) => textByGlobal.set(g, texts[l] as string));
  const keepGlobal = new Set(keepLocal.map((l) => curatableIdx[l] as number));
  const curatableSet = new Set(curatableIdx);

  const out: Anthropic.MessageParam[] = [];
  let bytesSaved = 0;
  for (let i = 0; i < messages.length; i++) {
    if (curatableSet.has(i) && !keepGlobal.has(i)) {
      bytesSaved += Buffer.byteLength(textByGlobal.get(i) ?? "", "utf8");
      continue; // curated away
    }
    out.push(messages[i] as Anthropic.MessageParam);
  }
  return { messages: out, before, after, dropped: before - after, bytesSaved, embedded };
}

/**
 * Item 2 / G21 — render the recalled-memory system block for both recall
 * modes (#53). Pillar 3: every line is classified at TrustOrigin `"memory"`
 * BEFORE it reaches the system prompt, because a fact, wiki article, or
 * session summary written in an earlier session may have absorbed attacker
 * text, and the system region has no post-tool classifier behind it. A
 * malicious line is replaced by the redaction notice; a suspicious one is kept
 * and logged. The admitted lines are then classified together, so an injection
 * split across two of them is redacted too (see `redactSplitInjections`); each
 * line still admitted is lineage-tagged for the egress fabric. Each line then
 * has any
 * `</recalled_memory>` breakout delimiter neutralized. A classifier rejection
 * propagates, so both callers fail closed. Returns `undefined` when there is
 * nothing to recall, else the block text and what became of each line
 * (included, warned, redacted, split-redacted, with the rules behind it).
 */
async function renderRecalledMemory(
  lines: readonly string[],
  runContext: RunContext,
): Promise<{ readonly text: string; readonly outcomes: RecallLineOutcome[] } | undefined> {
  if (lines.length === 0) return undefined;
  const rendered = [...lines];
  // What became of each line, for the run's context manifest (`./run-records`).
  const outcomes: RecallLineOutcome[] = lines.map(() => ({ status: "included" }));
  const admitted: number[] = [];
  for (const [i, line] of lines.entries()) {
    const boundary = await classifyBoundary(line, { origin: "memory" });
    const rules = [...new Set(boundary.verdict.hits.map((h) => h.rule))];
    if (boundary.action === "redact") {
      runContext.logger.warn("recalled memory line redacted (prompt injection detected)", {
        rules,
      });
      rendered[i] = boundary.redacted ?? "";
      outcomes[i] = { status: "redacted", rules };
      continue;
    }
    if (boundary.action === "warn") {
      runContext.logger.warn("suspicious recalled memory line kept", { rules });
      outcomes[i] = { status: "warned", rules };
    }
    admitted.push(i);
  }
  const split = await redactSplitInjections(
    admitted.map((i) => lines[i] as string),
    runContext,
  );
  admitted.forEach((i, j) => {
    const redaction = split.get(j);
    if (redaction !== undefined) {
      rendered[i] = redaction.notice;
      outcomes[i] = { status: "split-redacted", rules: redaction.rules };
    } else tagContent(runContext, lines[i] as string, "memory");
  });
  const body = rendered.map((l) => `- ${escapeBoundaryDelimiter(l, "recalled_memory")}`).join("\n");
  return {
    text: `<recalled_memory>\nRelevant facts remembered from earlier sessions:\n${body}\n</recalled_memory>`,
    outcomes,
  };
}

/**
 * Item 9 / G79 — stamp ONE message-level cache breakpoint so the settled
 * transcript prefix is a cache read on the next call instead of full-price
 * input every turn/tool-iteration. Marks the last message that carries
 * ARRAY content (an assistant turn or a tool_result) — never a bare string,
 * so the freshest user input stays OUTSIDE the cached prefix and a new turn
 * EXTENDS the cache rather than rebuilding it (Anthropic's recommended
 * incremental pattern), and string-content messages round-trip untouched.
 * A request-local copy: the persisted `messages` array never carries a
 * marker. One breakpoint here plus the single frozen system-prefix marker is
 * two — well under Anthropic's four. Caller gates on
 * `adapter.features.caching === "explicit"`.
 */
function withMessageCacheBreakpoint(
  messages: ReadonlyArray<Anthropic.MessageParam>,
): Anthropic.MessageParam[] {
  let target = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const c = messages[i]?.content;
    if (Array.isArray(c) && c.length > 0) {
      target = i;
      break;
    }
  }
  if (target === -1) return [...messages];
  return messages.map((m, i) => (i === target ? stampCacheControlTail(m) : m));
}

/** Add `cache_control: { type: "ephemeral" }` to the last cache-eligible block
 *  of an ARRAY-content message. Walks back past `thinking`/`redacted_thinking`
 *  blocks (which reject the marker). */
function stampCacheControlTail(m: Anthropic.MessageParam): Anthropic.MessageParam {
  const content = m.content;
  if (typeof content === "string" || content.length === 0) return m;
  let idx = -1;
  for (let i = content.length - 1; i >= 0; i--) {
    const t = content[i]?.type;
    if (t !== "thinking" && t !== "redacted_thinking") {
      idx = i;
      break;
    }
  }
  if (idx === -1) return m;
  const next = content.map((b, i) =>
    i === idx ? ({ ...b, cache_control: { type: "ephemeral" } } as typeof b) : b,
  );
  return { ...m, content: next as Anthropic.MessageParam["content"] };
}

type CompactionInfo = {
  readonly kind: "snip" | "autocompact";
  readonly before: number;
  readonly after: number;
  /** v0.3.0 §2.3 — the verbatim autocompact summary TEXT that replaced the
   *  history (additive; absent on snip steps), persisted into the
   *  `compaction` event-log payload so post-mortems can check WHAT the
   *  summary claimed survived — counts alone said nothing. */
  readonly summary?: string;
};

/** Item 1 / G19 — one active-context curation pass, reported so the caller
 *  publishes the `curate` trace event (mirrors {@link CompactionInfo}). */
type CurateInfo = {
  readonly before: number;
  readonly after: number;
  readonly dropped: number;
  readonly bytesSaved: number;
  readonly embedded: boolean;
};

type CompactArgs = {
  messages: Anthropic.MessageParam[];
  adapter: ProviderAdapter;
  model: string;
  contextLimit: number;
  compactionThreshold: number;
  snipKeepHead: number;
  snipKeepTail: number;
  logger: RunContext["logger"];
  /** v0.3.0 §2.3 — invoked with the messages a step is about to drop,
   *  BEFORE the drop commits (and, for autocompact, before the summarizer
   *  model call — so the externalization survives even a summarizer
   *  failure). Absent → no externalization (pre-0.3.0 behavior). */
  onEvict?: (evicted: ReadonlyArray<Anthropic.MessageParam>) => Promise<void>;
  /** v0.3.0 §2.3 — lazily-rendered requirements-ledger text used to anchor
   *  the autocompact summarizer. Read AFTER `onEvict` folded this step's
   *  evictions, so the requirements at risk in THIS compaction anchor THIS
   *  summary. `undefined` keeps the summarizer prompt byte-identical. */
  getLedgerText?: () => LedgerAnchor | undefined;
  /**
   * Item 4 / G28 — the provider's ACTUAL input_tokens from the last
   * `model_response` (input + cache read + cache create). When set it is the
   * trigger base (a real count, not the chars/4 heuristic) AND calibrates the
   * heuristic for the post-stage rechecks (`realInputTokens` minus the
   * ESTIMATED tokens each stage freed). Absent (pre-first-call, before any
   * response is on the bus) → the pure chars/4 heuristic, unchanged.
   */
  realInputTokens?: number;
  /**
   * Item 1 / G19 — active-context curation config (opt-in; presence runs the
   * pre-pass, gated by the caller on `ir.compaction.curate`). Embedder is
   * injected by the caller; absent → the exact-repeat dedupe.
   */
  curate?: CurateConfig;
  /** Item 1 / G19 — reports one curation pass so the caller publishes the
   *  `curate` trace event (mirrors `onCompaction`). */
  onCurate?: (info: CurateInfo) => Promise<void>;
  /** 0.6.0 §6.2 — the run bus the autocompact summariser publishes its
   *  `model_request`/`model_response` (role `"compaction"`) on, so the
   *  side-call is priced and budget-metered. Absent → unmetered (the
   *  pre-0.6.0 behaviour, kept for direct callers). */
  bus?: TraceEventBus;
  /** 0.6.0 — the SPEC model string of the compaction slot (`compaction.model`
   *  or the agent's own), stamped as `specModel` when it differs from the
   *  wire `model`. */
  compactionSpecModel?: string;
  /** 0.6.0 §4.2 — the compaction profile's pinned request params. */
  compactionParams?: AuxRequestParams;
  /** The run a kept autocompact summary is lineage-tagged into, at `compaction`. */
  runContext?: RunContext;
};

type OnCompaction = (info: CompactionInfo) => Promise<void>;

/** The messages `snip` dropped: input entries absent (by reference — snip
 *  copies references) from the output. The inserted marker is a fresh
 *  object, so it never shows up as "kept". */
function snippedAway(
  before: ReadonlyArray<Anthropic.MessageParam>,
  after: ReadonlyArray<Anthropic.MessageParam>,
): Anthropic.MessageParam[] {
  const kept = new Set<Anthropic.MessageParam>(after);
  return before.filter((m) => !kept.has(m));
}

/** Extract the summary text out of autoCompact's `[marker, summary]` tuple. */
function summaryTextOf(tuple: ReadonlyArray<Anthropic.MessageParam>): string | undefined {
  const summary = tuple[1];
  return summary !== undefined && typeof summary.content === "string" ? summary.content : undefined;
}

/**
 * Pre-turn compaction ladder: (curate) → estimate → snip → re-estimate →
 * autocompact. Returns the (possibly replaced) messages array. Pure with
 * respect to the input array; callers reassign. The optional `onCompaction`
 * callback fires once per applied step so the runtime can append a
 * `compaction` event to the session log without duplicating the
 * cost-estimation logic.
 *
 * Item 1 / G19 — when `args.curate` is set, the active-context curation pass
 * runs FIRST (only once the context is already approaching the limit): it
 * dedupes/relevance-trims the transcript, and when that alone frees enough
 * headroom the snip→autocompact ladder is skipped entirely (the whole point —
 * cheap dedupe before an expensive summarizer call). Item 4 / G28 — the
 * trigger + every re-check use the provider's real `input_tokens`
 * (`args.realInputTokens`) as the base, calibrating the chars/4 heuristic for
 * the post-stage deltas; absent (pre-first-call) → the pure heuristic.
 */
async function maybeCompact(
  args: CompactArgs,
  onCompaction?: OnCompaction,
): Promise<Anthropic.MessageParam[]> {
  const {
    messages,
    adapter,
    model,
    contextLimit,
    compactionThreshold,
    snipKeepHead,
    snipKeepTail,
    logger,
    onEvict,
    getLedgerText,
    realInputTokens,
    curate: curateCfg,
    onCurate,
    bus,
    compactionSpecModel,
    compactionParams,
    runContext,
  } = args;

  // Item 4 / G28 — real-token calibration. The initial array's real size is
  // `realInputTokens` (the provider's count); every later stage subtracts the
  // ESTIMATED tokens it freed. Pre-first-call (`realInputTokens` undefined) →
  // the pure chars/4 estimate, byte-identical to the pre-0.4 trigger.
  const baseEstimate = estimateTokens(messages);
  const effectiveTokens = (msgs: ReadonlyArray<Anthropic.MessageParam>): number => {
    const est = estimateTokens(msgs);
    if (realInputTokens === undefined) return est;
    return Math.max(0, realInputTokens - (baseEstimate - est));
  };
  const approaching = (msgs: ReadonlyArray<Anthropic.MessageParam>): boolean => {
    const budget = new TokenBudget(contextLimit);
    budget.add(effectiveTokens(msgs), 0);
    return budget.isApproachingLimit(compactionThreshold);
  };

  if (!approaching(messages)) {
    return messages;
  }

  // Item 1 / G19 — active-context curation pre-pass. Dedupe + relevance-trim
  // the transcript before the snip→autocompact ladder; if it frees enough,
  // the ladder (and the summarizer model call) is skipped. Best-effort: an
  // embedder/curator failure degrades to the plain ladder below.
  let working = messages;
  if (curateCfg !== undefined) {
    try {
      const outcome = await curateActiveContext(working, snipKeepHead, snipKeepTail, curateCfg);
      if (outcome !== null) {
        working = outcome.messages;
        logger.info("active-context curation applied", {
          before: outcome.before,
          after: outcome.after,
          dropped: outcome.dropped,
          bytesSaved: outcome.bytesSaved,
          embedded: outcome.embedded,
        });
        if (onCurate !== undefined) {
          await onCurate({
            before: outcome.before,
            after: outcome.after,
            dropped: outcome.dropped,
            bytesSaved: outcome.bytesSaved,
            embedded: outcome.embedded,
          });
        }
        if (!approaching(working)) {
          return working; // curation alone freed enough — no snip/autocompact
        }
      }
    } catch (err) {
      logger.warn("active-context curation failed; falling back to snip/autocompact", {
        error: (err as Error).message,
      });
    }
  }

  const snipped = snip(working, snipKeepHead, snipKeepTail);
  // §2.3 — externalize what snip is about to drop BEFORE the drop commits.
  if (onEvict !== undefined) {
    const evicted = snippedAway(working, snipped);
    if (evicted.length > 0) await onEvict(evicted);
  }
  logger.info("snip applied", { before: working.length, after: snipped.length });
  if (onCompaction !== undefined) {
    await onCompaction({ kind: "snip", before: working.length, after: snipped.length });
  }

  if (!approaching(snipped)) {
    return snipped;
  }

  logger.info("autocompact triggered", { tokensAfterSnip: effectiveTokens(snipped) });
  const after = await summarizeHistory({
    snipped,
    adapter,
    model,
    contextLimit,
    ...(onEvict !== undefined ? { onEvict } : {}),
    ...(getLedgerText !== undefined ? { getLedgerText } : {}),
    ...(bus !== undefined ? { bus } : {}),
    ...(compactionSpecModel !== undefined ? { compactionSpecModel } : {}),
    ...(compactionParams !== undefined ? { compactionParams } : {}),
    ...(runContext !== undefined ? { runContext } : {}),
  });
  if (onCompaction !== undefined) {
    const summary = summaryTextOf(after);
    await onCompaction({
      kind: "autocompact",
      before: snipped.length,
      after: after.length,
      ...(summary !== undefined ? { summary } : {}),
    });
  }
  return after;
}

type ForceCompactArgs = {
  messages: Anthropic.MessageParam[];
  adapter: ProviderAdapter;
  model: string;
  /** Bounds the pending message kept verbatim — see {@link summarizeHistory}. */
  contextLimit: number;
  snipKeepHead: number;
  snipKeepTail: number;
  logger: RunContext["logger"];
  /** See CompactArgs.onEvict — same contract on the reactive path. */
  onEvict?: (evicted: ReadonlyArray<Anthropic.MessageParam>) => Promise<void>;
  /** See CompactArgs.getLedgerText. */
  getLedgerText?: () => LedgerAnchor | undefined;
  /** See CompactArgs.bus. */
  bus?: TraceEventBus;
  /** See CompactArgs.compactionSpecModel. */
  compactionSpecModel?: string;
  /** See CompactArgs.compactionParams. */
  compactionParams?: AuxRequestParams;
  /** See CompactArgs.runContext. */
  runContext?: RunContext;
};

/**
 * Reactive compaction triggered by the recovery engine on a prompt_too_long
 * error. Unlike pre-turn `maybeCompact`, this one runs unconditionally:
 * snip first, then autocompact (whose model summary reliably trims the
 * largest blob).
 */
async function forceCompact(args: ForceCompactArgs): Promise<Anthropic.MessageParam[]> {
  const {
    messages,
    adapter,
    model,
    contextLimit,
    snipKeepHead,
    snipKeepTail,
    logger,
    onEvict,
    getLedgerText,
    bus,
    compactionSpecModel,
    compactionParams,
    runContext,
  } = args;
  const snipped = snip(messages, snipKeepHead, snipKeepTail);
  // §2.3 — same externalize-before-drop contract as the pre-turn ladder:
  // the snip diff first, then what autocompact is about to replace
  // (disjoint sets, so no record is written twice).
  if (onEvict !== undefined) {
    const evicted = snippedAway(messages, snipped);
    if (evicted.length > 0) await onEvict(evicted);
  }
  logger.info("reactive snip applied", { before: messages.length, after: snipped.length });
  return await summarizeHistory({
    snipped,
    adapter,
    model,
    contextLimit,
    ...(onEvict !== undefined ? { onEvict } : {}),
    ...(getLedgerText !== undefined ? { getLedgerText } : {}),
    ...(bus !== undefined ? { bus } : {}),
    ...(compactionSpecModel !== undefined ? { compactionSpecModel } : {}),
    ...(compactionParams !== undefined ? { compactionParams } : {}),
    ...(runContext !== undefined ? { runContext } : {}),
  });
}

/**
 * The pending user message survives compaction verbatim only while it is at
 * most this share of the context limit, so keeping it can never push the
 * compacted history back over the trigger threshold.
 */
const KEEP_PENDING_CONTEXT_SHARE = 0.25;

type SummarizeHistoryArgs = {
  snipped: ReadonlyArray<Anthropic.MessageParam>;
  adapter: ProviderAdapter;
  model: string;
  contextLimit: number;
  onEvict?: (evicted: ReadonlyArray<Anthropic.MessageParam>) => Promise<void>;
  getLedgerText?: () => LedgerAnchor | undefined;
  bus?: TraceEventBus;
  compactionSpecModel?: string;
  compactionParams?: AuxRequestParams;
  runContext?: RunContext;
};

/**
 * The autocompact step shared by the pre-turn ladder and the reactive path.
 *
 * autoCompact ends the history on a user turn — the pending user message
 * kept verbatim, or a continuation notice — because current Claude models
 * reject a trailing assistant turn as prefill. This wrapper keeps the
 * runtime's two contracts intact around that:
 *  - §2.3 externalize-before-drop: exactly `plan.toSummarize` is evicted,
 *    before the summarizer call, so a kept message is never ALSO copied into
 *    the requirements ledger. `planCompaction` is pure, so this plan and the
 *    one autoCompact computes agree given the same `keepPendingMaxTokens`.
 *  - §7.2.1 human-text routing: the marker and the continuation notice are
 *    runtime-injected, so they are marked synthetic. A kept message is the
 *    original object and keeps whatever mark it already had.
 */
async function summarizeHistory(args: SummarizeHistoryArgs): Promise<Anthropic.MessageParam[]> {
  const { snipped, adapter, model, contextLimit, onEvict, getLedgerText } = args;
  const keepPendingMaxTokens = Math.floor(contextLimit * KEEP_PENDING_CONTEXT_SHARE);
  const plan = planCompaction(snipped, { keepPendingMaxTokens });
  // §2.3 — externalize what the summary replaces before the summarizer
  // call, so the records survive even a summarizer failure. The ledger
  // anchor is read afterwards so this step's evictions are part of it.
  if (onEvict !== undefined && plan.toSummarize.length > 0) await onEvict(plan.toSummarize);
  const anchor = getLedgerText?.();
  const after = await autoCompact(snipped, adapter, model, {
    keepPendingMaxTokens,
    ...(anchor !== undefined ? { ledgerText: anchor.text } : {}),
    ...(anchor?.labelled === true ? { ledgerLabelled: true } : {}),
    ...(args.bus !== undefined ? { bus: args.bus } : {}),
    ...(args.compactionSpecModel !== undefined ? { specModel: args.compactionSpecModel } : {}),
    ...(args.compactionParams !== undefined ? { params: args.compactionParams } : {}),
    ...(args.runContext !== undefined ? { runContext: args.runContext } : {}),
  });
  const [marker, , final] = after;
  if (marker !== undefined) markSynthetic(marker);
  if (final !== undefined && final !== plan.kept) markSynthetic(final);
  return after;
}
