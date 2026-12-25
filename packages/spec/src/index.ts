import { SpecParseError } from "@crewhaus/errors";
import {
  expandToolSelectors,
  parseSelector,
  toolConfigKeysReaching,
  toolsInCategory,
} from "@crewhaus/tool-categories";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { authorityBlock, decisionsBlock } from "./blocks/authority";
import { budgetPeriodBlock } from "./blocks/budget-period";
import { delegationBlock } from "./blocks/delegation";
import { DELTA_090_ISSUES, type SpecAddIssue } from "./blocks/delta-090";
import { intentBlock } from "./blocks/intent";
import { modelPriceBlock } from "./blocks/model-price";
import { pluginsBlock } from "./blocks/plugins";
import { repositoriesBlock } from "./blocks/repositories";
import { scheduleBlockFrom } from "./blocks/schedule";

export { DELTA_090_ISSUES, type SpecAddIssue };
export { PLUGIN_ENTRY_TOOL_NAME_PATTERN } from "./blocks/plugins";
export { REPOSITORY_DEFAULTS, isCheckCommand } from "./blocks/repositories";
export {
  AUTHORITY_CLASSES,
  AUTHORITY_PRESETS,
  AUTHORITY_TOOL_RE,
  DECISION_FALLBACKS,
  QUESTION_FALLBACKS,
  authorityDurationMs,
  isAuthorityDestination,
} from "./blocks/authority";

// SECURITY (codegen-injection backstop, #147/#148): spec/role/node/step names
// flow verbatim into generated source across ~14 emitters — `//` and `/* */`
// comments, template literals, JSON `package.json` manifests, YAML frontmatter,
// and on-disk file paths (`skills/<name>/SKILL.md`). A raw newline, `*/`, quote,
// backtick or `/` lets a crafted name break out of those contexts (RCE on
// build/run, dependency injection, path traversal). The emitters escape per-site
// as defense-in-depth, but this is the systemic floor: restrict names to a
// single-line safe charset so the breakout characters can never enter the IR.
/** What a harness, a role or a step may be named. One place, so a form asks for what a spec takes. */
export const SPEC_NAME_RE = /^[\w .:-]+$/;

const safeName = z
  .string()
  .min(1)
  .regex(
    SPEC_NAME_RE,
    "name may contain only letters, digits, spaces, and '_ . - :' (no newlines, quotes, slashes, or comment/template delimiters)",
  );

/**
 * 0.6.0 §4.1 — the `models:` profile-name grammar. Deliberately NARROWER
 * than `safeName`: a profile name becomes an arm id in `arms.jsonl`, a key
 * in generated source and the `$<name>` reference sigil every model slot
 * accepts, so the charset is lowercase-first `[a-z][a-z0-9_-]{0,63}` —
 * first-character-disjoint from the documented `$UPPER_SNAKE` env-ref
 * convention (`ENV_REF_RE` in the compiler), so a profile ref can never read
 * as a secret ref and vice versa.
 *
 * DUPLICATED from `PROFILE_NAME_RE` in `@crewhaus/model-plan` (the runtime
 * resolver's source of truth) because the spec package stays
 * dependency-light — it must not import runtime packages. Keep in sync; the
 * compiler PR that depends on both packages pins the two literals equal.
 */
export const SPEC_PROFILE_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;

const profileName = z
  .string()
  .regex(
    SPEC_PROFILE_NAME_RE,
    "profile name must be lowercase-first: letters, digits, '_' and '-' only, at most 64 characters (/^[a-z][a-z0-9_-]{0,63}$/)",
  );

/** The `$<profile>` reference form every model slot accepts (0.6.0 §4.1). */
function profileRefName(value: string): string | undefined {
  return value.startsWith("$") ? value.slice(1) : undefined;
}

/**
 * v0 spec schema — a discriminated union over `target`.
 *
 * - `cli`: a single streaming-chat agent (Section 1–5).
 * - `workflow`: a sequence of named steps run in order, threading the prior
 *   step's final assistant text into the next step's user message (Section 6).
 * - `channel`: a long-running daemon that listens for inbound channel events
 *   (Slack today, more channels later) and runs one agent turn per inbound
 *   message, threaded by the routing key. Section 12.
 *
 * Will grow into the full catalog spec (eval, deploy) — see
 * docs/MODULE-CATALOG.md PART A Layer F1.
 */

/**
 * Section 28 (#43) — OPTIONAL spec-schema version stamp. Every target schema is
 * `.strict()`, so before this field a migration that stamped `version: 1` on a
 * spec's YAML produced a document `parseSpec` REJECTED ("Unrecognized key(s)").
 * This additive optional field gives migrations somewhere to stamp:
 *
 *   - ABSENT  → the spec is current/unversioned (the pre-#43 world). Fully
 *     back-compat: every existing spec keeps parsing unchanged.
 *   - PRESENT → a non-negative integer the migration-engine reads as the spec's
 *     schema version (`spec.version ?? 0` in migration-engine/migration-runner).
 *
 * It is a spec-schema knob, NOT the IR `version` (which stays `0` — the IR's
 * own contract version). `lower()` does not thread this field into the IR; it
 * exists purely so the versioned-migration chain has a home. Added to EVERY
 * member of the discriminated union because the union is `.strict()` — a field
 * absent from a member would still be rejected on that target.
 */
const versionField = z.number().int().nonnegative().optional();

// Permissions block (Section 7). SECURITY: `mode: "bypass"` is intentionally
// absent from the enum — bypass can only enter the system via the CLI flag.
// Defense in depth: parse-time and runtime checks both reject it.
const permissionRuleSchema = z
  .object({
    type: z.enum(["alwaysAllow", "alwaysDeny", "alwaysAsk"]),
    pattern: z.string().min(1),
  })
  .strict();

const permissionsBlock = z
  .object({
    mode: z.enum(["default", "plan", "auto"]).optional(),
    rules: z.array(permissionRuleSchema).optional(),
    /**
     * Loop contract 0.4 (Batch C, G11) — what a tool permission that resolves
     * to `ask` does on a NON-interactive surface (single-turn / daemon /
     * gateway, anywhere without a synchronous human prompt). `"pause"`
     * (DEFAULT — the safe direction) parks the turn: the runtime persists a
     * `PendingApproval`, publishes an `approval_requested` trace event, and
     * ends the turn with the `approval_pending` failure class + resume token
     * so a later `grant`/`deny` decision re-runs the tool call pre-resolved.
     * `"deny"` is the pre-0.4 collapse behaviour — an ask on a non-interactive
     * surface becomes a denial in place. The REPL always keeps its
     * synchronous prompt regardless of this key.
     *
     * Deliberately OMITTED from `OPTIMIZABLE_PATHS`: this is a safety /
     * human-in-the-loop control, not a quality knob. Letting an optimizer
     * flip a pending-approval `pause` to `deny` (or vice-versa) would let the
     * search loop silently rewrite the approval posture of a deployment — the
     * same reason the intent-gate grader and other safety surfaces stay out
     * of the optimizer's reach.
     */
    ask_mode: z.enum(["pause", "deny"]).optional(),
    delegation: delegationBlock,
    authority: authorityBlock,
    decisions: decisionsBlock,
  })
  .strict()
  .optional();

// MCP servers block (Section 9). Discriminated on `transport` so unknown
// configs surface as a clear "Invalid literal value" error rather than a
// confusing union-of-rejections.
/**
 * #406 — `required: false` marks a server this harness can run WITHOUT.
 *
 * Default (absent or true) keeps the fail-fast contract: a peer that cannot
 * connect at boot exits the daemon, because an agent whose instructions
 * assume a tool behaves worse when it silently vanishes than when it refuses
 * to start. `required: false` is the opt-out for genuinely optional peers —
 * an A2A neighbour that may boot after us, a nice-to-have enrichment server:
 * a failed initial connect warns, the daemon serves, and the connection
 * retries in the background, registering the peer's tools when it lands.
 */
const mcpRequiredField = z.boolean().optional();

/**
 * 0.6.0 §5.5 — MCP tool trust flags, NARROWING-ONLY. `tool_flags` lets a spec
 * tighten what the runtime knows about a server's tools (`defaults` for every
 * tool on the server, `per_tool` keyed by the server's own tool name). Since
 * 0.7.1 it is lowered and enforced: `destructive: true` makes auto mode ask,
 * `requireJustification: true` puts the tool behind the intent gate. The
 * server's own `destructiveHint: true` / `readOnlyHint: false` annotations
 * tighten the same way; the loosening hints are ignored.
 *
 * SECURITY: the enumerated key set is `{destructive: true,
 * requireJustification: true}` and each value is the literal `true` — a spec
 * may never clear `requireJustification`, never set `scope: internal` on an
 * `mcp__*` tool and never touch `ioCapability`. Loosening any of those would
 * punch straight through the egress chokepoint, which keys on
 * `scope === "external"`, so the schema rejects the loosening direction at
 * parse time (defense in depth, mirroring `permissions.mode: bypass`).
 *
 * `readOnly` is NOT a tightening, and is refused: a read-only tool is one
 * plan mode and auto mode run WITHOUT asking, so marking a remote tool
 * read-only grants it. 0.6.0 accepted the key (and refused to compile any
 * `tool_flags` at all), so no spec that compiled relied on it.
 */
const MCP_TOOL_FLAG_FORBIDDEN_KEYS = ["scope", "ioCapability", "classifyOutput"] as const;

const mcpToolFlagsEntrySchema = z
  .object({
    readOnly: z
      .never({
        errorMap: () => ({
          message:
            "mcp_servers.<name>.tool_flags cannot set readOnly: read-only is a grant, not a restriction — plan and auto mode run a read-only tool without asking. Remove it; to tighten a tool, set destructive: true or requireJustification: true",
        }),
      })
      .optional(),
    destructive: z.literal(true).optional(),
    requireJustification: z.literal(true).optional(),
  })
  .strict(
    `mcp_servers.<name>.tool_flags may only TIGHTEN a tool's trust flags (destructive: true, requireJustification: true); ${MCP_TOOL_FLAG_FORBIDDEN_KEYS.join(", ")} and every other RegisteredTool property are tool-author facts a spec cannot override`,
  );

const mcpToolFlagsBlock = z
  .object({
    defaults: mcpToolFlagsEntrySchema.optional(),
    per_tool: z.record(z.string().min(1), mcpToolFlagsEntrySchema).optional(),
  })
  .strict()
  .optional();

const stdioMcpConfig = z
  .object({
    transport: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string()).optional(),
    required: mcpRequiredField,
    tool_flags: mcpToolFlagsBlock,
  })
  .strict();

const sseMcpConfig = z
  .object({
    transport: z.literal("sse"),
    url: z.string().url(),
    headers: z.record(z.string()).optional(),
    required: mcpRequiredField,
    tool_flags: mcpToolFlagsBlock,
  })
  .strict();

const mcpServerConfigSchema = z.discriminatedUnion("transport", [stdioMcpConfig, sseMcpConfig]);

/**
 * An `mcp_servers` key becomes part of every tool name the server contributes
 * (`mcp__<server>__<tool>`), and model providers accept only letters, digits,
 * `_` and `-` there, so any other character fails the spec. Mirrors
 * `MCP_SERVER_NAME_PATTERN` in `@crewhaus/tool-mcp`, which refuses the same
 * names at registration; apps/cli checks the two agree.
 */
const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;

/**
 * The names {@link mcpServerNameWarning} is quiet about: no `__`, and no `_`
 * at either end.
 */
const CLEAR_MCP_SERVER_NAME_RE = /^(?!_)(?:[A-Za-z0-9-]|_(?!_))+(?<!_)$/;

function mcpServerNameSuggestion(name: string): string {
  const cleaned = name
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/_{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return cleaned === "" ? "my-server" : cleaned;
}

/**
 * Why an `mcp_servers` key that works should still be renamed, or undefined
 * when there is nothing to say. `__` is the separator in
 * `mcp__<server>__<tool>`, and a key containing it, or starting or ending
 * with `_`, makes that split ambiguous: server `a` + tool `b__c` and
 * server `a__b` + tool `c` are the same tool name.
 */
function mcpServerNameWarning(name: string): string | undefined {
  if (!MCP_SERVER_NAME_RE.test(name) || CLEAR_MCP_SERVER_NAME_RE.test(name)) return undefined;
  const suggestion = mcpServerNameSuggestion(name);
  const why = name.includes("__")
    ? 'contains "__", which also separates the server from the tool in mcp__<server>__<tool>'
    : 'starts or ends with "_", which blurs where mcp__<server>__<tool> splits';
  return `mcp_servers key "${name}" ${why}, so two servers' tool names can collide. Rename it, e.g. "${suggestion}", and rename the permission rules, hooks and rate_limits that name ${name}__… or mcp__${name}__… to match.`;
}

/**
 * The `mcp_servers` keys in a parsed spec that work but should be renamed
 * (see {@link mcpServerNameWarning}), wherever the shape nests the block.
 * crewhaus 0.7.0 ran such keys, so `compile` and `lint` warn about them
 * rather than fail.
 */
export function mcpServerNameWarnings(
  spec: unknown,
): Array<{ readonly path: string; readonly message: string }> {
  const out: Array<{ path: string; message: string }> = [];
  const visit = (node: unknown, at: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, i) => visit(item, `${at}[${i}]`));
      return;
    }
    if (node === null || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const path = at === "" ? key : `${at}.${key}`;
      if (key !== "mcp_servers" || value === null || typeof value !== "object") {
        visit(value, path);
        continue;
      }
      for (const name of Object.keys(value)) {
        const message = mcpServerNameWarning(name);
        if (message !== undefined) out.push({ path: `${path}.${name}`, message });
      }
    }
  };
  visit(spec, "");
  return out;
}

const mcpServerNameKey = z.string().superRefine((name, ctx) => {
  if (MCP_SERVER_NAME_RE.test(name)) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: `mcp_servers key "${name}" can only use letters, digits, "-" and "_". Rename it, e.g. "${mcpServerNameSuggestion(name)}", and rename the permission rules, hooks and rate_limits that name it to match.`,
  });
});

const mcpServersBlock = z.record(mcpServerNameKey, mcpServerConfigSchema).optional();

// Section 13 — sub-agent definitions (`subAgentDefinitionSchema` /
// `subAgentsBlock`) are declared below the model-profile section: from
// 0.6.0 a sub-agent carries the same routing blocks as an agent (§7.7), so
// its schema depends on `modelPoolBlock` and `thinkingBlock`.

/**
 * Section 14 — per-tool runtime config map. Tool-specific schemas live
 * inside each tool package; the spec layer treats every value as opaque
 * `unknown` and forwards it verbatim to the IR. The codegen layer emits
 * an init call (e.g. `registerFetchConfig({ ... })`) for tools whose
 * BUILTIN_TOOL_MAP entry declares an `initSymbol`.
 *
 * SECURITY (sandbox-override hardening): the code-execution config is the
 * one exception to "opaque `unknown`". Its blob is compiled verbatim into
 * `registerCodeExecutionConfig(...)` in the generated bundle, and the
 * @crewhaus/sandbox boundary validates images/mounts against THIS same
 * blob's allowlist (`allowedImages`, `mountWhitelist`). If a spec could set
 * those — or `backend` (e.g. force `noop`, which is no isolation at all),
 * `images`, or `mounts` — an untrusted marketplace/template spec would be
 * supplying its own sandbox allowlist, making the controls self-defeating.
 * The sandbox boundary must come only from trusted operator config (the CLI
 * / `CREWHAUS_SANDBOX*` env vars), never from a spec file. So the
 * code-execution config is constrained to a strict allowlist of non-security
 * knobs; any sandbox-override key is rejected at parse time (defense in
 * depth, mirroring `permissions.mode: bypass`).
 *
 * The code-execution config can arrive under any key the builtin table's boot
 * rule sends to `registerCodeExecutionConfig` — the `codeExecution` /
 * `code_execution` aliases, the per-tool keys `python` / `javascript` /
 * `shell`, and their registered names (`Python`), compared without case. The
 * set is read from `@crewhaus/tool-categories` rather than written here, so a
 * spelling the boot rule accepts cannot slip past this guard: all of them
 * must be constrained, or the guard is bypassed by nesting the blob under
 * `Python`.
 */
const SANDBOX_OVERRIDE_KEYS = [
  "sandbox",
  "backend",
  "allowedImages",
  "allowed_images",
  "mountWhitelist",
  "mount_whitelist",
  "images",
  "mounts",
] as const;

const CODE_EXECUTION_CONFIG_KEYS = toolConfigKeysReaching("registerCodeExecutionConfig");

const codeExecutionConfigSchema = z
  .object({
    // Non-security knobs only. The sandbox boundary (backend, image
    // allowlist, mount whitelist, per-language images, mounts) is owned by
    // trusted operator config and is intentionally NOT settable from a spec.
    defaultTimeoutMs: z.number().int().positive().optional(),
    default_timeout_ms: z.number().int().positive().optional(),
    // The longest timeout any call may run with — the model's `timeout`
    // included (security-6#15). It can only narrow what a spec could already
    // allow, so a spec may set it; 600 000 is the model's own limit.
    maxTimeoutMs: z.number().int().positive().max(600_000).optional(),
    max_timeout_ms: z.number().int().positive().max(600_000).optional(),
    warmPoolSize: z.number().int().nonnegative().optional(),
    warm_pool_size: z.number().int().nonnegative().optional(),
  })
  .strict(
    `code-execution config may only set non-security knobs (defaultTimeoutMs, maxTimeoutMs, warmPoolSize); sandbox-boundary keys (${SANDBOX_OVERRIDE_KEYS.join(", ")}) are owned by trusted operator config and rejected from specs`,
  );

const toolConfigBlock = z
  .record(z.string().min(1), z.unknown())
  .superRefine((cfg, ctx) => {
    for (const [key, value] of Object.entries(cfg)) {
      if (value === undefined || !CODE_EXECUTION_CONFIG_KEYS.has(key.toLowerCase())) continue;
      const parsed = codeExecutionConfigSchema.safeParse(value);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key, ...issue.path],
            message: issue.message,
          });
        }
      }
    }
  })
  .optional();

/**
 * Item 22 — spec-declared provider failover chain, on the agent blocks of
 * the shapes whose emitted runtime calls `runChatLoop` with a single
 * primary model (cli, channel, managed today).
 *
 * `model_fallbacks` is an ordered list of model strings tried when the
 * primary's circuit breaker is open — each entry follows the SAME
 * model-string grammar as `agent.model` (`claude-*`, `openai/*`,
 * `bedrock/*`, `groq/*`, …; validated like `agent.model` at parse time,
 * with the full grammar enforced by the model-router when resolved).
 * Cross-provider fallbacks resolve their own credentials lazily via the
 * normal model-router path — a fallback with a missing key warns at boot
 * and is skipped when tried, never hard-failing the run.
 *
 * The declared ORDER is honoured verbatim — it is a TRUST ordering ("what do
 * I run when my primary is down"), and the runtime never reorders it (a
 * 2026-07 design review deliberately retired the cost-ranking idea; see the
 * `rankFallbacks` docstring in model-router's failover.ts). Want cheaper
 * models preferred? Order the list yourself — or use `agent.model_pool`,
 * which is the cost/quality routing surface.
 *
 * `circuit_breaker` tunes the per-candidate breakers. Field names mirror
 * `CircuitBreakerOptions` in `@crewhaus/circuit-breaker` exactly
 * (failureThreshold / windowMs / cooldownMs); package defaults (5 failures
 * / 60s window / 30s cooldown) apply per field when omitted. Declaring
 * `circuit_breaker` WITHOUT `model_fallbacks` is valid: the primary
 * adapter alone gets breaker-wrapped (fail-fast on a degraded provider
 * instead of hammering it).
 */
const modelFallbacksBlock = z.array(z.string().min(1)).min(1).optional();

const circuitBreakerBlock = z
  .object({
    /** Consecutive failures inside windowMs that trip the breaker. */
    failureThreshold: z.number().int().positive().optional(),
    /** Window for counting consecutive failures (ms). */
    windowMs: z.number().int().positive().optional(),
    /** How long the breaker stays open before allowing a probe (ms). */
    cooldownMs: z.number().int().positive().optional(),
  })
  .strict()
  .optional();

/**
 * Item 26 — opt-in two-tier turn-difficulty router. When present, the runtime
 * picks a model tier PER TURN from deterministic signals (estimated context
 * tokens, whether tools are in play, turn index, prior-turn tool_use density):
 * the cheap `fast` model for easy turns, the `default` model for hard ones. A
 * fast-tier turn that FAILS re-runs on `default` (misroute recovery). Both are
 * full model-router grammar strings. `routing` tunes the escalation thresholds
 * (all optional — sensible defaults apply). Omitted entirely → single-model
 * behaviour, byte-identical bundles.
 */
const modelTiersBlock = z
  .object({
    fast: z.string().min(1),
    default: z.string().min(1),
    routing: z
      .object({
        contextTokenThreshold: z.number().int().positive().optional(),
        toolsToDefault: z.boolean().optional(),
        firstTurnToDefault: z.boolean().optional(),
        priorToolDensityThreshold: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .optional();

/**
 * Adaptive model routing — an opt-in `model_pool` of user-declared candidate
 * models the runtime selects among PER TURN, with a selection `policy` that can
 * improve the more the harness runs. The N-candidate generalisation of
 * `model_tiers` (which is the two-candidate special case), so the two are
 * mutually exclusive on an agent block (enforced by a refine on each shape).
 *
 * The user always declares the SET; the runtime only ever picks WITHIN it —
 * `agent.model` (and the optimizer's model-path exclusion) is untouched, so
 * learning tunes selection policy, never the candidate roster.
 *
 *   - `candidates` — ≥2 model-router grammar strings, each with free-form
 *     `tags` (e.g. `cheap`, `strong`) the heuristic routes on. Declare
 *     cheapest→strongest; tags override that order.
 *   - `policy` — `static` (first candidate), `heuristic` (deterministic
 *     difficulty routing, the default), or `learned` (reward-scoreboard arm
 *     selection that improves with usage).
 *   - `objective` — weights for the learned reward (quality / cost / latency);
 *     defaults to quality-dominant (0.7 / 0.2 / 0.1).
 *   - `routing` — difficulty thresholds (shared with `model_tiers`) plus the
 *     `strongTag`/`cheapTag` the heuristic prefers.
 *   - `learning` — read only for `policy: learned`: the per-arm exploration
 *     floor and the cost/latency reward references.
 *
 * Omitted entirely → single-model behaviour, byte-identical bundles.
 *
 * 0.6.0 §7.1 — the pool is ALSO the hybrid container: `rules`, `directives`,
 * `classifier`, `strategy`, `reward` and `scope` are declared as SIBLINGS of
 * `routing`/`learning` (the optimizer whitelists those two wholesale, and
 * none of the new blocks is optimizer-tunable), and every candidate may
 * carry the per-model profile fields inline (`modelPoolCandidateSchema`).
 * The block itself is declared below the model-profile section it depends
 * on; see `modelPoolBlock` there.
 */

/**
 * Mutual-exclusion refine shared by every agent block that carries model
 * routing: `model_pool` is the superset of both the two-tier router and the
 * ordered failover chain, so declaring it alongside either is an error rather
 * than an ambiguous double-route. (Per-candidate failover chains compose in a
 * later release; this release keeps precedence unambiguous.)
 *
 * 0.6.0 §4.1 — the same refine rejects `temperature` beside `thinking` on
 * one block: the Anthropic API returns 400 for an explicit temperature
 * alongside extended thinking (`adapter-anthropic`'s translate documents the
 * silent drop), so the pair is a parse error rather than a surprise.
 */
function refineModelSelection(
  agent: {
    model_pool?: unknown;
    model_tiers?: unknown;
    model_fallbacks?: unknown;
    temperature?: unknown;
    thinking?: unknown;
  },
  ctx: z.RefinementCtx,
): void {
  refineTemperatureThinking(agent, ctx);
  if (agent.model_pool === undefined) return;
  if (agent.model_tiers !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "agent.model_pool and agent.model_tiers are mutually exclusive — model_pool is the N-candidate generalisation of the two-tier router",
      path: ["model_tiers"],
    });
  }
  if (agent.model_fallbacks !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "agent.model_pool and agent.model_fallbacks are mutually exclusive in this release — per-candidate failover chains are a future addition",
      path: ["model_fallbacks"],
    });
  }
}

/**
 * 0.6.0 §4.1 — `temperature` and `thinking` on ONE block (agent / step /
 * node / role / sub-agent / profile / pool candidate) is a parse error: the
 * Anthropic API rejects an explicit temperature alongside extended thinking
 * with a 400, and the adapter would otherwise drop the pin silently.
 */
function refineTemperatureThinking(
  block: { temperature?: unknown; thinking?: unknown },
  ctx: z.RefinementCtx,
): void {
  if (block.temperature !== undefined && block.thinking !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "temperature and thinking are mutually exclusive on one block — the Anthropic API rejects an explicit temperature alongside extended thinking (400); declare one or the other",
      path: ["temperature"],
    });
  }
}

/**
 * Section 17 — optional override for the model used by
 * `compaction-autocompact` when summarising long conversations. Defaults
 * to the agent's primary model when omitted, but you can target a
 * cheaper/faster model (or a different provider) for compaction.
 */
const compactionBlock = z
  .object({
    model: z.string().min(1).optional(),
    /** Loop contract 0.4 (Batch A) — context-window fill fraction that
     *  triggers autocompaction (e.g. 0.85 = compact at 85% full). Bounded
     *  to 0.5–0.99: below half the window a compaction pass costs more
     *  than it saves, and 1.0 would only ever fire after an overflow.
     *  OPTIMIZABLE (`["compaction","threshold"]` in spec-patch). When
     *  omitted the runtime default applies. */
    threshold: z.number().gte(0.5).lte(0.99).optional(),
    /** Loop contract 0.4 (Batch A) — messages preserved verbatim at the
     *  HEAD of the transcript by `compaction-snip` before summarising the
     *  middle. When omitted the snip package's default applies. */
    snip_keep_head: z.number().int().positive().optional(),
    /** Loop contract 0.4 (Batch A) — messages preserved verbatim at the
     *  TAIL of the transcript by `compaction-snip`. When omitted the snip
     *  package's default applies. */
    snip_keep_tail: z.number().int().positive().optional(),
    /** Pillar 2 — opt in to the pre-compaction curator pass, which drops
     *  exact repeats of a message. Defaults to `false` when omitted.
     *  Takes effect on cli, channel and managed harnesses and in `crewhaus
     *  run` / `serve`; other shapes warn that they do not use it. See
     *  docs/MODULE-CATALOG.md R6 + recipe 52. */
    curate: z.boolean().optional(),
    /** Embedding-similarity threshold above which two items are
     *  considered duplicates by the curator. Defaults to 0.92 in the
     *  curator itself. Must be in (0, 1]. Read only with `curate: true`
     *  and an injected embedder: a compiled harness passes none and drops
     *  exact repeats, and the compiler notes the setting. */
    dedupeThreshold: z.number().gt(0).lte(1).optional(),
    /** Max items the curator keeps after the relevance reorder. When
     *  omitted, the curator only reorders (no top-K trim). Read only with
     *  `curate: true`. */
    relevanceTopK: z.number().int().positive().optional(),
  })
  .strict()
  .optional();

/**
 * Pillar 3 (FR-004) — per-target security fabric block. Today it carries
 * the intent-gate's judge selection; the optimizable path
 * `["security", "justification"]` is already registered in
 * `spec-patch`'s `OPTIMIZABLE_PATHS`, so this block MUST be named
 * `security` with a `justification` sub-field to honour it.
 *
 * `justification.judge` selects which `JustificationJudge` the cli shape
 * wires — `crewhaus run` and, since 0.7.1, the compiled bundle, through the
 * same construction: `"rule-based"` (the deterministic default for
 * tests/offline runs) or `"claude"` (the model-backed
 * `@crewhaus/justification-judge-claude`, the documented production
 * recommendation). `model` is the judge model id for the claude judge; the
 * consumer defaults it to a haiku-class model when omitted.
 *
 * NOTE: `egressPolicy` is reserved — `OPTIMIZABLE_PATHS` also lists
 * `["security", "egressPolicy"]`, owned by the egress-fabric FRs
 * (FR-002/006). Do NOT add `egressPolicy` here; that would clobber their
 * sub-field. FR-004 added `justification`; FR-006 added `egressMatcher`
 * (the substring/semantic selector) alongside it — both are independent
 * optional sub-fields of this same block.
 */
