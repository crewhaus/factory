/**
 * Catalog R10 `agent-context-isolation` — Section 13.
 *
 * Owns the shared types that flow between the runtime, the Task tool, and the
 * sub-agent spawner so no consumer needs to import another consumer.
 *
 * The `RuntimeBridge` is the opaque payload `runtime-core` stuffs into
 * `ToolExecuteContext.bridge` once per run. Framework-aware tools (today only
 * the `Task` tool) cast it back to this shape. Ordinary tools ignore it.
 *
 * `createIsolatedContext(parent, opts)` materialises the per-child resources
 * for a sub-agent run: a fresh `RunContext` (new runId + sessionId), the
 * child's own `EventLog`, an isolated `state-store`, and an `AbortTree` whose
 * root is wrapped under the parent's abort signal. The latter gives the
 * required cascade semantics: SIGINT on the parent aborts the child; the
 * child finishing (or aborting on its own) does NOT touch the parent —
 * `createAbortTree` already enforces this.
 *
 * No event-bus is shipped here (Section 15 introduces a real one). The
 * boundary between parent and child is recorded as `sub_agent_start` /
 * `sub_agent_end` events on the parent's existing `EventLog`; the child's
 * own transcript lives in a separate `<childSessionId>.jsonl` file.
 */
import { randomBytes } from "node:crypto";
import { type AbortTree, createAbortTree } from "@crewhaus/abort-controller";
import type { PricingTable } from "@crewhaus/cost-tracker";
import type { SpendMeter } from "@crewhaus/cost-tracker/spend";
import { type FailureReport, RuntimeError } from "@crewhaus/errors";
import {
  type EventLog,
  type RecalledItemRef,
  type SpanClosedPayload,
  openEventLog,
} from "@crewhaus/event-log";
import type { HookDef } from "@crewhaus/hooks-engine";
import type {
  IrCircuitBreaker,
  IrModelPool,
  IrModelTiers,
  IrSubAgentDefinition,
  IrSubAgentProfileOption,
  IrThinking,
} from "@crewhaus/ir";
import type { JustificationJudge, PermissionMode, RuleSet } from "@crewhaus/permission-engine";
import type { NamedFailureClass } from "@crewhaus/recovery-engine";
import {
  type RunContext,
  createRunContext,
  currentPeopleRule,
  lineageOf,
  mintRunId,
} from "@crewhaus/run-context";
import type { PendingApproval, PendingApprovalStore } from "@crewhaus/session-store";
import type { SkillRef } from "@crewhaus/skills-registry";
import { type Store, createStore } from "@crewhaus/state-store";
import type { RegisteredTool } from "@crewhaus/tool-catalog";
import { TraceEventBus } from "@crewhaus/trace-event-bus";

/**
 * A sub-agent definition. The `name` field is set from the spec map's key at
 * lower-time so consumers always see it on the value. `permissions` defaults
 * to "inherit" when undefined; `inherit_bypass` to false.
 *
 * 0.6.0 §7.7 — the definition carries the child's own model routing and
 * request params, mirroring `IrSubAgentDefinition` field-for-field under the
 * IR's names (`inherit_bypass` keeps its legacy spelling). The spawner spreads
 * `modelPool` / `modelTiers` / `modelFallbacks` / `circuitBreaker` /
 * `thinking` / `maxTokens` / `temperature` into the child `runChatLoop`, so a
 * child routes and tunes itself exactly as an agent block would. What a child
 * INHERITS from its parent and what it never does is spelled out on
 * {@link ParentRoutingProjection}. Every new field is optional: a definition
 * built by a pre-0.6.0 caller behaves exactly as before.
 */
export type SubAgentDefinition = {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly tools?: ReadonlyArray<string>;
  readonly model?: string;
  readonly permissions?:
    | "inherit"
    | "scoped"
    | { readonly allow: ReadonlyArray<string>; readonly deny: ReadonlyArray<string> };
  readonly inherit_bypass?: boolean;
  /** 0.6.0 §4.2 — provenance: the `models:` profile `model` resolved from. */
  readonly modelProfile?: string;
  /**
   * 0.6.0 §7.7 — the default profile's `instructions` overlay, RAW. The
   * spawner folds it in front of `instructions` for the declared / inherited
   * plans ({@link foldSubAgentOverlay}); a pinned `allowedProfiles` option
   * folds its own overlay instead, never both.
   */
  readonly overlay?: string;
  /** 0.6.0 §7.7 — the child's own request params. */
  readonly thinking?: IrThinking;
  readonly maxTokens?: number;
  readonly temperature?: number;
  /** 0.6.0 §7.7 — the child's own routing quartet (spread into its loop). */
  readonly modelFallbacks?: ReadonlyArray<string>;
  readonly circuitBreaker?: IrCircuitBreaker;
  readonly modelTiers?: IrModelTiers;
  readonly modelPool?: IrModelPool;
  /**
   * 0.6.0 §7.7 — fraction (0, 1] of the parent's `budget.usd` this child may
   * spend: a SUB-CAP under the run cap. The child loop gets its own
   * `budget: { usdMicros: share × parent cap, onExceed: stop }`, and because
   * the child's spend is re-published on the parent bus the run cap still
   * bounds the total. Inert when the parent declares no `budget`.
   */
  readonly budgetShare?: number;
  /**
   * 0.6.0 §7.7 / §4.4 — `true`: the child runs on the arm the parent's router
   * SERVED for the turn that spawned it (the parent's `model_route` decision)
   * instead of the declared primary. Default `false` keeps today's behaviour:
   * `bridge.model` is the parent's declared `agent.model`.
   */
  readonly inheritRouting?: boolean;
  /**
   * 0.6.0 §7.7 — the `models:` profiles a Task call's `profile` argument may
   * name for this child, resolved at lower time (see
   * {@link SubAgentProfileOption}). Absent ⇒ the argument may only name the
   * child's own model / profile.
   */
  readonly allowedProfiles?: ReadonlyArray<SubAgentProfileOption>;
};

