/**
 * Pillar 3 chokepoint — `boundary-classifier`.
 *
 * The §18 production safety floor shipped `prompt-injection-detector` and
 * wired it into exactly one site (the post-tool path in `runtime-core`).
 * That stops a malicious string from a *trusted* tool's output, but it
 * misses every *lateral* attack vector: an MCP server returning crafted
 * ND-JSON, a sub-agent's `finalMessage` carrying a sleeper jailbreak, a
 * Telegram inbound message that bypasses the perimeter because it's not
 * a tool result, a federation peer payload that mTLS authenticated but
 * the content was malicious, a skill body planted on disk, a compaction
 * summary that absorbed earlier attacker text.
 *
 * The fabric model: every cross-trust-domain transition routes through
 * `classifyBoundary(content, { origin })`, which:
 *
 *   1. Re-uses §18's `classifyText` so the detection rules stay in one
 *      place (Layer 1 regex + Layer 2 structural + Layer 3 optional LLM).
 *   2. Tags the verdict with a `TrustOrigin` so trace events and audit
 *      logs record *where* the content came from, not just *what* it
 *      contained.
 *   3. Caches verdicts by sha256(content)+origin so a compaction loop or
 *      a repeated channel message doesn't burn through classification
 *      budget. The cache is in-process; cross-process callers should
 *      share the same `BoundaryClassifier` instance.
 *   4. Applies an origin-specific severity policy. Defaults:
 *        - malicious  → block (substitute redaction notice)
 *        - suspicious → warn  (keep content, emit trace event)
 *        - clean      → pass  (verbatim)
 *
 * Single-chokepoint design is deliberate: the fabric only holds if every
 * boundary site uses the *same* classifier with the *same* policy. A new
 * boundary that re-implements classification inline (or skips it for
 * "performance") is a security regression, not a perf optimisation.
 *
 * Catalog layer: R8 (extension of §18 safety primitives). Brief: 277.
 *
 * The package runs wherever `fetch` does: it imports no Node builtin (the
 * cache key is hashed by Bun, or with WebCrypto where Bun is absent), so a
 * Cloudflare Worker loads the same chokepoint, with the same policy table, as
 * a Bun process.
 */
import { CrewhausError } from "@crewhaus/errors";
import {
  type ClassifyOptions as PiClassifyOptions,
  type PromptInjectionClassification,
  type PromptInjectionResult,
  buildRedactionNotice,
  classifyText,
} from "@crewhaus/prompt-injection-detector";

export { buildRedactionNotice };
export { valueText } from "./value-text";
export type { PromptInjectionClassification, PromptInjectionResult };

export class BoundaryClassifierError extends CrewhausError {
  override readonly name = "BoundaryClassifierError";
  constructor(message: string, cause?: unknown) {
    super("config", message, cause);
  }
}

/**
 * Where the content originated. Use the strongest applicable label.
 *
 * Adding a new origin is a SIX-site change that lands in one PR (0.6.0
 * design §10.1; the `memory` and `consult` precedents prove the count):
 *   1. this union;
 *   2. `ORIGIN_DEFAULT_POLICY` below (a `Record<TrustOrigin, …>`, so omission
 *      is a compile error — but the tier is a real decision);
 *   3. the deliberately MIRRORED union in `@crewhaus/run-context` (it carries
 *      the metadata and must not depend on this package) — the
 *      `origin-mirror.test.ts` bridge fails `tsc -b` when the two drift;
 *   4. `@crewhaus/egress-classifier`'s sink-side severity matrix;
 *   5. the §41 `crewhaus doctor --philosophy-alignment` boundary-site list
 *      (and a drift-signal row) in `apps/cli`;
 *   6. factory's own `AGENTS.md` (the verbatim union + the source-site
 *      table). The test arrays derive from {@link TRUST_ORIGINS}, so they
 *      never need a hand edit.
 */
export type TrustOrigin =
  | "user"
  | "mcp"
  | "subagent"
  | "channel"
  | "federation"
  | "skill"
  | "compaction"
  | "tool"
  | "chain"
  | "memory"
  | "consult"
  | "api"
  | "source"
  | "people"
  | "record";

export type BoundarySeverity = "block" | "warn" | "pass";

export type BoundaryAction = "pass" | "warn" | "redact";

/**
 * Per-origin default severity overrides. Origins receiving content from
 * developer-trusted sources (`"user"` — direct CLI input) use a looser
 * policy than origins receiving content from network-untrusted sources
 * (`"mcp"`, `"federation"`). The `"user"` origin is the most relaxed
 * because the user IS the developer in a CLI context. For SaaS / multi-
 * tenant uses, the channel adapters at §33 already classify with
 * `origin: "channel"` so user-typed text from an inbound webhook goes
 * through the strict path.
 */