const securityBlock = z
  .object({
    justification: z
      .object({
        judge: z.enum(["rule-based", "claude"]).default("rule-based"),
        model: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    /**
     * Pillar 3 sink-side fabric (FR-006) — select the egress-matching
     * strategy. `"substring"` (the default when omitted) is the
     * behavior-preserving `SubstringEgressMatcher` with `MIN_MATCH_LENGTH`.
     * `"semantic"` selects the optional embedding-backed
     * `@crewhaus/egress-matcher-semantic`, which scores outbound payloads
     * against tagged data-lineage by cosine similarity. Switching the
     * matcher changes *how* lineage matches are detected; the per-origin/
     * per-sink policy and the three audit outcomes are unaffected.
     *
     * This field is lowered to `IrSecurity.egressMatcher` (FR-006) and
     * honoured by the `crewhaus run` path, which resolves the selector and
     * threads the matcher into `runChatLoop({ egressMatcher })` — exactly
     * how `security.justification.judge` selects the intent-gate judge on
     * the same path. `"semantic"` constructs the optional
     * `@crewhaus/egress-matcher-semantic` (with an injected embedder; see
     * `--egress-embedder`). The runtime SEAM
     * (`RunChatLoopOptions.egressMatcher`) underlies both.
     *
     * The *generated cli bundle* also honours this field: `@crewhaus/target-cli`
     * emits the matcher construction (the semantic one with an injected
     * `@crewhaus/embedder` embedder) into the bundle's
     * `runChatLoop({ egressMatcher })`, so a compiled standalone artifact uses
     * `semantic` WITHOUT the `crewhaus run` path. The substring default emits
     * nothing, keeping the bundle free of any embedding dependency.
     */
    egressMatcher: z.enum(["substring", "semantic"]).optional(),
  })
  .strict()
  .optional();

/**
 * Section 55 (Track A) — named failure taxonomy. Cross-cutting block
 * available on every target shape. Each entry names a failure class and
 * tells the recovery engine which `RecoveryAction` to take when the
 * pattern matches an error's `message`. Optional `hint` is surfaced to
 * the model as a one-shot system message on `continue`/`retry` recovery.
 *
 * Source: Natural-Language Agent Harnesses (arxiv 2603.25723, Tsinghua,
 * March 2026) names failure_taxonomy as one of the six components a
 * portable harness must expose. Cited paper: NLAH (arxiv 2603.25723).
 */
const failureTaxonomyEntrySchema = z
  .object({
    class: z.string().min(1),
    pattern: z.string().min(1),
    // Item 23 — `switch-model` routes the same turn onto the next provider
    // failover candidate (pairs with `agent.model_fallbacks`; a no-op
    // re-issue when no chain is declared). See recovery-engine +
    // AUTOMATION-OPPORTUNITIES.md item 23.
    recovery: z.enum(["retry", "compact", "continue", "tombstone", "switch-model", "fail"]),
    hint: z.string().min(1).optional(),
  })
  .strict();

const failureTaxonomyBlock = z.array(failureTaxonomyEntrySchema).optional();

/**
 * Item 27 — run-level spend cap with a degradation ladder. Generalizes the
 * optimizer's `--budget-usd` to normal runs. `usd` is the dollar ceiling;
 * when the run's accrued spend reaches it, `on_exceed` decides:
 *   - `{ action: "stop" }`      — end the run. 0.6.0 (§7.12): the cap is
 *     checked before EVERY model call, tool iterations included, so a
 *     runaway tool loop stops at the cap with a classified
 *     `crewhaus_budget` failure (the REPL's pre-turn check still ends an
 *     idle run cleanly before the next turn opens).
 *   - `{ action: "degrade", model }` — re-resolve the primary model to the
 *     cheaper `model` (one rung) and continue: the rung serves every
 *     remaining model call of the turn in which the degrade fired (a
 *     mid-turn degrade finishes its tool loop; a single-turn host gets one
 *     complete degraded reply), and the run ends cleanly at the next turn
 *     boundary. Under a `model_pool` the rung does not
 *     swap the adapter: it becomes the FORCED pool candidate (`model_route`
 *     policy `forced`, reason `budget_degrade`). A `model` outside the pool
 *     roster is a compile WARNING (`budget-degrade-outside-pool`) plus an
 *     extra always-eligible rung — never a parse error.
 * `scope` (0.6.0, default `run`) decides what the cap bounds: `run` meters
 * this process's spend only; `session` also seeds the meter on `--resume`
 * (and the channel/managed resume-per-message pattern) from the
 * `cost_accrual` lines the session log already persists, so the cap bounds
 * the whole conversation rather than one inbound message. Carried on the
 * same interactive shapes as the failover chain (cli, channel, managed)
 * plus the single-turn shapes. `on_exceed.model` follows the agent.model
 * grammar. Defaults to `{ action: "stop" }` when `on_exceed` is omitted.
 *
 * `judge_share` (0.6.0 §6.2, default 0.3) is the fraction of `usd` the
 * AUXILIARY model calls may spend between them — the in-loop `evaluation:`
 * judge, `kind: judge` gates, compaction summaries, and (0.6.x) guide,
 * classifier, consult, committee and shadow calls. Those calls ride the run
 * bus with a `role` from 0.6.0, so they count toward `usd` like any other
 * call; the share is the sub-cap inside it. Reaching the share records
 * `reason: judge_share_exhausted` on the `eval_graded` event (the judge
 * keeps judging under the total cap — a cascade consumes the signal to
 * serve its strong rung directly). Deliberately EXCLUDED from the optimizer
 * whitelist: a spend split is a human-owned policy, not a quality dial.
 */
const budgetBlock = z
  .object({
    usd: z.number().positive(),
    on_exceed: z
      .discriminatedUnion("action", [
        z.object({ action: z.literal("stop") }).strict(),
        z.object({ action: z.literal("degrade"), model: z.string().min(1) }).strict(),
      ])
      .default({ action: "stop" }),
    // 0.6.0 — optional, NO zod default: an absent key stays absent on the
    // parsed spec and the IR, so pre-0.6.0 specs lower byte-identically.
    scope: z.enum(["run", "session"]).optional(),
    // 0.6.0 §6.2 — same discipline: optional, no zod default (the runtime
    // owns the 0.3 default), so an absent key never reaches the bundle.
    judge_share: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        "fraction of usd the auxiliary model calls (judge, compaction, guide, …) may spend; default 0.3",
      ),
    period: budgetPeriodBlock,
  })
  .strict()
  .optional();

/**
 * Loop contract 0.4 (Batch B, G02) — the top-level `evaluation:` block:
 * in-loop output evaluation on the interactive shapes (cli, channel,
 * managed). After each completed assistant turn the runtime scores the
 * final text with `grader`; a score below `threshold` triggers the
 * `on_fail` behaviour:
 *
 *   - `retry` (default) — re-prompt the model with the judge's rationale,
 *     screened like a consult reply, as a user message, at most
 *     `max_retries` times.
 *   - `halt`  — abort the turn with a classified `evaluation` failure.
 *   - `note`  — emit an `eval_graded` trace event only.
 *
 * Graders:
 *   - `{ type: llm_judge, criteria, model? }` — a model scores the reply
 *     in [0,1] against `criteria`; `model` defaults to the shape's primary
 *     model (the `cheapest` sentinel resolves like `compaction.model`).
 *     Judge calls are METERED into the run budget: from 0.6.0 they ride the
 *     run bus with `role: "judge"` and count toward `budget.usd` under
 *     `budget.judge_share`.
 *   - `{ type: contains, value }` / `{ type: regex, value }` —
 *     deterministic pass/fail text checks (no threshold; no model spend).
 *
 * `threshold` (0..1, default 0.7) applies to `llm_judge` only — declaring
 * it with a deterministic grader is a parse error. `.strict()` throughout
 * so a typo'd sub-key fails the build.
 */
/**
 * 0.6.0 §6.2 — the judge-panel knobs shared by the in-loop `evaluation.grader`
 * (`llm_judge`) and the `kind: judge` gate. They map one-to-one onto
 * `createJudgeGrader(rubric, {judges, repeats, temperature, target})` in
 * `@crewhaus/eval-judge`:
 *   - `judges`  — a PANEL of judge models (each a grammar string or a
 *     `$profile`); mutually exclusive with the single `model`.
 *   - `repeats` — k repeat verdicts per judge, folded by median. It must be
 *     ODD: an even count has no median without a tie-break, and
 *     `createJudgeGrader` refuses one outright. The bound lives HERE rather
 *     than in the emitters so the refusal lands at parse time — before 0.6.0
 *     PR 13b these knobs were inert and an even count merely did nothing;
 *     now every judge site honours them, so an unrefused `repeats: 2` would
 *     throw mid-run (and `optimize` could patch one in, since
 *     `evaluation.grader.repeats` / `steps[].judge.repeats` are optimizable
 *     and applySpecPatch re-parses through this schema).
 *   - `temperature` — the judge's pinned sampling temperature (0 is the
 *     judge-bias literature's recommendation).
 *   - `target` — `output` (default) grades the final text; `transcript`
 *     grades the run trajectory digest.
 * Categorical rubrics still reject panels and repeats (documented in
 * eval-grader, not changed here).
 */
const judgePanelFields = {
  judges: z
    .array(z.string().min(1))
    .min(1)
    .optional()
    .describe(
      "judge PANEL: model ids (or $profile refs) whose verdicts are folded; mutually exclusive with model",
    ),
  repeats: z
    .number()
    .int()
    .min(1)
    .max(9)
    .refine((n) => n % 2 === 1, {
      message:
        "repeats must be odd — verdicts are folded by median, and an even count cannot break a tie",
    })
    .optional()
    .describe("repeat verdicts per judge, folded by median; must be odd (default 1)"),
  temperature: z
    .number()
    .min(0)
    .max(2)
    .optional()
    .describe("pinned judge sampling temperature (0 recommended for stable verdicts)"),
  target: z
    .enum(["output", "transcript"])
    .optional()
    .describe("what the judge grades: the final text (output, default) or the run trajectory"),
} as const;

/** `judges` (a panel) and `model` (one judge) name the same slot twice. */
function refineJudgePanel(
  block: { judges?: readonly string[]; model?: string },
  ctx: z.RefinementCtx,
  label: string,
): void {
  if (block.judges !== undefined && block.model !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["judges"],
      message: `${label}.judges (a judge panel) and ${label}.model (one judge) are mutually exclusive — declare the panel OR the single judge`,
    });
  }
}

const evaluationGraderSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("llm_judge"),
      model: z
        .string()
        .min(1)
        .optional()
        .describe(
          "judge model id or $profile ref; defaults to the shape's primary model (the cheapest sentinel resolves at compile time)",
        ),
      criteria: z
        .string()
        .min(1)
        .describe(
          "what a passing reply must satisfy — the judge scores the final text against this",
        ),
      // 0.6.0 §6.2 — judge panels, repeats, pinned temperature, target.
      ...judgePanelFields,
    })
    .strict()
    .describe("model-scored grader: an LLM judges the final text in [0,1] against criteria"),
  z
    .object({
      type: z.literal("contains"),
      value: z.string().min(1).describe("substring the final text must contain (case-sensitive)"),
    })
    .strict()
    .describe("deterministic grader: pass iff the final text contains value"),
  z
    .object({
      type: z.literal("regex"),
      value: z.string().min(1).describe("JavaScript regular expression the final text must match"),
    })
    .strict()
    .describe("deterministic grader: pass iff the final text matches the regex"),
]);

const evaluationBlock = z
  .object({
    grader: evaluationGraderSchema,
    threshold: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe("passing score in 0..1 (default 0.7); llm_judge grader only"),
    on_fail: z
      .enum(["retry", "halt", "note", "escalate"])
      .optional()
      .describe(
        "below-threshold behaviour: retry re-prompts with the judge rationale (default), halt aborts the turn classified, note emits a trace event only, escalate (0.6.0) re-runs the turn on the pool's strategy.cascade.escalate_to candidate (else the strongest candidate)",
      ),
    max_retries: z
      .number()
      .int()
      .min(1)
      .max(5)
      .optional()
      .describe("hard cap on evaluation-triggered retries per turn (default 1)"),
    /**
     * 0.6.0 §4.3 — silences the judge-independence lint (`crewhaus lint` /
     * `doctor --philosophy-alignment` warn when a pooled or strategy spec's
     * judge is the serving arm itself). Never optimizer-tunable: it is a
     * measurement-integrity waiver, not a quality knob.
     */
    allow_self_judge: z
      .boolean()
      .optional()
      .describe(
        "0.6.0: accept a judge that is also a serving arm (silences the judge-independence lint)",
      ),
    protected: z
      .boolean()
      .optional()
      .describe(
        "the owner's: the optimizer and automatic apply only raise threshold, and loosening this bar needs the owner",
      ),
  })
  .strict()
  .superRefine((e, ctx) => {
    if (e.grader.type === "llm_judge") {
      refineJudgePanel(e.grader, ctx, "evaluation.grader");
    }
    if (e.threshold !== undefined && e.grader.type !== "llm_judge") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["threshold"],
        message: `evaluation.threshold applies to the llm_judge grader only — the "${e.grader.type}" grader is deterministic pass/fail`,
      });
    }
    if (e.grader.type === "regex") {
      try {
        new RegExp(e.grader.value);
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["grader", "value"],
          message: `evaluation.grader.value is not a valid regular expression: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  })
  .describe(
    "in-loop output evaluation: score each completed assistant turn and retry/halt/note below threshold",
  )
  .optional();

/**
 * Loop contract 0.4 (Batch B, G02) — the `judge:` gate declared by
 * `kind: "judge"` workflow steps and graph nodes. A judge step/node runs no
 * agent turn of its own: it scores the PREVIOUS step's (workflow) /
 * upstream node's (graph) final output in [0,1] against `criteria` and,
 * below `threshold` (default 0.7), applies `on_fail`:
 *
 *   - `retry_previous` (default) — re-run the gated step/node with the
 *     judge's feedback, screened like a consult reply, as a user message
 *     after its input, at most `max_retries` times.
 *   - `halt`     — abort the run with a classified `evaluation` failure.
 *   - `continue` — record the `judge_verdict` trace event and proceed.
 *
 * `model` defaults to the shape's top-level `model` (the `cheapest`
 * sentinel resolves like `compaction.model`). Judge calls are METERED into
 * the run budget: from 0.6.0 they publish on the run bus with
 * `role: "judge"` (the workflow shape's meter spans the whole run).
 */
const judgeGateBlock = z
  .object({
    criteria: z
      .string()
      .min(1)
      .describe("what a passing upstream output must satisfy — the judge scores against this"),
    model: z
      .string()
      .min(1)
      .optional()
      .describe("judge model id or $profile ref; defaults to the shape's top-level model"),
    threshold: z.number().min(0).max(1).optional().describe("passing score in 0..1 (default 0.7)"),
    on_fail: z
      .enum(["retry_previous", "halt", "continue"])
      .optional()
      .describe(
        "below-threshold behaviour: retry_previous re-runs the gated step/node (default), halt aborts classified, continue records the verdict and proceeds",
      ),
    max_retries: z
      .number()
      .int()
      .min(1)
      .max(5)
      .optional()
      .describe("hard cap on judge-triggered re-runs of the gated step/node (default 1)"),
    // 0.6.0 §6.2 — judge panels, repeats, pinned temperature, target.
    ...judgePanelFields,
    /**
     * 0.6.0 §7.3 — the candidate a `retry_previous` re-run is FORCED onto:
     * a tag or `$profile` from the gated step's/node's `model_pool` (the
     * cascade's strong rung). Absent ⇒ the re-run keeps the gated block's
     * own routing policy (today's behaviour).
     */
    escalate_to: z
      .string()
      .min(1)
      .optional()
      .describe(
        "0.6.0: pool tag or $profile the retry_previous re-run is forced onto (the gated step's/node's model_pool must declare it)",
      ),
    protected: z
      .boolean()
      .optional()
      .describe(
        "the owner's: the optimizer and automatic apply only raise threshold, and loosening this gate needs the owner",
      ),
  })
  .strict()
  .superRefine((j, ctx) => refineJudgePanel(j, ctx, "judge"))
  .describe("judge gate config for kind: judge workflow steps and graph nodes");

/**
 * Loop contract 0.4 (Batch A) — extended-thinking selector, carried on the
 * agent blocks of the interactive shapes (cli, channel, managed) and at
 * step/node/role granularity on workflow steps, graph nodes, and crew roles.
 * Exactly ONE of the two forms must be declared (enforced by superRefine):
 *
 *   - `{ budget_tokens: n }` — an explicit thinking-token budget (>= 1024,
 *     the provider floor), passed through to the provider verbatim.
 *   - `{ effort: low|medium|high }` — a portable effort preset the adapter
 *     layer converts to a provider-appropriate budget
 *     (`EFFORT_THINKING_BUDGET_TOKENS` in `@crewhaus/adapter-anthropic`).
 *
 * `.strict()` so a typo'd sub-key fails the build.
 */
const thinkingBlock = z
  .object({
    budget_tokens: z.number().int().min(1024).optional(),
    effort: z.enum(["low", "medium", "high"]).optional(),
  })
  .strict()
  .superRefine((t, ctx) => {
    const forms = (t.budget_tokens !== undefined ? 1 : 0) + (t.effort !== undefined ? 1 : 0);
    if (forms !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "thinking requires exactly one of budget_tokens (explicit token budget >= 1024) or effort (low|medium|high preset)",
      });
    }
  })
  .optional();

/**
 * 0.6.0 §4.1 — the sampling-temperature knob, carried on the agent / step /
 * node / role / sub-agent blocks and on every model profile and pool
 * candidate. Mutually exclusive with `thinking` on the same block
 * (`refineTemperatureThinking`). The range is the widest any in-tree
 * provider accepts (OpenAI 0–2; Anthropic 0–1, and the Claude 5 family
 * rejects the parameter outright — the adapter reports the drop through
 * `effectiveParams`). OPTIMIZABLE at `agent.temperature` (0.6.0 §10.3, PR 19).
 */
const temperatureField = z
  .number()
  .min(0)
  .max(2)
  .optional()
  .describe("sampling temperature (0–2); mutually exclusive with thinking on the same block");

/**
 * Loop contract 0.4 (Batch A) — runaway-loop detection tuning inside the
 * `limits:` block. `window` is the trailing tool-call window inspected;
 * `threshold` (>1 — a single repeat is normal) is how many identical calls
 * inside the window count as a loop; `escalation` picks the response:
 * `warn` (trace event only), `justify` (demand a justification string via
 * the intent gate), `abort` (end the run). Runtime owns per-knob defaults.
 */
const loopDetectionBlock = z
  .object({
    window: z.number().int().positive().optional(),
    threshold: z.number().int().min(2).optional(),
    escalation: z.enum(["warn", "justify", "abort"]).optional(),
  })
  .strict();

/**
 * Loop contract 0.4 (Batch A) — the top-level `limits:` block: hard runtime
 * ceilings for one agent loop. Carried on the loop-running shapes (cli,
 * channel, managed, workflow, graph, crew, research, batch, browser); the
 * strict union rejects it loudly elsewhere. Every field optional — declare
 * only the ceilings you want; the runtime owns per-knob defaults.
 *
 *   - `max_tool_iterations` — cap on tool-use round-trips per turn
 *     (OPTIMIZABLE, `["limits","max_tool_iterations"]` in spec-patch).
 *   - `max_concurrent_tools` — parallel tool-execution ceiling per block.
 *   - `context_limit` — hard context-token ceiling (overrides the model's).
 *   - `deadline_ms` — wall-clock ceiling for the whole run.
 *   - `turn_timeout_ms` — wall-clock ceiling for one turn.
 *   - `model_call_timeout_ms` — wall-clock ceiling for one model call.
 *   - `loop_detection` — see {@link loopDetectionBlock}.
 *
 * The crew shape additionally accepts a `crew:` sub-block (see
 * {@link crewLimitsBlock}) for orchestration-level ceilings.
 */
const limitsObject = z
  .object({
    max_tool_iterations: z.number().int().positive().optional(),
    max_concurrent_tools: z.number().int().positive().optional(),
    context_limit: z.number().int().positive().optional(),
    deadline_ms: z.number().int().positive().optional(),
    turn_timeout_ms: z.number().int().positive().optional(),
    model_call_timeout_ms: z.number().int().positive().optional(),
    loop_detection: loopDetectionBlock.optional(),
  })
  .strict();

const limitsBlock = limitsObject.optional();

/**
 * Loop contract 0.4 (Batch A) — crew-only orchestration ceilings nested
 * under `limits.crew`. `max_activations` caps total role activations per
 * run; `refusal_depth` (>= 0 — 0 means "never refuse") caps how many times
 * a role may bounce a handoff back; `max_a2a_depth` caps agent-to-agent
 * delegation depth. Accepted ONLY on the crew shape — the base
 * {@link limitsObject} everywhere else rejects the `crew` key.
 */
const crewLimitsBlock = limitsObject
  .extend({
    crew: z
      .object({
        max_activations: z.number().int().positive().optional(),
        refusal_depth: z.number().int().nonnegative().optional(),
        max_a2a_depth: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .optional();

/**
 * Loop contract 0.4 (Batch A) — the hook-event names accepted in a spec's
 * `hooks:` block. DUPLICATED from `HOOK_EVENTS` in `@crewhaus/hooks-engine`
 * (the runtime source of truth) because the spec package stays
 * dependency-light — it must not import runtime packages. A cross-check
 * test in `packages/hooks-engine` imports this const and asserts equality
 * with `HOOK_EVENTS`, so the two lists cannot drift silently. Keep in sync.
 */
export const SPEC_HOOK_EVENTS = [
  "session-start",
  "stop",
  "pre-tool",
  "post-tool",
  "pre-model",
  "post-model",
  "pre-compact",
  "post-compact",
  "pre-slash",
  "alert",
] as const;

/**
 * Loop contract 0.4 (Batch A) — spec-declared lifecycle hooks, the in-spec
 * equivalent of `.crewhaus/settings.json` `hooks` entries (same shape as
 * hooks-engine's `HookDef`, snake_case per spec convention: `timeout_ms` ↔
 * `timeoutMs`). Carried on the same shapes as `limits:`. Each entry spawns
 * `command` at the named lifecycle `event` (optionally filtered by the
 * `matcher` glob against the payload's `name`).
 */
const hookSchema = z
  .object({
    event: z.enum(SPEC_HOOK_EVENTS),
    matcher: z.string().min(1).optional(),
    command: z.string().min(1),
    timeout_ms: z.number().int().positive().optional(),
  })
  .strict();

const hooksBlock = z.array(hookSchema).optional();

/**
 * Loop contract 0.4 (Batch A) — per-tool rate limits on the agent blocks of
 * the interactive shapes (cli, channel, managed). Keys are tool names (or
 * `"*"` for the catch-all bucket); `rpm` is the sustained requests-per-
 * minute ceiling, `burst` the optional short-burst allowance on top.
 */
const rateLimitsBlock = z
  .record(
    z.string().min(1),
    z
      .object({
        rpm: z.number().int().positive(),
        burst: z.number().int().positive().optional(),
      })
      .strict(),
  )
  .optional();

// ---------------------------------------------------------------------------
// 0.6.0 — per-model settings and hybrid setups (design plan §4, §5, §7).
//
// A `models:` registry declares everything that can differ per model ONCE;
// any model slot then references a profile as `$<name>`. A `model_pool`
// candidate may carry the same fields inline. The spec layer carries the
// declarations VERBATIM (no zod defaults on any new key, so a spec that omits
// them parses — and lowers — byte-identically to 0.5.x); the compiler resolves
// `$refs`, merges profile defaults field-by-field and validates the roster
// at lower time.
// ---------------------------------------------------------------------------

/**
 * 0.6.0 §5.4 — per-profile permissions, a RESTRICTED schema: `deny` and `ask`
 * ONLY. `permissionsBlock` admits `alwaysAllow` rules, a `mode` and an
 * `ask_mode`, and a yaml-tier `alwaysAllow` outranks the builtin floor
 * guards in the permission engine — exactly the escalation the sub-agent
 * permission inheritance was written to contain. A profile can therefore
 * NARROW the shape's permissions (decision-level meet: deny < ask < allow),
 * never widen them; the runtime proves the narrowing through `evaluate()`.
 */
const PROFILE_PERMISSION_FORBIDDEN_KEYS = [
  "alwaysAllow",
  "allow",
  "mode",
  "ask_mode",
  "rules",
] as const;

const profilePermissionsBlock = z
  .object({
    deny: z.array(z.string().min(1)).optional(),
    ask: z.array(z.string().min(1)).optional(),
  })
  .strict(
    `a model profile's permissions may only NARROW the shape's: deny and ask lists only (${PROFILE_PERMISSION_FORBIDDEN_KEYS.join(", ")} are rejected — a profile can never widen what the shape allows)`,
  )
  .optional();

/**
 * 0.6.0 §7.11 (N1) — what a profile REQUIRES of its own model. The four
 * feature booleans mirror `ProviderFeatures` in `@crewhaus/adapter-anthropic`
 * (`tool_use`, `vision`, `thinking`, `web_search`); the two size floors are
 * spelled as floors because a requirement is unambiguously one
 * (`context_window_gte`, `max_output_tokens_gte` ↔ the capability table's
 * `contextWindowGte` / `maxOutputTokensGte`). Validated at compile time for
 * table-backed providers and re-checked per turn as an eligibility filter.
 */
const modelRequiresObject = z
  .object({
    tool_use: z.boolean().optional(),
    vision: z.boolean().optional(),
    thinking: z.boolean().optional(),
    web_search: z.boolean().optional(),
    context_window_gte: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("the model's context window must be KNOWN and at least this many tokens"),
    max_output_tokens_gte: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("the model's max output must be KNOWN and at least this many tokens"),
  })
  .strict();

const modelRequiresBlock = modelRequiresObject.optional();

/**
 * 0.6.0 §4.1 — a DECLARED capability override for models the capability
 * table does not know (local / azure / named hosts): the same feature
 * booleans plus the two size facts. Table-backed models never need it; a
 * non-table model without it gets a compile warning that `adapter.features`
 * is the only gate.
 */
const modelCapabilitiesBlock = z
  .object({
    tool_use: z.boolean().optional(),
    vision: z.boolean().optional(),
    thinking: z.boolean().optional(),
    web_search: z.boolean().optional(),
    caching: z.union([z.enum(["explicit", "automatic"]), z.literal(false)]).optional(),
    context_window: z.number().int().positive().optional(),
    max_output_tokens: z.number().int().positive().optional(),
  })
  .strict()
  .optional();

/**
 * 0.6.0 §4.1 — the per-model settings a `models:` profile (and a pool
 * candidate, inline) may declare. Everything is optional; a profile supplies
 * DEFAULTS and slot-local fields override field-by-field at lower time
 * (`tags` REPLACE the profile's tags when the slot declares any — they are
 * the routing identity, not an accumulation).
 */
const modelProfileFields = {
  /** Routing identity tags (`cheap`, `strong`, …). */
  tags: z.array(z.string().min(1)).optional(),
  /** Model max OUTPUT tokens for one call on this model. */
  max_tokens: z.number().int().positive().optional(),
  thinking: thinkingBlock,
  temperature: temperatureField,
  /**
   * Per-model instructions OVERLAY: appended in the volatile region of the
   * system prompt when this candidate serves (never busts the cached
   * prefix); folded into `instructions` on a single-model slot.
   */
  instructions: z
    .string()
    .min(1)
    .optional()
    .describe("per-model instructions overlay, appended when this model serves"),
  /**
   * SUBSET-ONLY tool selection — never additive. Builtin keys, server-scoped
   * MCP globs (`mcp__<server>__*`), `Consult` / `Escalate` (only with
   * `strategy.model_directed: true`). `[]` means ZERO shape tools (the
   * auto-registered loop tools survive unless denied via `permissions`).
   */
  tools: z
    .array(z.string().min(1))
    .optional()
    .describe("subset of the shape's tools this model may see; [] = no shape tools"),
  /** Same `toolConfigBlock` superRefine ⇒ the sandbox-override guard applies per profile. */
  tool_config: toolConfigBlock,
  permissions: profilePermissionsBlock,
  rate_limits: rateLimitsBlock,
  limits: z
    .object({
      model_call_timeout_ms: z.number().int().positive().optional(),
    })
    .strict()
    .optional(),
  /** `prefer` (default) keeps prompt-cache markers; `off` strips them for this model. */
  caching: z.enum(["prefer", "off"]).optional(),
  /** Per-profile spend cap INSIDE a run: ineligible when spent, never ends the run. */
  cost: z
    .object({
      max_usd: z.number().positive(),
    })
    .strict()
    .optional(),
  requires: modelRequiresBlock,
  capabilities: modelCapabilitiesBlock,
  /** Per-profile failover chain (same grammar as `model_fallbacks`). */
  fallbacks: z.array(z.string().min(1)).min(1).optional(),
  circuit_breaker: circuitBreakerBlock,
} as const;

/**
 * 0.6.0 §4.1 — one `models:` profile. `model` is required and is a
 * model-router grammar string or a sentinel (`cheapest` | `strongest`) —
 * NEVER a `$ref` (a profile referencing a profile would be circular; the
 * cross-field check rejects it). Sentinels inside a profile resolve by price
 * rank against the primary only.
 */
const modelProfileSchema = z
  .object({
    model: z
      .string()
      .min(1)
      .describe("model-router grammar string, or cheapest | strongest (never a $ref)"),
    ...modelProfileFields,
    price: modelPriceBlock,
  })
  .strict()
  .superRefine(refineTemperatureThinking)
  .describe("one model profile: everything that can differ per model, declared once");

/**
 * 0.6.0 §4.1 — the top-level `models:` profile registry, attached to ALL 14
 * strict schemas (the `version` precedent: an optional field absent from any
 * union member would be rejected on that target). Keys are profile names
 * (`SPEC_PROFILE_NAME_RE`), values are profiles. Every model slot in the
 * spec accepts `$<name>` beside a grammar string; the compiler resolves the
 * reference at lower time. Absent ⇒ byte-identical bundles.
 */
const modelsBlock = z
  .record(profileName, modelProfileSchema)
  .optional()
  .describe("0.6.0: the model-profile registry; any model slot may reference a profile as $<name>");

/**
 * 0.6.0 §7.1 — one pool candidate: `model` (grammar string or `$profile`),
 * `tags` (defaulted to `[]` for 0.5.x parity; on a `$profile` candidate an
 * empty list means "inherit the profile's tags"), `enabled: false` to
 * withdraw the candidate from routing without deleting its learned history,
 * plus every profile field inline.
 */
const modelPoolCandidateSchema = z
  .object({
    model: z.string().min(1),
    ...modelProfileFields,
    tags: z.array(z.string().min(1)).default([]),
    /** `false` withdraws the candidate from routing; its arms survive. */
    enabled: z.literal(false).optional(),
  })
  .strict()
  .superRefine(refineTemperatureThinking);

/**
 * 0.6.0 §7.2.2 — one rule-directed routing rule. Rules are pure, evaluated
 * first-match in `preRoute` before the policy; the matched `id` is
 * persisted on the `model_route` line. `when` must carry at least one
 * condition; `message_matches` must compile (the runtime additionally
 * validates it against catastrophic-backtracking shapes, length-caps the
 * input and time-budgets the evaluation, because on a channel shape the
 * regex runs against attacker-controlled text). `use` is a tag, a
 * `$profile` from the roster, or a capability requirement the turn's
 * candidates must satisfy. `enabled: false` disables the rule without
 * deleting it (the optimizer's switch).
 */
const modelPoolRuleWhenSchema = z
  .object({
    has_images: z.boolean().optional(),
    message_matches: z.string().min(1).optional(),
    user_text_chars_gt: z.number().int().nonnegative().optional(),
    context_tokens_gt: z.number().int().nonnegative().optional(),
    tool_in_play: z.boolean().optional(),
    channel: z.string().min(1).optional(),
    budget_spent_ratio_gt: z.number().min(0).max(1).optional(),
    turn_index_lt: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine((w, ctx) => {
    if (Object.values(w).every((v) => v === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "rule when: requires at least one condition (has_images | message_matches | user_text_chars_gt | context_tokens_gt | tool_in_play | channel | budget_spent_ratio_gt | turn_index_lt)",
      });
    }
    if (w.message_matches !== undefined) {
      try {
        new RegExp(w.message_matches);
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["message_matches"],
          message: `rule when.message_matches is not a valid regular expression: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  });