/**
 * 0.6.0 §7.7 — one allowed profile for a sub-agent, as the runtime holds it:
 * structurally the IR's `IrSubAgentProfileOption`. `profile` is the allowlist
 * entry the model-filled Task `profile` argument is checked against; the rest
 * is the serving slot the child runs on when that profile is pinned.
 */
export type SubAgentProfileOption = IrSubAgentProfileOption;

/**
 * 0.6.0 §7.7 / §10.1 — the names a Task call's model-filled `profile` argument
 * may take for `def`: `def.allowed_profiles ?? [def.model]` in the plan's
 * words. With an allowlist declared, exactly its profile names. Without one,
 * the child's OWN identity — its `models:` profile name when it resolved from
 * one, its model string, else the parent's model (what the child runs on when
 * it declares none) — so the argument can restate the model the spec already
 * chose but can never name one outside it. Shared by the Task tool (which
 * validates before spawning) and the spawner (which re-checks fail-closed).
 */
export function subAgentProfileAllowlist(
  def: SubAgentDefinition,
  parentModel: string,
): readonly string[] {
  if (def.allowedProfiles !== undefined) return def.allowedProfiles.map((o) => o.profile);
  const own: string[] = [];
  if (def.modelProfile !== undefined) own.push(def.modelProfile);
  if (def.model !== undefined) own.push(def.model);
  return own.length > 0 ? own : [parentModel];
}

/**
 * 0.6.0 §7.7 — build a runtime {@link SubAgentDefinition} from its lowered IR
 * form. The single mapping the `crewhaus run` interpreter uses (both its loop
 * sites) so it stays in parity with the emitted `__subAgents` literal
 * (`@crewhaus/model-service`'s `renderSubAgentDef`). `federation` is not
 * carried — the interpreter never spawned federated peers and this keeps that
 * unchanged; every 0.6.0 key is copied only when present.
 */
export function subAgentDefinitionFromIr(d: IrSubAgentDefinition): SubAgentDefinition {
  return {
    name: d.name,
    description: d.description,
    instructions: d.instructions,
    tools: d.tools,
    ...(d.model !== undefined ? { model: d.model } : {}),
    permissions: d.permissions,
    inherit_bypass: d.inheritBypass,
    ...(d.modelProfile !== undefined ? { modelProfile: d.modelProfile } : {}),
    ...(d.overlay !== undefined ? { overlay: d.overlay } : {}),
    ...(d.thinking !== undefined ? { thinking: d.thinking } : {}),
    ...(d.maxTokens !== undefined ? { maxTokens: d.maxTokens } : {}),
    ...(d.temperature !== undefined ? { temperature: d.temperature } : {}),
    ...(d.modelFallbacks !== undefined ? { modelFallbacks: d.modelFallbacks } : {}),
    ...(d.circuitBreaker !== undefined ? { circuitBreaker: d.circuitBreaker } : {}),
    ...(d.modelTiers !== undefined ? { modelTiers: d.modelTiers } : {}),
    ...(d.modelPool !== undefined ? { modelPool: d.modelPool } : {}),
    ...(d.budgetShare !== undefined ? { budgetShare: d.budgetShare } : {}),
    ...(d.inheritRouting !== undefined ? { inheritRouting: d.inheritRouting } : {}),
    ...(d.allowedProfiles !== undefined ? { allowedProfiles: d.allowedProfiles } : {}),
  };
}

/**
 * 0.6.0 §4.2 / §7.7 — fold a profile `instructions` overlay in front of a
 * sub-agent's instructions: overlay first, blank-line separated (the same
 * shape the compiler's `foldOverlay` gives every other serving slot). The ONE
 * place the sub-agent prompt is assembled: the spawner calls it with the
 * definition's own `overlay` for the declared / inherited plans and with the
 * pinned option's `overlay` for a pinned plan; `undefined` ⇒ the instructions
 * unchanged.
 */