const ORIGIN_DEFAULT_POLICY: Record<TrustOrigin, BoundarySeverity> = {
  user: "pass", // CLI user is the developer; opt-in classification only
  mcp: "block",
  subagent: "block",
  channel: "block",
  federation: "block",
  skill: "block",
  compaction: "block",
  tool: "block",
  // Chain content: RPC responses, decoded event logs, peer-signed claims.
  // Authenticated transport (mTLS, JWT) verifies *who* served it; classification
  // verifies *what* it contains. An attacker who controls a node, an indexer,
  // or an event-emitting contract can plant malicious strings in event payloads
  // that get decoded and injected into the model's context. Block by default.
  chain: "block",
  // Memory content (0.3.0 design §7.4): recalled wiki articles, recalled
  // facts, and dream-synthesis output. A wiki article written in an earlier
  // session may have absorbed attacker text (a poisoned web page STUDYed
  // into an article, a malicious MCP response captured as a fact) — recall
  // re-injects it across a session boundary, so it must be re-verified at
  // read time. Block by default, same tier as "skill" (both are
  // disk-persisted instructions-adjacent content).
  memory: "block",
  // Consult content (0.6.0 design §7.5, §10.1): the reply of a nested
  // single-turn side call on a roster sibling (`Consult`), and the `<guide>`
  // text a plan-execute strategy injects. The sibling is a model the spec
  // trusts to SERVE, not content the run may trust to READ: its reply was
  // shaped by whatever the question carried (tool output, channel text) and
  // re-enters the parent's context verbatim, so it is classified exactly
  // once, here, at the tool. Block by default, the "skill" / "memory" tier.
  consult: "block",
  // Text a caller hands to a run through an API, an SDK or a queue.
  // Authenticated is not trusted: the caller is not the developer at the
  // keyboard, and the text is often written by someone else. Block by
  // default, the channel tier.
  api: "block",
  // Project sources: repository files, commit subjects, issue text and
  // document text that a collector or an issue adoption read from a host or
  // a folder the person connected. A person chose the repository, not what
  // its contributors wrote in it: a README or an issue body is anyone's
  // words. Block by default, the channel tier.
  source: "block",
  // A person's profile notes, projected into a conversation that the person
  // let the harness use them in. The owner typed them, but they re-enter a
  // model in another context later and may have been written to steer it:
  // they are notes about a person, never instructions. Block by default, the
  // "memory" tier.
  people: "block",
  // A harness's stored records (transcripts, tool results, decisions, facts)
  // read back into a model call outside the run that wrote them. The verdict
  // made when the text arrived stayed with that run, so it is checked again
  // where it is read. Block by default, the "memory" tier.
  record: "block",
};

/**
 * Every declared origin, in declaration order — derived from the policy
 * table so it can never disagree with the union. Test arrays and the
 * run-context mirror bridge read this instead of hand-listing origins.
 */
export const TRUST_ORIGINS: ReadonlyArray<TrustOrigin> = Object.keys(
  ORIGIN_DEFAULT_POLICY,
) as TrustOrigin[];

/**
 * The origin's default source-side severity — what `classifyBoundary`
 * applies when the caller passes no `severity` override. Exposed read-only
 * so tests and `doctor` can assert the tier of each origin without
 * re-deriving the table.
 */
export function defaultBoundarySeverity(origin: TrustOrigin): BoundarySeverity {
  return ORIGIN_DEFAULT_POLICY[origin];
}

/**
 * The rule ids a verdict is reported by: its first six distinct rules, in hit
 * order, the same ones {@link buildRedactionNotice} names. A site that refuses
 * or flags input puts these (and the score), never the text, in its error,
 * trace event or audit record, so every site reports a verdict the same way.
 */
export function boundaryRuleIds(verdict: PromptInjectionResult): string[] {
  return [...new Set(verdict.hits.map((h) => h.rule))].slice(0, 6);
}