const modelPoolRuleSchema = z
  .object({
    id: safeName,
    when: modelPoolRuleWhenSchema,
    use: z.union([
      z.string().min(1).describe("a candidate tag or a $profile from the roster"),
      z
        .object({ requires: modelRequiresObject })
        .strict()
        .describe("route to a candidate satisfying this capability requirement"),
    ]),
    enabled: z.boolean().optional(),
  })
  .strict();

/**
 * 0.6.0 §7.2.3 — `policy: classifier`: a forced-tool single call on
 * `model` whose label is constrained to the declared candidate tags (an
 * enum-constrained verdict — no free text, so no new content boundary).
 * `labels` maps each tag to the description the classifier chooses among;
 * `max_tokens` bounds the call (default 16). Falls back to `heuristic` on
 * any error.
 */
const modelPoolClassifierSchema = z
  .object({
    model: z.string().min(1),
    labels: z.record(z.string().min(1), z.string().min(1)),
    max_tokens: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (Object.keys(c.labels).length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["labels"],
        message: "classifier.labels requires at least one <tag>: <description> entry",
      });
    }
  });

/**
 * 0.6.0 §7.3–§7.8 — the hybrid strategy block. Role slots (`draft`,
 * `escalate_to`, `members`, `escalate_on_disagreement`) name a candidate TAG
 * or a `$profile` in the roster; model slots (`guide.model`, `grade_with`,
 * `committee.judge`, `shadow.candidate`) accept a grammar string or a
 * `$profile`. `clean_prompt` is declared ONCE, here on `cascade` (the
 * `evaluation` block does not carry it). `committee` is legal on
 * single-turn hosts only (workflow steps, graph nodes, crew roles).
 * `model_directed: true` registers the `Escalate` + `Consult` tools.
 */