export function foldSubAgentOverlay(instructions: string, overlay: string | undefined): string {
  return overlay === undefined ? instructions : `${overlay}\n\n${instructions}`;
}

/**
 * Token usage rolled up across a single sub-agent run. Section 13 leaves the
 * counters at zero; Section 15 (observability) plumbs the real numbers from
 * the SDK's `final.usage`.
 */
export type TokenUsage = {
  readonly input_tokens: number;
  readonly output_tokens: number;
};

/** A snapshot of one tool call captured from the child's event log. */
export type ToolCallRecord = {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
};

/** Loose Anthropic message shape — kept structural to avoid a hard dep on the SDK here. */
export type SubAgentMessage = {
  readonly role: "user" | "assistant";
  readonly content: unknown;
};

/**
 * v0.3.0 §7.1 — a child terminal failure, classified at the spawner
 * boundary. `failureClass` is the recovery-engine verdict (or the report's
 * own class when the child loop already halted with a `RunFailedError`);
 * `report` is the same structured shape every terminal surface renders.
 * Carried on the result for NON-fatal classes so the Task tool can surface
 * an honest `{isError: true, failureClass, report}` tool result; fatal
 * classes (billing / auth) never produce a result — the spawner rethrows
 * `RunFailedError` instead so the parent run halts with the child's report.
 */
export type SubAgentFailure = {
  readonly failureClass: string;
  readonly report: FailureReport;
};

export type SubAgentResult = {
  readonly finalMessage: string;
  readonly transcript: ReadonlyArray<SubAgentMessage>;
  readonly toolCalls: ReadonlyArray<ToolCallRecord>;
  readonly usage: TokenUsage;
  /** Present iff the child run failed with a non-fatal classified error. */
  readonly failure?: SubAgentFailure;
  /** Present iff the child was stopped before it was done; `finalMessage` says so. */
  readonly stopped?: true;
};

/**
 * v0.3.0 §7.1 — the parent's memory seam as projected for children:
 * RECALL-ONLY by construction. The capture half (`autoCapture`/`onCapture`)
 * is deliberately unrepresentable here — parents own memory writes
 * (write-path governance); child findings reach the store through the
 * parent's capture pass walking the `sub_agent_start/end` brackets.
 */
export type SubAgentMemorySeam = {
  readonly autoRecall?: boolean;
  readonly recallK?: number;
  readonly recallSeed?: string;
  /** The parent's recall closure — recalled lines inject into the child's
   *  system prompt through the same seam as the parent loop. */
  readonly recall?: (query: string, k: number) => Promise<readonly string[]>;
  /** The parent's structured recall: the same items `recall` returns, each
   *  with the ref of the entry it came from, so the child's run records name
   *  them. */
  readonly recallItems?: (
    query: string,
    k: number,
  ) => Promise<
    readonly {
      readonly text: string;
      readonly ref: RecalledItemRef | null;
      readonly score?: number;
    }[]
  >;
};

/**
 * v0.3.0 §7.1 — the parent's continuity seam as projected for children:
 * READ-ONLY by construction. `loadPlan` crosses the boundary (so the
 * `<current_plan>` tail renders in child loops), with `tailRefs` (what that
 * tail rendered, by reference, so the child's run records which items it was
 * shown) and `storeFiles`; `onPlanDirty` / `onHandoff` / the ledger writes are
 * deliberately unrepresentable — a child must not mutate the parent's
 * plan-store state through the seam. (Plan TOOLS still reach children via
 * catalog inheritance under the parent's permissions — that is a
 * tool-permission decision, not a seam leak.)
 */
export type SubAgentContinuitySeam = {
  readonly loadPlan: () => Promise<string | null>;
  /**
   * What the last `loadPlan` rendered, by reference. A read closure: ids and
   * line numbers, never text, and nothing it answers can be written through.
   */
  readonly tailRefs?: () => Promise<readonly RecalledItemRef[]>;
  /**
   * The continuity store's own files, which the child's floor keeps from
   * every tool but the store's own, as the parent's does. Data only, so the
   * seam stays read-only.
   */
  readonly storeFiles?: readonly string[];
};

/**
 * 0.8.0 (design/0.8.0-provability-release.md §8) — the parent's provability
 * gate as projected for children: READ-ONLY guidance, never a gate. A child
 * learns the floor the parent's answer is held to and how to cite so the
 * parent can carry its sources forward; only the PARENT's final text is
 * verified (its evidence index already walks child session logs), and a
 * child's return stays classified at `subagent` as before. The verifier, the
 * retry policy and the bundle store are deliberately unrepresentable here.
 */
export type SubAgentProvabilitySeam = {
  readonly level: "cited" | "grounded" | "checked" | "proven";
  /**
   * The rendered `provability` skill text, when the parent's wiring has one —
   * written to the parent. The spawner shows a child only the parts true for
   * it (`childProvabilityGuidance`): never what happens to a failing answer,
   * and a provability tool only when the child's own tool set has it.
   */
  readonly skill?: string;
};