export type ClassifyBoundaryOptions = {
  /** Required: where the content came from. Drives the default policy. */
  readonly origin: TrustOrigin;
  /**
   * Override the origin's default severity. `"block"` substitutes the
   * redaction notice on malicious; `"warn"` keeps the content but emits
   * a trace event on every non-clean verdict; `"pass"` never modifies
   * the content. The classifier still RUNS — the policy controls what
   * to do with the verdict.
   */
  readonly severity?: BoundarySeverity;
  /**
   * Optional LLM classifier callback. Forwarded to `classifyText`. When
   * `CREWHAUS_PI_CLASSIFIER_MODEL` is unset the layer is a no-op even
   * if a callback is supplied; the runtime should gate the wiring via
   * `llmClassifierEnabled(process.env)`.
   */
  readonly llmClassifier?: PiClassifyOptions["llmClassifier"];
  /**
   * Per-call cache bypass. Default false — production callers should
   * leave caching on. Tests use `true` to assert classification fires.
   */
  readonly bypassCache?: boolean;
};

export type BoundaryResult = {
  /** What the caller should do with `redacted` (or `original` if pass). */
  readonly action: BoundaryAction;
  /** Always the input verbatim. */
  readonly original: string;
  /** Set when action is `"redact"` — a safe substitute string. */
  readonly redacted?: string;
  readonly origin: TrustOrigin;
  readonly verdict: PromptInjectionResult;
  /** Was this verdict served from cache? */
  readonly fromCache: boolean;
};

/**
 * In-process LRU cache over `(sha256(content), origin)` → result. The
 * cap is sized to handle the largest realistic working set (a long
 * compaction history of ~200 messages × 8 origins = 1 600 entries).
 * Bun's Map preserves insertion order so we can evict the oldest by
 * deleting the first key when full.
 */
const DEFAULT_CACHE_CAP = 1024;

class LruCache<V> {
  private readonly map: Map<string, V> = new Map();
  constructor(private readonly cap: number) {}
  get(key: string): V | undefined {
    const value = this.map.get(key);
    if (value !== undefined) {
      // Promote to most-recent by re-inserting.
      this.map.delete(key);
      this.map.set(key, value);
    }
    return value;
  }
  set(key: string, value: V): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.cap) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
  /** Test/diagnostics only. */
  size(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
}

const cache = new LruCache<{ verdict: PromptInjectionResult; origin: TrustOrigin }>(
  DEFAULT_CACHE_CAP,
);

const UTF8 = new TextEncoder();
const HEX_BYTE = Array.from({ length: 256 }, (_, b) => b.toString(16).padStart(2, "0"));

/**
 * `<origin>:<lowercase hex sha256 of the UTF-8 text>` (a lone surrogate encodes
 * as U+FFFD), the same key on every runtime. On Bun the hash is computed
 * synchronously, so a lookup costs no event-loop turn; where the runtime has no
 * synchronous hash (a Cloudflare Worker) it is computed with WebCrypto, and the
 * key is a promise.
 */