const modelPoolStrategySchema = z
  .object({
    cascade: z
      .object({
        draft: z.string().min(1),
        escalate_to: z.string().min(1),
        clean_prompt: z.boolean().optional(),
      })
      .strict()
      .optional(),
    guide: z
      .object({
        model: z.string().min(1),
        every: z.enum(["first_turn", "turn"]).optional(),
        max_tokens: z.number().int().positive().optional(),
        budget_usd: z.number().positive().optional(),
      })
      .strict()
      .optional(),
    shadow: z
      .object({
        candidate: z.string().min(1),
        sample_rate: z.number().min(0).max(1).optional(),
        grade_with: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    committee: z
      .object({
        members: z.array(z.string().min(1)).min(2),
        judge: z.string().min(1).optional(),
        escalate_on_disagreement: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    model_directed: z.boolean().optional(),
    max_escalations: z.number().int().nonnegative().optional(),
  })
  .strict();

/**
 * 0.6.0 §6.3, §7.10 — the reward block, a SIBLING of `learning` (which the
 * optimizer whitelists wholesale; nothing here is optimizer-tunable).
 * `quality_source` (runtime default `none`) decides whether graded quality
 * reaches the live reward; `in_loop` REQUIRES a `floor` and an in-loop
 * grader on the same shape (cross-field). `floor` bounds learned
 * exploitation: an arm is exploitable only while its Wilson lower bound at
 * `confidence` stays within `tolerance` of the floor arm's judged mean.
 */
const modelPoolRewardSchema = z
  .object({
    quality_source: z.enum(["none", "in_loop", "shadow", "promoted"]).optional(),
    priors: z.enum(["none", "eval"]).optional(),
    floor: z
      .object({
        arm: z.string().min(1).optional(),
        confidence: z.number().gt(0).lt(1).optional(),
        tolerance: z.number().min(0).max(1).optional(),
      })
      .strict()
      .optional(),
    reset_on_profile_change: z.boolean().optional(),
  })
  .strict();

const modelPoolBlock = z
  .object({
    candidates: z.array(modelPoolCandidateSchema).min(2),
    policy: z.enum(["static", "heuristic", "learned", "classifier"]).default("heuristic"),
    objective: z
      .object({
        quality: z.number().min(0).optional(),
        cost: z.number().min(0).optional(),
        latency: z.number().min(0).optional(),
      })
      .strict()
      .optional(),
    routing: z
      .object({
        contextTokenThreshold: z.number().int().positive().optional(),
        toolsToDefault: z.boolean().optional(),
        firstTurnToDefault: z.boolean().optional(),
        priorToolDensityThreshold: z.number().int().positive().optional(),
        strongTag: z.string().min(1).optional(),
        cheapTag: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    learning: z
      .object({
        minSamplesPerArm: z.number().int().positive().optional(),
        costRefUsd: z.number().positive().optional(),
        latencyRefMs: z.number().int().positive().optional(),
        // ε for ε-greedy online exploration once every arm clears the sample
        // floor (fraction of exploit-phase turns that try a non-best model).
        // Default 0 → deterministic explore-then-exploit, no RNG.
        explorationRate: z.number().min(0).max(1).optional(),
        // Fixed exploration seed for reproducible-across-runs behaviour (e.g.
        // tests). Omitted → the runtime seeds from the sessionId, so each run
        // explores differently while still replaying from its own transcript.
        seed: z.string().min(1).optional(),
        // Exploit-phase exploration strategy. "epsilon-greedy" (default) uses
        // explorationRate; "thompson" draws each arm from its reward posterior
        // and self-balances (explorationRate is then ignored).
        bandit: z.enum(["epsilon-greedy", "thompson"]).optional(),
      })
      .strict()
      .optional(),
    // ---- 0.6.0 §7.1 — the hybrid container. Optional, NO zod defaults:
    // an absent key stays absent on the parsed spec (byte-identical
    // lowering); the runtime owns `directives: false` and
    // `reward.quality_source: none`.
    /** Per-message `/model` steering; default OFF on every shape (§7.2.1). */
    directives: z
      .boolean()
      .optional()
      .describe("0.6.0: accept per-message /model directives (default false on every shape)"),
    rules: z.array(modelPoolRuleSchema).min(1).optional(),
    classifier: modelPoolClassifierSchema.optional(),
    strategy: modelPoolStrategySchema.optional(),
    reward: modelPoolRewardSchema.optional(),
    /** Scoped routeKey prefix (§7.9). Carried verbatim when declared; when absent the
     *  compiler leaves it unstamped (pre-0.6.0 pool blobs stay byte-identical) and the
     *  host defaults it at runtime — the crew orchestrator to the role name (PR 7b), the
     *  composition root to the caller's toolset scope (PR 10). */
    scope: safeName.optional(),
  })
  .strict()
  .optional();

// Section 13 — sub-agent definitions. Inline on the agent block (cli +
// channel today; workflow has no agent block). The map's key is the
// `subagent_type` users pass to the Task tool. Permissions field mirrors
// the runtime's resolution shape.
//
// 0.6.0 §7.7 — a sub-agent carries the same routing blocks as an agent
// (`model_pool` / `model_tiers` / `model_fallbacks` / `circuit_breaker`,
// sharing `refineModelSelection`), its own `thinking` / `max_tokens` /
// `temperature`, a `budget_share` of the parent's cap, `inherit_routing`
// (children inherit the SERVED arm only behind it — default false keeps
// today's declared-primary behaviour) and `allowed_profiles` (the
// `$profile` allowlist the Task tool's model-filled `profile` argument is
// validated against).
const subAgentDefinitionSchema = z
  .object({
    description: z.string().min(1),
    instructions: z.string().min(1),
    tools: z.array(z.string().min(1)).optional(),
    model: z.string().min(1).optional(),
    permissions: z
      .union([
        z.enum(["inherit", "scoped"]),
        z
          .object({
            allow: z.array(z.string().min(1)),
            deny: z.array(z.string().min(1)),
          })
          .strict(),
      ])
      .optional(),
    inherit_bypass: z.boolean().optional(),
    /**
     * Item 2 (G31 — A2A federation) — wire this sub-agent to a REMOTE peer
     * instead of spawning it locally. `url` is the peer deployment's base
     * URL; the spawner routes the Task call through `@crewhaus/federation-
     * router` to the peer's inbound A2A handler (whose Agent Card lives at
     * `<url>/.well-known/agent-card.json`), mapping the federation envelope
     * onto A2A message/task semantics. Present ⇒ the entry is a federated
     * peer reference; `description`/`instructions` still describe it to the
     * parent's Task tool (the remote peer owns its own prompt).
     */
    federation: z.object({ url: z.string().url() }).strict().optional(),
    // 0.6.0 §7.7 — per-sub-agent routing and params.
    model_fallbacks: modelFallbacksBlock,
    circuit_breaker: circuitBreakerBlock,
    model_tiers: modelTiersBlock,
    model_pool: modelPoolBlock,
    thinking: thinkingBlock,
    max_tokens: z.number().int().positive().optional(),
    temperature: temperatureField,
    /** Fraction of the parent's `budget.usd` this child may spend. */
    budget_share: z.number().gt(0).max(1).optional(),
    /** Inherit the parent's SERVED arm instead of the declared primary (default false). */
    inherit_routing: z.boolean().optional(),
    /** `$profile` refs the Task tool's `profile` argument may name. */
    allowed_profiles: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict()
  .superRefine(refineModelSelection);

const subAgentsBlock = z.record(safeName, subAgentDefinitionSchema).optional();

/**
 * Response-feedback block — declares that a harness collects human ratings on
 * agent responses (thumbs/stars/scale/comment) which `crewhaus distill` turns
 * into eval datasets + graders. Cross-cutting like security: carried on the
 * interactive shapes that consume it (cli, channel). `channelReactions` gates
 * codegen of Slack 👍/👎 → feedback in the channel target; `modality`/`storage`
 * configure the capture surfaces; `autoDistill` turns accumulated ratings into
 * versioned `<name>-ratings` registry datasets at CLI run teardown (item 1);
 * `exitPrompt` gates the one-keystroke REPL exit rating prompt (default on
 * when the block is present; set `false` to keep capture surfaces without the
 * prompt). `.strict()` so a typo'd sub-key fails the build.
 */
const feedbackBlock = z
  .object({
    enabled: z.boolean().optional(),
    modality: z.enum(["binary", "stars", "scale", "comment"]).default("binary"),
    scale: z.object({ min: z.number().int(), max: z.number().int() }).strict().optional(),
    storage: z.object({ location: safeName }).strict().optional(),
    autoDistill: z.boolean().optional(),
    exitPrompt: z.boolean().optional(),
    channelReactions: z.boolean().optional(),
  })
  .strict()
  .optional();

/**
 * v0.3.0 §3.1/§9 — the `memory.wiki` sub-block: the update-in-place semantic
 * tier over `@crewhaus/wiki-store` (`.crewhaus/wiki/<spec>/`). Presence (with
 * `enabled` not `false`) registers the ten thredz-vocabulary `wiki_*` tools.
 * `recallK` caps wiki hits fused into auto-recall (OPTIMIZABLE, PR 20);
 * `embedder` is the `@crewhaus/embedder` factory grammar enabling hybrid
 * recall on BOTH the wiki and the fact store; `autoRecall` fuses wiki recall
 * into the session-start memory bundle; `requireSources` is the learning-mode
 * write governance (`wiki_write` rejects bodies without a `## Sources`
 * heading — the `learning:` lowering sets it in PR 17).
 * `.strict()` so a typo'd sub-key fails the build.
 */
const memoryWikiBlock = z
  .object({
    enabled: z.boolean().optional(),
    recallK: z.number().int().positive().max(50).optional(),
    embedder: z.string().min(1).optional(),
    autoRecall: z.boolean().optional(),
    requireSources: z.boolean().optional(),
  })
  .strict();

/**
 * The shared duration-string grammar (Phase 3 §3.1 heartbeat, v0.3.0
 * `memory.ttl` and `memory.dream.every`). Extended with `d` (days) in
 * 0.3.0. Parsed to milliseconds at lower time by the compiler's
 * `parseDurationToMs`.
 */
const DURATION_REGEX = /^\d+(?:ms|s|m|h|d)$/;

/**
 * v0.3.0 Goal 5 (§6/§9) — the `memory.dream` sub-block: scheduled memory
 * consolidation. Nested under `memory:` because it consolidates the memory
 * fabric (facts + wiki + continuity's spec-scoped agenda) — one shared zod
 * object, minimal union churn.
 *
 *   - `every` (required): the consolidation cadence in the shared duration
 *     grammar (`"24h"`, `"1d"`). Must be >= 5m (enforced at lower time) —
 *     consolidation is a maintenance pass, not a per-turn hook.
 *   - `mode`: `full` (default — deterministic phase + ONE bounded model
 *     synthesis session) | `deterministic` (no model, ever).
 *   - `budget_usd`: the model phase's item-27 spend cap (OPTIMIZABLE,
 *     PR 20). `0` — or omitting it — means deterministic only, regardless
 *     of `mode`; unattended model spend must be opted into by number.
 *   - `instructions`: optional playbook override; the default is the
 *     builtin `dream` skill body.
 * `.strict()` so a typo'd sub-key fails the build.
 */
const memoryDreamBlock = z
  .object({
    every: z
      .string()
      .regex(
        DURATION_REGEX,
        'memory.dream.every must be a duration like "24h", "1d", "30m", or "300s"',
      ),
    mode: z.enum(["deterministic", "full"]).optional(),
    budget_usd: z.number().nonnegative().optional(),
    instructions: z.string().min(1).optional(),
  })
  .strict();

/**
 * Feature #53 — cross-session memory block. Its mere presence wires the
 * Remember/Recall tools into the harness (no hand-editing). The auto-*
 * switches layer on top: `autoCapture` summarizes the session's durable
 * outcomes into `.crewhaus/memories/<name>.jsonl` at run teardown;
 * `autoRecall` injects the top-`recallK` relevant memories into the system
 * prompt at session start (mirrors project-memory auto-load). Carried on the
 * agent-loop shapes (cli, channel, managed, research, crew).
 *
 * Loop contract 0.4 (Batch E, G46) — DEFAULT CHANGE (mildly breaking): when
 * the `memory:` block is PRESENT, `autoRecall` now defaults to `true`
 * (`"session-start"`) and `autoCapture` defaults to `true` (behind the
 * existing `autoCaptureThreshold` gate) — both previously defaulted to
 * `false`. The resolved booleans are stamped into the IR at lower time, so
 * declaring `memory:` at all opts into recall+capture. Opt back out with
 * `autoRecall: false` / `autoCapture: false`.
 *
 * EMBEDDER RESOLUTION ORDER (Batch E, G76) — coherent across the three
 * embedder knobs, applied by the runtime/emitters (the IR carries the raw
 * declared strings):
 *   - fact-store recall: `memory.embedder` → `memory.wiki.embedder` →
 *     (none ⇒ BM25-only lexical). The compaction curator uses neither: it
 *     drops exact repeats (the `compaction-curate-lexical` note says so);
 *   - the wiki semantic tier: `memory.wiki.embedder` → `memory.embedder` →
 *     (none ⇒ BM25-only);
 *   - agent-shape RAG (the `knowledge:` block): `knowledge.embedder` →
 *     `memory.embedder` → `memory.wiki.embedder` (a vector store needs
 *     embeddings, so with all three absent the target falls back to its
 *     default embedder model rather than BM25).
 *
 * v0.3.0 (§9) extensions — all optional so pre-0.3.0 specs parse (and lower)
 * unchanged:
 *   - `backend`: `file` (the default when absent) | `thredz` (reserved — the
 *     store flip ships with the `thredz:` block, PR 16). Deliberately NOT
 *     zod-defaulted: only declared fields are carried into the IR, keeping
 *     existing memory bundles byte-identical.
 *   - `ttl`: explicit forgetting for auto-captured facts, as a duration
 *     string in the heartbeat grammar extended with `d` (days) — e.g. "90d".
 *     Must be >= 1h (enforced at lower time); omit to keep facts forever.
 *   - `wiki`: the semantic tier (see {@link memoryWikiBlock}).
 *   - `dream`: scheduled consolidation (see {@link memoryDreamBlock}, §6).
 * `.strict()` so a typo'd sub-key fails the build.
 */
const memoryBlock = z
  .object({
    enabled: z.boolean().optional(),
    backend: z.enum(["file", "thredz"]).optional(),
    /** Loop contract 0.4 (Batch A) — top-level embedder for the FACT store
     *  (same `@crewhaus/embedder` factory grammar as `wiki.embedder`).
     *  Runtime fallback order: `embedder` → `wiki.embedder` — declaring
     *  only the wiki one keeps prior behaviour; the top-level knob lets a
     *  spec enable hybrid fact recall without enabling the wiki tier. */
    embedder: z.string().min(1).optional(),
    ttl: z
      .string()
      .regex(
        DURATION_REGEX,
        'memory.ttl must be a duration like "90d", "12h", "30m", "60s", or "500ms"',
      )
      .optional(),
    autoCapture: z.boolean().optional(),
    autoCaptureThreshold: z.number().int().positive().optional(),
    /** Loop contract 0.4 (Batch E, G21) — WHEN auto-recall runs. The boolean
     *  form is the pre-0.4 on/off switch (`true` ≡ `"session-start"`); the
     *  string form picks the cadence: `"session-start"` injects the recalled
     *  block ONCE at boot (the default when memory is present, G46), while
     *  `"per-turn"` re-runs the recall closure against the latest user message
     *  every turn (or every `refreshEvery` turns) and swaps the volatile
     *  recalled tail block WITHOUT re-injecting into the frozen cache prefix. */
    autoRecall: z.union([z.boolean(), z.enum(["session-start", "per-turn"])]).optional(),
    /** Loop contract 0.4 (Batch E, G21) — turns between per-turn recall
     *  refreshes (int > 0). Declaring it implies `autoRecall: "per-turn"`
     *  (it IS the "every N turns" cadence knob); `"per-turn"` without it
     *  refreshes every turn. OPTIMIZABLE (`["memory","refreshEvery"]`). It is
     *  a contradiction alongside `autoRecall: false` (rejected at lower time).*/
    refreshEvery: z.number().int().positive().optional(),
    recallK: z.number().int().positive().max(50).optional(),
    /** Loop contract 0.4 (Batch E, G77) — fold session summaries in as a
     *  third RRF ranker in the recall fusion (over the existing
     *  sessions-index), beside the fact-store and wiki rankers. Default
     *  false; opting in surfaces "what we concluded last time" without a
     *  dedicated tool call. */
    sessionRecall: z.boolean().optional(),
    wiki: memoryWikiBlock.optional(),
    dream: memoryDreamBlock.optional(),
  })
  .strict()
  .optional();

// Vector-store backend ids accepted in specs. Mirrors `VectorBackendId`
// from @crewhaus/vector-store (and `IrVectorBackend`) — the canonical set
// of implemented backends — kept inline so the spec stays dependency-light.
// Keep in sync when a backend is added or removed. (Declared here, above the
// first consumer — the `knowledge:` block — so the cli/channel/managed
// schemas can reference it; the pipeline/research retrieve blocks below reuse
// the same const.)
const VECTOR_BACKENDS = ["in-memory", "lance", "qdrant", "pinecone", "weaviate"] as const;

// The HTTP backends construct only with a `url` + `collection` (the
// vector-store factory throws otherwise); parseSpec requires both so a
// spec that selects one without them fails at compile, not at runtime.
const HTTP_VECTOR_BACKENDS = new Set(["qdrant", "pinecone", "weaviate"]);

/**
 * Loop contract 0.4 (Batch E, G22) — a single knowledge source: exactly ONE
 * of `path` (a file/dir on disk), `glob` (a shell glob) or `url` (a remote
 * document) per entry. The exactly-one rule is a self-contained superRefine
 * so the error is path-bearing at the offending source.
 */
const knowledgeSourceSchema = z
  .object({
    path: z.string().min(1).optional(),
    glob: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    const set = [s.path, s.glob, s.url].filter((v) => v !== undefined).length;
    if (set !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "each knowledge source needs exactly one of path/glob/url",
        path: [],
      });
    }
  });

/**
 * Loop contract 0.4 (Batch E, G22) — the agent-shape RAG block. Presence
 * registers the EXISTING `@crewhaus/tool-retrieve` (chunker → embedder →
 * vector-store) as a `Retrieve` tool with citations, ingesting `sources` at
 * build/boot. It REUSES target-pipeline's retrieve lowering + engine (not a
 * fork), so the sub-keys mirror the pipeline shape:
 *   - `embedder`: the `@crewhaus/embedder` factory grammar for the retrieve
 *     tier. Optional; resolution order `knowledge.embedder → memory.embedder
 *     → memory.wiki.embedder → the target's default embedder model` (a vector
 *     store needs embeddings — see the memory block's EMBEDDER RESOLUTION
 *     ORDER note).
 *   - `vector_backend`: the SAME enum as pipeline `retrieve.vectorBackend`
 *     (default `in-memory`).
 *   - `sources` (required, >= 1): the corpus to ingest (see
 *     {@link knowledgeSourceSchema}).
 *   - `chunk.size` / `chunk.overlap`: chunker tuning (OPTIMIZABLE); default
 *     to pipeline's 400 / 0 at lower time.
 *   - `default_k`: hits returned per Retrieve call (int 1..50, default 5,
 *     OPTIMIZABLE).
 * `.strict()` so a typo'd sub-key fails the build. Carried on cli/channel/
 * managed (the interactive agent-loop shapes); the pipeline shape keeps its
 * dedicated first-class `retrieve:`/`indexing:` blocks.
 */
const knowledgeBlock = z
  .object({
    embedder: z.string().min(1).optional(),
    vector_backend: z.enum(VECTOR_BACKENDS).optional(),
    sources: z.array(knowledgeSourceSchema).min(1),
    chunk: z
      .object({
        size: z.number().int().positive().optional(),
        overlap: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
    default_k: z.number().int().positive().max(50).optional(),
  })
  .strict()
  .optional();

/**
 * v0.3.0 Goal 1 (§2.1) — the top-level `continuity:` block: focus, plans,
 * goals, the proof-of-action ladder, the requirements ledger, and teardown
 * handoff. THE release's one sanctioned default-on behavior change
 * (ROADMAP.md:9): on the emit-wired agent-loop shapes (cli, channel, managed,
 * research, crew) an ABSENT key lowers to the default-on config —
 * `continuity: false` is the opt-out that restores prior bundle bytes
 * exactly (byte-diff-pinned).
 *
 * Forms: boolean shorthand (`continuity: true|false`) or the strict object:
 *   - `enabled`: `false` disables (same as the `false` shorthand).
 *   - `plan`: plan/goal persistence + the Plan and Goal tool families
 *     (default true; `false` keeps only FocusRead/FocusWrite + MemoryClear).
 *   - `proof`: `ladder` (default — claimed is free, proven is machine-checked)
 *     | `require` (refuse plan completion below proven; `init` templates)
 *     | `off` (no verification). See §2.4.
 *   - `ledger`: the verbatim requirements ledger (§2.3; default true).
 *   - `handoff`: deterministic teardown handoff.md (§2.8; default true).
 *   - `scope`: `auto` (default) | `spec` | `session` — §2.7/§14.5: `auto`
 *     resolves at lower time to `spec` on cli/research/crew/managed (managed
 *     additionally tenant-fenced at boot) and `session` (per-conversation)
 *     on channel; explicit `session` is only accepted on shapes with session
 *     routing (channel).
 *   - `focusMaxChars`: hard cap on the mutable tail block (default 4096;
 *     OPTIMIZABLE, PR 20).
 *
 * Also carried (spec-parsed, compiled with an ignored-note comment) on
 * workflow, batch, voice, browser; deliberately NOT on graph/pipeline/eval/
 * onchain/onchain-game — the strict union rejects it loudly there, which
 * beats silent dead config.
 */
const continuityObject = z
  .object({
    enabled: z.boolean().optional(),
    plan: z.boolean().optional(),
    proof: z.enum(["ladder", "require", "off"]).optional(),
    ledger: z.boolean().optional(),
    handoff: z.boolean().optional(),
    scope: z.enum(["auto", "spec", "session"]).optional(),
    focusMaxChars: z.number().int().positive().optional(),
  })
  .strict();

const continuityBlock = z.union([z.boolean(), continuityObject]).optional();

/**
 * v0.3.0 Goal 3 (§4.1) — the top-level `thredz:` block: ONE knob that flips
 * the memory fabric's wiki backend to a hosted Thredz wiki over the published
 * `thredz-mcp` stdio server (npm, v0.3.0 — 27 tools incl. `goal_*`/`task_*`
 * and the `wiki_space_*` pair).
 *
 * Forms:
 *   - boolean shorthand: `thredz: true` ≡ `{ api_key: "$THREDZ_API_KEY" }`
 *     (`false` ≡ absent — the explicit opt-out).
 *   - string shorthand: `thredz: $THREDZ_API_KEY` — THE one argument.
 *   - the strict object:
 *       · `api_key` (required): credential-lowered to an `IrSecretRef`
 *         (`lowerCredential` — fail-fast on a malformed `$…` env ref).
 *       · `base_url`: self-hosted / local Thredz API base
 *         (`THREDZ_API_BASE` in the synthesized server env).
 *       · `visibility`: `private` (DEFAULT — overrides Thredz's
 *         shared-by-default foot-gun) | `shared`; becomes the synthesized
 *         server's `THREDZ_DEFAULT_VISIBILITY`.
 *       · `goals`: mirror continuity goal writes to Thredz `goal_write`/
 *         `goal_update` (spec-scoped ONLY, §14.5 decision 5). Default: on
 *         when continuity goals are on.
 *       · `agents`: register an addressable agent handle at boot
 *         (idempotent `agent_register`). `true` derives the handle from the
 *         spec name; a string names it explicitly. Default off.
 *
 * Carried on the five memory shapes (cli, channel, managed, research, crew);
 * the strict unions reject it loudly elsewhere. Emit-wiring in this release
 * is the cli shape (compiled bundle + `crewhaus run`); the other four carry
 * the block with the 0.2.3-convention ignored-note comment.
 */
const THREDZ_HANDLE_RE = /^[a-z][a-z0-9-]{2,31}$/;

const thredzObject = z
  .object({
    api_key: z.string().min(1),
    base_url: z.string().url().optional(),
    visibility: z.enum(["private", "shared"]).optional(),
    /**
     * 0.5.0 — a Thredz **wiki space** (Pro/Scale) to scope this agent's memory
     * to; becomes the synthesized server's `THREDZ_DEFAULT_SPACE`. A `shared`
     * space is readable by every wiki-enabled key on the account; an
     * `individual` space only by the key that owns it.
     *
     * The space TYPE is chosen when the space is created (over the API, or via
     * the model-callable `wiki_space_create`), not here — so this cannot be
     * validated at compile time and `visibility` is not cross-checked against
     * it. Inside a space the space's type decides visibility outright.
     *
     * ONE individual space per API KEY is a hard Thredz limit, so per-agent
     * private memory means a per-agent `api_key`. That is one `thredz:` block
     * per spec today; a crew gives each role its own (see the role-keyed form).
     */
    space: z.string().min(1).optional(),
    goals: z.boolean().optional(),
    agents: z
      .union([
        z.boolean(),
        z
          .string()
          .regex(
            THREDZ_HANDLE_RE,
            "thredz.agents must be a lowercase handle matching ^[a-z][a-z0-9-]{2,31}$ (or true to derive one from the spec name)",
          ),
      ])
      .optional(),
    /**
     * Item 5 (G44) — enable the nine Thredz messaging tools (`message_send`
     * / `inbox_poll` / `message_ack` / `thread_get` / `agent_*`). DEFAULT
     * false: the send-side tools are destructive + justification-gated, so
     * they stay off unless the author asks. The Thredz server side is already
     * live (thredz-api) — this flips their registration on.
     */
    messaging: z.boolean().optional(),
  })
  .strict();

const thredzBlock = z.union([z.boolean(), z.string().min(1), thredzObject]).optional();

/**
 * 0.5.0 — the CREW-ONLY superset of {@link thredzObject}. `roles` fans the
 * block out per role so each role can carry its OWN `api_key` and its own
 * `space`; every other field at this level is the DEFAULT a role inherits and
 * may override.
 *
 * WHY THE MAP LIVES HERE, under `thredz.roles.<role>`, and NOT on the role as
 * `roles.<role>.thredz` — this is load-bearing, not taste. Two security
 * surfaces prefix-match on `["thredz"]`:
 *
 *   - `@crewhaus/spec-patch`'s `OPTIMIZABLE_PATHS.crew` allows `["roles"]`
 *     (whole-role replacement) and matches by PREFIX. Under `roles.*`, a
 *     role's `api_key` would become optimizer-reachable and
 *     `optimize --write-back` could rewrite a credential.
 *   - the hangar's spec editor denies the `["thredz"]` prefix outright
 *     ("thredz crosses the harness boundary to a hosted wiki"). Under
 *     `roles.*`, `api_key` would be editable from a browser.
 *
 * Keeping the fan-out under `thredz.` inherits both protections with zero
 * code change. The `^thredz:` header/badge regexes keep matching too.
 *
 * `api_key` is optional ONLY here: a pure fan-out crew gives every role its
 * own key and needs no crew-wide one. The refinement below enforces that at
 * least one of the two exists.
 */
const crewThredzObject = thredzObject
  .extend({
    api_key: z.string().min(1).optional(),
    roles: z.record(safeName, thredzObject.partial({ api_key: true })).optional(),
  })
  .strict()
  .superRefine((t, ctx) => {
    const fanOut = t.roles !== undefined && Object.keys(t.roles).length > 0;
    if (!fanOut && t.api_key === undefined) {
      ctx.addIssue({
        code: "custom",
        message:
          "thredz.api_key is required unless thredz.roles gives each role its own key (one individual wiki space per API key is a hard Thredz limit, so per-role private memory needs per-role keys)",
      });
    }
  });

/** The crew mount: the shorthands still work, plus the role-keyed superset. */
const crewThredzBlock = z.union([z.boolean(), z.string().min(1), crewThredzObject]).optional();

/**
 * v0.3.0 Goal 2 (§3.3, PR 17) — the top-level `learning:` block: continual
 * learning as a first-class capability. Presence (with `enabled` not `false`)
 * registers the builtin `learning-loop` skill with `domain`/`curriculum`/
 * `sources` substituted at compile time, gates in the `/study` `/reflect`
 * (and, with `exam`, `/exam`) slash commands, and enforces Sources-required
 * wiki writes deterministically.
 *
 * Learning NEEDS a wiki — the knowledge lives there, not in the prompt — so
 * the compiler REQUIRES `memory.wiki` (local files) or `thredz:` (hosted)
 * alongside this block (cross-field CompilerError otherwise).
 *
 *   - `domain` (required): one sentence naming the field of expertise —
 *     substituted into the learning-loop skill body.
 *   - `curriculum`: spec-relative path to an agent-editable checkbox-ladder
 *     file (e.g. `curriculum.md`). Optional; without it the skill keeps the
 *     ladder in the wiki. Whether the file EXISTS is a runtime concern.
 *   - `sources`: source-allowlist hints (domains/patterns) woven into the
 *     skill's STUDY gathering rules. Deliberately NOT optimizable — an
 *     allowlist is a security surface (§7.5).
 *   - `exam`: spec-relative `dataset` (jsonl) + `graders` (yaml) paths for
 *     the first-class competency exam: `/exam` drives a programmatic
 *     eval-runner invocation (the `run_exam` tool — no Bash shell-out), and
 *     every failed sample is logged as a knowledge gap automatically.
 *   - `study`: unattended-study toggles, both default ON —
 *       · `on_heartbeat`: prepend the study-rotation preamble (gaps first,
 *         ~3:1 study:reflect, bounded per tick) to channel heartbeat
 *         instructions;
 *       · `on_dream`: seed the dream model phase's findings with the top
 *         open knowledge gaps + the next unmastered curriculum rung.
 *
 * Carried on the five memory shapes (cli, channel, managed, research, crew);
 * the strict unions reject it loudly elsewhere. `.strict()` throughout so a
 * typo'd sub-key fails the build.
 */
const learningBlock = z
  .object({
    enabled: z.boolean().optional(),
    domain: z.string().min(1),
    curriculum: z.string().min(1).optional(),
    sources: z.array(z.string().min(1)).optional(),
    exam: z
      .object({
        dataset: z.string().min(1),
        graders: z.string().min(1),
      })
      .strict()
      .optional(),
    study: z
      .object({
        on_heartbeat: z.boolean().optional(),
        on_dream: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .optional();

/**
 * Ops item 37 — cross-cutting `observability` block. Today it carries one
 * sub-block, `slo`, that declares production Service-Level Objectives + the
 * mitigation ladder the runtime SLO monitor walks on a SUSTAINED breach.
 *
 * The monitor (runtime-core, env/spec-gated) folds bus events into rolling
 * windows (reusing the alert-watchdog's accumulator + the metrics-collector's
 * TTFT histogram) and, when a target is breached for `windowSeconds`, executes
 * the ladder rungs in the declared order: `alert` (webhook/hook), `pause-intake`
 * (gateway/managed 429 `budget_exceeded` path), `rollback` (auto-rollback the
 * env pin via deployment-controller). Every rung is audit-logged.
 *
 * Targets are all OPTIONAL — declare only the SLOs you care about; an omitted
 * target is never evaluated. `mitigation` defaults to `["alert"]` (observe-only
 * is safe) so a spec that lists thresholds without a ladder still warns. Higher
 * rungs are opt-in because they touch traffic/deploys — a spec must ask for them
 * explicitly. `.strict()` so a typo'd sub-key fails the build.
 *
 * NOTE `egress_block_rate` derives from the `permission_decision` egress
 * outcomes (no dedicated egress TraceEvent exists); `ttft_ms`/`p95_latency_ms`
 * derive from the same per-turn/TTFT samples the alert-watchdog accumulates.
 */
const sloBlock = z
  .object({
    /** Fractional error rate ceiling (unrecovered errors / model calls), e.g. 0.05. */
    error_rate: z.number().min(0).max(1).optional(),
    /** p95 per-turn latency ceiling, milliseconds. */
    p95_latency_ms: z.number().positive().optional(),
    /** p95 time-to-first-token ceiling, milliseconds. */
    ttft_ms: z.number().positive().optional(),
    /** Cost burn ceiling, USD per hour of wall-clock. */
    cost_per_hour_usd: z.number().positive().optional(),
    /** Fractional egress-block rate ceiling (egress-blocked / external calls), e.g. 0.1. */
    egress_block_rate: z.number().min(0).max(1).optional(),
    // ---- 0.6.0 (design §8.4) — hybrid-routing targets, each a 0..1 rate.
    // The runtime `SloTargets` / alert watchdog gained them in PR 18; these
    // are the spec keys that reach them (lowered by the compiler into
    // `IrSlo`, passed through by `crewhaus run` as `sloTargets`). Same shape
    // and validation as the existing rate targets. Like every other
    // `observability.slo.*` key they are NOT in the optimizer whitelist: an
    // SLO threshold decides when production is paused or rolled back, which
    // is an operator's call, never an eval loop's.
    /** Fractional escalation-rate ceiling (escalations / turns), e.g. 0.3. */
    escalation_rate: z.number().min(0).max(1).optional(),
    /** Fractional judge-fail-rate ceiling (failing verdicts / all in-loop + judge-gate verdicts), e.g. 0.5. */
    judge_fail_rate: z.number().min(0).max(1).optional(),
    /** Fractional floor-block-rate ceiling (floor-forced route decisions / all decisions), e.g. 0.2. */
    floor_block_rate: z.number().min(0).max(1).optional(),
    /**
     * Rolling window (seconds) a breach must persist before the ladder fires.
     * A single blip never mitigates — the monitor only acts on a SUSTAINED
     * breach across this window. Default 300s (5 min).
     */
    window_seconds: z.number().int().positive().optional(),
    /**
     * Mitigation ladder, walked in declared order on a sustained breach. Each
     * rung is executed at most once per session. `alert` is always safe;
     * `pause-intake` / `rollback` touch traffic + deploys so they are opt-in.
     */
    mitigation: z
      .array(z.enum(["alert", "pause-intake", "rollback"]))
      .nonempty()
      .optional(),
  })
  .strict()
  .refine(
    (s) =>
      s.error_rate !== undefined ||
      s.p95_latency_ms !== undefined ||
      s.ttft_ms !== undefined ||
      s.cost_per_hour_usd !== undefined ||
      s.egress_block_rate !== undefined ||
      s.escalation_rate !== undefined ||
      s.judge_fail_rate !== undefined ||
      s.floor_block_rate !== undefined,
    { message: "observability.slo must declare at least one target threshold" },
  );

/**
 * Loop contract 0.4 (Batch C, G26) — the observability control sub-blocks.
 * These declare which of the runtime's observability subscribers the emitted
 * bundle wires and how it stamps their env / subscriber options.
 *
 * DEFAULTS SEMANTICS (critical — mirrored in `@crewhaus/ir` + the lowering):
 * cost tracking and the trace ring buffer are DEFAULT ON even when the whole
 * `observability:` block is absent — spec ABSENCE is NOT `off`. An EXPLICIT
 * opt-out (`cost: { enabled: false }` / `trace: { level: off }`) wins. So the
 * lowering carries only what the spec declares (absent sub-block ⇒ absent IR
 * key ⇒ the emitter applies the default), and the presence of an explicit
 * `enabled: false` / `level: off` is what turns a subscriber off.
 *
 *   - `trace.level`: `off` (no ring buffer, no printer) | `ring` (ring buffer
 *     only, the DEFAULT) | `pretty` (ring + colorised stderr printer) | `json`
 *     (ring + JSON-Lines printer). Absent ⇒ `ring`.
 *   - `metrics.enabled`: attach the metrics-collector subscriber. Opt-IN —
 *     absent ⇒ off.
 *   - `cost.enabled`: attach the cost-tracker subscriber. DEFAULT ON — absent
 *     ⇒ on; set `false` to suppress cost accrual entirely.
 *   - `alerts.enabled`: arm the alert watchdog. Opt-IN — absent ⇒ off.
 *   - `incidents.enabled`: arm incident capture. Opt-IN — absent ⇒ off.
 *   - `otel.endpoint`: OTLP exporter endpoint (e.g. `http://localhost:4318`).
 *     Absent ⇒ no OTel export. Carried verbatim (a `$VAR` value is the
 *     emitter's to resolve).
 *
 * Every feature toggle carries a `.default(true)` on `enabled` so a bare
 * `metrics: {}` reads as "on"; the ABSENT-block default (opt-in features off,
 * cost/ring on) is applied downstream, not here. `.strict()` so a typo'd
 * sub-key fails the build.
 */
const observabilityToggle = z.object({ enabled: z.boolean().default(true) }).strict();

const observabilityTraceBlock = z
  .object({ level: z.enum(["off", "ring", "pretty", "json"]).default("ring") })
  .strict();

const observabilityOtelBlock = z.object({ endpoint: z.string().min(1).optional() }).strict();

const observabilityBlock = z
  .object({
    slo: sloBlock.optional(),
    // Loop contract 0.4 (Batch C, G26) — subscriber/exporter controls.
    trace: observabilityTraceBlock.optional(),
    metrics: observabilityToggle.optional(),
    cost: observabilityToggle.optional(),
    alerts: observabilityToggle.optional(),
    incidents: observabilityToggle.optional(),
    otel: observabilityOtelBlock.optional(),
  })
  .strict()
  .optional();

/**
 * "Watch me" — the sampled phase-2 judge pass of `crewhaus watchme report`,
 * the ONE model-spending analysis phase. Absent ⇒ deterministic-only reports
 * (the field defaults below still resolve at lower time, so a budgeted judge
 * always names a model).
 */
const watchmeJudgeBlock = z
  .object({
    /** Judge model for the sampled phase-2 quality pass. Refused at runtime
     *  if unpriced (dream-engine pattern) — the budget cap must be
     *  enforceable. */
    model: z.string().min(1).default("claude-haiku-4-5"),
    /** Fraction of ungraded turns escalated to the judge. */
    sample_rate: z.number().min(0).max(1).default(0.15),
    /** Per-report spend cap. 0 (default) = deterministic-only reports. */
    budget_usd: z.number().min(0).default(0),
  })
  .strict();

/**
 * "Watch me" — observe this harness's interactions and learn from them
 * (design/watch-me.md). Presence turns on the live capture tap; `crewhaus
 * watchme report` distills the watched sessions post-hoc. Carried on the
 * three interactive-loop shapes (cli, channel, managed); the strict unions
 * reject the key loudly elsewhere (research/crew are a named deferral,
 * design/watch-me.md §13.1).
 *
 * Deliberately a SIBLING of `observability:`, not a sub-key of it:
 * observability controls the generic telemetry subscribers (ring buffer,
 * printers, metrics, cost, alerts, otel) while watchme is a learning feature
 * with its own durable store and spec-synthesis outputs. Capture is
 * INDEPENDENT of `observability.trace.level` — that knob controls the ring
 * buffer + printers only, never the watchme tap.
 *
 * Every knob defaults, so a bare `watchme: {}` is a complete declaration.
 * NO `watchme.*` path is optimizer-tunable — see the exclusion note beside
 * OPTIMIZABLE_PATHS in `@crewhaus/spec-patch`.
 */
const watchmeBlock = z
  .object({
    enabled: z.boolean().default(true),
    /** "full" = write the .events.jsonl trace sibling; "mirrors" = rely on the
     *  default-on advisor mirrors only (retro-analysis grade, no extra file). */
    capture: z.enum(["full", "mirrors"]).default("full"),
    judge: watchmeJudgeBlock.optional(),
    /** "user" additionally registers this harness in the global registry at run time. */
    scope: z.enum(["harness", "user"]).default("harness"),
    /** Publish redacted distilled findings to the wiki/Thredz at report time. */
    share: z.boolean().default(false),
  })
  .strict()
  .optional();

/**
 * 0.8.0 (design/0.8.0-provability-release.md §2–§3) — the provability ladder's
 * rungs, lowest first. `off` is the explicit opt-out: it lowers to NO IR key,
 * exactly like an absent block (§4.3). The order is the ladder's total order
 * (a higher rung's evidence satisfies a lower floor), so it doubles as the
 * comparison table `crewhaus lint` reads.
 */
export const SPEC_PROVABILITY_LEVELS = ["off", "cited", "grounded", "checked", "proven"] as const;

const provabilityLevel = z
  .enum(SPEC_PROVABILITY_LEVELS, {
    // Only the object form can omit it (the block itself is optional), so
    // say what an author who left it out most likely meant.
    required_error:
      "the object form must say which rung it sets (off | cited | grounded | checked | proven); an absent provability: block is off",
  })
  .describe(
    "the floor every claim in an answer must meet: off | cited (a defined [n] source) | grounded (the source's body was read this run and holds the claim) | checked (a tool:<toolUseId> result that contains the value) | proven (a proof:prf_… artifact a checker accepted)",
  );

/**
 * 0.8.0 (design §3, §6.1) — one `sources.allow` / `sources.deny` entry is a
 * HOST glob, matched against the host of a cited URL: `*` (any host),
 * `*.<host>` (that host's subdomains) or an exact host (`arxiv.org`, an IPv4
 * literal). Anything else is refused at parse, because an entry written as a
 * URL (`https://evil.example/`), with a port or with a path can never equal a
 * host: on `deny` it fails OPEN (the block the author wrote never fires) and
 * on `allow` it fails every citation closed. Hosts are case-insensitive, so
 * the pattern is too; the compiler lowers each entry to lowercase. A
 * non-ASCII host is written in its punycode (`xn--…`) form, the form a
 * parsed URL's host takes.
 */
const PROVABILITY_HOST_GLOB = /^(?:\*|(?:\*\.)?[a-z0-9_-]+(?:\.[a-z0-9_-]+)*)$/i;

function provabilityHostGlobs(list: "allow" | "deny") {
  return z.array(
    z
      .string()
      .min(1)
      .refine(
        (entry) => PROVABILITY_HOST_GLOB.test(entry),
        (entry) => ({
          message: `${JSON.stringify(entry)} is not a host glob — ${list} entries are a host (arxiv.org), *.<host> (*.gov) or *, with no scheme, port, path or spaces`,
        }),
      ),
  );
}

/** design §3 `sources:` — the cited rung's allowlist. NOT optimizable (an allowlist is policy). */
const provabilitySourcesBlock = z
  .object({
    allow: provabilityHostGlobs("allow")
      .optional()
      .describe(
        "host globs a cited URL must match (e.g. *.gov, arxiv.org); absent = any public host",
      ),
    deny: provabilityHostGlobs("deny")
      .optional()
      .describe("host globs a cited URL must not match; deny wins over allow"),
    bibliographic: z
      .boolean()
      .optional()
      .describe("accept un-locatable free-text references at the cited rung (default false)"),
    resolve: z
      .enum(["off", "head"])
      .optional()
      .describe(
        "reachability check at gate time: off (default) or one guarded HEAD request per distinct URL",
      ),
  })
  .strict()
  .describe("which sources a citation may name (the cited rung)");

/** design §3 `grounded:` — how close the claim's words must sit in the source body. */
const provabilityGroundedBlock = z
  .object({
    coverage: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe("per-claim content-token coverage required inside one window (default 0.8)"),
    window_tokens: z
      .number()
      .int()
      .min(4)
      .max(2000)
      .optional()
      .describe("how far apart, in tokens, the claim's words may sit in the source (default 60)"),
    independent: z
      .number()
      .int()
      .min(1)
      .max(5)
      .optional()
      .describe(
        "distinct origins (eTLD+1 or distinct files) each claim needs; 2 = corroborated (default 1)",
      ),
  })
  .strict()
  .describe("the grounded rung: the claim's words inside a body this run read");

/** design §3 `execution:` — the checked rung. */
const provabilityExecutionBlock = z
  .object({
    allow: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "tools whose results count as execution evidence — tool keys, exact tool names, or the tools: category grammar (all-<category>, -<tool>, -all-<category>), expanded at compile time (default [all-compute, all-verify, -goldenUpdate])",
      ),
    replay: z
      .boolean()
      .optional()
      .describe(
        "re-run pure tools with the logged input and compare output digests (default true)",
      ),
    max_replays: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe("replays per turn (default 20)"),
  })
  .strict()
  .describe("the checked rung: claims bound to tool:<toolUseId> results");

const PROVABILITY_CHECKERS = ["builtin", "smt", "lean4"] as const;

/** design §3 `formal:` — the proven rung. */
const provabilityFormalBlock = z
  .object({
    checkers: z
      .array(z.enum(PROVABILITY_CHECKERS))
      .min(1)
      .refine((list) => new Set(list).size === list.length, {
        message: "provability.formal.checkers lists a checker twice — each checker appears once",
      })
      .optional()
      .describe(
        "proof checkers in preference order: builtin (in-process) | smt | lean4 (sandboxed); builtin is always available and is added last when the list leaves it out (default [builtin, smt])",
      ),
    image: z
      .string({
        // design §3's example writes `image: null` for "no override"; the
        // key is simply omitted for that, and the message says so.
        invalid_type_error:
          "expected a sandbox image name; omit the key to use the checker's default image",
      })
      .min(1)
      .optional()
      .describe(
        "image override for the lean4 checker only (e.g. a Mathlib-equipped lean image); smt always runs the curated Z3 image, so without lean4 in checkers this is unused",
      ),
    forbid: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "tokens the lean4 pre-scan refuses in a proof (default [sorry, axiom, native_decide])",
      ),
    timeout_ms: z
      .number()
      .int()
      .min(1000)
      .max(600_000)
      .optional()
      .describe("per-check budget in milliseconds (default 30000)"),
  })
  .strict()
  .describe("the proven rung: claims bound to proof:prf_… artifacts a checker accepted");

/** design §3 / §6.2 `judge:` — the optional paraphrase waiver; absent = zero model spend. */
const provabilityJudgeBlock = z
  .object({
    model: z
      .string()
      .min(1)
      .describe(
        "the waiver judge's model id or $profile; metered as role judge under budget.judge_share",
      ),
    /**
     * Silences the `provability-self-judge` lint (the judge-independence
     * rule). Never optimizer-tunable: it is a measurement-integrity waiver,
     * not a quality knob — the `evaluation.allow_self_judge` precedent.
     */
    allow_self_judge: z
      .boolean()
      .optional()
      .describe(
        "accept a waiver judge that is also the agent's serving model (silences the provability-self-judge lint)",
      ),
  })
  .strict()
  .describe(
    "optional model waiver for a paraphrase miss at the grounded rung; it can only waive that one sub-check, never raise a rung",
  );

/**
 * 0.8.0 — the message `parseSpec` (and so `crewhaus compile`, `run` and
 * `lint`) prints when the `provability:` union fails as a whole. zod reports a
 * union's own message ("Invalid input" by default), and an enum or type error
 * inside the object form fails the union as a whole, so without this every
 * such typo (`on_fail: retries`, `formal: { checkers: [z3] }`,
 * `execution: { replay: "yes" }`) printed one generic line that never named
 * the key. For an object it now names every failing key with its own message,
 * from the branch `parseSpecIssues` reports ({@link plausibleUnionBranch}),
 * so the two cannot disagree about which field is wrong. Range errors and
 * unknown keys never reach here: they leave the object branch dirty rather
 * than failed, and zod reports them with their own paths.
 */
function provabilityUnionError(
  issue: z.ZodIssueOptionalMessage,
  ctx: z.ErrorMapCtx,
): { message: string } {
  if (issue.code !== z.ZodIssueCode.invalid_union) return { message: ctx.defaultError };
  const data: unknown = ctx.data;
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    const branch = plausibleUnionBranch(issue.unionErrors, issue.path);
    const inner = branch === undefined ? [] : zodIssuesToSpecIssues(branch.issues);
    if (inner.length > 0) {
      return { message: inner.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
    }
  }
  // `null` first: `typeof null` is "object", and an empty `provability:` key
  // (every child commented out) parses to null, so without this the message
  // said it wanted an object and then that it received one.
  const received =
    data === null
      ? "nothing (an empty provability: key)"
      : typeof data === "string"
        ? JSON.stringify(data)
        : Array.isArray(data)
          ? "a list"
          : typeof data;
  return {
    message: `expected a rung name (off | cited | grounded | checked | proven) or an object { level: <rung>, … }, received ${received}`,
  };
}

/**
 * 0.8.0 (design §3) — the `provability:` block. A string shorthand sets the
 * floor and takes every default (`provability: grounded` ≡
 * `{ level: grounded }`); the object form is `.strict()` throughout so a
 * typo'd key fails the build. `level` is REQUIRED in the object form: a block
 * that configures the gate without saying how high it sits is a mistake, not
 * an implicit `off`.
 *
 * Every knob defaults (the compiler resolves them, §4.2), so the shorthand is
 * a complete declaration. Carried on cli, channel, managed, research and crew
 * (crew with an `accepted-but-unwired` warning, §8); the strict unions reject
 * it on graph, workflow, pipeline, batch, voice, browser, eval, onchain and
 * onchain-game — dead config fails loudly there.
 *
 * Parse-time invariants live in `crossFieldIssues()` (appended last):
 * `on_fail: escalate` without `agent.model_pool` on the interactive shapes,
 * and an unknown `judge.model` profile. The softer findings — no tool that can
 * read a source at `level ≥ grounded`, sandbox-only checkers, an inert
 * `level: off` block, a `formal.image` no lean4 checker runs, a self-judging
 * waiver — are `crewhaus lint` rules and compile warnings, never parse
 * errors: each describes a spec that is valid, just unlikely to do what its
 * author meant.
 */
const provabilityObject = z
  .object({
    level: provabilityLevel,
    on_fail: z
      .enum(["retry", "halt", "note", "escalate"])
      .optional()
      .describe(
        "below-floor behaviour: retry re-prompts with the unmet reasons (default), halt aborts the turn classified, note serves the answer with a visible ✗ footer, escalate re-runs the turn on a stronger model_pool candidate",
      ),
    max_retries: z
      .number()
      .int()
      .min(0)
      .max(5)
      .optional()
      .describe("hard cap on gate-triggered re-runs per turn (default 1)"),
    threshold: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe("fraction of non-assumption claims that must meet the floor (default 1.0)"),
    scope: z
      .enum(["session", "turn"])
      .optional()
      .describe("how far back evidence may come from: the whole session (default) or this turn"),
    assumptions: z
      .enum(["allow", "forbid"])
      .optional()
      .describe("whether [A1]: assume: … bindings are accepted (default allow); always counted"),
    max_assumptions: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("cap on assumptions per answer; absent = uncapped (they are still counted)"),
    render: z
      .enum(["footer", "none", "json"])
      .optional()
      .describe("how the proof bundle shows beside the answer (default footer)"),
    sources: provabilitySourcesBlock.optional(),
    grounded: provabilityGroundedBlock.optional(),
    execution: provabilityExecutionBlock.optional(),
    formal: provabilityFormalBlock.optional(),
    judge: provabilityJudgeBlock.optional(),
    protected: z
      .boolean()
      .optional()
      .describe(
        "the owner's: threshold and grounded.coverage only rise and grounded.window_tokens only falls for the optimizer and automatic apply; loosening needs the owner",
      ),
  })
  .strict();

const provabilityBlock = z
  .union([provabilityLevel, provabilityObject], { errorMap: provabilityUnionError })
  .describe(
    "0.8.0 provability: every claim in an answer must bind to evidence at or above this floor before the answer is served (a rung name is shorthand for { level: <rung> })",
  )
  .optional();

/**
 * Section 47 — blockchain subsystem blocks (cross-cutting). Any shape may
 * declare any subset of `chains` / `wallets` / `contracts` /
 * `transaction_policy`. Authoring rules:
 *   - `chains[]`: at least one when other blocks are present.
 *   - `wallets[]`: every entry references a declared `chains[].id`.
 *   - `contracts[]`: every entry references a declared `chains[].id`.
 *   - `transaction_policy`: enforced by §47 IR pass at compile time;
 *     entries in `allowed_contracts` must reference declared `contracts[].id`.
 * Per-field semantics mirror the IR variants in `@crewhaus/ir`.
 */
const chainFinalitySchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("confirmations"),
      count: z.number().int().min(0).max(256),
    })
    .strict(),
  z.object({ kind: z.literal("finalized") }).strict(),
  z.object({ kind: z.literal("safe") }).strict(),
]);

const chainBindingSchema = z
  .object({
    id: z.string().min(1),
    kind: z.literal("evm"),
    rpcUrls: z.array(z.string().min(1)).min(1),
    rpcPolicy: z.enum(["single", "quorum", "fallback"]).default("single"),
    finality: chainFinalitySchema,
    reorgTolerant: z.boolean().default(true),
  })
  .strict();

const walletBindingSchema = z
  .object({
    id: z.string().min(1),
    chainId: z.string().min(1),
    custody: z.enum(["user-controlled", "kms", "hsm", "local"]),
    signingPolicy: z
      .enum(["explicit-user-approval", "policy-gated", "automated"])
      .default("explicit-user-approval"),
    keyRef: z.string().min(1).optional(),
  })
  .strict();

const contractBindingSchema = z
  .object({
    id: z.string().min(1),
    chainId: z.string().min(1),
    address: z.string().min(1),
    abiRef: z.string().min(1),
  })
  .strict();

const transactionPolicySchema = z
  .object({
    defaultWriteApproval: z.enum(["required", "policy", "none"]).default("required"),
    maxValueUsd: z.number().positive().optional(),
    // Oracle-free native-token spend ceiling (wei). This is the ONLY value cap
    // wallet-engine can actually enforce — maxValueUsd hard-throws without a
    // price oracle. Decimal or 0x-hex string (parsed via BigInt downstream).
    maxValueWei: z
      .string()
      .regex(
        /^(0x[0-9a-fA-F]+|[0-9]+)$/,
        "maxValueWei must be a wei amount as a decimal or 0x-hex string",
      )
      .optional(),
    allowedContracts: z.array(z.string().min(1)).default([]),
    simulationRequired: z.boolean().default(true),
  })
  .strict();

const chainsBlock = z.array(chainBindingSchema).optional();
const walletsBlock = z.array(walletBindingSchema).optional();
const contractsBlock = z.array(contractBindingSchema).optional();
const transactionPolicyBlock = transactionPolicySchema.optional();

/**
 * Phase 3 §3.3 — CLI banner with optional tagline rotation. When set,
 * BOTH cli surfaces print this banner on cold start — the compiled
 * bundle and `crewhaus run` (which used to ignore the block entirely,
 * making an authored banner invisible to anyone who ran the spec
 * directly). Suppressed under `--resume` / `--continue` so resumed
 * sessions don't re-banner, and under `CREWHAUS_RESUMED=1` for a
 * wrapper re-invoking a compiled bundle. Static mode picks the first
 * tagline; random mode picks one uniformly per startup.
 */
const cliBannerBlock = z
  .object({
    taglineMode: z.enum(["static", "random"]).default("static"),
    taglines: z.array(z.string().min(1)).min(1),
  })
  .strict()
  .optional();

const cliOptionsBlock = z
  .object({
    banner: cliBannerBlock,
    /**
     * Phase 2 M2.2 — TUI mode. `"basic"` is the readline-driven REPL and the
     * only mode. Loop contract 0.4 (Batch F, G81) DROPS the never-implemented
     * `"rich"` (Ink-based) placeholder: it compiled identically to `"basic"`,
     * so it only ever advertised a capability that did not exist. Declaring
     * it now fails the compile with a migration note; a future rich TUI would
     * reintroduce the value when it actually ships.
     */
    tui: z
      .literal("basic", {
        errorMap: () => ({
          message:
            'cli.tui "rich" was never implemented and is dropped in loop-contract 0.4 — remove the `tui:` key (the basic readline REPL is the only mode).',
        }),
      })
      .default("basic"),
  })
  .strict()
  .optional();

/**
 * Phase 3 §3.1 — heartbeat scheduled wake for channel daemons. When
 * present, target-channel-bot emits a setInterval loop that
 * synthesises a heartbeat turn at the configured interval. The
 * `every` field accepts a duration string (e.g. "2h", "30m", "60s").
 * `instructions` is what the runtime sends as the synthetic user
 * message at each tick; pair with HEARTBEAT.md in cwd for richer
 * playbook reads.
 */
const heartbeatBlock = z
  .object({
    every: z
      .string()
      .regex(
        DURATION_REGEX,
        'heartbeat.every must be a duration like "1d", "2h", "30m", "60s", or "500ms"',
      ),
    instructions: z.string().min(1),
  })
  .strict()
  .optional();

/**
 * Loop contract 0.4 (Batch F, temporal contract / G84 schedule half) — a
 * `schedule:` block on the daemon-able shapes (channel / managed / batch): a
 * cron OR interval wake trigger, lowered into the emitted daemon's wake loop
 * by the temporal downstream. `jitter` (a duration) spreads a random +/- delay
 * across the trigger so a fleet of identical daemons doesn't stampede on the
 * boundary; `instructions` is the synthetic prompt each wake runs (the
 * heartbeat contract, generalised past the fixed interval to a cron). Exactly
 * one of the two `kind`s — the discriminated union makes the required field
 * per kind (`cron` vs `every`) a type error to omit.
 *
 * Unlike `heartbeat` (channel-only, interval-only), `schedule` is the general
 * temporal surface: it accepts a cron expression AND rides the `runs resume`
 * rehydration path, so an interrupted scheduled run resumes exactly-once.
 *
 * Two forms (#514): this one object, armed as the control lane `schedule`, or
 * a list of one to eight such objects each with a `name`, each armed as its own
 * lane `schedule:<name>` (#513). `instructions`, `jitter` and `timezone` (cron
 * only) mean the same per lane. The list form lives in `blocks/schedule.ts`.
 */
// A 5- or 6-field cron expression (minute-granularity, optional seconds/year).
// Field validity beyond the char class is the daemon's cron parser's job.
const CRON_REGEX = /^[0-9*\/,\-?LW#]+(?:\s+[0-9*\/,\-?LW#]+){4,5}$/;

const scheduleJitter = z
  .string()
  .regex(DURATION_REGEX, 'schedule.jitter must be a duration like "30s", "5m", or "500ms"');

const scheduleCatchUp = z.enum(["once", "skip"], {
  errorMap: () => ({ message: 'schedule.catch_up must be "once" or "skip"' }),
});

const scheduleCronBlock = z
  .object({
    kind: z.literal("cron"),
    cron: z
      .string()
      .regex(
        CRON_REGEX,
        'schedule.cron must be a 5- or 6-field cron expression, e.g. "0 */6 * * *"',
      ),
    /** IANA tz name the cron is evaluated in (e.g. "America/New_York"). */
    timezone: z.string().min(1).optional(),
    jitter: scheduleJitter.optional(),
    /** Ticks missed while the daemon was down: `once` runs one wake at start, `skip` runs none. */
    catch_up: scheduleCatchUp.optional(),
    instructions: z.string().min(1).optional(),
  })
  .strict();

const scheduleIntervalBlock = z
  .object({
    kind: z.literal("interval"),
    every: z
      .string()
      .regex(DURATION_REGEX, 'schedule.every must be a duration like "6h", "30m", or "60s"'),
    jitter: scheduleJitter.optional(),
    catch_up: scheduleCatchUp.optional(),
    instructions: z.string().min(1).optional(),
  })
  .strict();

const scheduleBlock = scheduleBlockFrom(scheduleCronBlock, scheduleIntervalBlock);

/**
 * Phase 3 §3.4 — channel daemon control-UI gateway. When set, the
 * compiled daemon spawns a second HTTP listener on `port` that serves
 * a status endpoint (and, when `ui: true`, a minimal dashboard).
 * Mirrors OpenClaw's Gateway control plane in concept; ours starts
 * minimal and is intended to host packaged Studio UI in a follow-up.
 */
const channelGatewayBlock = z
  .object({
    port: z.number().int().min(1).max(65535),
    ui: z.boolean().default(false),
  })
  .strict()
  .optional();

/**
 * Item 1 (G30) — the `expose:` block: project THIS compiled bundle's turn
 * function as an MCP server so Claude Code / IDEs / other CrewHaus runtimes
 * can call the whole agent as a tool. Carried on the serving shapes
 * (cli/channel/managed).
 *
 *   - `mcp.transport`: `stdio` (a spawned stdio MCP server — the
 *     `crewhaus serve --mcp` path) or `sse` (an HTTP+SSE endpoint; SSE-backed
 *     exposure rides the gateway-server tenancy/budgets where the shape has
 *     them).
 *   - `mcp.tools`: `chat` (DEFAULT — one primary invoke tool taking
 *     `{ message }` and returning the final assistant text) or `per-subagent`
 *     (that primary tool PLUS one tool per declared sub-agent). `per-subagent`
 *     needs sub-agents to project — enforced cross-field in `parseSpec`.
 *
 * Omitted entirely → the bundle is not exposed as an MCP server (the default).
 */
const exposeBlock = z
  .object({
    mcp: z
      .object({
        transport: z.enum(["stdio", "sse"]),
        tools: z.enum(["chat", "per-subagent"]).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .optional();

/**
 * The `cf_worker:` block (cli, workflow and graph): settings only a
 * Cloudflare Worker build (`crewhaus compile --emit-as cf-worker`) reads.
 *
 *   - `public_chat: true` serves the worker's `POST /chat` without the
 *     `CHAT_TOKEN` bearer, so anyone who finds its URL can run the agent on
 *     its `ANTHROPIC_API_KEY` and its tools. Absent or `false`, every `/chat`
 *     request needs the bearer.
 *
 * Who may call a deployed worker is the owner's decision: the optimizer never
 * changes it (`OPTIMIZER_REFUSED_LEAVES` in spec-patch), and the edge compile
 * warns when `public_chat` is set. A local bundle has no `/chat`, so a local
 * build is the same with or without the block. Every other shape refuses it.
 */
const cfWorkerBlock = z
  .object({
    public_chat: z
      .boolean()
      .optional()
      .describe(
        "Cloudflare Worker builds (--emit-as cf-worker) only: public_chat: true serves POST /chat without the CHAT_TOKEN bearer",
      ),
  })
  .strict()
  .optional()
  .describe(
    "settings only a Cloudflare Worker build (--emit-as cf-worker) reads; without public_chat: true, POST /chat needs the CHAT_TOKEN bearer",
  );

const cliSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    repositories: repositoriesBlock,
    target: z.literal("cli"),
    // 0.6.0 §4.1 — the model-profile registry (all 14 shapes).
    models: modelsBlock,
    agent: z
      .object({
        model: z.string().min(1),
        instructions: z.string().min(1),
        // Model max OUTPUT tokens for one turn. Optional; when omitted the
        // runtime default applies. Raise it for turns that emit large
        // multi-file edits so the model isn't cut off mid-`tool_use`.
        max_tokens: z.number().int().positive().optional(),
        // Loop contract 0.4 (Batch A) — extended-thinking selector.
        thinking: thinkingBlock,
        // 0.6.0 §4.1 — sampling temperature (exclusive with thinking).
        temperature: temperatureField,
        // Loop contract 0.4 (Batch A) — stream partial output tokens.
        // Optional; absent means false (the cli-shape default).
        streaming: z.boolean().optional(),
        // Loop contract 0.4 (Batch A) — per-tool rate limits.
        rate_limits: rateLimitsBlock,
        // Item 22 — provider failover chain (see modelFallbacksBlock docs).
        model_fallbacks: modelFallbacksBlock,
        circuit_breaker: circuitBreakerBlock,
        // Item 26 — opt-in two-tier turn-difficulty router.
        model_tiers: modelTiersBlock,
        // Adaptive model routing — N-candidate pool with a selection policy.
        model_pool: modelPoolBlock,
        sub_agents: subAgentsBlock,
      })
      .strict()
      .superRefine(refineModelSelection),
    tools: z.array(z.string().min(1)).optional(),
    tool_config: toolConfigBlock,
    mcp_servers: mcpServersBlock,
    permissions: permissionsBlock,
    compaction: compactionBlock,
    security: securityBlock,
    failure_taxonomy: failureTaxonomyBlock,
    budget: budgetBlock,
    limits: limitsBlock,
    hooks: hooksBlock,
    // Batch G — expose the bundle as an MCP server (G30) + load marketplace
    // plugins at boot (G32).
    expose: exposeBlock,
    plugins: pluginsBlock,
    // Loop contract 0.4 (Batch B, G02) — in-loop output evaluation.
    evaluation: evaluationBlock,
    // 0.8.0 (design §3) — the provability ladder, gated beside evaluation.
    provability: provabilityBlock,
    feedback: feedbackBlock,
    memory: memoryBlock,
    // Loop contract 0.4 (Batch E, G22) — agent-shape RAG over doc sources.
    knowledge: knowledgeBlock,
    continuity: continuityBlock,
    thredz: thredzBlock,
    learning: learningBlock,
    observability: observabilityBlock,
    // "Watch me" — observe-and-learn (sibling of observability, see watchmeBlock).
    watchme: watchmeBlock,
    cli: cliOptionsBlock,
    chains: chainsBlock,
    wallets: walletsBlock,
    contracts: contractsBlock,
    transaction_policy: transactionPolicyBlock,
    cf_worker: cfWorkerBlock,
  })
  .strict();

const workflowStepSchema = z
  .object({
    name: safeName,
    instructions: z.string().min(1),
    model: z.string().min(1).optional(),
    // Model max OUTPUT tokens for this step's turn (mirrors cli
    // `agent.max_tokens`). Optional; runtime default when omitted.
    max_tokens: z.number().int().positive().optional(),
    // Loop contract 0.4 (Batch A) — per-step extended-thinking selector.
    thinking: thinkingBlock,
    // 0.6.0 §4.1 — sampling temperature (exclusive with thinking).
    temperature: temperatureField,
    tools: z.array(z.string().min(1)).optional(),
    tool_config: toolConfigBlock,
    // Item 9 (G37) — per-step model routing, adopting the cli agent block's
    // pooled pattern verbatim: ordered failover + breaker tuning + two-tier
    // router + N-candidate pool, sharing the one mutual-exclusion rule via
    // `refineModelSelection`. A PolicyRouter decides per step against the
    // shared routing-store scoreboard. Omitted → the step's single
    // (`step.model ?? workflow.model`) model, byte-identical bundles.
    model_fallbacks: modelFallbacksBlock,
    circuit_breaker: circuitBreakerBlock,
    model_tiers: modelTiersBlock,
    model_pool: modelPoolBlock,
  })
  .strict()
  .superRefine(refineModelSelection);

/**
 * Loop contract 0.4 (Batch B, G02) — the `kind: "judge"` workflow-step
 * variant: a gate over the PREVIOUS step's output (see
 * {@link judgeGateBlock}). Judge steps run no agent turn of their own, so
 * they carry no instructions/tools — only the gate config. A judge step
 * cannot be the first step (there is no previous output to gate; enforced
 * in `parseSpec`). Regular steps stay exactly as before (no `kind` key).
 */
const workflowJudgeStepSchema = z
  .object({
    name: safeName,
    kind: z.literal("judge"),
    judge: judgeGateBlock,
  })
  .strict()
  .describe("judge gate step: scores the previous step's output instead of running an agent turn");

const workflowAnyStepSchema = z.union([workflowStepSchema, workflowJudgeStepSchema]);

const workflowSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    repositories: repositoriesBlock,
    target: z.literal("workflow"),
    models: modelsBlock,
    model: z.string().min(1),
    steps: z.array(workflowAnyStepSchema).min(1),
    mcp_servers: mcpServersBlock,
    permissions: permissionsBlock,
    compaction: compactionBlock,
    failure_taxonomy: failureTaxonomyBlock,
    budget: budgetBlock,
    limits: limitsBlock,
    hooks: hooksBlock,
    // v0.3.0 — carried but not emit-wired in 0.3.0 (ignored-note comment in
    // the generated bundle; NOT default-on here).
    continuity: continuityBlock,
    chains: chainsBlock,
    wallets: walletsBlock,
    contracts: contractsBlock,
    transaction_policy: transactionPolicyBlock,
    cf_worker: cfWorkerBlock,
  })
  .strict();

// Channel target (Section 12). Secret fields (botToken/signingSecret/appToken)
// are kept as plain strings here; the compiler's `lower()` rewrites strings
// matching `$VAR_NAME` into env-var references in the IR so the compiled
// bundle reads `process.env.VAR_NAME` at runtime instead of embedding secrets.
const slackChannelSchema = z
  .object({
    botToken: z.string().min(1),
    signingSecret: z.string().min(1),
    // Reserved for a future Socket Mode listener. The v0 webhook daemon parses
    // and carries this field but does not use it, so it is documented as
    // reserved rather than implying an unimplemented requirement.
    appToken: z
      .string()
      .min(1)
      .optional()
      .describe(
        "reserved for a future Socket Mode path; parsed but unused by the v0 webhook daemon",
      ),
  })
  .strict();

const telegramChannelSchema = z
  .object({
    botToken: z.string().min(1),
    secretToken: z.string().min(1),
  })
  .strict();

const discordChannelSchema = z
  .object({
    applicationId: z.string().min(1),
    botToken: z.string().min(1),
    publicKeyHex: z.string().min(1),
  })
  .strict();

const whatsappChannelSchema = z
  .object({
    phoneNumberId: z.string().min(1),
    accessToken: z.string().min(1),
    appSecret: z.string().min(1),
    // The token Meta presents on the GET callback-URL verification handshake
    // (`hub.verify_token`). Optional: a daemon serving an already-verified
    // subscription does not need it, and without it the handshake fails
    // closed rather than echoing an unauthenticated challenge.
    verifyToken: z
      .string()
      .min(1)
      .optional()
      .describe(
        "shared token echoed back on Meta's GET callback-URL verification handshake; required to verify a new webhook subscription",
      ),
  })
  .strict();

const imessageChannelSchema = z
  .object({
    chatDbPath: z.string().min(1).optional(),
    cursorPath: z.string().min(1).optional(),
  })
  .strict();

const channelsBlock = z
  .object({
    slack: slackChannelSchema.optional(),
    telegram: telegramChannelSchema.optional(),
    discord: discordChannelSchema.optional(),
    whatsapp: whatsappChannelSchema.optional(),
    imessage: imessageChannelSchema.optional(),
  })
  .strict()
  .refine(
    (c) =>
      c.slack !== undefined ||
      c.telegram !== undefined ||
      c.discord !== undefined ||
      c.whatsapp !== undefined ||
      c.imessage !== undefined,
    {
      message:
        "channels block requires at least one channel (slack | telegram | discord | whatsapp | imessage)",
    },
  );

const routingBlock = z
  .object({
    sessionKey: z.enum(["thread", "user", "channel"]),
  })
  .strict();

const channelAgentSchema = z
  .object({
    model: z.string().min(1),
    instructions: z.string().min(1),
    // Model max OUTPUT tokens for one turn (mirrors cli `agent.max_tokens`).
    // Optional; runtime default when omitted.
    max_tokens: z.number().int().positive().optional(),
    // Loop contract 0.4 (Batch A) — extended-thinking selector.
    thinking: thinkingBlock,
    // 0.6.0 §4.1 — sampling temperature (exclusive with thinking).
    temperature: temperatureField,
    // Loop contract 0.4 (Batch A) — per-tool rate limits.
    rate_limits: rateLimitsBlock,
    // Item 22 — provider failover chain (see modelFallbacksBlock docs).
    model_fallbacks: modelFallbacksBlock,
    circuit_breaker: circuitBreakerBlock,
    // Item 26 — opt-in two-tier turn-difficulty router.
    model_tiers: modelTiersBlock,
    // Adaptive model routing — N-candidate pool with a selection policy.
    model_pool: modelPoolBlock,
    tools: z.array(z.string().min(1)).optional(),
    tool_config: toolConfigBlock,
    sub_agents: subAgentsBlock,
  })
  .strict()
  .superRefine(refineModelSelection);

const channelSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    repositories: repositoriesBlock,
    target: z.literal("channel"),
    models: modelsBlock,
    agent: channelAgentSchema,
    channels: channelsBlock,
    routing: routingBlock,
    mcp_servers: mcpServersBlock,
    permissions: permissionsBlock,
    compaction: compactionBlock,
    failure_taxonomy: failureTaxonomyBlock,
    budget: budgetBlock,
    limits: limitsBlock,
    hooks: hooksBlock,
    // Batch G — expose the daemon's turn as an MCP server (G30) + load
    // marketplace plugins at boot (G32).
    expose: exposeBlock,
    plugins: pluginsBlock,
    // Loop contract 0.4 (Batch B, G02) — in-loop output evaluation.
    evaluation: evaluationBlock,
    // 0.8.0 (design §3) — the provability ladder, gated beside evaluation.
    provability: provabilityBlock,
    feedback: feedbackBlock,
    memory: memoryBlock,
    // Loop contract 0.4 (Batch E, G22) — agent-shape RAG over doc sources.
    knowledge: knowledgeBlock,
    continuity: continuityBlock,
    thredz: thredzBlock,
    learning: learningBlock,
    observability: observabilityBlock,
    // "Watch me" — observe-and-learn (sibling of observability, see watchmeBlock).
    watchme: watchmeBlock,
    heartbeat: heartbeatBlock,
    // Loop contract 0.4 (Batch F) — cron/interval wake trigger (the general
    // temporal surface beside the interval-only `heartbeat`).
    schedule: scheduleBlock,
    gateway: channelGatewayBlock,
    chains: chainsBlock,
    wallets: walletsBlock,
    contracts: contractsBlock,
    transaction_policy: transactionPolicyBlock,
  })
  .strict();

// Graph target (Section 19) — stateful DAG runtime. Nodes are LLM-backed
// invocations; edges link nodes; HITL pauses interrupt the run on
// `requestApproval()`. Each node may have its own model + tools.
const graphNodeSchema = z
  .object({
    instructions: z.string().min(1),
    model: z.string().min(1).optional(),
    // Model max OUTPUT tokens for this node's turn (mirrors cli
    // `agent.max_tokens`). Optional; runtime default when omitted.
    max_tokens: z.number().int().positive().optional(),
    // Loop contract 0.4 (Batch A) — per-node extended-thinking selector.
    thinking: thinkingBlock,
    // 0.6.0 §4.1 — sampling temperature (exclusive with thinking).
    temperature: temperatureField,
    tools: z.array(z.string().min(1)).optional(),
    tool_config: toolConfigBlock,
    // 0.6.0 §7.7 — per-node model routing (graph nodes carried NO routing
    // before 0.6.0): the cli agent block's pooled pattern verbatim, sharing
    // the one mutual-exclusion rule via `refineModelSelection`. Omitted →
    // the node's single (`node.model ?? graph.model`) model, byte-identical
    // bundles.
    model_fallbacks: modelFallbacksBlock,
    circuit_breaker: circuitBreakerBlock,
    model_tiers: modelTiersBlock,
    model_pool: modelPoolBlock,
    /**
     * A human approval gate on this node, and a PRE-condition: the node
     * calls `ctx.requestApproval(prompt)` BEFORE its model turn, so the
     * prompt is answered against the UPSTREAM state (which the `hitl_pause`
     * event and the bundle's pause report both print) and no tokens are
     * spent until the human answers. The engine pauses, persists a
     * checkpoint, and waits for `resume(checkpointId, decision)` from the
     * operator/CLI; the resumed run replays this node from the top and
     * makes its FIRST model call.
     *
     * The decision string is recorded at `state["<node>_decision"]`, which
     * every downstream node reads as part of the upstream state. (NOTE:
     * `edges[].when.key` cannot name it yet — that key must name a declared
     * node; see the `graphEdgeWhenSchema` note below.) A rejecting decision
     * — `reject`, `no`, `deny`, `decline`, `abort`, `cancel`, `stop`, `veto`
     * (trimmed, case-insensitive) — cancels this node's turn entirely, so
     * the node records only its decision and no output; any other string,
     * including free text, approves it. To halt the run on a rejection,
     * guard the node's outgoing edge with `when: { key: <node>, exists:
     * true }` — a cancelled node records no output, so no edge matches.
     *
     * To have a human approve a node's OWN output, put the gate on the
     * DOWNSTREAM node: its upstream state is exactly that output.
     */
    hitl: z
      .object({
        prompt: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine(refineModelSelection);

/**
 * Loop contract 0.4 (Batch B, G02) — the `kind: "judge"` graph-node
 * variant: a gate over the node's UPSTREAM output (see
 * {@link judgeGateBlock}). Judge nodes run no agent turn of their own, so
 * they carry no instructions/tools — only the gate config. The graph entry
 * cannot be a judge node (there is no upstream output to gate; enforced in
 * `parseSpec`). Regular nodes stay exactly as before (no `kind` key).
 */
const graphJudgeNodeSchema = z
  .object({
    kind: z.literal("judge"),
    judge: judgeGateBlock,
  })
  .strict()
  .describe("judge gate node: scores the upstream node's output instead of running an agent turn");

const graphAnyNodeSchema = z.union([graphNodeSchema, graphJudgeNodeSchema]);

/**
 * Loop contract 0.4 (Batch A) — declarative edge predicate over the graph's
 * shared state. The generated graph state is a plain record where each node
 * writes its reply under its own name (`state["<nodeName>"]`), so `key`
 * names the upstream NODE whose recorded output the predicate reads
 * (cross-validated against `nodes` in `parseSpec`). Exactly ONE test form
 * must be declared (enforced by superRefine):
 *
 *   - `equals` — take the edge when `state[key] === equals` (string/number/
 *     boolean strict equality).
 *   - `exists: true` — take the edge when `state[key] !== undefined` (the
 *     node has produced output — which, for a `hitl:` node, is FALSE when
 *     the operator rejected the gate, since a rejected node records only
 *     `state["<node>_decision"]`).
 *
 * GAP (unchanged by the pre-condition HITL fix): `key` may not yet name a
 * hitl node's `<node>_decision` record — the cross-check below pins it to a
 * declared node name, so a rejection can be observed via `exists` on the
 * node itself but not matched on the decision string. Widening it means
 * touching the three mirrored checks (this one, ir-passes' graph
 * wellformedness, target-graph's validateGraph).
 *
 * Lowered to `IrGraphEdge.when` and emitted as a graph-engine
 * `EdgeCondition` (`(state) => state[key] === equals` / `!== undefined`).
 * The engine evaluates edges in declaration order and takes the first
 * match; an edge without `when` matches unconditionally.
 */
const graphEdgeWhenSchema = z
  .object({
    key: z.string().min(1),
    equals: z.union([z.string(), z.number(), z.boolean()]).optional(),
    exists: z.literal(true).optional(),
  })
  .strict()
  .superRefine((w, ctx) => {
    const forms = (w.equals !== undefined ? 1 : 0) + (w.exists !== undefined ? 1 : 0);
    if (forms !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "edge when requires exactly one of equals (value test) or exists: true",
      });
    }
  });

const graphEdgeSchema = z
  .object({
    from: z.string().min(1),
    to: z.string().min(1),
    when: graphEdgeWhenSchema.optional(),
  })
  .strict();

const graphSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    target: z.literal("graph"),
    models: modelsBlock,
    model: z.string().min(1),
    entry: z.string().min(1),
    nodes: z.record(safeName, graphAnyNodeSchema),
    edges: z.array(graphEdgeSchema).default([]),
    /**
     * Loop contract 0.4 (Batch A) — parallel barrier groups, lowered onto
     * graph-engine's `addParallel`. Each group is >= 2 node names (the
     * engine rejects smaller groups) that execute concurrently when the
     * cursor reaches the group's FIRST member; execution continues from the
     * LAST member's outgoing edge. Node names are cross-validated against
     * `nodes` in `parseSpec`.
     */
    parallel: z.array(z.array(z.string().min(1)).min(2)).optional(),
    permissions: permissionsBlock,
    compaction: compactionBlock,
    failure_taxonomy: failureTaxonomyBlock,
    budget: budgetBlock,
    limits: limitsBlock,
    hooks: hooksBlock,
    chains: chainsBlock,
    wallets: walletsBlock,
    contracts: contractsBlock,
    transaction_policy: transactionPolicyBlock,
    cf_worker: cfWorkerBlock,
  })
  .strict();

// Managed daemon target (Section 20). Multi-tenant gateway with
// per-tenant budgets + policy overrides; emitted bundle is daemon.ts +
// agent.ts. Authentication is HS256 JWT — the signing secret enters
// via env at boot, not via the spec.
const managedTenantSchema = z
  .object({
    id: z.string().min(1),
    budget: z
      .object({
        maxInputTokens: z.number().int().positive(),
        maxOutputTokens: z.number().int().positive(),
      })
      .strict(),
  })
  .strict();

const managedAgentSchema = z
  .object({
    model: z.string().min(1),
    instructions: z.string().min(1),
    // Model max OUTPUT tokens for one turn (mirrors cli `agent.max_tokens`).
    // Optional; runtime default when omitted.
    max_tokens: z.number().int().positive().optional(),
    // Loop contract 0.4 (Batch A) — extended-thinking selector.
    thinking: thinkingBlock,
    // 0.6.0 §4.1 — sampling temperature (exclusive with thinking).
    temperature: temperatureField,
    // Loop contract 0.4 (Batch A) — per-tool rate limits.
    rate_limits: rateLimitsBlock,
    // Item 22 — provider failover chain (see modelFallbacksBlock docs).
    model_fallbacks: modelFallbacksBlock,
    circuit_breaker: circuitBreakerBlock,
    // Item 26 — opt-in two-tier turn-difficulty router.
    model_tiers: modelTiersBlock,
    // Adaptive model routing — N-candidate pool with a selection policy.
    model_pool: modelPoolBlock,
    // Loop contract 0.4 (Batch F, G81) — the managed daemon gets a tool
    // catalog + per-tenant tool_config overlays (applied at runtime through
    // the policy-engine's tenant context). Mirrors the channel agent block.
    tools: z.array(z.string().min(1)).optional(),
    tool_config: toolConfigBlock,
  })
  .strict()
  .superRefine(refineModelSelection);

const managedSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    repositories: repositoriesBlock,
    target: z.literal("managed"),
    models: modelsBlock,
    agent: managedAgentSchema,
    tenants: z.array(managedTenantSchema).min(1),
    permissions: permissionsBlock,
    compaction: compactionBlock,
    failure_taxonomy: failureTaxonomyBlock,
    budget: budgetBlock,
    limits: limitsBlock,
    hooks: hooksBlock,
    // Batch G — expose the managed daemon as an MCP server (G30). SSE-backed
    // exposure rides this shape's gateway-server tenancy/budgets. No
    // `plugins:` here: item 3's boot-path wiring covers cli + channel-bot
    // codegen, not the managed daemon.
    expose: exposeBlock,
    // Loop contract 0.4 (Batch B, G02) — in-loop output evaluation.
    evaluation: evaluationBlock,
    // 0.8.0 (design §3) — the provability ladder, gated beside evaluation.
    provability: provabilityBlock,
    // NEW-inloop-coverage — human-rating capture on the GATEWAY shape.
    //
    // WHAT MANAGED SUPPORTS: the daemon serves a `feedback.submit` JSON-RPC
    // method (params = the user-supplied FeedbackRecord subset) that appends
    // a standard record to `.crewhaus/feedback/<tenant>.jsonl` — the exact
    // sink `crewhaus distill` / `optimize --ratings` / `judge calibrate`
    // already read; and `autoDistill: true` registers the janitor step that
    // turns those ratings into versioned `<name>-ratings` registry datasets
    // on the daemon's own clock (D39), because a gateway daemon never runs a
    // `crewhaus run` teardown.
    //
    // WHAT IT CANNOT SUPPORT: `exitPrompt` is meaningless here (there is no
    // REPL to exit — the compiler warns when it is set), and
    // `channelReactions` is the channel shape's own inbound-reaction gate
    // (also warned). Both parse for schema uniformity across shapes rather
    // than being silently honoured.
    feedback: feedbackBlock,
    memory: memoryBlock,
    // Loop contract 0.4 (Batch E, G22) — agent-shape RAG over doc sources.
    knowledge: knowledgeBlock,
    continuity: continuityBlock,
    thredz: thredzBlock,
    learning: learningBlock,
    observability: observabilityBlock,
    // "Watch me" — observe-and-learn (sibling of observability, see watchmeBlock).
    // Parse + lower ONLY on this shape in v1: compile() warns accepted-but-unwired.
    watchme: watchmeBlock,
    // Loop contract 0.4 (Batch F) — cron/interval wake trigger.
    schedule: scheduleBlock,
  })
  .strict();

// Pipeline / RAG target (Section 21). Carries the embedder + vector-store
// config, an indexing pipeline, and a chat agent that uses Retrieve.
// (`VECTOR_BACKENDS` / `HTTP_VECTOR_BACKENDS` are declared above, beside the
// `knowledge:` block that first consumes them.)
const pipelineDocumentSchema = z
  .object({
    id: z.string().min(1),
    text: z.string().min(1),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/**
 * Adaptive model routing — the minimal single-agent block on the pipeline
 * shape, carrying the opt-in `model_pool`. Its emitted runtime calls
 * `runChatLoop` with a single primary (exactly the cli shape's execution
 * model), so the pool routes there with zero runtime changes. The
 * superRefine is trivially satisfied today (the shape carries no
 * `model_tiers`/`model_fallbacks`) but keeps the mutual-exclusion rule
 * uniform if it ever gains them. NOT used by onchain/onchain-game: their
 * emitted bundles are callable modules whose agent-loop wiring is still
 * deferred (see target-onchain slice-2 notes), so a `model_pool` there
 * would be an inert spec field.
 */
const pooledSingleAgentObject = z
  .object({
    model: z.string().min(1),
    instructions: z.string().min(1),
    // Adaptive model routing — N-candidate pool with a selection policy.
    model_pool: modelPoolBlock,
    // 0.6.0 §4.1 — sampling temperature (no thinking on this block, so no
    // exclusivity case arises here).
    temperature: temperatureField,
  })
  .strict();

const pooledSingleAgentSchema = pooledSingleAgentObject.superRefine(refineModelSelection);

/**
 * Loop contract 0.4 (Batch A) — the research/batch/browser variant of the
 * pooled single-agent block: pipeline's shape plus `max_tokens` (model max
 * OUTPUT tokens for one turn, mirroring the cli docblock — optional; when
 * omitted the runtime default applies; raise it for turns that emit large
 * outputs so the model isn't cut off mid-`tool_use`).
 */
const pooledSingleAgentWithMaxTokensSchema = pooledSingleAgentObject
  .extend({
    max_tokens: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine(refineModelSelection);

const pipelineSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    target: z.literal("pipeline"),
    models: modelsBlock,
    agent: pooledSingleAgentSchema,
    retrieve: z
      .object({
        embedderModel: z.string().min(1),
        vectorBackend: z.enum(VECTOR_BACKENDS).default("in-memory"),
        defaultK: z.number().int().positive().max(50).default(5),
        // Remote (qdrant/pinecone/weaviate) + file (lance) backend config.
        // `url` is the service base URL (or, for lance, the on-disk index
        // path); `apiKey` accepts a `$ENV_REF` so the secret resolves from
        // `process.env` in the bundle rather than being baked into it. The
        // HTTP backends require `url` + `collection` (enforced in parseSpec).
        url: z.string().min(1).optional(),
        collection: z.string().min(1).optional(),
        apiKey: z.string().min(1).optional(),
      })
      .strict(),
    indexing: z
      .object({
        chunkStrategy: z.enum(["fixed", "semantic", "markdown"]).default("fixed"),
        chunkSize: z.number().int().positive().default(400),
        chunkOverlap: z.number().int().nonnegative().default(0),
        documents: z.array(pipelineDocumentSchema).min(1),
      })
      .strict(),
    permissions: permissionsBlock,
    compaction: compactionBlock,
    failure_taxonomy: failureTaxonomyBlock,
  })
  .strict();

// Crew target (Section 22). Multi-role agent runtime; each role is an
// `agent`-shaped block (model + instructions + tools); `entry` names the
// first-active role; optional `routing` block carries either `match`
// rules or `llm` directive (lower-time placeholder for an LLM-backed
// router; runtime falls back to "no router" when the target shape lands
// on the codegen path).
const crewRoleSchema = z
  .object({
    instructions: z.string().min(1),
    model: z.string().min(1).optional(),
    // Model max OUTPUT tokens for this role's turns (mirrors cli
    // `agent.max_tokens`). Optional; runtime default when omitted.
    max_tokens: z.number().int().positive().optional(),
    // Loop contract 0.4 (Batch A) — per-role extended-thinking selector.
    thinking: thinkingBlock,
    // 0.6.0 §4.1 — sampling temperature (exclusive with thinking).
    temperature: temperatureField,
    tools: z.array(z.string().min(1)).optional(),
    tool_config: toolConfigBlock,
    sub_agents: subAgentsBlock,
    // Item 9 (G37) — per-role model routing, adopting the cli agent block's
    // pooled pattern verbatim: ordered failover + breaker tuning + two-tier
    // router + N-candidate pool, sharing the one mutual-exclusion rule via
    // `refineModelSelection`. A PolicyRouter decides per role against the
    // shared routing-store scoreboard. Omitted → the role's single
    // (`role.model ?? crew.model`) model, byte-identical bundles.
    model_fallbacks: modelFallbacksBlock,
    circuit_breaker: circuitBreakerBlock,
    model_tiers: modelTiersBlock,
    model_pool: modelPoolBlock,
  })
  .strict()
  .superRefine(refineModelSelection);

const crewRoutingMatchEntrySchema = z
  .object({
    contains: z.string().min(1),
    to: z.string().min(1),
  })
  .strict();

const crewRoutingSchema = z
  .object({
    kind: z.enum(["match", "llm"]),
    match: z.record(z.string().min(1), z.array(crewRoutingMatchEntrySchema).min(1)).optional(),
    /**
     * 0.6.0 §7.7 — the model the `kind: llm` router runs on (grammar string
     * or `$profile`). Today the router is hard-wired to the entry role's
     * model; this slot makes it declarable. Only meaningful with
     * `kind: llm` (cross-field).
     */
    model: z
      .string()
      .min(1)
      .optional()
      .describe("0.6.0: the model (or $profile) the kind: llm router runs on"),
  })
  .strict();

const crewSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    target: z.literal("crew"),
    models: modelsBlock,
    /** Crew-wide model fallback used by any role that omits `role.model`. */
    model: z.string().min(1),
    entry: z.string().min(1),
    roles: z.record(safeName, crewRoleSchema),
    routing: crewRoutingSchema.optional(),
    mcp_servers: mcpServersBlock,
    permissions: permissionsBlock,
    compaction: compactionBlock,
    failure_taxonomy: failureTaxonomyBlock,
    budget: budgetBlock,
    // Loop contract 0.4 (Batch A) — crew is the ONE shape whose limits block
    // additionally accepts the `crew:` orchestration sub-block.
    limits: crewLimitsBlock,
    hooks: hooksBlock,
    // v0.3.0 — crew joins the memory-carrying shapes (§9: emit-wired; the
    // roles share the spec-scoped stores — the plan IS the coordination
    // surface, §2.7).
    memory: memoryBlock,
    continuity: continuityBlock,
    // 0.8.0 (design §8) — carried with an accepted-but-unwired warning: the
    // orchestrator's synthesis turn is a deferred seam (§12 item 2).
    provability: provabilityBlock,
    thredz: crewThredzBlock,
    learning: learningBlock,
    // Loop contract 0.4 (Batch C, G26) — crew joins the observability-carrying
    // shapes (cli/channel/managed): the orchestrator's cost/trace/metrics/
    // alert/incident/otel subscribers are spec-controllable per the shared
    // block's defaults semantics.
    observability: observabilityBlock,
    chains: chainsBlock,
    wallets: walletsBlock,
    contracts: contractsBlock,
    transaction_policy: transactionPolicyBlock,
  })
  .strict();
// `.refine()` on a discriminatedUnion member would change the type from
// ZodObject to ZodEffects (incompatible with the union); the
// "entry-in-roles" + "non-empty roles" cross-field checks live in
// `parseSpec` below as a post-parse pass.

// Research target (Section 23 RES). The compiled daemon decomposes
// `goal` into `branchingFactor` sub-questions, runs one agent loop per
// branch, and writes a numbered-citation report under
// `.crewhaus/research/<runId>/`.
const researchRetrieveSchema = z
  .object({
    allowedOrigins: z.array(z.string().min(1)).default([]),
    allowedFileRoots: z.array(z.string().min(1)).default([]),
    vectorBackend: z.enum(VECTOR_BACKENDS).optional(),
  })
  .strict();

const researchSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    target: z.literal("research"),
    models: modelsBlock,
    agent: pooledSingleAgentWithMaxTokensSchema,
    goal: z.string().min(1),
    branchingFactor: z.number().int().min(1).max(8).default(3),
    maxDurationMs: z.number().int().positive().default(300_000),
    retrieve: researchRetrieveSchema.default({}),
    tools: z.array(z.string().min(1)).optional(),
    tool_config: toolConfigBlock,
    mcp_servers: mcpServersBlock,
    permissions: permissionsBlock,
    compaction: compactionBlock,
    failure_taxonomy: failureTaxonomyBlock,
    budget: budgetBlock,
    limits: limitsBlock,
    hooks: hooksBlock,
    memory: memoryBlock,
    continuity: continuityBlock,
    // 0.8.0 (design §8) — the report gate: the rendered report is verified
    // against the citation tracker's cache (on_fail halt | note on this shape).
    provability: provabilityBlock,
    thredz: thredzBlock,
    learning: learningBlock,
    chains: chainsBlock,
    wallets: walletsBlock,
    contracts: contractsBlock,
    transaction_policy: transactionPolicyBlock,
  })
  .strict();

// Batch target (Section 23 BATCH). Queue-worker daemon: pulls jobs
// from `queue`, runs the agent on each input, dedups via idempotency
// keys. v0 ships an in-memory adapter for tests + smoke; SQS / Redis
// Streams / Postgres adapters land in follow-up PRs.
const batchQueueSchema = z
  .object({
    adapter: z.enum(["in-memory", "sqs", "redis-streams", "postgres"]),
    visibilityTimeoutMs: z.number().int().positive().default(30_000),
    visibilityRenewIntervalMs: z.number().int().positive().optional(),
    maxRetries: z.number().int().min(1).max(10).default(3),
    seedJobs: z.array(z.string().min(1)).optional(),
  })
  .strict();

const batchSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    repositories: repositoriesBlock,
    target: z.literal("batch"),
    models: modelsBlock,
    agent: pooledSingleAgentWithMaxTokensSchema,
    queue: batchQueueSchema,
    concurrency: z.number().int().min(1).max(64).default(4),
    idempotencyWindowMs: z.number().int().positive().default(60_000),
    tools: z.array(z.string().min(1)).optional(),
    tool_config: toolConfigBlock,
    mcp_servers: mcpServersBlock,
    permissions: permissionsBlock,
    compaction: compactionBlock,
    failure_taxonomy: failureTaxonomyBlock,
    budget: budgetBlock,
    limits: limitsBlock,
    hooks: hooksBlock,
    // v0.3.0 — carried but not emit-wired in 0.3.0 (ignored-note comment in
    // the generated bundle; NOT default-on here).
    continuity: continuityBlock,
    // Loop contract 0.4 (Batch F) — cron/interval wake trigger for the queue
    // worker daemon.
    schedule: scheduleBlock,
    chains: chainsBlock,
    wallets: walletsBlock,
    contracts: contractsBlock,
    transaction_policy: transactionPolicyBlock,
  })
  .strict();