/**
 * Everything the spawner / Task tool needs from the parent runtime to start
 * a child. The runtime constructs one of these per-`runChatLoop` invocation
 * and passes it through `ToolExecuteContext.bridge`.
 *
 * v0.3.0 §7.1 — the four optional seams below thread the parent loop's
 * wiring into child loops: `memory` (recall on, capture off), `skills`
 * (children finally see the skills prompt block, not just the inherited
 * Skill tool), `failureTaxonomy` (child recovery consults the same named
 * classes), and read-only `continuity` (the plan tail renders; no writes).
 * All optional: bridges built by pre-0.3.0 callers behave exactly as before.
 */
export type ParentRunHandle = {
  readonly runContext: RunContext;
  /**
   * The signal of the parent's tool call this handle was built for (the Task call that
   * starts a child). It is aborted when that call's turn is stopped, and the child stops
   * with it. Absent, the child stops with the parent's run.
   */
  readonly abortSignal?: AbortSignal;
  readonly eventLog: EventLog;
  readonly permissionMode: PermissionMode;
  readonly permissionRules: RuleSet;
  readonly tools: ReadonlyArray<RegisteredTool>;
  /** The parent's DECLARED primary model — unchanged by routing (0.6.0 §4.4). */
  readonly model: string;
  readonly maxTokens: number;
  readonly sessionRootDir?: string;
  /**
   * 0.6.0 §4.4 / §10.2 — the parent's routing state as projected for
   * children. Optional: a handle built by a pre-0.6.0 caller has none, and
   * every consumer falls back to `model`.
   */
  readonly routing?: ParentRoutingProjection;
  readonly memory?: SubAgentMemorySeam;
  readonly skills?: ReadonlyArray<SkillRef>;
  readonly failureTaxonomy?: ReadonlyArray<NamedFailureClass>;
  readonly continuity?: SubAgentContinuitySeam;
  /** 0.8.0 §8 — the parent's provability floor + guidance, read-only (see the type). */
  readonly provability?: SubAgentProvabilitySeam;
  /**
   * Loop contract 0.4 (G11) — the parent's `permissions.ask_mode`, inherited
   * verbatim. A child loop is `singleTurn` with no readline, so its `ask`
   * decisions can never prompt; without this the child took runtime-core's
   * collapse-to-deny branch even when the parent was configured to park.
   */
  readonly askMode?: "pause" | "deny";
  /**
   * Loop contract 0.4 (G11) — the parent's approval store, SHARED rather than
   * narrowed. Unlike `memory` (recall without capture) or `continuity`
   * (read-only), there is nothing to restrict: a park is a run-level pause,
   * and the store is keyed on `(toolName, inputHash)` across sessions, so a
   * grant issued for a child's call is found by whoever re-issues it.
   */
  readonly approvals?: {
    readonly store: Pick<PendingApprovalStore, "persist" | "get" | "resolve">;
    readonly notify?: (approval: PendingApproval) => Promise<void>;
    readonly surface?: string;
  };
  /**
   * 0.7.1 — the parent loop was told a sandbox backend is wired
   * (`runChatLoop({ sandboxAvailable: true })`). It is a fact about the
   * process, not a grant: a child runs in the same process against the same
   * backend, so it inherits the fact. Without it a sub-agent granted Python or
   * Shell was denied every call by the sandbox floor, with advice to set
   * CREWHAUS_SANDBOX that the operator had already followed. Present only when
   * true, so a handle from a sandbox-less parent keeps its key set.
   */
  readonly sandboxAvailable?: true;
  /**
   * 0.7.1 — the judge the parent loop checks a justification-gated call
   * with (`security.justification.judge` in the spec, built by `crewhaus run`
   * or the compiled bundle). A child in the same run judges its gated calls
   * the same way; without it a child fell back to the rule-based default,
   * which denies every such call outside tests, so a sub-agent could make no
   * HttpRequest, EmailSend or DownloadFile call at all. Present only when the
   * parent was given one.
   */
  readonly justificationJudge?: JustificationJudge;
  /**
   * 0.7.1 — the parent's durable audit sinks, so a child's justification
   * verdicts and egress warnings land on the same hash-chained log as the
   * parent's. Structurally runtime-core's `JustificationAuditSink` /
   * `EgressAuditSink` (declared here to keep this package off runtime-core).
   */
  readonly justificationAuditSink?: ChildAuditSink<"permission_justification_evaluated">;
  readonly egressAuditSink?: ChildAuditSink<"egress_decision">;
  /**
   * The span of the parent's tool call this handle was built for (the Task
   * call that starts a child). A sub-agent's span nests under it, and the
   * child's run nests under the sub-agent's. Absent, the parent bus's current
   * span is used.
   */
  readonly parentSpanId?: string;
  /**
   * Writes a closed span to the parent's session log (best effort), when the
   * parent records its runs. The spawner reports the sub-agent's span here.
   */
  readonly recordSpanClosed?: (payload: SpanClosedPayload) => Promise<void>;
  /**
   * The parent's spend meter, when its run is budgeted. A child spends from
   * it live (`child()`, with a nested cap for a declared `budget_share`), so
   * a sub-agent's in-flight calls count against the parent's cap at once.
   * Present only when the parent has one.
   */
  readonly spend?: SpendMeter;
  /**
   * The parent's effective pricing table (declared `models.<name>.price`
   * rows merged over the installed table), so a child prices its calls the
   * way the parent does, budgeted or not. Present only when the parent was
   * given one.
   */
  readonly pricing?: PricingTable;
};