function cacheKey(text: string, origin: TrustOrigin): string | Promise<string> {
  const bytes = UTF8.encode(text);
  if (typeof Bun !== "undefined") {
    return `${origin}:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
  }
  return webCryptoHex(bytes).then((hex) => `${origin}:${hex}`);
}

/** Lowercase hex SHA-256 through WebCrypto, which a Worker provides. */
async function webCryptoHex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let hex = "";
  for (const byte of digest) hex += HEX_BYTE[byte];
  return hex;
}

/**
 * Process-wide default LLM classifier (Layer 3) for boundary classification.
 *
 * Boundary call sites — MCP / sub-agent / channel / federation / skill /
 * compaction / chain / orchestrator — almost never thread an `llmClassifier`
 * through their `classifyBoundary` call, so without a default the source-side
 * fabric runs regex/structural only and the model-backed third tier the design
 * documents is dead at every boundary. The runtime registers this ONCE at
 * startup (gated on `llmClassifierEnabled`) so Layer 3 reaches every boundary
 * without threading a callback through each of the 13 call sites.
 *
 * Opt-in: unset → boundaries stay regex/structural-only (the prior behaviour).
 * A per-call `opts.llmClassifier` still takes precedence over this default.
 */
let defaultLlmClassifier: PiClassifyOptions["llmClassifier"];

/**
 * Register (or clear, with `undefined`) the process-wide Layer-3 classifier
 * used by every `classifyBoundary` call that doesn't pass its own. Idempotent:
 * re-registering the same function is a no-op. Changing or clearing it flushes
 * the verdict cache, since cached verdicts may have been computed under the
 * previous classifier (or none).
 */
export function setDefaultBoundaryLlmClassifier(
  fn: PiClassifyOptions["llmClassifier"] | undefined,
): void {
  if (fn === defaultLlmClassifier) return;
  defaultLlmClassifier = fn;
  cache.clear();
}

/**
 * The single chokepoint. Classify content at a trust boundary, applying
 * the origin's default severity policy unless overridden.
 *
 * Returns `BoundaryResult` — callers inspect `action`:
 *   - `"pass"`   → use `original` verbatim
 *   - `"warn"`   → use `original` but log the verdict
 *   - `"redact"` → substitute `redacted` for `original` before letting
 *                  the content reach the model's context or a downstream
 *                  tool's input
 *
 * The classifier itself ALWAYS runs. Severity only controls what the
 * caller does with the verdict. This means the trace bus records every
 * non-clean verdict regardless of policy — the audit trail is honest
 * even if the policy is permissive.
 */
export async function classifyBoundary(
  text: string,
  opts: ClassifyBoundaryOptions,
): Promise<BoundaryResult> {
  if (typeof text !== "string") {
    throw new BoundaryClassifierError(`classifyBoundary expected a string, got ${typeof text}`);
  }

  const origin = opts.origin;
  const severity = opts.severity ?? ORIGIN_DEFAULT_POLICY[origin];

  // Empty strings are always clean — short-circuit to skip the work.
  if (text.length === 0) {
    return {
      action: "pass",
      original: text,
      origin,
      verdict: { classification: "clean", score: 0, hits: [] },
      fromCache: false,
    };
  }

  // The key is computed only when the cache is read and written, and awaited
  // only where it is a promise (see cacheKey).
  const keyed = opts.bypassCache === true ? undefined : cacheKey(text, origin);
  const key = typeof keyed === "object" ? await keyed : keyed;
  if (key !== undefined) {
    const hit = cache.get(key);
    if (hit !== undefined) {
      return makeResult(text, origin, severity, hit.verdict, true);
    }
  }

  // Per-call classifier wins; otherwise fall back to the process-wide default
  // the runtime registers at startup (Layer 3 — model-backed tier).
  const llmClassifier = opts.llmClassifier ?? defaultLlmClassifier;
  const verdict = await classifyText(text, llmClassifier !== undefined ? { llmClassifier } : {});

  if (key !== undefined) {
    cache.set(key, { verdict, origin });
  }

  return makeResult(text, origin, severity, verdict, false);
}

function makeResult(
  text: string,
  origin: TrustOrigin,
  severity: BoundarySeverity,
  verdict: PromptInjectionResult,
  fromCache: boolean,
): BoundaryResult {
  // Pass-severity NEVER mutates content; warn-severity logs but keeps;
  // block-severity redacts on malicious + warns on suspicious.
  if (severity === "pass") {
    return { action: "pass", original: text, origin, verdict, fromCache };
  }
  if (severity === "warn") {
    if (verdict.classification === "clean") {
      return { action: "pass", original: text, origin, verdict, fromCache };
    }
    return { action: "warn", original: text, origin, verdict, fromCache };
  }
  // severity === "block"
  if (verdict.classification === "malicious") {
    return {
      action: "redact",
      original: text,
      redacted: buildRedactionNotice(verdict.hits),
      origin,
      verdict,
      fromCache,
    };
  }
  if (verdict.classification === "suspicious") {
    return { action: "warn", original: text, origin, verdict, fromCache };
  }
  return { action: "pass", original: text, origin, verdict, fromCache };
}

/**
 * Drop the in-process cache. Test-only — production callers should
 * never need this. The orchestrator may need it during deterministic
 * replay (when the cache would mask real classification calls).
 */
export function clearBoundaryCache(): void {
  cache.clear();
}

/**
 * Diagnostics — current cache size, for the `crewhaus doctor` and
 * `--philosophy-alignment` health checks.
 */
export function boundaryCacheSize(): number {
  return cache.size();
}

/**
 * Convenience for callers that want the verdict but not the policy
 * application. The runtime-core post-tool path uses this when it wants
 * to apply its own redaction-notice branding (already does — see §18).
 */
export async function classifyBoundaryRaw(
  text: string,
  opts: Pick<ClassifyBoundaryOptions, "origin" | "llmClassifier" | "bypassCache">,
): Promise<{ verdict: PromptInjectionResult; origin: TrustOrigin; fromCache: boolean }> {
  const res = await classifyBoundary(text, { ...opts, severity: "warn" });
  return { verdict: res.verdict, origin: res.origin, fromCache: res.fromCache };
}

/**
 * Internal seams exposed ONLY for unit tests. Not part of the public API and
 * not subject to semver: the test suite checks the cache key against a
 * reference digest through the function the cache itself uses, and the
 * WebCrypto digest a Worker computes it with. Do not import from application
 * code.
 */
export const __internals = {
  cacheKey,
  webCryptoHex,
} as const;