// Voice target (Section 24 VOICE). Realtime audio agent.
const voiceBlockSchema = z
  .object({
    provider: z.enum(["openai", "vapi"]),
    voiceId: z.string().min(1).default("alloy"),
    vad: z.enum(["server", "none"]).default("server"),
    bargeInTriggerFrames: z.number().int().min(1).max(20).default(4),
    bargeInWindowMs: z.number().int().min(60).max(2000).default(200),
  })
  .strict();

const voiceTelephonySchema = z
  .object({
    provider: z.enum(["twilio", "livekit-sip", "in-memory"]),
  })
  .strict();

const voiceSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    target: z.literal("voice"),
    models: modelsBlock,
    agent: z
      .object({
        model: z.string().min(1),
        instructions: z.string().min(1),
      })
      .strict(),
    voice: voiceBlockSchema,
    telephony: voiceTelephonySchema.optional(),
    tools: z.array(z.string().min(1)).optional(),
    tool_config: toolConfigBlock,
    mcp_servers: mcpServersBlock,
    permissions: permissionsBlock,
    compaction: compactionBlock,
    failure_taxonomy: failureTaxonomyBlock,
    // v0.3.0 — carried but not emit-wired in 0.3.0 (ignored-note comment in
    // the generated bundle; NOT default-on here).
    continuity: continuityBlock,
  })
  .strict();