/** An audit sink a child writes to: `@crewhaus/audit-log`'s `append`, narrowed to one kind. */
export type ChildAuditSink<K extends string> = {
  append(input: { readonly kind: K; readonly payload: unknown }): Promise<unknown>;
};

/**
 * 0.6.0 §4.4 — the arm that SERVED the parent's model call whose tool_use
 * spawned the child: the spec model string (what a child `runChatLoop` takes
 * as `model`), the wire id, the `models:` profile name when the candidate was
 * declared under one, the scoreboard arm id, and whether a pool candidate (as
 * opposed to the run's primary) served. Without a pool it is the primary —
 * `model === ParentRunHandle.model`.
 */
export type ParentServedArm = {
  readonly model: string;
  readonly wireModelId: string;
  readonly profile?: string;
  readonly armId: string;
  readonly fromPool: boolean;
};

/**
 * 0.6.0 §4.4 / §10.2 — what a child may inherit from its parent's routing,
 * built ONCE by runtime-core onto the bridge and copied by
 * {@link projectParentHandle}.
 *
 * What a child INHERITS (0.6.0):
 *   - the parent's SERVED arm as its primary model — only when its definition
 *     sets `inheritRouting: true` (`served`); otherwise `ParentRunHandle.model`,
 *     the declared primary, exactly as before;
 *   - a share of the parent's run cap — only when its definition sets
 *     `budgetShare` (`budgetUsdMicros` × share becomes the child's own cap);
 *   - unchanged from 0.5.x: the (narrowed) permission rule set, the (filtered)
 *     tool catalog, `maxTokens` when the child declares none, the recall-only
 *     memory seam, skills, the failure taxonomy, the read-only continuity seam,
 *     `askMode` and the approval store, and `sessionRootDir`;
 *   - 0.8.0: the read-only provability seam (the floor and its guidance —
 *     never the gate itself);
 *   - 0.7.1: whether a sandbox backend is wired (`sandboxAvailable`), since
 *     the child runs in the parent's process against the same backend; and
 *     the parent's justification judge and security audit sinks, so a
 *     child's gated calls are judged and logged as the parent's are.
 *
 * What a child NEVER inherits: the parent's `model_pool` / `model_tiers` /
 * `model_fallbacks` / `circuit_breaker` (a child routes only through the
 * quartet on its OWN definition — `inheritRouting` pins the served arm's
 * model, it does not hand the child the parent's router); the parent's
 * `thinking` / `temperature`; the parent's per-candidate overlay, tool
 * subset or rate buckets beyond what the bridge's catalog and rules already
 * encode; the parent's `evaluation:` grader; the parent's whole budget (a
 * child without `budgetShare` runs uncapped on its own bus, while its spend
 * still counts against the parent's cap through the re-published
 * `cost_accrual{role: "subagent", summary: true}`).
 */
export type ParentRoutingProjection = {
  readonly served: ParentServedArm;
  /** The parent's `budget.usd` in micro-USD, when the parent declares a cap. */
  readonly budgetUsdMicros?: number;
};

/**
 * Spawner factory signature. Implemented by `@crewhaus/sub-agent-spawner`;
 * runtime-core injects an instance into the bridge so the Task tool can
 * spawn without runtime-core importing the spawner (which would cycle —
 * spawner consumes runChatLoop).
 */
export type SpawnSubAgentFn = (
  parent: ParentRunHandle,
  opts: SpawnSubAgentOptions,
) => Promise<SubAgentResult>;

export type SpawnSubAgentOptions = {
  readonly def: SubAgentDefinition;
  readonly prompt: string;
  readonly permissionMode: PermissionMode;
  readonly permissionRules: RuleSet;
  readonly childTools: ReadonlyArray<RegisteredTool>;
  readonly sessionRootDir?: string;
  /**
   * 0.6.0 §7.7 — the Task call's `profile` argument, ALREADY validated by the
   * Task tool against `def.allowedProfiles` (else the child's own model /
   * profile). The spawner re-checks it fail-closed and runs the child on the
   * named option; recorded on `sub_agent_start` / `sub_agent_end`.
   */
  readonly profile?: string;
  /**
   * Test-only escape hatch: an Anthropic SDK client to use for the child
   * `runChatLoop` instead of the env-resolved one. Production callers leave
   * this undefined; tests pass a scripted stub. The bridge does not
   * propagate this — each test injects directly when constructing the
   * `SpawnSubAgentOptions`.
   */
  readonly _client?: unknown;
  readonly _isOAuth?: boolean;
};

/**
 * Section 22 — Crew mailbox. Implemented by `crew-orchestrator`; consumed
 * by the `Handoff` tool (`@crewhaus/agent-handoff`) and the in-crew
 * `SendMessage` tool (`@crewhaus/a2a-protocol`). Type-only here so the
 * orchestrator can sit downstream of the bridge surface without cycling
 * back through `agent-context-isolation`.
 *
 * Design notes:
 *   - `requestHandoff` enqueues a baton-pass for the orchestrator to pick
 *     up after the current role's turn ends; the role's tool simply
 *     records intent and lets the model emit a clean end_turn.
 *   - `sendA2A` is a synchronous "RPC to peer" — the orchestrator runs the
 *     target role inline with the payload as input and returns the reply
 *     as the tool result. Depth-limited to prevent infinite recursion.
 *   - `currentRole` lets tools annotate trace events without the
 *     orchestrator having to re-stamp their inputs.
 *   - `currentTraceparent` lets the A2A envelope advertise the W3C trace
 *     context so OTel stitches the entire crew under one trace id.
 */
export interface CrewMailbox {
  /** Roles registered on the crew at compile time. Used by tools for input validation + descriptions. */
  readonly knownRoles: ReadonlyArray<string>;
  /** Role currently running. Set by the orchestrator before each role's runChatLoop turn. */
  currentRole(): string;
  /** W3C `traceparent` for the crew's current span — embedded in every A2A envelope. */
  currentTraceparent(): string;
  /** Queue a handoff. The orchestrator picks it up after the current turn ends. */
  requestHandoff(target: string, reason: string, context?: unknown): void;
  /**
   * Synchronous peer messaging — runs `toRole` inline with `payload` as
   * input and returns the role's terminal assistant text. Throws on
   * unknown role; returns an error string when the per-call recursion
   * limit is hit.
   */
  sendA2A(toRole: string, payload: string): Promise<string>;
}

/**
 * Opaque bag the runtime hands to framework-aware tools through
 * `ToolExecuteContext.bridge`. The `Task` tool casts the unknown bridge to
 * this shape. Every field is read-only; the bridge is built once per run.
 *
 * `spawnSubAgent` is optional because Section 22's CRW orchestrator
 * builds bridges that have no Task-tool wiring (crew uses Handoff +
 * SendMessage instead). Tools that depend on `spawnSubAgent` MUST
 * check for undefined before calling it.
 */
export type RuntimeBridge = ParentRunHandle & {
  readonly hooks: ReadonlyArray<HookDef>;
  readonly subAgents?: ReadonlyMap<string, SubAgentDefinition>;
  readonly spawnSubAgent?: SpawnSubAgentFn;
  readonly crewMailbox?: CrewMailbox;
  /**
   * v0.3.0 Goal 1 (§2.5) — the per-run `state-store` coordination surface,
   * threaded so tools can signal the runtime within one run. First
   * consumer: a plan-mutating tool (PlanUpdate/FocusWrite, PR 7) sets
   * `"plan.dirty": true` here and runtime-core re-renders the mutable
   * `<current_plan>` tail block before the next model call. Optional
   * because pre-0.3.0 bridge builders (the crew orchestrator's role
   * bridges) don't wire it; tools MUST check for undefined.
   */
  readonly runState?: Store<Record<string, unknown>>;
  /**
   * 0.7.1 — every model string this run was configured with: the declared
   * primary, its `model_fallbacks`, both `model_tiers`, each `model_pool`
   * candidate and its fallbacks, the compaction model and a budget-degrade
   * target. The Task tool lets a `.crewhaus/sub-agents` definition (a file the
   * agent could have written) run only on these or on an inline sub-agent's
   * models. Not part of {@link ParentRunHandle}: a child's own loop builds its
   * own. Optional — a bridge built elsewhere falls back to `model` alone.
   */
  readonly specModels?: ReadonlyArray<string>;
  /**
   * 0.8.0 (design §1 principle 1, §5.2) — the run's runtime-state roots:
   * its session logs, spilled tool results and proof bundles, and the files
   * that control it (the harness's run files, settings, gate records,
   * environment files, compiled bundle and dependencies, Hangar's directory),
   * every way the runtime spells them
   * (runtime-core's `runtimeStateRoots`). The permission
   * floor denies a call that names a path inside one; a tool that writes
   * beneath a directory it names (CopyPath, MovePath, RemovePath,
   * ArchiveExtract, GitApplyPatch, SpecPin, DeployRollback) reads them here to refuse a write that
   * would land in one through a name the floor never sees
   * (`@crewhaus/tool-safety/fs` `protectedRootsOf`). Optional — a bridge
   * built elsewhere carries none, and the tools then rely on the floor.
   */
  readonly protectedRoots?: ReadonlyArray<string>;
  /**
   * The harness's state directories (`.crewhaus`), there only while the conversation has used a
   * person's profile notes: its file tools write nothing in them but in their worktrees. The tools
   * that read {@link protectedRoots} get them from `protectedRootsOf` as well, after the roots.
   */
  readonly notesKeptOut?: ReadonlyArray<string>;
  /**
   * The files a `channel` or `managed` run keeps from its agent's tools, as the
   * runtime spells them (runtime-core's `credentialFileRoots`). `StateExport`,
   * `Grep`, `IndexSearch`, `GitAdd`, `GitStashPush`, `GitDiff` and `GitShow` read
   * them here to leave those files out, and `GitApplyPatch` and `StateImport` to
   * refuse an input that names one (`@crewhaus/tool-safety/fs`
   * `credentialRootsOf`). Absent on any other run.
   */
  readonly credentialRoots?: ReadonlyArray<string>;
};