// Browser target (Section 25 BROW). Computer-use / browser-driver agent.
const browserDriverSchema = z
  .object({
    backend: z.enum(["host", "chromium", "remote"]).default("chromium"),
    viewport: z
      .object({
        width: z.number().int().positive().default(1280),
        height: z.number().int().positive().default(720),
      })
      .strict()
      .default({ width: 1280, height: 720 }),
    startUrl: z.string().url().optional(),
    /**
     * SECURITY — opt in to private/loopback navigation targets. Default false:
     * the Navigate tool refuses private/loopback/link-local/metadata hosts
     * before `driver.goto`, and the chromium backend routes every request
     * through a DNS-pinning proxy that refuses the same floor at the
     * connection layer. Together they stop a prompt-injected page from
     * reaching the host's own services.
     *
     * Set true ONLY when the browser legitimately must reach a private target
     * the operator controls AND the page content is trusted — an intranet app
     * under test, or a locally-served fixture page (what the browser runtime
     * smoke does). It relaxes BOTH layers for this spec, so it stays a
     * per-spec reviewed decision and never a global switch. The http/https
     * scheme allowlist is NOT waived.
     */
    allowPrivateTargets: z.boolean().default(false),
  })
  .strict();

const browserSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    target: z.literal("browser"),
    models: modelsBlock,
    agent: pooledSingleAgentWithMaxTokensSchema,
    driver: browserDriverSchema.default({}),
    /** Vision-grounding model. Defaults to the agent's primary model. */
    groundingModel: z.string().min(1).optional(),
    tools: z.array(z.string().min(1)).optional(),
    tool_config: toolConfigBlock,
    mcp_servers: mcpServersBlock,
    permissions: permissionsBlock,
    compaction: compactionBlock,
    failure_taxonomy: failureTaxonomyBlock,
    budget: budgetBlock,
    limits: limitsBlock,
    hooks: hooksBlock,
    // v0.3.0 — carried but not emit-wired in 0.3.0 (ignored-note comment in
    // the generated bundle; NOT default-on here).
    continuity: continuityBlock,
  })
  .strict();

/**
 * Section 29 — `target: "eval"` — the EVAL target shape. A spec carries an
 * agent definition, a dataset reference (resolved via §29 dataset-registry),
 * a list of grader names (resolved via §29 grader-registry), concurrency
 * and seed knobs. The compiled bundle boots dataset-registry +
 * grader-registry + eval-runner and writes results to
 * `.crewhaus/evals/<runId>/`.
 */
const evalSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    target: z.literal("eval"),
    models: modelsBlock,
    agent: z
      .object({
        model: z.string().min(1),
        instructions: z.string().min(1),
        tools: z.array(z.string().min(1)).optional(),
      })
      .strict(),
    dataset: z
      .object({
        name: safeName,
        version: z.string().min(1),
        split: z.enum(["train", "dev", "test"]).default("dev"),
      })
      .strict(),
    graders: z
      .array(
        z
          .object({
            name: safeName,
            opts: z.record(z.unknown()).optional(),
          })
          .strict(),
      )
      .min(1),
    concurrency: z.number().int().min(1).default(4),
    seed: z.number().int().optional(),
    failure_taxonomy: failureTaxonomyBlock,
  })
  .strict();

/**
 * Section 47 — `onchain` target. Long-running event-driven daemon.
 * Triggers fire on contract events / block scans / address watches;
 * each trigger runs one agent turn with the decoded payload as the
 * user message. Wallets + transaction_policy let the agent respond
 * with signed transactions (escrow release, treasury rebalance, etc).
 */
const onchainTriggerSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("event"),
      chainId: z.string().min(1),
      contract: z.string().min(1),
      event: z.string().min(1),
      filter: z.record(z.string(), z.unknown()).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("block"),
      chainId: z.string().min(1),
      scanIntervalMs: z.number().int().min(1000).max(3_600_000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("address"),
      chainId: z.string().min(1),
      address: z.string().min(1),
      direction: z.enum(["in", "out", "both"]).default("both"),
    })
    .strict(),
]);

const onchainSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    target: z.literal("onchain"),
    models: modelsBlock,
    agent: z
      .object({
        model: z.string().min(1),
        instructions: z.string().min(1),
      })
      .strict(),
    chains: z.array(chainBindingSchema).min(1),
    wallets: z.array(walletBindingSchema).default([]),
    contracts: z.array(contractBindingSchema).default([]),
    transaction_policy: transactionPolicySchema.default({
      defaultWriteApproval: "required",
      allowedContracts: [],
      simulationRequired: true,
    }),
    triggers: z.array(onchainTriggerSchema).min(1),
    idempotencyWindowMs: z.number().int().positive().default(60_000),
    tools: z.array(z.string().min(1)).optional(),
    tool_config: toolConfigBlock,
    mcp_servers: mcpServersBlock,
    permissions: permissionsBlock,
    compaction: compactionBlock,
    failure_taxonomy: failureTaxonomyBlock,
  })
  .strict();

/**
 * Section 47 — `onchain-game` target. Perceive-act-perceive loop
 * against a game contract: read state via `stateReader`, ask the model
 * for a move, broadcast it as a transaction, await confirmation,
 * re-read state. Single chain, single wallet.
 */
const onchainGameSchema = z
  .object({
    name: safeName,
    version: versionField,
    intent: intentBlock,
    target: z.literal("onchain-game"),
    models: modelsBlock,
    agent: z
      .object({
        model: z.string().min(1),
        instructions: z.string().min(1),
      })
      .strict(),
    chain: chainBindingSchema,
    wallet: walletBindingSchema,
    game: z
      .object({
        contract: contractBindingSchema,
        stateReader: z.string().min(1),
        actionsContract: z.string().min(1).optional(),
        turnSemantics: z.enum(["turn-based", "real-time", "async"]).default("turn-based"),
        moveTimeoutMs: z.number().int().positive().optional(),
        objective: z.string().min(1).optional(),
      })
      .strict(),
    transaction_policy: transactionPolicySchema.default({
      defaultWriteApproval: "required",
      allowedContracts: [],
      simulationRequired: true,
    }),
    tools: z.array(z.string().min(1)).optional(),
    tool_config: toolConfigBlock,
    mcp_servers: mcpServersBlock,
    permissions: permissionsBlock,
    compaction: compactionBlock,
    failure_taxonomy: failureTaxonomyBlock,
  })
  .strict();

/**
 * The 14 target schemas, as the tuple `z.discriminatedUnion` consumes. Named
 * so `Spec` can carry an EXPLICIT type annotation: from 0.6.0 the union's
 * inferred type (every shape now nests the full `model_pool` hybrid block
 * through agents, steps, nodes, roles AND sub-agents) exceeds what `tsc`
 * will serialize into the package's `.d.ts` (TS7056); annotating through
 * `typeof` keeps the declaration a reference rather than an expansion.
 */
type SpecTargetSchemas = [
  typeof cliSchema,
  typeof workflowSchema,
  typeof channelSchema,
  typeof graphSchema,
  typeof managedSchema,
  typeof pipelineSchema,
  typeof crewSchema,
  typeof researchSchema,
  typeof batchSchema,
  typeof voiceSchema,
  typeof browserSchema,
  typeof evalSchema,
  typeof onchainSchema,
  typeof onchainGameSchema,
];

export const Spec: z.ZodDiscriminatedUnion<"target", SpecTargetSchemas> = z.discriminatedUnion(
  "target",
  [
    cliSchema,
    workflowSchema,
    channelSchema,
    graphSchema,
    managedSchema,
    pipelineSchema,
    crewSchema,
    researchSchema,
    batchSchema,
    voiceSchema,
    browserSchema,
    evalSchema,
    onchainSchema,
    onchainGameSchema,
  ],
);

export type Spec = z.infer<typeof Spec>;
export type SpecCli = z.infer<typeof cliSchema>;
export type SpecWorkflow = z.infer<typeof workflowSchema>;
export type SpecWorkflowStep = z.infer<typeof workflowStepSchema>;
export type SpecChannel = z.infer<typeof channelSchema>;
export type SpecChannelAgent = z.infer<typeof channelAgentSchema>;
export type SpecSlackChannel = z.infer<typeof slackChannelSchema>;
export type SpecTelegramChannel = z.infer<typeof telegramChannelSchema>;
export type SpecDiscordChannel = z.infer<typeof discordChannelSchema>;
export type SpecWhatsAppChannel = z.infer<typeof whatsappChannelSchema>;
export type SpecIMessageChannel = z.infer<typeof imessageChannelSchema>;
export type SpecGraph = z.infer<typeof graphSchema>;
export type SpecGraphNode = z.infer<typeof graphNodeSchema>;
export type SpecGraphEdge = z.infer<typeof graphEdgeSchema>;
export type SpecManaged = z.infer<typeof managedSchema>;
export type SpecManagedTenant = z.infer<typeof managedTenantSchema>;
export type SpecPipeline = z.infer<typeof pipelineSchema>;
export type SpecPipelineDocument = z.infer<typeof pipelineDocumentSchema>;
export type SpecCrew = z.infer<typeof crewSchema>;
export type SpecCrewRole = z.infer<typeof crewRoleSchema>;
export type SpecCrewRouting = z.infer<typeof crewRoutingSchema>;
export type SpecResearch = z.infer<typeof researchSchema>;
export type SpecResearchRetrieve = z.infer<typeof researchRetrieveSchema>;
export type SpecBatch = z.infer<typeof batchSchema>;
export type SpecBatchQueue = z.infer<typeof batchQueueSchema>;
export type SpecOnchain = z.infer<typeof onchainSchema>;
export type SpecOnchainGame = z.infer<typeof onchainGameSchema>;
export type SpecChainTrigger = z.infer<typeof onchainTriggerSchema>;
export type SpecVoice = z.infer<typeof voiceSchema>;
export type SpecVoiceBlock = z.infer<typeof voiceBlockSchema>;
export type SpecVoiceTelephony = z.infer<typeof voiceTelephonySchema>;
export type SpecBrowser = z.infer<typeof browserSchema>;
export type SpecBrowserDriver = z.infer<typeof browserDriverSchema>;
export type SpecEval = z.infer<typeof evalSchema>;
export type SpecMcpServerConfig = z.infer<typeof mcpServerConfigSchema>;
export type SpecSubAgentDefinition = z.infer<typeof subAgentDefinitionSchema>;
export type SpecCompactionBlock = z.infer<typeof compactionBlock>;
export type SpecModelFallbacks = z.infer<typeof modelFallbacksBlock>;
export type SpecCircuitBreakerBlock = z.infer<typeof circuitBreakerBlock>;
export type SpecModelTiersBlock = z.infer<typeof modelTiersBlock>;
export type SpecModelPoolBlock = z.infer<typeof modelPoolBlock>;
/** 0.6.0 §4.1 — the top-level `models:` profile registry (profile name → profile). */
export type SpecModelsBlock = z.infer<typeof modelsBlock>;
/** 0.6.0 §4.1 — one `models:` profile. */
export type SpecModelProfile = z.infer<typeof modelProfileSchema>;
/** 0.6.0 §5.4 — the RESTRICTED per-profile permissions (`deny` / `ask` only). */
export type SpecProfilePermissions = z.infer<typeof profilePermissionsBlock>;
/** 0.6.0 §7.11 — a profile's `requires:` capability floor. */
export type SpecModelRequires = z.infer<typeof modelRequiresObject>;
/** 0.6.0 §4.1 — a profile's declared `capabilities:` override. */
export type SpecModelCapabilities = z.infer<typeof modelCapabilitiesBlock>;
/** 0.6.0 §7.1 — one `model_pool.candidates[]` entry (profile fields inline + `tags` + `enabled`). */
export type SpecModelPoolCandidate = z.infer<typeof modelPoolCandidateSchema>;
/** 0.6.0 §7.2.2 — one `model_pool.rules[]` entry. */
export type SpecModelPoolRule = z.infer<typeof modelPoolRuleSchema>;
/** 0.6.0 §7.2.3 — the `model_pool.classifier` block. */
export type SpecModelPoolClassifier = z.infer<typeof modelPoolClassifierSchema>;
/** 0.6.0 §7.3–§7.8 — the `model_pool.strategy` block. */
export type SpecModelPoolStrategy = z.infer<typeof modelPoolStrategySchema>;
/** 0.6.0 §6.3 — the `model_pool.reward` block. */
export type SpecModelPoolReward = z.infer<typeof modelPoolRewardSchema>;
/** 0.6.0 §5.5 — `mcp_servers.<n>.tool_flags` (narrowing-only trust flags). */
export type SpecMcpToolFlags = z.infer<typeof mcpToolFlagsBlock>;
/** Item 1 (G30) — the `expose:` block (MCP-server projection of the bundle). */
export type SpecExposeBlock = z.infer<typeof exposeBlock>;
/** Item 3 (G32) — the `plugins:` list (marketplace plugin names loaded at boot). */
export type SpecPluginsBlock = z.infer<typeof pluginsBlock>;
export type SpecBudgetBlock = z.infer<typeof budgetBlock>;
/** Ops item 37 + Loop contract 0.4 (Batch C, G26) — the cross-cutting
 *  `observability:` block (slo + trace/metrics/cost/alerts/incidents/otel). */
export type SpecObservabilityBlock = z.infer<typeof observabilityBlock>;
/** "Watch me" — the observe-and-learn `watchme:` block, carried on
 *  cli/channel/managed (design/watch-me.md §4.1). */
export type SpecWatchmeBlock = z.infer<typeof watchmeBlock>;
/** 0.8.0 (design §3) — the full `provability:` surface: a rung-name shorthand
 *  or the strict object form, carried on cli/channel/managed/research/crew. */
/** `intent:` — what this harness is for, in its owner's words, on every shape (#514). */
export type SpecIntentBlock = z.infer<typeof intentBlock>;
/** `repositories:` — where a harness may deliver work, and what a change must pass (#514). */
export type SpecRepositoriesBlock = z.infer<typeof repositoriesBlock>;
export type SpecProvabilityBlock = z.infer<typeof provabilityBlock>;
/** 0.8.0 — the `provability:` object form. */
export type SpecProvabilityObject = z.infer<typeof provabilityObject>;
/** 0.8.0 — one rung name, `off` included (see {@link SPEC_PROVABILITY_LEVELS}). */
export type SpecProvabilityLevel = (typeof SPEC_PROVABILITY_LEVELS)[number];
export type SpecSecurityBlock = z.infer<typeof securityBlock>;
export type SpecFeedbackBlock = z.infer<typeof feedbackBlock>;
export type SpecMemoryBlock = z.infer<typeof memoryBlock>;
export type SpecMemoryWikiBlock = z.infer<typeof memoryWikiBlock>;
/** Loop contract 0.4 (Batch E, G22) — the agent-shape RAG (`knowledge:`)
 *  block, carried on cli/channel/managed. */
export type SpecKnowledgeBlock = z.infer<typeof knowledgeBlock>;
/** Loop contract 0.4 (Batch E, G22) — one `knowledge.sources[]` entry
 *  (exactly one of path/glob/url). */
export type SpecKnowledgeSource = z.infer<typeof knowledgeSourceSchema>;
/** The `memory.dream` scheduled-consolidation sub-block (v0.3.0 §6). */
export type SpecMemoryDreamBlock = z.infer<typeof memoryDreamBlock>;
/** The `continuity:` object form (v0.3.0 §2.1). */
export type SpecContinuityObject = z.infer<typeof continuityObject>;
/** The full `continuity:` surface: boolean shorthand or the object form. */
export type SpecContinuityBlock = z.infer<typeof continuityBlock>;
/** The `thredz:` object form (v0.3.0 §4.1). */
export type SpecThredzObject = z.infer<typeof thredzObject>;
/** The full `thredz:` surface: boolean/string shorthand or the object form. */
export type SpecThredzBlock = z.infer<typeof thredzBlock>;
/** The `learning:` block (v0.3.0 §3.3, PR 17). */
export type SpecLearningBlock = z.infer<typeof learningBlock>;
export type SpecFailureTaxonomyEntry = z.infer<typeof failureTaxonomyEntrySchema>;
export type SpecFailureTaxonomy = z.infer<typeof failureTaxonomyBlock>;
/** Loop contract 0.4 (Batch A) — the extended-thinking selector (exactly one
 *  of `budget_tokens` / `effort`). */
export type SpecThinkingBlock = z.infer<typeof thinkingBlock>;
/** Loop contract 0.4 (Batch A) — the base `limits:` block (non-crew shapes). */
export type SpecLimitsBlock = z.infer<typeof limitsBlock>;
/** Loop contract 0.4 (Batch A) — the crew `limits:` block (base + `crew:`). */
export type SpecCrewLimitsBlock = z.infer<typeof crewLimitsBlock>;
/** Loop contract 0.4 (Batch A) — one spec-declared lifecycle hook. */
export type SpecHook = z.infer<typeof hookSchema>;
/** Loop contract 0.4 (Batch A) — the hook-event name union (see
 *  {@link SPEC_HOOK_EVENTS}). */