/**
 * 0.6.0 §10.2 — the ONE projection of a {@link RuntimeBridge} onto the
 * {@link ParentRunHandle} the spawner takes. `RuntimeBridge` extends the
 * handle, but the Task tool used to hand-copy the handle field by field, and
 * every seam field is optional — an omission type-checked perfectly and
 * dropped the capability silently (the G11 approval-seam bug was exactly that).
 * Building the handle here, next to the type, means a field added to
 * `ParentRunHandle` is added to the projection in the same file, and the
 * tool-only fields (`hooks`, `subAgents`, `spawnSubAgent`, `crewMailbox`,
 * `runState`) never leak into a child. Every optional field is copied only
 * when present, so a handle from a minimal bridge has the same key set the
 * hand copy produced.
 */
export function projectParentHandle(bridge: RuntimeBridge): ParentRunHandle {
  return {
    runContext: bridge.runContext,
    ...(bridge.abortSignal !== undefined ? { abortSignal: bridge.abortSignal } : {}),
    eventLog: bridge.eventLog,
    permissionMode: bridge.permissionMode,
    permissionRules: bridge.permissionRules,
    tools: bridge.tools,
    model: bridge.model,
    maxTokens: bridge.maxTokens,
    ...(bridge.sessionRootDir !== undefined ? { sessionRootDir: bridge.sessionRootDir } : {}),
    ...(bridge.routing !== undefined ? { routing: bridge.routing } : {}),
    ...(bridge.memory !== undefined ? { memory: bridge.memory } : {}),
    ...(bridge.skills !== undefined ? { skills: bridge.skills } : {}),
    ...(bridge.failureTaxonomy !== undefined ? { failureTaxonomy: bridge.failureTaxonomy } : {}),
    ...(bridge.continuity !== undefined ? { continuity: bridge.continuity } : {}),
    ...(bridge.provability !== undefined ? { provability: bridge.provability } : {}),
    ...(bridge.askMode !== undefined ? { askMode: bridge.askMode } : {}),
    ...(bridge.approvals !== undefined ? { approvals: bridge.approvals } : {}),
    ...(bridge.sandboxAvailable === true ? { sandboxAvailable: true as const } : {}),
    ...(bridge.justificationJudge !== undefined
      ? { justificationJudge: bridge.justificationJudge }
      : {}),
    ...(bridge.justificationAuditSink !== undefined
      ? { justificationAuditSink: bridge.justificationAuditSink }
      : {}),
    ...(bridge.egressAuditSink !== undefined ? { egressAuditSink: bridge.egressAuditSink } : {}),
    ...(bridge.parentSpanId !== undefined ? { parentSpanId: bridge.parentSpanId } : {}),
    ...(bridge.recordSpanClosed !== undefined ? { recordSpanClosed: bridge.recordSpanClosed } : {}),
    ...(bridge.spend !== undefined ? { spend: bridge.spend } : {}),
    ...(bridge.pricing !== undefined ? { pricing: bridge.pricing } : {}),
  };
}

/**
 * Per-child resources owned for the duration of one sub-agent run. The
 * spawner pairs these with `runChatLoop({ runContext, … })` so the runtime
 * inherits the same identity surfaces.
 */
export type IsolatedContext = {
  readonly runContext: RunContext;
  readonly eventLog: EventLog;
  readonly state: Store<Record<string, unknown>>;
  readonly abortTree: AbortTree;
  readonly sessionId: string;
  /** Where this child's tool-result-store will write. `.crewhaus/tool-results/<runId>` */
  readonly toolResultDir: string;
  close(): Promise<void>;
};

export type CreateIsolatedContextOptions = {
  readonly name: string;
  readonly instructions: string;
  readonly tools: ReadonlyArray<RegisteredTool>;
  readonly model?: string;
  readonly sessionRootDir?: string;
  /**
   * The span the child's bus is rooted under (the sub-agent's span). Absent,
   * the parent bus's current span.
   */
  readonly parentSpanId?: string;
};

/** Why a sub-agent of a conversation that used profile notes was not started. */
export const SUB_AGENT_NOT_RECORDED =
  "The sub-agent was not started: this conversation uses private profile notes, and the sub-agent could not be recorded as part of it.";

/** Whether the ambient people rule recorded the child; true with no rule, false on a throw. */
async function recordedByPeopleRule(child: RunContext): Promise<boolean> {
  const { sessionId: session, runId: run, parent } = child;
  try {
    const started = { session, run, ...(parent !== undefined ? { parent } : {}) };
    return (await currentPeopleRule()?.childStarts(started)) ?? true;
  } catch {
    return false;
  }
}

/**
 * Build an `IsolatedContext` rooted under the abort signal of the parent's call.
 *
 * Identity:
 *   - Fresh canonical `runId` (`mintRunId()`) and fresh `sessionId`
 *     (sess_<16 hex>) via `createRunContext`; the child's context names the
 *     parent's run as its `parent` (`lineageOf`).
 *   - The child's `EventLog` is opened against the same `sessionRootDir`
 *     as the parent so logs collocate, but writes to a different file.
 *   - In a conversation that used profile notes (run-context's `PeopleRule`) the
 *     child is recorded as part of it first, with the parent's run as the one that started
 *     it; one that could not be is not started.
 *     The child gets no people field: the rule it is held to is the ambient one.
 *   - The state container starts empty — no parent state bleeds in.
 *
 * Cancellation:
 *   - `abortTree.signal` cascades the signal of the call that starts the child
 *     (`ParentRunHandle.abortSignal`), and so every stop of its turn: SIGINT, a turn's
 *     time limit, the end of the parent's run. All of them abort the child mid-run.
 *   - The reverse direction is intentionally one-way; see
 *     `abort-controller`'s `attachParent` for the proof: the child's
 *     `abort()` only aborts the child's controller, never reaches up.
 */
export async function createIsolatedContext(
  parent: ParentRunHandle,
  opts: CreateIsolatedContextOptions,
): Promise<IsolatedContext> {
  // Wrap parent's abort signal first so a brand-new abort propagates as
  // soon as we mint the child's RunContext.
  const abortTree = createAbortTree(parent.abortSignal ?? parent.runContext.abortSignal);

  // Fresh identity: a canonical run id from the one minter and a
  // sess_<16hex> session id; we let the parent's logger seed the child's logger so
  // every log line carries the inherited app/session bindings. The child's
  // event bus inherits the parent's traceId and is rooted under the span the
  // caller names (the sub-agent's), else the parent bus's currently-open
  // span, so OpenTelemetry stitches both runs into one trace. The runId/sessionId on the child's events differ from the parent's
  // so subscribers can still distinguish per-run aggregates.
  const childRunId = mintRunId();
  const childSessionId = `sess_${randomBytes(8).toString("hex")}`;
  const childBus = new TraceEventBus({
    runId: childRunId,
    sessionId: childSessionId,
    inheritTraceId: parent.runContext.eventBus.traceId,
    inheritParentSpanId: opts.parentSpanId ?? parent.runContext.eventBus.currentSpanId,
    logger: parent.runContext.logger,
  });
  const runContext = createRunContext({
    runId: childRunId,
    sessionId: childSessionId,
    abortSignal: abortTree.signal,
    logger: parent.runContext.logger,
    eventBus: childBus,
    ...lineageOf(parent.runContext),
  });
  // Track 10 / v0.3.0 §7.1 — stamp the child's identity at mint time so
  // child-attributed writes (plan_update / wiki_write / audit entries)
  // record WHICH sub-agent acted. `RunContext.agentIdentity` is documented
  // mutable for exactly this shadowing.
  runContext.agentIdentity = { subAgentId: opts.name };

  const sessionRootDir = opts.sessionRootDir ?? parent.sessionRootDir;

  // openEventLog touches the filesystem (mkdirSync) and can reject. If it does,
  // tear down the abortTree first so the listener createAbortTree attached to
  // the parent's signal is removed (see abort-controller's attachParent) —
  // otherwise a parent that survives many failed spawns accumulates dead abort
  // listeners on its signal.
  let eventLog: EventLog;
  try {
    // A conversation that used profile notes records a sub-agent as part of it before
    // anything of the child is on disk, so what the child leaves is found with the rest.
    if (!(await recordedByPeopleRule(runContext))) {
      throw new RuntimeError(SUB_AGENT_NOT_RECORDED);
    }
    eventLog = await openEventLog(
      runContext.sessionId,
      sessionRootDir !== undefined ? { rootDir: sessionRootDir } : {},
    );
  } catch (err) {
    abortTree.abort();
    throw err;
  }

  const state: Store<Record<string, unknown>> = createStore({});

  // Mirrors @crewhaus/tool-result-store's namespacing — ".crewhaus/tool-results/<runId>".
  // Exposed for consumers that want to advertise it (e.g., the smoke script).
  const toolResultDir = `.crewhaus/tool-results/${runContext.runId}`;

  return {
    runContext,
    eventLog,
    state,
    abortTree,
    sessionId: runContext.sessionId,
    toolResultDir,
    async close(): Promise<void> {
      await eventLog.close();
    },
  };
}