export type SpecHookEvent = (typeof SPEC_HOOK_EVENTS)[number];
/** Loop contract 0.4 (Batch A) — the per-tool rate-limits map. */
export type SpecRateLimitsBlock = z.infer<typeof rateLimitsBlock>;
/** Loop contract 0.4 (Batch A) — the declarative graph-edge predicate. */
export type SpecGraphEdgeWhen = z.infer<typeof graphEdgeWhenSchema>;
/** Loop contract 0.4 (Batch B, G02) — the `evaluation:` block
 *  (cli/channel/managed in-loop output evaluation). */
export type SpecEvaluationBlock = z.infer<typeof evaluationBlock>;
/** Loop contract 0.4 (Batch B, G02) — the evaluation grader union
 *  (llm_judge | contains | regex). */
export type SpecEvaluationGrader = z.infer<typeof evaluationGraderSchema>;
/** Loop contract 0.4 (Batch B, G02) — the judge gate config shared by
 *  `kind: "judge"` workflow steps and graph nodes. */
export type SpecJudgeGate = z.infer<typeof judgeGateBlock>;
/** Loop contract 0.4 (Batch B, G02) — a `kind: "judge"` workflow step. */
export type SpecWorkflowJudgeStep = z.infer<typeof workflowJudgeStepSchema>;
/** Loop contract 0.4 (Batch B, G02) — one workflow step: a regular agent
 *  step ({@link SpecWorkflowStep}) or a judge gate. */
export type SpecWorkflowAnyStep = z.infer<typeof workflowAnyStepSchema>;
/** Loop contract 0.4 (Batch B, G02) — a `kind: "judge"` graph node. */
export type SpecGraphJudgeNode = z.infer<typeof graphJudgeNodeSchema>;
/** Loop contract 0.4 (Batch B, G02) — one graph node: a regular LLM node
 *  ({@link SpecGraphNode}) or a judge gate. */
export type SpecGraphAnyNode = z.infer<typeof graphAnyNodeSchema>;

export { SpecParseError };

/**
 * Loop contract 0.4 (Batch B, G04) — one structured spec diagnostic.
 * `path` locates the problem in the parsed document (`[]` for
 * whole-document problems such as YAML syntax errors); `code` is a stable
 * machine key — zod's issue codes (`"invalid_type"`, `"unrecognized_keys"`,
 * `"custom"`, …) for schema failures, `"yaml_syntax"` for YAML parse
 * failures (line/column ride in the message), and `"custom"` for the
 * cross-field invariants enforced beyond the schema.
 */
export type SpecIssue = {
  path: (string | number)[];
  message: string;
  code: string;
};

/** The most problems a message about a refused spec names. */
const NAMED_PROBLEMS = 50;
/**
 * The most characters of one path segment, and of one problem's own message: the longest the
 * spec writes itself, on what a listed command may hold, takes about 500 beside the command.
 */
const SEGMENT_CHARS = 80;
const MESSAGE_CHARS = 1_000;
/** The most segments of one path. No key of the spec's own grammar sits this deep. */
const PATH_SEGMENTS = 32;
/**
 * The limits of a message that is already text: more lines than a list of the most problems
 * takes with its count and what is said around it, and lines longer than any the compiler
 * writes about names of ordinary length.
 */
const TEXT_LINES = 60;
const LINE_CHARS = 4_000;
const TEXT_CHARS = 50_000;
/** The most characters of a list of problems: a text of that many has room for what is said around it. */
const LIST_CHARS = 40_000;

/** Whether `text` splits a character written as two code units at `index`. */
const splitsPair = (text: string, index: number): boolean => {
  const before = text.charCodeAt(index - 1);
  return before >= 0xd800 && before <= 0xdbff;
};

/** `text` in at most `max` characters: a longer one is cut and ends in `…`. */
function cutTo(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, splitsPair(text, max - 1) ? max - 2 : max - 1)}…`;
}

/**
 * `text` in at most `max` characters: a longer one keeps its two ends, with `…` between. The
 * second end starts at the start of a word, so nothing reads as a word that is half of one.
 */
function cutMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - 1) / 2);
  const start = text.slice(0, splitsPair(text, half) ? half - 1 : half);
  return `${start}…${text.slice(text.length - half).replace(/^[^\s"'`(),;:]+/, "")}`;
}

function shortPath(
  path: ReadonlyArray<string | number>,
  clean: (text: string) => string,
): (string | number)[] {
  const long = path.length > PATH_SEGMENTS;
  const kept = path
    .slice(0, long ? PATH_SEGMENTS - 1 : PATH_SEGMENTS)
    .map((segment) =>
      typeof segment === "string" ? cutTo(clean(segment), SEGMENT_CHARS) : segment,
    );
  return long ? [...kept, "…"] : kept;
}

const moreOf = (count: number, what: string): string =>
  `and ${count} more ${what}${count === 1 ? "" : "s"}`;

/**
 * The first problems of a refused spec, each with a short path and message, for text that is
 * sent to someone: the first 50, a path segment over 80 characters and a message over 1,000
 * cut to end in `…`, then one entry (`code: "more_problems"`) saying how many more there are.
 * `clean` is applied to each message and path segment that is kept, before it is cut. A list
 * within the limits comes back equal. An editor that marks every problem at its exact path
 * reads {@link parseSpecIssues} itself.
 */
export function shortSpecIssues(
  issues: ReadonlyArray<SpecIssue>,
  clean: (text: string) => string = (text) => text,
): SpecIssue[] {
  const out: SpecIssue[] = issues.slice(0, NAMED_PROBLEMS).map((issue) => ({
    path: shortPath(issue.path, clean),
    message: cutTo(clean(issue.message), MESSAGE_CHARS),
    code: issue.code,
  }));
  const more = issues.length - out.length;
  if (more > 0) {
    out.push({ path: [], message: moreOf(more, "problem"), code: "more_problems" });
  }
  return out;
}

/** A path written with dots (`roles.lead.tools`), within the limits of {@link shortSpecIssues}. */
export function shortSpecPath(path: string): string {
  return shortPath(path.split("."), (text) => text).join(".");
}

/**
 * The compiler's problems with a spec that parsed, as lines: `<path>: <message>` for the first
 * 50, each path short, then how many more there are. The message is the compiler's own, so it
 * is kept whole up to the limit of one line, past which it keeps its two ends. A list of very
 * long lines names fewer, so that {@link shortSpecMessage} leaves the list and its count whole.
 */
export function shortProblemLines(
  problems: ReadonlyArray<{ readonly path: string; readonly message: string }>,
): string[] {
  const out: string[] = [];
  let chars = 0;
  for (const one of problems.slice(0, NAMED_PROBLEMS)) {
    const line = cutMiddle(`${shortSpecPath(one.path)}: ${one.message}`, LINE_CHARS);
    chars += line.length + 1;
    if (chars > LIST_CHARS) break;
    out.push(line);
  }
  const more = problems.length - out.length;
  if (more > 0) out.push(moreOf(more, "problem"));
  return out;
}

/**
 * A message about a spec that did not compile, bounded for text that is sent to someone: a
 * line over 4,000 characters keeps its two ends, so what it says at the end is still read,
 * and a message of more than 60 lines, or 50,000 characters, keeps its first ones and says how
 * many more there are.
 */
export function shortSpecMessage(message: string): string {
  const lines = message.split("\n");
  const kept: string[] = [];
  let chars = 0;
  for (const line of lines) {
    const short = cutMiddle(line, LINE_CHARS);
    chars += short.length + 1;
    if (kept.length === TEXT_LINES || chars > TEXT_CHARS) break;
    kept.push(short);
  }
  const more = lines.length - kept.length;
  if (more > 0) kept.push(moreOf(more, "line"));
  return kept.join("\n");
}

/**
 * Friendly early-rejection for `permissions.mode: bypass` so the error
 * names the actual security policy rather than a Zod enum mismatch. The
 * Zod schema also excludes "bypass" from its enum (defense in depth).
 */
function bypassModeIssue(raw: unknown): SpecIssue | undefined {
  if (typeof raw === "object" && raw !== null && "permissions" in raw) {
    const perms = (raw as { permissions?: unknown }).permissions;
    if (typeof perms === "object" && perms !== null && "mode" in perms) {
      const mode = (perms as { mode?: unknown }).mode;
      if (mode === "bypass") {
        return {
          path: ["permissions", "mode"],
          code: "custom",
          message:
            "permissions.mode: bypass is rejected — bypass mode is only available via the --permission-mode CLI flag, never from a spec file",
        };
      }
    }
  }
  return undefined;
}

/**
 * The cross-field invariants `parseSpec` enforces beyond the zod schema,
 * as a structured issue list (empty = all invariants hold). Kept as data
 * checks rather than `.refine()`s so every discriminated-union member
 * stays a plain ZodObject (Zod's discriminatedUnion rejects ZodEffects).
 * `parseSpec` throws the FIRST issue's message (its historical behaviour);
 * `parseSpecIssues` returns them all. Check order is load-bearing for
 * `parseSpec`'s error messages — append, don't reorder.
 */
function crossFieldIssues(data: Spec): SpecIssue[] {
  const issues: SpecIssue[] = [];
  const custom = (path: (string | number)[], message: string): void => {
    issues.push({ path, message, code: "custom" });
  };
  // Section 22 — crew cross-field invariants.
  if (data.target === "crew") {
    const roleNames = Object.keys(data.roles);
    if (roleNames.length === 0) {
      custom(["roles"], "crew target requires at least one role");
    }
    if (roleNames.length > 0 && !roleNames.includes(data.entry)) {
      custom(
        ["entry"],
        `crew.entry "${data.entry}" must name one of crew.roles (got: ${roleNames.join(", ")})`,
      );
    }
    // 0.5.0 — the role-keyed thredz fan-out. Both checks are cross-field, so
    // they cannot live in the schema: `thredz.roles` and `roles` are siblings.
    const crewThredz = data.thredz;
    if (typeof crewThredz === "object" && crewThredz !== null && "roles" in crewThredz) {
      const fanOut = (crewThredz as { roles?: Record<string, { api_key?: string }> }).roles;
      const inheritedKey = (crewThredz as { api_key?: string }).api_key;
      if (fanOut !== undefined) {
        for (const name of Object.keys(fanOut)) {
          if (!roleNames.includes(name)) {
            custom(
              ["thredz", "roles", name],
              `thredz.roles["${name}"]: no such role — crew.roles declares ${roleNames.join(", ")}`,
            );
          }
        }
        // Every role must resolve to a key: its own, or the inherited one. A
        // role with neither would silently get NO hosted wiki while its
        // siblings got one, which is the kind of gap you find in production.
        if (inheritedKey === undefined) {
          for (const name of roleNames) {
            if (fanOut[name]?.api_key === undefined) {
              custom(
                ["thredz", "roles", name],
                `role "${name}" has no Thredz api_key and thredz.api_key is not set — give it one, or set a crew-wide thredz.api_key for the roles that share a wiki`,
              );
            }
          }
        }
        // Two role names that slugify to the same MCP server name would make
        // one silently overwrite the other's server entry.
        const slugs = new Map<string, string>();
        for (const name of Object.keys(fanOut)) {
          const slug = name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "");
          if (slug === "") {
            custom(
              ["thredz", "roles", name],
              `thredz.roles["${name}"]: the role name has no characters usable in an MCP server name — rename the role`,
            );
            continue;
          }
          const clash = slugs.get(slug);
          if (clash !== undefined) {
            custom(
              ["thredz", "roles", name],
              `thredz.roles["${name}"] and thredz.roles["${clash}"] both reduce to the MCP server name "thredz-${slug}" — rename one`,
            );
          }
          slugs.set(slug, name);
        }
      }
    }
    if (data.routing !== undefined && data.routing.kind === "match" && data.routing.match) {
      for (const [from, rules] of Object.entries(data.routing.match)) {
        if (!roleNames.includes(from)) {
          custom(
            ["routing", "match", from],
            `crew.routing.match["${from}"]: source role not in crew.roles`,
          );
        }
        for (const [ri, rule] of rules.entries()) {
          if (!roleNames.includes(rule.to)) {
            custom(
              ["routing", "match", from, ri, "to"],
              `crew.routing.match["${from}"].to = "${rule.to}" — target role not in crew.roles`,
            );
          }
        }
      }
    }
  }
  // Loop contract 0.4 (Batch B, G02) — a judge step gates the PREVIOUS
  // step's output, so the first step can never be one.
  if (data.target === "workflow") {
    const first = data.steps[0];
    if (first !== undefined && "kind" in first && first.kind === "judge") {
      custom(
        ["steps", 0],
        `workflow steps[0] "${first.name}" cannot be a judge step — a judge gates the previous step's output and no step precedes it`,
      );
    }
  }
  // Loop contract 0.4 (Batch A) — graph cross-field invariants:
  //   - every `edges[].when.key` must name a declared node — the generated
  //     graph state records each node's reply under its own name, so a key
  //     that names nothing can never match;
  //   - every `parallel` group member must name a declared node (mirrors
  //     graph-engine's own compile-time check, surfaced at parse time);
  //   - (Batch B) the entry cannot be a judge node — a judge gates its
  //     upstream node's output and the entry has none.
  if (data.target === "graph") {
    const nodeNames = Object.keys(data.nodes);
    for (const [i, edge] of data.edges.entries()) {
      if (edge.when !== undefined && !nodeNames.includes(edge.when.key)) {
        custom(
          ["edges", i, "when", "key"],
          `graph.edges[${i}].when.key "${edge.when.key}" must name a declared node — the shared state records each node's output under its name (nodes: ${nodeNames.join(", ")})`,
        );
      }
    }
    if (data.parallel !== undefined) {
      for (const [gi, group] of data.parallel.entries()) {
        for (const nodeName of group) {
          if (!nodeNames.includes(nodeName)) {
            custom(
              ["parallel", gi],
              `graph.parallel[${gi}] references "${nodeName}" which is not a declared node (nodes: ${nodeNames.join(", ")})`,
            );
          }
        }
      }
    }
    const entryNode = data.nodes[data.entry];
    if (entryNode !== undefined && "kind" in entryNode && entryNode.kind === "judge") {
      custom(
        ["entry"],
        `graph entry "${data.entry}" cannot be a judge node — a judge gates its upstream node's output and the entry has none`,
      );
    }
  }
  // Item 1 (G30) — `expose.mcp.tools: "per-subagent"` projects EACH declared
  // sub-agent as its own MCP tool, so it needs sub-agents to project. cli and
  // channel carry `agent.sub_agents`; the managed shape has none at all, so
  // per-subagent is always a mistake there. Load-bearing: no ir-pass mirrors
  // this, and the emitter would otherwise ship an MCP server exposing only the
  // primary tool while the author expected per-sub-agent ones.
  if (data.target === "cli" || data.target === "channel" || data.target === "managed") {
    const exposeTools = data.expose?.mcp?.tools;
    if (exposeTools === "per-subagent") {
      const subAgents =
        data.target === "managed"
          ? undefined
          : (data.agent as { sub_agents?: Record<string, unknown> }).sub_agents;
      const count = subAgents === undefined ? 0 : Object.keys(subAgents).length;
      if (count === 0) {
        custom(
          ["expose", "mcp", "tools"],
          `expose.mcp.tools: "per-subagent" projects each sub-agent as its own MCP tool, but the ${data.target} shape declares no sub_agents — use tools: "chat" (the default), or add sub_agents`,
        );
      }
    }
  }
  // Section 21 — pipeline HTTP-backend invariants. qdrant/pinecone/weaviate
  // throw at construction without a url + collection, so selecting one
  // without both would emit an unrunnable bundle.
  if (data.target === "pipeline" && HTTP_VECTOR_BACKENDS.has(data.retrieve.vectorBackend)) {
    const { vectorBackend, url, collection } = data.retrieve;
    if (!url) {
      custom(
        ["retrieve", "url"],
        `pipeline retrieve.vectorBackend "${vectorBackend}" requires retrieve.url (the remote service base URL)`,
      );
    }
    if (!collection) {
      custom(
        ["retrieve", "collection"],
        `pipeline retrieve.vectorBackend "${vectorBackend}" requires retrieve.collection`,
      );
    }
  }
  // "Watch me" (design/watch-me.md §4.2) — `watchme.share: true` publishes
  // co-learning articles, so it conflicts with a thredz OBJECT that declares
  // an EXPLICIT `visibility: "private"`. The boolean/string shorthands
  // (default-private) get NO issue in v1 — publishing then lands
  // private-visibility articles, legal single-agent behaviour — and an
  // absent `thredz:` block is fine (publish degrades to the local wiki
  // store, a feature not an error).
  if (data.target === "cli" || data.target === "channel" || data.target === "managed") {
    const thredz = data.thredz;
    if (
      data.watchme?.share === true &&
      typeof thredz === "object" &&
      thredz.visibility === "private"
    ) {
      custom(
        ["watchme", "share"],
        "watchme.share publishes co-learning articles; thredz.visibility: private blocks cross-agent sharing — set visibility: shared or drop watchme.share",
      );
    }
  }
  // 0.6.0 §4.1 / §7.1 — the model-profile registry, `$profile` references
  // and the hybrid pool blocks (appended last: check order is load-bearing).
  modelSurfaceIssues(data, custom);
  // 0.8.0 (design §3) — the provability block's genuine contradictions,
  // appended after every existing check so no 0.7.x spec's first error moves.
  provabilityIssues(data, custom);
  // The keys added since 0.9.0, after every older check, so no first error moves.
  for (const check of DELTA_090_ISSUES) check(data, custom);
  return issues;
}

/**
 * The object form of a `provability:` value, or undefined for the shorthand /
 * an absent block. Exported so the compiler and `crewhaus lint` read the
 * block's two forms through one helper rather than re-deriving the union.
 */
export function provabilityObjectOf(
  block: SpecProvabilityBlock | undefined,
): SpecProvabilityObject | undefined {
  return typeof block === "object" && block !== null ? block : undefined;
}

/** The rung a `provability:` value sets, `off` when the block is absent. */
export function provabilityLevelOf(block: SpecProvabilityBlock | undefined): SpecProvabilityLevel {
  if (block === undefined) return "off";
  return typeof block === "string" ? block : block.level;
}

/**
 * 0.8.0 (design §3) — the provability block's PARSE-TIME invariants. Only
 * genuine contradictions belong here, because they throw from `parseSpec`:
 *
 *   - `on_fail: escalate` without `agent.model_pool` on the interactive
 *     shapes (cli/channel/managed): escalate re-runs the failing turn on a
 *     stronger pool candidate, and there is no roster to escalate on. Worded
 *     as the `evaluation.on_fail: escalate` check is. Research degrades
 *     escalate to `note` at lower time (its report gate is not per-turn), and
 *     crew carries the block unwired, so neither is refused here. Nor is a
 *     `level: off` block: design §3 accepts an off block with other keys set
 *     (turning the gate off without deleting its config is a legitimate edit)
 *     and the compiler reports it `provability-inert-block` instead — an
 *     escalate that never runs contradicts nothing.
 *   - `judge.model` naming an undeclared `$profile` (the aux-slot check every
 *     other judge slot gets). Checked at every level, off included: a typo is
 *     a typo whether or not the gate is on today.
 *
 * The rest — no source-reading tool at `level ≥ grounded`, sandbox-only
 * checkers, an inert `level: off` block, a `formal.image` no lean4 checker
 * runs, a self-judging waiver — describe valid specs and are `crewhaus lint`
 * findings / compile warnings instead.
 */
function provabilityIssues(data: Spec, custom: SpecAddIssue): void {
  if (
    data.target !== "cli" &&
    data.target !== "channel" &&
    data.target !== "managed" &&
    data.target !== "research" &&
    data.target !== "crew"
  ) {
    return;
  }
  const block = provabilityObjectOf(data.provability);
  if (block === undefined) return;
  if (
    (data.target === "cli" || data.target === "channel" || data.target === "managed") &&
    block.level !== "off" &&
    block.on_fail === "escalate" &&
    data.agent.model_pool === undefined
  ) {
    custom(
      ["provability", "on_fail"],
      "provability.on_fail: escalate re-runs a failing turn on a stronger pool candidate (strategy.cascade.escalate_to, else the strongest candidate), so agent.model_pool must be declared",
    );
  }
  if (block.judge !== undefined) {
    checkModelSlot(
      {
        custom,
        registry: data.models ?? {},
        mcpServers: new Set(),
        modelDirected: false,
        gradedInLoop: false,
      },
      ["provability", "judge", "model"],
      block.judge.model,
    );
  }
}

// ---------------------------------------------------------------------------
// 0.6.0 — cross-field checks for `models:`, `$profile` refs and the hybrid
// `model_pool` blocks (design plan §4.1 "Cross-field checks", §7.1, §7.7).
// Everything here is a DATA check over the parsed spec so every union member
// stays a plain ZodObject. The compiler's lowering and the `modelPlanIntegrity`
// ir-pass repeat the roster checks against the RESOLVED IR; this layer catches
// what is decidable from the spec text alone, with paths a studio can point at.
// ---------------------------------------------------------------------------

type SpecModelsRegistry = NonNullable<SpecModelsBlock>;
type SpecModelPool = NonNullable<SpecModelPoolBlock>;

/** The fields a `models:` profile and an inline pool candidate share. */
type SpecProfileLike = {
  readonly model: string;
  readonly tags?: readonly string[];
  readonly thinking?: unknown;
  readonly temperature?: number;
  readonly tools?: readonly string[];
  readonly fallbacks?: readonly string[];
};

/** The routing surface every agent-like block (agent / step / node / role / sub-agent) carries. */
type SpecRoutedBlock = {
  readonly model?: string;
  readonly model_fallbacks?: readonly string[];
  readonly model_tiers?: { readonly fast: string; readonly default: string };
  readonly model_pool?: SpecModelPool;
  readonly tools?: readonly string[];
  readonly sub_agents?: Readonly<Record<string, SpecSubAgentDefinition>>;
};

/**
 * Where a routed block runs, for the checks that depend on the host:
 *   - `committee` — `strategy.committee` is legal on single-turn hosts ONLY
 *     (workflow steps, graph nodes, crew roles): every REPL / per-message
 *     turn is one the user is waiting on (§7.6).
 *   - `shapeTools` — the tool lists, as written, whose grant a
 *     profile/candidate `tools` must be a subset of (one list per step, node
 *     or role on the multi-agent shapes, whose grant is their union);
 *     `undefined` when the block declares none (the default toolset is
 *     resolved by the emitter, so the subset check waits for the ir-pass) —
 *     EXCEPT on a tool-less shape (`toolLess`), where any profile `tools` is
 *     an error. A list is compared by what it GRANTS, with its `all-<category>`
 *     and `-<tool>` selectors expanded, so a profile may name `csvParse` on a
 *     shape that lists `all-data`.
 */
type SpecRoutedHost = {
  readonly committee: boolean;
  readonly shapeTools: ReadonlyArray<readonly string[]> | undefined;
  readonly toolLess: boolean;
};

/** The declared lists a host grants from, or undefined when none is declared. */
function declaredToolLists(
  lists: ReadonlyArray<readonly string[] | undefined>,
): ReadonlyArray<readonly string[]> | undefined {
  const declared = lists.filter((l): l is readonly string[] => l !== undefined);
  return declared.length > 0 ? declared : undefined;
}

/**
 * Every tool key the lists grant, categories expanded and exclusions applied
 * per list, as the compiler expands them before lowering. Undefined when a
 * list does not expand (an unknown category, an exclusion that removes
 * nothing): the compiler reports that list, and a subset check against a
 * grant nobody can read would only add a second, wrong error.
 */
function grantOf(lists: ReadonlyArray<readonly string[]>): ReadonlySet<string> | undefined {
  const granted = new Set<string>();
  for (const list of lists) {
    try {
      for (const key of expandToolSelectors(list).tools) granted.add(key);
    } catch {
      return undefined;
    }
  }
  return granted;
}

/**
 * The keys a profile list's own `-<tool>` / `-all-<category>` exclusions
 * remove, so an `all-<category>` include is judged by what it keeps. An
 * unknown category adds nothing here; the compiler reports it.
 */
function profileExclusions(tools: readonly string[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const raw of tools) {
    const sel = parseSelector(raw);
    if (!sel.exclude) continue;
    if (sel.kind === "tool") {
      out.add(sel.key);
      continue;
    }
    try {
      for (const key of toolsInCategory(sel.name)) out.add(key);
    } catch {
      // reported by the compiler
    }
  }
  return out;
}

type SpecModelCheckContext = {
  readonly custom: SpecAddIssue;
  readonly registry: SpecModelsRegistry;
  readonly mcpServers: ReadonlySet<string>;
  /** Some pool in the spec declares `strategy.model_directed: true` (registers Consult/Escalate). */
  readonly modelDirected: boolean;
  /** An in-loop grader exists on this shape (`evaluation:` / a `kind: judge` step or node). */
  readonly gradedInLoop: boolean;
};

const MODEL_DIRECTED_TOOLS = new Set(["Consult", "Escalate"]);
const MCP_TOOL_SELECTOR_RE = /^mcp__([^_].*?)__(.+)$/;

/** Does `selector` (`mcp__<server>__<tool or glob>`) start with a declared server? */
function namesDeclaredMcpServer(selector: string, servers: ReadonlySet<string>): boolean {
  for (const server of servers) {
    const prefix = `mcp__${server}__`;
    if (selector.startsWith(prefix) && selector.length > prefix.length) return true;
  }
  return false;
}

/** Levenshtein distance — the did-you-mean helper for unknown `$refs` / tags. */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(
        (prev[j] as number) + 1,
        (cur[j - 1] as number) + 1,
        (prev[j - 1] as number) + cost,
      );
    }
    prev = cur;
  }
  return prev[b.length] as number;
}

function nearestOf(target: string, declared: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = 4;
  for (const candidate of declared) {
    const d = editDistance(target, candidate);
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

/**
 * Does a spec-wide scan for `strategy.model_directed: true` on ANY pool —
 * the `Consult` / `Escalate` tools exist only when some pool registers them,
 * so a profile naming them elsewhere would advertise tools that never exist.
 */
function specDeclaresModelDirected(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(specDeclaresModelDirected);
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const pool = record["model_pool"];
  if (typeof pool === "object" && pool !== null) {
    const strategy = (pool as { strategy?: { model_directed?: unknown } }).strategy;
    if (strategy?.model_directed === true) return true;
  }
  return Object.values(record).some(specDeclaresModelDirected);
}

/** A model slot: grammar string, sentinel, or `$profile` — the ref must resolve. */
function checkModelSlot(
  ctx: SpecModelCheckContext,
  path: (string | number)[],
  value: string | undefined,
): void {
  if (value === undefined) return;
  const name = profileRefName(value);
  if (name === undefined) return;
  const declared = Object.keys(ctx.registry);
  if (!SPEC_PROFILE_NAME_RE.test(name)) {
    ctx.custom(
      path,
      `${path.join(".")}: "${value}" is not a valid profile reference — profile names match /^[a-z][a-z0-9_-]{0,63}$/`,
    );
    return;
  }
  if (ctx.registry[name] !== undefined) return;
  const nearest = nearestOf(name, declared);
  const hint =
    declared.length === 0
      ? "this spec declares no models: block"
      : nearest !== undefined
        ? `did you mean "$${nearest}"? declared: ${declared.map((d) => `$${d}`).join(", ")}`
        : `declared: ${declared.map((d) => `$${d}`).join(", ")}`;
  ctx.custom(path, `${path.join(".")}: unknown profile "${value}" — ${hint}`);
}

/**
 * The effective routing tags of one candidate: its own when it declares any,
 * else the referenced profile's (an empty list on a `$profile` candidate means
 * "inherit", since the spec defaults `tags` to `[]`).
 */
function candidateTags(ctx: SpecModelCheckContext, candidate: SpecModelPoolCandidate): string[] {
  if (candidate.tags.length > 0) return [...candidate.tags];
  const name = profileRefName(candidate.model);
  const profile = name !== undefined ? ctx.registry[name] : undefined;
  return profile?.tags !== undefined ? [...profile.tags] : [];
}

/**
 * A role slot names a candidate TAG or a `$profile` that is a roster member
 * (a forced arm must be a roster `PoolCandidate`, §7.2.4; a strategy role
 * naming an absent candidate could never be served).
 */
function checkRoleSlot(
  ctx: SpecModelCheckContext,
  path: (string | number)[],
  value: string,
  pool: SpecModelPool,
  tags: ReadonlySet<string>,
): void {
  const name = profileRefName(value);
  if (name !== undefined) {
    checkModelSlot(ctx, path, value);
    if (ctx.registry[name] !== undefined && !pool.candidates.some((c) => c.model === value)) {
      ctx.custom(
        path,
        `${path.join(".")}: "${value}" is a declared profile but not one of this model_pool's candidates (${pool.candidates.map((c) => c.model).join(", ")}) — a strategy role must name a roster member`,
      );
    }
    return;
  }
  if (tags.has(value)) return;
  const declared = [...tags];
  const nearest = nearestOf(value, declared);
  const hint =
    declared.length === 0
      ? "no candidate declares tags"
      : nearest !== undefined
        ? `did you mean "${nearest}"? candidate tags: ${declared.join(", ")}`
        : `candidate tags: ${declared.join(", ")}`;
  ctx.custom(
    path,
    `${path.join(".")}: "${value}" is neither a candidate tag nor a $profile in this model_pool — ${hint}`,
  );
}

/**
 * A profile's / candidate's `tools` is SUBSET-ONLY (§5.2): builtin keys must
 * be among the shape's declared tools; `mcp__<server>__<tool|*>` must name a
 * declared MCP server; `Consult` / `Escalate` exist only under
 * `strategy.model_directed: true`; and a tool-less shape admits no `tools` at
 * all.
 */
function checkProfileTools(
  ctx: SpecModelCheckContext,
  path: (string | number)[],
  tools: readonly string[] | undefined,
  host: SpecRoutedHost,
): void {
  if (tools === undefined) return;
  if (host.toolLess) {
    ctx.custom(
      path,
      `${path.join(".")}: this shape registers no tool catalog, so a per-model tools list has nothing to narrow — remove it`,
    );
    return;
  }
  const declared = host.shapeTools?.flat();
  const granted = host.shapeTools !== undefined ? grantOf(host.shapeTools) : undefined;
  const excluded = profileExclusions(tools);
  for (const [i, tool] of tools.entries()) {
    // An exclusion only narrows the profile's own list.
    if (tool.startsWith("-")) continue;
    if (tool.startsWith("mcp__")) {
      // A declared key may itself contain `__`, so match the keys first.
      if (namesDeclaredMcpServer(tool, ctx.mcpServers)) continue;
      const server = tool.match(MCP_TOOL_SELECTOR_RE)?.[1];
      if (server === undefined) {
        ctx.custom(
          [...path, i],
          `${path.join(".")}[${i}]: "${tool}" is not a valid MCP tool selector — use mcp__<server>__<tool> or the server-scoped glob mcp__<server>__*`,
        );
      } else if (!ctx.mcpServers.has(server)) {
        ctx.custom(
          [...path, i],
          `${path.join(".")}[${i}]: "${tool}" names MCP server "${server}", which mcp_servers does not declare${ctx.mcpServers.size > 0 ? ` (declared: ${[...ctx.mcpServers].join(", ")})` : ""}`,
        );
      }
      continue;
    }
    if (MODEL_DIRECTED_TOOLS.has(tool)) {
      if (!ctx.modelDirected) {
        ctx.custom(
          [...path, i],
          `${path.join(".")}[${i}]: "${tool}" is registered only when a model_pool declares strategy.model_directed: true — no pool in this spec does`,
        );
      }
      continue;
    }
    if (declared === undefined || granted === undefined) continue;
    const sel = parseSelector(tool);
    if (sel.kind === "category") {
      // A category the shape's own list names is accepted here as 0.7.0
      // accepted it, whatever that list excludes. A profile a pool serves is
      // checked again once both lists are expanded (the ir-pass names each
      // tool the shape leaves out); one nothing serves narrows nothing.
      if (declared.includes(tool)) continue;
      let keys: ReadonlyArray<string>;
      try {
        keys = toolsInCategory(sel.name);
      } catch {
        continue; // an unknown category: the compiler reports it
      }
      const strays = keys.filter((k) => !excluded.has(k) && !granted.has(k));
      if (strays.length > 0) {
        const shown = strays.slice(0, 5).join(", ");
        const more = strays.length > 5 ? ` and ${strays.length - 5} more` : "";
        ctx.custom(
          [...path, i],
          `${path.join(".")}[${i}]: "${tool}" includes tools the shape's tools (${declared.join(", ")}) do not grant: ${shown}${more} — a per-model tools list can only narrow the shape's toolset, never add to it; exclude them (-<tool>) or name the tools you mean`,
        );
      }
      continue;
    }
    if (!granted.has(tool)) {
      ctx.custom(
        [...path, i],
        `${path.join(".")}[${i}]: "${tool}" is not one of the shape's tools (${declared.join(", ")}) — a per-model tools list can only narrow the shape's toolset, never add to it`,
      );
    }
  }
}

/** The checks a `models:` profile and an inline pool candidate share. */
function checkProfileBody(
  ctx: SpecModelCheckContext,
  path: (string | number)[],
  body: SpecProfileLike,
  host: SpecRoutedHost,
  opts: { readonly isProfile: boolean },
): void {
  if (opts.isProfile) {
    // A profile's own `model` / `fallbacks` are grammar strings or sentinels,
    // never `$refs` — a profile referencing a profile would be circular.
    if (profileRefName(body.model) !== undefined) {
      ctx.custom(
        [...path, "model"],
        `${path.join(".")}.model: a profile's model must be a model string or a sentinel (cheapest | strongest), not another profile reference ("${body.model}") — profiles do not inherit from profiles`,
      );
    }
    for (const [i, fallback] of (body.fallbacks ?? []).entries()) {
      if (profileRefName(fallback) !== undefined) {
        ctx.custom(
          [...path, "fallbacks", i],
          `${path.join(".")}.fallbacks[${i}]: a profile's fallback chain names model strings, not profile references ("${fallback}")`,
        );
      }
    }
  } else {
    for (const [i, fallback] of (body.fallbacks ?? []).entries()) {
      checkModelSlot(ctx, [...path, "fallbacks", i], fallback);
    }
  }
  checkProfileTools(ctx, [...path, "tools"], body.tools, host);
}

/** The whole `models:` registry against the shape it is declared on. */
function checkProfiles(ctx: SpecModelCheckContext, host: SpecRoutedHost): void {
  for (const [name, profile] of Object.entries(ctx.registry)) {
    checkProfileBody(ctx, ["models", name], profile, host, { isProfile: true });
  }
}

/** One `model_pool` block — candidates, rules, classifier, strategy, reward. */
function checkModelPool(
  ctx: SpecModelCheckContext,
  path: (string | number)[],
  pool: SpecModelPool,
  host: SpecRoutedHost,
): void {
  const tags = new Set<string>();
  for (const [i, candidate] of pool.candidates.entries()) {
    const cpath = [...path, "candidates", i];
    checkModelSlot(ctx, [...cpath, "model"], candidate.model);
    checkProfileBody(ctx, cpath, candidate, host, { isProfile: false });
    for (const tag of candidateTags(ctx, candidate)) tags.add(tag);
  }
  if (pool.candidates.every((c) => c.enabled === false)) {
    ctx.custom(
      [...path, "candidates"],
      `${path.join(".")}.candidates: every candidate is enabled: false — at least one must stay routable`,
    );
  }
  // §7.2.3 — `policy: classifier` and the `classifier` block go together.
  if (pool.policy === "classifier" && pool.classifier === undefined) {
    ctx.custom(
      [...path, "policy"],
      `${path.join(".")}.policy: classifier requires a classifier block (model + labels) on the same model_pool`,
    );
  }
  if (pool.classifier !== undefined) {
    if (pool.policy !== "classifier") {
      ctx.custom(
        [...path, "classifier"],
        `${path.join(".")}.classifier is declared but policy is "${pool.policy}" — the classifier runs only under policy: classifier (declare it, or drop the block)`,
      );
    }
    checkModelSlot(ctx, [...path, "classifier", "model"], pool.classifier.model);
    for (const label of Object.keys(pool.classifier.labels)) {
      if (!tags.has(label)) {
        ctx.custom(
          [...path, "classifier", "labels", label],
          `${path.join(".")}.classifier.labels["${label}"]: every label must be a candidate tag (the verdict is constrained to the roster's tags: ${[...tags].join(", ") || "none declared"})`,
        );
      }
    }
  }
  // §7.2.2 — rules: unique ids; `use` is a tag / $profile / requirement.
  if (pool.rules !== undefined) {
    const seen = new Set<string>();
    for (const [i, rule] of pool.rules.entries()) {
      if (seen.has(rule.id)) {
        ctx.custom(
          [...path, "rules", i, "id"],
          `${path.join(".")}.rules[${i}].id "${rule.id}" is declared twice — rule ids are persisted on the model_route line and must be unique`,
        );
      }
      seen.add(rule.id);
      if (typeof rule.use === "string") {
        checkRoleSlot(ctx, [...path, "rules", i, "use"], rule.use, pool, tags);
      }
    }
  }
  // §7.3–§7.8 — strategy role and model slots.
  const strategy = pool.strategy;
  if (strategy !== undefined) {
    const spath = [...path, "strategy"];
    if (strategy.cascade !== undefined) {
      checkRoleSlot(ctx, [...spath, "cascade", "draft"], strategy.cascade.draft, pool, tags);
      checkRoleSlot(
        ctx,
        [...spath, "cascade", "escalate_to"],
        strategy.cascade.escalate_to,
        pool,
        tags,
      );
      if (strategy.cascade.draft === strategy.cascade.escalate_to) {
        ctx.custom(
          [...spath, "cascade", "escalate_to"],
          `${spath.join(".")}.cascade: draft and escalate_to both name "${strategy.cascade.draft}" — a cascade escalates to a DIFFERENT rung`,
        );
      }
    }
    if (strategy.guide !== undefined) {
      checkModelSlot(ctx, [...spath, "guide", "model"], strategy.guide.model);
    }
    if (strategy.shadow !== undefined) {
      checkModelSlot(ctx, [...spath, "shadow", "candidate"], strategy.shadow.candidate);
      checkModelSlot(ctx, [...spath, "shadow", "grade_with"], strategy.shadow.grade_with);
    }
    if (strategy.committee !== undefined) {
      if (!host.committee) {
        ctx.custom(
          [...spath, "committee"],
          `${spath.join(".")}.committee is legal on single-turn hosts only (workflow steps, graph nodes, crew roles) — a REPL or per-message turn is one the user is waiting on`,
        );
      }
      const members = new Set<string>();
      for (const [i, member] of strategy.committee.members.entries()) {
        checkRoleSlot(ctx, [...spath, "committee", "members", i], member, pool, tags);
        if (members.has(member)) {
          ctx.custom(
            [...spath, "committee", "members", i],
            `${spath.join(".")}.committee.members[${i}] "${member}" is listed twice`,
          );
        }
        members.add(member);
      }
      checkModelSlot(ctx, [...spath, "committee", "judge"], strategy.committee.judge);
      if (strategy.committee.escalate_on_disagreement !== undefined) {
        checkRoleSlot(
          ctx,
          [...spath, "committee", "escalate_on_disagreement"],
          strategy.committee.escalate_on_disagreement,
          pool,
          tags,
        );
      }
    }
  }
  // §6.3 — reward: `in_loop` needs a floor AND an in-loop grader.
  const reward = pool.reward;
  if (reward !== undefined) {
    if (reward.floor?.arm !== undefined) {
      checkRoleSlot(ctx, [...path, "reward", "floor", "arm"], reward.floor.arm, pool, tags);
    }
    if (reward.quality_source === "in_loop") {
      if (reward.floor === undefined) {
        ctx.custom(
          [...path, "reward", "quality_source"],
          `${path.join(".")}.reward.quality_source: in_loop requires reward.floor — learned exploitation must be bounded by a floor arm when graded quality steers routing`,
        );
      }
      if (!ctx.gradedInLoop) {
        ctx.custom(
          [...path, "reward", "quality_source"],
          `${path.join(".")}.reward.quality_source: in_loop requires an in-loop grader on this shape (an evaluation: block, or a kind: judge step/node) — without one every observation would default to perfect quality`,
        );
      }
    }
  }
}

/** One sub-agent definition (recurses through its own routing surface). */
function checkSubAgent(
  ctx: SpecModelCheckContext,
  path: (string | number)[],
  def: SpecSubAgentDefinition,
): void {
  for (const [i, entry] of (def.allowed_profiles ?? []).entries()) {
    if (profileRefName(entry) === undefined) {
      ctx.custom(
        [...path, "allowed_profiles", i],
        `${path.join(".")}.allowed_profiles[${i}]: "${entry}" must be a $profile reference — the Task tool's profile argument is validated against declared profiles`,
      );
      continue;
    }
    checkModelSlot(ctx, [...path, "allowed_profiles", i], entry);
  }
  checkRoutedBlock(ctx, path, def, {
    committee: false,
    shapeTools: declaredToolLists([def.tools]),
    toolLess: false,
  });
}

/** Every model slot and pool on an agent-like block, plus its sub-agents. */
function checkRoutedBlock(
  ctx: SpecModelCheckContext,
  path: (string | number)[],
  block: SpecRoutedBlock,
  host: SpecRoutedHost,
): void {
  checkModelSlot(ctx, [...path, "model"], block.model);
  for (const [i, fallback] of (block.model_fallbacks ?? []).entries()) {
    checkModelSlot(ctx, [...path, "model_fallbacks", i], fallback);
  }
  if (block.model_tiers !== undefined) {
    checkModelSlot(ctx, [...path, "model_tiers", "fast"], block.model_tiers.fast);
    checkModelSlot(ctx, [...path, "model_tiers", "default"], block.model_tiers.default);
  }
  if (block.model_pool !== undefined) {
    checkModelPool(ctx, [...path, "model_pool"], block.model_pool, host);
  }
  if (block.sub_agents !== undefined) {
    for (const [name, def] of Object.entries(block.sub_agents)) {
      checkSubAgent(ctx, [...path, "sub_agents", name], def);
    }
  }
}

/** The judge-gate model slots plus `escalate_to` against the gated block's pool. */
function checkJudgeGate(
  ctx: SpecModelCheckContext,
  path: (string | number)[],
  judge: SpecJudgeGate,
  gatedPool: SpecModelPool | undefined,
  gatedLabel: string,
): void {
  checkModelSlot(ctx, [...path, "model"], judge.model);
  for (const [i, member] of (judge.judges ?? []).entries()) {
    checkModelSlot(ctx, [...path, "judges", i], member);
  }
  if (judge.escalate_to === undefined) return;
  if (gatedPool === undefined) {
    ctx.custom(
      [...path, "escalate_to"],
      `${path.join(".")}.escalate_to forces the retry_previous re-run onto a pool candidate, but ${gatedLabel} declares no model_pool`,
    );
    checkModelSlot(ctx, [...path, "escalate_to"], judge.escalate_to);
    return;
  }
  const tags = new Set<string>();
  for (const candidate of gatedPool.candidates) {
    for (const tag of candidateTags(ctx, candidate)) tags.add(tag);
  }
  checkRoleSlot(ctx, [...path, "escalate_to"], judge.escalate_to, gatedPool, tags);
}

/** The top-level auxiliary model slots the interactive shapes share. */
function checkAuxSlots(
  ctx: SpecModelCheckContext,
  spec: {
    readonly compaction?: { readonly model?: string };
    readonly security?: { readonly justification?: { readonly model?: string } };
    readonly budget?: { readonly on_exceed?: { readonly action: string; readonly model?: string } };
    readonly evaluation?: SpecEvaluationBlock;
    readonly watchme?: { readonly judge?: { readonly model: string } };
    readonly agent?: { readonly model?: string; readonly model_pool?: unknown };
  },
): void {
  checkModelSlot(ctx, ["compaction", "model"], spec.compaction?.model);
  checkModelSlot(ctx, ["security", "justification", "model"], spec.security?.justification?.model);
  if (spec.budget?.on_exceed?.action === "degrade") {
    checkModelSlot(ctx, ["budget", "on_exceed", "model"], spec.budget.on_exceed.model);
  }
  checkModelSlot(ctx, ["watchme", "judge", "model"], spec.watchme?.judge?.model);
  const evaluation = spec.evaluation;
  if (evaluation !== undefined) {
    if (evaluation.grader.type === "llm_judge") {
      checkModelSlot(ctx, ["evaluation", "grader", "model"], evaluation.grader.model);
      for (const [i, member] of (evaluation.grader.judges ?? []).entries()) {
        checkModelSlot(ctx, ["evaluation", "grader", "judges", i], member);
      }
    }
    // §7.3 — `escalate` re-runs the turn on a FORCED roster candidate, so it
    // needs a roster (forcing on a non-pool run is a compile-time error).
    if (evaluation.on_fail === "escalate" && spec.agent?.model_pool === undefined) {
      ctx.custom(
        ["evaluation", "on_fail"],
        "evaluation.on_fail: escalate re-runs a failing turn on a stronger pool candidate (strategy.cascade.escalate_to, else the strongest candidate), so agent.model_pool must be declared",
      );
    }
  }
}

function modelSurfaceIssues(data: Spec, custom: SpecAddIssue): void {
  const registry: SpecModelsRegistry = data.models ?? {};
  const mcpServers = new Set(
    Object.keys((data as { mcp_servers?: Record<string, unknown> }).mcp_servers ?? {}),
  );
  const modelDirected = specDeclaresModelDirected(data);
  switch (data.target) {
    case "cli":
    case "channel":
    case "managed": {
      const ctx: SpecModelCheckContext = {
        custom,
        registry,
        mcpServers,
        modelDirected,
        gradedInLoop: data.evaluation !== undefined,
      };
      const shapeTools = declaredToolLists([data.target === "cli" ? data.tools : data.agent.tools]);
      const host: SpecRoutedHost = { committee: false, shapeTools, toolLess: false };
      checkProfiles(ctx, host);
      checkRoutedBlock(ctx, ["agent"], data.agent, host);
      checkAuxSlots(ctx, data);
      return;
    }
    case "workflow": {
      const ctx: SpecModelCheckContext = {
        custom,
        registry,
        mcpServers,
        modelDirected,
        gradedInLoop: data.steps.some((s) => "kind" in s && s.kind === "judge"),
      };
      checkProfiles(ctx, {
        committee: true,
        shapeTools: declaredToolLists(data.steps.map((s) => ("tools" in s ? s.tools : undefined))),
        toolLess: false,
      });
      checkModelSlot(ctx, ["model"], data.model);
      checkAuxSlots(ctx, data);
      for (const [i, step] of data.steps.entries()) {
        // `kind` exists ONLY on the judge variant, so the `in` check is the
        // discriminator in BOTH branches (a `=== "judge"` conjunct would
        // narrow the single remaining member's property, not the union).
        if ("kind" in step) {
          const previous = data.steps[i - 1];
          const gatedPool =
            previous !== undefined && "model_pool" in previous ? previous.model_pool : undefined;
          checkJudgeGate(
            ctx,
            ["steps", i, "judge"],
            step.judge,
            gatedPool,
            previous !== undefined ? `the gated step "${previous.name}"` : "the gated step",
          );
          continue;
        }
        checkRoutedBlock(ctx, ["steps", i], step, {
          committee: true,
          shapeTools: declaredToolLists([step.tools]),
          toolLess: false,
        });
      }
      return;
    }
    case "graph": {
      const nodes = Object.entries(data.nodes);
      const ctx: SpecModelCheckContext = {
        custom,
        registry,
        mcpServers,
        modelDirected,
        gradedInLoop: nodes.some(([, n]) => "kind" in n && n.kind === "judge"),
      };
      checkProfiles(ctx, {
        committee: true,
        shapeTools: declaredToolLists(nodes.map(([, n]) => ("tools" in n ? n.tools : undefined))),
        toolLess: false,
      });
      checkModelSlot(ctx, ["model"], data.model);
      checkAuxSlots(ctx, data);
      for (const [name, node] of nodes) {
        if ("kind" in node) {
          // The upstream node is an edge-time fact, so `escalate_to` is
          // checked against the UNION of the graph's node pools: any tag or
          // roster $profile declared on some node is accepted here; the
          // ir-pass pins it to the actual upstream node once edges resolve.
          const pools = nodes.flatMap(([, n]) =>
            "model_pool" in n && n.model_pool !== undefined ? [n.model_pool] : [],
          );
          const union: SpecModelPool | undefined =
            pools.length > 0
              ? { ...(pools[0] as SpecModelPool), candidates: pools.flatMap((p) => p.candidates) }
              : undefined;
          checkJudgeGate(ctx, ["nodes", name, "judge"], node.judge, union, "no graph node");
          continue;
        }
        checkRoutedBlock(ctx, ["nodes", name], node, {
          committee: true,
          shapeTools: declaredToolLists([node.tools]),
          toolLess: false,
        });
      }
      return;
    }
    case "crew": {
      const ctx: SpecModelCheckContext = {
        custom,
        registry,
        mcpServers,
        modelDirected,
        gradedInLoop: false,
      };
      const roles = Object.entries(data.roles);
      checkProfiles(ctx, {
        committee: true,
        shapeTools: declaredToolLists(roles.map(([, r]) => r.tools)),
        toolLess: false,
      });
      checkModelSlot(ctx, ["model"], data.model);
      checkAuxSlots(ctx, data);
      for (const [name, role] of roles) {
        checkRoutedBlock(ctx, ["roles", name], role, {
          committee: true,
          shapeTools: declaredToolLists([role.tools]),
          toolLess: false,
        });
      }
      if (data.routing?.model !== undefined) {
        if (data.routing.kind !== "llm") {
          custom(
            ["routing", "model"],
            `crew.routing.model is the model the kind: llm router runs on — routing.kind is "${data.routing.kind}", which never calls a model`,
          );
        }
        checkModelSlot(ctx, ["routing", "model"], data.routing.model);
      }
      return;
    }
    case "pipeline":
    case "research":
    case "batch":
    case "browser": {
      const ctx: SpecModelCheckContext = {
        custom,
        registry,
        mcpServers,
        modelDirected,
        gradedInLoop: false,
      };
      const toolLess = data.target === "pipeline";
      const host: SpecRoutedHost = {
        committee: false,
        shapeTools: toolLess ? undefined : declaredToolLists([data.tools]),
        toolLess,
      };
      checkProfiles(ctx, host);
      checkRoutedBlock(ctx, ["agent"], data.agent, host);
      checkAuxSlots(ctx, data);
      if (data.target === "browser") {
        checkModelSlot(ctx, ["groundingModel"], data.groundingModel);
      }
      return;
    }
    case "voice":
    case "eval":
    case "onchain":
    case "onchain-game": {
      // Profile → model/params only on these shapes (§11.3); the other
      // profile fields are reported as field-precise warnings at lower time.
      const ctx: SpecModelCheckContext = {
        custom,
        registry,
        mcpServers,
        modelDirected,
        gradedInLoop: false,
      };
      checkProfiles(ctx, {
        committee: false,
        shapeTools: declaredToolLists([data.target === "eval" ? data.agent.tools : data.tools]),
        toolLess: false,
      });
      checkModelSlot(ctx, ["agent", "model"], data.agent.model);
      checkAuxSlots(ctx, data);
      return;
    }
    default:
      return;
  }
}

export function parseSpec(yamlText: string): Spec {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (err) {
    throw new SpecParseError("invalid YAML", err);
  }

  const bypass = bypassModeIssue(raw);
  if (bypass !== undefined) {
    throw new SpecParseError(bypass.message);
  }

  const result = Spec.safeParse(raw);
  if (!result.success) {
    // The first problems, each with a short path, and how many more there are.
    const problems = shortSpecIssues(result.error.issues).map((i) =>
      i.code === "more_problems"
        ? `  ${i.message}`
        : `  ${i.path.join(".") || "<root>"}: ${i.message}`,
    );
    throw new SpecParseError(`spec validation failed:\n${problems.join("\n")}`, result.error);
  }
  const issues = crossFieldIssues(result.data);
  const firstIssue = issues[0];
  if (firstIssue !== undefined) {
    throw new SpecParseError(cutTo(firstIssue.message, MESSAGE_CHARS));
  }
  return result.data;
}

/** yaml's parse errors carry 1-indexed line/column in `linePos`. */
function yamlSyntaxIssue(err: unknown): SpecIssue {
  const linePos = (err as { linePos?: ReadonlyArray<{ line: number; col: number }> }).linePos;
  const pos = Array.isArray(linePos) && linePos[0] !== undefined ? linePos[0] : undefined;
  const raw = err instanceof Error ? err.message : String(err);
  // yaml's message embeds a multi-line code frame; keep the first line and
  // move its trailing position marker into a uniform suffix.
  const firstLine = (raw.split("\n")[0] ?? raw).trim();
  const cleaned =
    pos !== undefined ? firstLine.replace(/ at line \d+, column \d+:?$/, "") : firstLine;
  const where = pos !== undefined ? ` (line ${pos.line}, column ${pos.col})` : "";
  return { path: [], code: "yaml_syntax", message: `invalid YAML: ${cleaned}${where}` };
}

/**
 * Flatten zod issues to `SpecIssue`s. `invalid_union` issues (the workflow
 * step / graph node / continuity / thredz / provability unions) are replaced
 * by the most plausible branch's issues ({@link plausibleUnionBranch}) — a
 * branch whose type matched the value, then the one that failed with the
 * FEWEST problems, ties broken by the fewest unrecognized KEYS (so a step that
 * declares `kind: judge` with a typo inside `judge:` reports the judge
 * branch's problem, not the regular branch's "unrecognized 'kind'") — so a
 * malformed union member reports its actual problem instead of an opaque
 * "Invalid input". Union sub-issues carry document-absolute paths in zod
 * v3, so no re-prefixing is needed.
 */
function unrecognizedKeyCount(err: z.ZodError): number {
  let count = 0;
  for (const issue of err.issues) {
    if (issue.code === z.ZodIssueCode.unrecognized_keys) count += issue.keys.length;
  }
  return count;
}

/**
 * 1 when the branch failed because the value is the wrong TYPE for it
 * altogether (an `invalid_type` AT the union's own path) — the least
 * plausible branch, which {@link plausibleUnionBranch} ranks LAST before it
 * compares anything else. 0.8.0:
 * `provability: { level: bogus }` used to report the shorthand branch's
 * "expected a rung name, received object" rather than the object branch's
 * bad `level`, because both fail once.
 */
function rootTypeMismatch(err: z.ZodError, unionPath: ReadonlyArray<string | number>): number {
  return err.issues.some(
    (i) =>
      i.code === z.ZodIssueCode.invalid_type &&
      i.path.length === unionPath.length &&
      i.path.every((seg, k) => seg === unionPath[k]),
  )
    ? 1
    : 0;
}

/**
 * The most plausible failed branch of a union: one whose TYPE matched the
 * value first (a scalar-or-object union fed an object is about the object
 * branch, however many of its keys are wrong — 0.8.0: `provability:
 * { level: cited, on_fail: retries, render: markdown }` used to report the
 * shorthand branch's single "expected a rung name, received object" because
 * the object branch failed twice), then the fewest problems, then the fewest
 * unrecognized keys. Shared by `parseSpecIssues` and the provability union's
 * `parseSpec` message, so both name the same field.
 */
function plausibleUnionBranch(
  unionErrors: ReadonlyArray<z.ZodError>,
  unionPath: ReadonlyArray<string | number>,
): z.ZodError | undefined {
  return [...unionErrors].sort(
    (a, b) =>
      rootTypeMismatch(a, unionPath) - rootTypeMismatch(b, unionPath) ||
      a.issues.length - b.issues.length ||
      unrecognizedKeyCount(a) - unrecognizedKeyCount(b),
  )[0];
}

function zodIssuesToSpecIssues(zodIssues: ReadonlyArray<z.ZodIssue>): SpecIssue[] {
  const out: SpecIssue[] = [];
  for (const issue of zodIssues) {
    if (issue.code === z.ZodIssueCode.invalid_union && issue.unionErrors.length > 0) {
      const best = plausibleUnionBranch(issue.unionErrors, issue.path);
      if (best !== undefined && best.issues.length > 0) {
        out.push(...zodIssuesToSpecIssues(best.issues));
        continue;
      }
    }
    out.push({ path: [...issue.path], message: issue.message, code: issue.code });
  }
  return out;
}

/**
 * Loop contract 0.4 (Batch B, G04) — the non-throwing sibling of
 * {@link parseSpec}: parse `yamlText` and return EVERY diagnostic as a
 * structured issue list (`[]` when the spec is valid). Built on the same
 * internals as `parseSpec` — which keeps its throw behaviour — so the two
 * can never disagree about validity:
 *
 *   - YAML syntax errors → one issue, `path: []`, `code: "yaml_syntax"`,
 *     line/column in the message.
 *   - schema failures    → one issue per zod issue (zod's own `code`s),
 *     with `invalid_union` flattened to the most plausible branch.
 *   - cross-field checks → `code: "custom"` with a best-effort path.
 */
export function parseSpecIssues(yamlText: string): SpecIssue[] {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (err) {
    return [yamlSyntaxIssue(err)];
  }
  const bypass = bypassModeIssue(raw);
  if (bypass !== undefined) return [bypass];
  const result = Spec.safeParse(raw);
  if (!result.success) return zodIssuesToSpecIssues(result.error.issues);
  return crossFieldIssues(result.data);
}

/**
 * Loop contract 0.4 (Batch B, G03) — the whole Spec union as a JSON-Schema
 * document. The document root is a `$ref` to `#/definitions/CrewhausSpec`
 * (the target-discriminated union); every target shape additionally gets
 * its own named definition (`#/definitions/cli`, `#/definitions/workflow`,
 * …) so tooling (editors, the compiler-worker `GET /schema` endpoint, the
 * studio) can link straight to one shape. Zod `.describe()` annotations
 * surface as JSON-Schema `description` keys. Pure function of this module
 * — no I/O, deterministic output.
 */
export function specJsonSchema(): Record<string, unknown> {
  return zodToJsonSchema(Spec, {
    name: "CrewhausSpec",
    definitions: {
      cli: cliSchema,
      workflow: workflowSchema,
      channel: channelSchema,
      graph: graphSchema,
      managed: managedSchema,
      pipeline: pipelineSchema,
      crew: crewSchema,
      research: researchSchema,
      batch: batchSchema,
      voice: voiceSchema,
      browser: browserSchema,
      eval: evalSchema,
      onchain: onchainSchema,
      "onchain-game": onchainGameSchema,
    },
  }) as Record<string, unknown>;
}
