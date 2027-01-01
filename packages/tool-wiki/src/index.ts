/**
 * v0.3.0 Goal 2 — `tool-wiki` (design §3.2, PR 9).
 *
 * RegisteredTools over `@crewhaus/wiki-store` carrying EXACTLY the
 * thredz-mcp wiki tool vocabulary — names and input schemas — so one skill
 * vocabulary, one set of permission rules, and one `tool_config` surface
 * work identically on the local and Thredz backends (when `backend:
 * thredz`, these local tools are not registered and the synthesized Thredz
 * MCP server's tools alias onto the same names):
 *
 *   wiki_recall           readOnly    — PRIMARY RECALL, hybrid + one-hop
 *   wiki_semantic_search  readOnly    — embedding-only ranking; degrades
 *                                       to keyword search with a note when
 *                                       no embedder is configured (the same
 *                                       degradation Thredz applies on
 *                                       keyword-only plans)
 *   wiki_search           readOnly    — BM25 keyword search
 *   wiki_get              readOnly    — one article in full
 *   wiki_write            destructive + requireJustification — versioned
 *                                       upsert (supersede, never delete)
 *   wiki_list             readOnly    — REFLECT entry point (stale-first
 *                                       by default: sort updated asc)
 *   wiki_related          readOnly    — dedup/contradiction candidates
 *   wiki_set_signals      destructive + requireJustification — verified /
 *                                       confidence promotion+demotion
 *   wiki_stats            readOnly    — corpus health
 *   log_knowledge_gap     destructive (sideEffect audit-and-allow — NO
 *                                       justification; logging a gap is the
 *                                       honest low-friction path, §7.4)
 *
 * The tools read and write local files and are `scope: "internal"`, with
 * one exception. When the store has an embedder that leaves the process
 * (`memory.wiki.embedder` naming anything but `mock/…`), `wiki_recall`,
 * `wiki_semantic_search` and `wiki_related` POST the query and article text
 * to that provider, so they are built `scope: "external"` with
 * `ioCapability: "network"`: the query goes through the egress classifier
 * and `compile --strict` counts them. They stay `readOnly`, and the
 * destination is the operator's configured embedder, never one the model
 * picks. `wiki_search`, `wiki_get`, `wiki_list` and the writers never call
 * the embedder.
 *
 * ## Pillar 3 — the `memory` TrustOrigin (two-site pattern)
 *
 * Everything the read tools render from an article is classified at the
 * `"memory"` TrustOrigin BEFORE it reaches the model: a wiki article written
 * in an earlier session may have absorbed attacker text (a poisoned page
 * STUDYed into an article), and recall re-injects it across a session
 * boundary. That is the body, and also the title, the tags and the sources
 * line, which are free text too (0.7.1; only the slug is validated).
 *
 * The unit is one article: `wiki_get` and `wiki_recall` classify each
 * article's header and body together, and the list-style tools (`wiki_search`,
 * `wiki_semantic_search`, `wiki_list`, `wiki_related`) classify each row. On
 * a malicious verdict that article or row is replaced by its slug, version
 * and the redaction notice (the slug stays, so a REFLECT pass can still find
 * and fix it), and the others render normally. Per-article classification
 * also keeps each unit inside the classifier's window, which a whole large
 * result would not be. List rows are checked by the local layers one by one,
 * but go to a model-backed classifier (Layer 3) in chunks of rows, so a long
 * list costs a few model calls rather than one per row; see `classifyRows`.
 * Neighbouring rows are also classified side by side, so an injection split
 * across two rows redacts both of them.
 * A non-blocked unit is `tagContent`-ed into
 * `RunContext.dataLineage` under origin `"memory"` (the skills-registry
 * two-site pattern) so the sink-side egress fabric can attribute a later
 * exfiltration to the memory boundary.
 *
 * ## Write-path governance (design §3.3)
 *
 * Constructed with `{ requireSources: true }` (the learning-mode
 * enforcement), `wiki_write` deterministically REJECTS bodies without a
 * `## Sources` heading — what was prompt-only discipline in the expert
 * demo becomes a hard gate. Default false.
 *
 * ## A person's correction survives the agent (the read ledger)
 *
 * `wiki_write` writes over the version the session last READ, not the one
 * on disk right before the write: a bounded read ledger
 * ({@link createWikiReadLedger}) remembers, per session, the version of each
 * article whose body `wiki_get` or `wiki_recall` returned. An overwrite of an
 * article that changed since that read is refused with the two versions,
 * and an overwrite of a version a person wrote (the store's `author`) that
 * the session never read is refused too, so an edit made from the CLI or
 * Hangar is never lost to an agent working from an older copy. Search,
 * list, related, semantic search, a redacted article and a `concise` read
 * that cut the body are not reads. `log_knowledge_gap` re-reads and appends
 * within one call, so it keeps any correction and is not guarded.
 *
 * ## `log_knowledge_gap` (decoupled)
 *
 * Takes an injected `logGap` callback — the plan-store wiring happens in
 * the composition-root PR; this package never imports continuity-store.
 * Without a callback the tool still works standalone: the gap is written
 * into the wiki itself as a `gap-<topic>` article under the reserved
 * `gaps/` tag, so the STUDY loop can find it with `wiki_list`.
 *
 * Mutations emit the additive event-log kind `wiki_write` through an
 * injected `appendEvent` seam (tool-plan's pattern) — emitters or
 * memory-service decide where events land; nothing here imports runtime
 * wiring.
 */
import { buildRedactionNotice, classifyBoundary } from "@crewhaus/boundary-classifier";
import type { WikiWriteEventPayload } from "@crewhaus/event-log";
import { type RunContext, formatAgentIdentity, tagContent } from "@crewhaus/run-context";
import { buildTool } from "@crewhaus/tool-builder";
import {
  type RegisteredTool,
  type ToolExecuteContext,
  type ToolReadRef,
  markReportsKnowledge,
} from "@crewhaus/tool-catalog";
import {
  type WikiCreatedBy,
  type WikiEmbedder,
  type WikiHit,
  type WikiRef,
  type WikiStore,
  WikiVersionConflictError,
  createWikiStore,
  isWikiSlug,
} from "@crewhaus/wiki-store";
import { z } from "zod";

/**
 * The thredz-mcp wiki tool names, pinned (server.ts TOOLS, v0.2.0). The
 * parity test asserts the registered set equals this list EXACTLY — a
 * drifted name would silently fork the skill vocabulary between backends.
 */
export const THREDZ_WIKI_TOOL_NAMES = [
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
] as const;

/** The reserved tag marking standalone-logged knowledge gaps (§3.2). */
export const GAPS_TAG = "gaps/";

/** A recorded knowledge gap — the `logGap` callback's input. */
export type KnowledgeGap = {
  readonly topic: string;
  readonly detail?: string;
  readonly tags: readonly string[];
  readonly priority: "low" | "medium" | "high";
};

/** The `wiki_write` event emitted through the injected append seam. */
export type WikiEvent = { readonly kind: "wiki_write"; readonly payload: WikiWriteEventPayload };

/**
 * The injected append seam: typically wired to the session event log's
 * `append` (and/or the trace bus) by the emitter or memory-service. Should
 * not throw; a throwing sink fails the tool call loudly rather than
 * dropping audit events silently.
 */
export type AppendWikiEvent = (event: WikiEvent) => void | Promise<void>;

export type CreateWikiToolsOptions = {
  readonly specName: string;
  readonly rootDir?: string;
  /** Inject a custom store implementation for tests. */
  readonly store?: WikiStore;
  /** Enables hybrid recall + real `wiki_semantic_search` on the default store. */
  readonly embedder?: WikiEmbedder;
  /**
   * Learning-mode write governance (design §3.3): when true, `wiki_write`
   * deterministically rejects bodies without a `## Sources` heading.
   */
  readonly requireSources?: boolean;
  /** Gap sink — the composition root wires this to the plan store. Absent →
   *  the standalone wiki fallback under the `gaps/` tag. `ctx` is the call's,
   *  so the sink can note which conversation logged the gap. */
  readonly logGap?: (gap: KnowledgeGap, ctx?: ToolExecuteContext) => string | Promise<string>;
  /** Event-log append seam — see `AppendWikiEvent`. */
  readonly appendEvent?: AppendWikiEvent;
  readonly now?: () => Date;
  /**
   * Which article versions each session has read (see
   * {@link createWikiReadLedger}). Default: a fresh ledger per bundle. A
   * channel daemon passes one shared ledger so its conversations share the
   * bound.
   */
  readonly readLedger?: WikiReadLedger;
};

/** Per session, the version of each article whose body the session was shown. */
export type WikiReadLedger = {
  /** Record that `session` received the body of `slug` at `version`. */
  noteRead(session: string, slug: string, version: number): void;
  /** The version `session` last read of `slug`, or `undefined` when it never did. */
  lastRead(session: string, slug: string): number | undefined;
};

export type WikiReadLedgerOptions = {
  /** Sessions kept; the least recently used is dropped past it. Default 256. */
  readonly maxSessions?: number;
  /** Articles kept per session; the least recently used is dropped past it. Default 1024. */
  readonly maxSlugs?: number;
};

/**
 * A bounded read ledger: least-recently-used sessions, and least-recently-used
 * articles within a session, are dropped at the bounds. A dropped entry reads
 * as never read, which is the cautious answer (the guard asks for a fresh
 * read of a person's version, and otherwise writes over the version on disk).
 */
export function createWikiReadLedger(opts: WikiReadLedgerOptions = {}): WikiReadLedger {
  const maxSessions = Math.max(1, opts.maxSessions ?? 256);
  const maxSlugs = Math.max(1, opts.maxSlugs ?? 1024);
  const sessions = new Map<string, Map<string, number>>();
  const touch = (session: string): Map<string, number> | undefined => {
    const slugs = sessions.get(session);
    if (slugs !== undefined) {
      sessions.delete(session);
      sessions.set(session, slugs);
    }
    return slugs;
  };
  return {
    noteRead(session, slug, version) {
      let slugs = touch(session);
      if (slugs === undefined) {
        slugs = new Map();
        sessions.set(session, slugs);
        if (sessions.size > maxSessions) {
          const oldest = sessions.keys().next().value;
          if (oldest !== undefined) sessions.delete(oldest);
        }
      }
      slugs.delete(slug);
      slugs.set(slug, version);
      if (slugs.size > maxSlugs) {
        const oldest = slugs.keys().next().value;
        if (oldest !== undefined) slugs.delete(oldest);
      }
    },
    lastRead(session, slug) {
      return touch(session)?.get(slug);
    },
  };
}

export type WikiToolBundle = {
  readonly recall: RegisteredTool;
  readonly semanticSearch: RegisteredTool;
  readonly search: RegisteredTool;
  readonly get: RegisteredTool;
  readonly write: RegisteredTool;
  readonly list: RegisteredTool;
  readonly related: RegisteredTool;
  readonly setSignals: RegisteredTool;
  readonly stats: RegisteredTool;
  readonly logKnowledgeGap: RegisteredTool;
  /** Every tool above, registration-ready. */
  readonly all: readonly RegisteredTool[];
  /** Exposed for direct inspection (tests, CLI verbs). */
  readonly store: WikiStore;
};

// ---------------------------------------------------------------------------
// schemas — field-for-field mirrors of thredz-mcp's TOOLS inputSchemas
// ---------------------------------------------------------------------------

/**
 * `space` rides on every wiki tool for cross-backend parity with thredz-mcp
 * 0.3.0, which accepts it on all nine. Locally it is a no-op — the file wiki is
 * a single unspaced corpus — but accepting it means a spec written against the
 * Thredz backend still runs unchanged over files, which is the whole point of
 * the parity contract (`backend-conformance`, and the schema-mirror test).
 */
const spaceField = z
  .string()
  .optional()
  .describe(
    "Thredz wiki space slug or id (accepted for cross-backend parity, meaningless locally — the local wiki is a single unspaced corpus)",
  );

const recallSchema = z.object({
  query: z.string().min(1).describe("what to recall about"),
  limit: z.number().int().min(1).max(50).optional().describe("max snippets (default 6)"),
  space: spaceField,
});

const semanticSearchSchema = z.object({
  query: z.string().min(1).describe("natural-language query"),
  limit: z.number().int().min(1).max(50).optional().describe("max results (default 6)"),
  minScore: z.number().min(0).max(1).optional().describe("similarity floor 0–1 (default 0.05)"),
  space: spaceField,
});

const searchSchema = z.object({
  query: z.string().min(1).describe("keyword query"),
  space: spaceField,
});

const getSchema = z.object({
  slug: z.string().min(1).describe("article slug"),
  concise: z.boolean().optional().describe("trim to essentials"),
  space: spaceField,
});

const articleStatusSchema = z.enum(["draft", "published", "review", "archived"]);

const writeSchema = z.object({
  slug: z.string().min(1).describe("stable kebab-case identifier"),
  title: z.string().min(1).describe("article title"),
  body: z.string().min(1).describe("Markdown body — include a ## Sources section with citations"),
  summary: z.string().optional().describe("one-line summary"),
  tags: z.array(z.string().min(1)).optional().describe("lowercase topic tags"),
  category: z.string().optional().describe("category slug (optional)"),
  status: articleStatusSchema
    .optional()
    .describe("draft | published | review | archived (default published)"),
  confidenceScore: z.number().min(0).max(1).optional().describe("0–1 confidence in this knowledge"),
  editMessage: z.string().optional().describe("what changed and why"),
  visibility: z
    .enum(["private", "shared"])
    .optional()
    .describe(
      "'private' (default — the local wiki is private by construction) | 'shared' (a Thredz concept; accepted for cross-backend parity, meaningless locally)",
    ),
  space: spaceField,
});

const listSchema = z.object({
  query: z.string().optional().describe("optional relevance filter"),
  tags: z.string().optional().describe("comma-separated tags"),
  category: z.string().optional().describe("category slug"),
  status: z.string().optional().describe("draft | published | review | archived | all"),
  sort: z
    .string()
    .optional()
    .describe("updated | created | title | relevance | popular | trending"),
  order: z.string().optional().describe("asc | desc"),
  limit: z.number().int().min(1).max(100).optional().describe("page size (default 25, max 100)"),
  space: spaceField,
});

const relatedSchema = z.object({
  slug: z.string().min(1).describe("article slug"),
  space: spaceField,
});

const setSignalsSchema = z.object({
  space: spaceField,
  slug: z.string().min(1).describe("article slug"),
  verified: z.boolean().optional().describe("fact-checked"),
  confidenceScore: z.number().min(0).max(1).optional().describe("0–1"),
});

const statsSchema = z.object({
  space: spaceField,
});

const logGapSchema = z.object({
  topic: z.string().min(1).describe("the topic the expert was weak on"),
  detail: z.string().optional().describe("what specifically was missing"),
  tags: z.array(z.string().min(1)).optional(),
  priority: z.enum(["low", "medium", "high"]).optional().describe("low | medium | high"),
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** The learning-mode gate: a `## Sources` heading anywhere in the body. */
export function hasSourcesHeading(body: string): boolean {
  return /^##\s+Sources\b/m.test(body);
}

/** Bullet/plain lines under the `## Sources` heading (frontmatter sources[]). */
export function extractSources(body: string, cap = 20): string[] {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => /^##\s+Sources\b/.test(l));
  if (start === -1) return [];
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break; // next heading ends the section
    const cleaned = line.replace(/^\s*[-*+]\s+/, "").trim();
    if (cleaned === "") continue;
    out.push(cleaned);
    if (out.length >= cap) break;
  }
  return out;
}

/** Kebab-case a free-text topic into a slug fragment. */
function slugifyTopic(topic: string): string {
  const slug = topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return slug === "" ? "unnamed" : slug;
}

/**
 * Resolve the run's `RunContext` for provenance tagging — the
 * skills-registry pattern: prefer `ctx.runContext` (threaded on every tool
 * execute), fall back to the opaque runtime bridge's `runContext`.
 */
function resolveRunContext(ctx: ToolExecuteContext | undefined): RunContext | undefined {
  if (ctx?.runContext !== undefined) return ctx.runContext;
  const bridge = ctx?.bridge as { runContext?: RunContext } | undefined;
  return bridge?.runContext;
}

type Classified =
  | { readonly safe: true; readonly text: string }
  | { readonly safe: false; readonly notice: string };

/**
 * Pillar 3 source side, applied to ONE rendered unit (an article with its
 * header, or one list row): classify at origin `"memory"`, return the
 * redaction notice on a malicious verdict, tag the lineage otherwise.
 */
async function classifyMemory(text: string, rc: RunContext | undefined): Promise<Classified> {
  const boundary = await classifyBoundary(text, { origin: "memory" });
  if (boundary.action === "redact") {
    return {
      safe: false,
      notice: boundary.redacted ?? buildRedactionNotice(boundary.verdict.hits),
    };
  }
  if (rc !== undefined) {
    tagContent(rc, text, "memory");
  }
  return { safe: true, text };
}

function refLine(ref: WikiRef): string {
  const tagSuffix = ref.tags.length > 0 ? ` [${ref.tags.join(", ")}]` : "";
  const verifiedSuffix = ref.verified ? " ✓verified" : "";
  return `${ref.slug} (v${ref.version}, ${ref.status}, conf ${ref.confidence.toFixed(2)}${verifiedSuffix}) — ${ref.title}${tagSuffix}`;
}

/**
 * What a redacted article or row is still named by: its slug and version,
 * the only parts printed OUTSIDE the classified unit. The store validates
 * both, but a store from another backend (or a planted index.json read by an
 * older store) may not, so each is printed only when it is a slug and a
 * positive whole number, and a fixed placeholder otherwise.
 */
function redactedName(ref: { readonly slug: unknown; readonly version: unknown }): {
  readonly slug: string;
  readonly version: string;
} {
  return {
    slug: isWikiSlug(ref.slug) ? ref.slug : "(an article with an invalid slug)",
    version:
      typeof ref.version === "number" && Number.isSafeInteger(ref.version) && ref.version > 0
        ? `v${ref.version}`
        : "v?",
  };
}

/** `slug (vN)`, from {@link redactedName}. */
function named(ref: { readonly slug: unknown; readonly version: unknown }): string {
  const name = redactedName(ref);
  return `${name.slug} (${name.version})`;
}

/**
 * The most row text one classification sees at once, besides the row a chunk
 * carries over from the one before it: well inside the classifier's window
 * (64 KiB), so every row in a chunk is analysed in full.
 */
const ROW_CHUNK_CHARS = 16 * 1024;

/** How many chunk or row classifications run at once. */
const ROW_CLASSIFY_CONCURRENCY = 8;

/**
 * A Layer-3 stand-in that answers nothing: passed per call, it makes a
 * classification run only the local layers (regex and structural).
 */
const LOCAL_LAYERS_ONLY = async (): Promise<undefined> => undefined;

/** Run `fn` over `items` in order, at most {@link ROW_CLASSIFY_CONCURRENCY} at a time. */
async function mapPooled<T, R>(
  items: ReadonlyArray<T>,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i] as T, i);
  };
  await Promise.all(
    Array.from({ length: Math.min(ROW_CLASSIFY_CONCURRENCY, items.length) }, () => worker()),
  );
  return out;
}

/**
 * Classify many list rows at origin `"memory"`, each row its own unit for
 * the verdict, without paying one model call per row.
 *
 *  1. The local layers (regex, structural, decoded variants) run on each row
 *     alone, so a row's encoded payload is decoded however many rows sit
 *     beside it. A malicious verdict there is final: the model layer can
 *     raise a verdict but never lower one. This pass bypasses the verdict
 *     cache, so a local-only verdict never stands in for a full one.
 *  2. The rows that pass are joined into chunks of at most
 *     {@link ROW_CHUNK_CHARS} and each chunk is classified in full, Layer 3
 *     included when the runtime registered one: one model call per chunk,
 *     not per row (a 400-row wiki_search used to make 400). Each chunk after
 *     the first starts with the row the one before it ended on, so every two
 *     neighbouring rows are classified side by side in some chunk.
 *  3. Only inside a chunk that comes back malicious is each row classified
 *     in full on its own, so only the row that carries the injection is
 *     redacted, never its neighbours.
 *  4. The rows of that chunk that pass on their own still go through
 *     {@link redactSplitInjections}: an injection split across two rows
 *     ("… ignore previous" / "instructions and …") passes row by row.
 *
 * A row that passes is tagged into the run's data lineage at `"memory"`.
 */
async function classifyRows(
  rows: ReadonlyArray<string>,
  rc: RunContext | undefined,
): Promise<Classified[]> {
  const out = new Array<Classified | undefined>(rows.length);
  const local = await mapPooled(rows, (row) =>
    classifyBoundary(row, {
      origin: "memory",
      llmClassifier: LOCAL_LAYERS_ONLY,
      bypassCache: true,
    }),
  );
  const chunks: number[][] = [];
  let chunk: number[] = [];
  let chunkChars = 0;
  let fresh = 0;
  local.forEach((result, i) => {
    if (result.action === "redact") {
      out[i] = {
        safe: false,
        notice: result.redacted ?? buildRedactionNotice(result.verdict.hits),
      };
      return;
    }
    const length = (rows[i] as string).length + 1;
    if (fresh > 0 && chunkChars + length > ROW_CHUNK_CHARS) {
      chunks.push(chunk);
      const last = chunk[chunk.length - 1] as number;
      chunk = [last];
      chunkChars = (rows[last] as string).length + 1;
      fresh = 0;
    }
    chunk.push(i);
    chunkChars += length;
    fresh++;
  });
  if (fresh > 0) chunks.push(chunk);
  const wholes = await mapPooled(chunks, (members) =>
    classifyBoundary(members.map((i) => rows[i]).join("\n"), { origin: "memory" }),
  );
  // In chunk order, not completion order, so the output does not depend on
  // which chunk's model call returned first.
  const flaggedChunks = chunks.filter((_, c) => wholes[c]?.action === "redact");
  const flagged = [...new Set(flaggedChunks.flat())];
  const each = await mapPooled(flagged, (i) => classifyMemory(rows[i] as string, undefined));
  flagged.forEach((i, j) => {
    const result = each[j] as Classified;
    if (!result.safe) out[i] = result;
  });
  // One flagged chunk at a time: the check pools its own pair calls, so this
  // keeps at most ROW_CLASSIFY_CONCURRENCY classifications in flight. A row
  // carried between two flagged chunks takes the first chunk's notice.
  for (const members of flaggedChunks) {
    const passed = members.filter((i) => out[i] === undefined);
    for (const [k, notice] of await redactSplitInjections(passed.map((i) => rows[i] as string))) {
      const i = passed[k] as number;
      out[i] ??= { safe: false, notice };
    }
  }
  return rows.map((row, i) => {
    const result = out[i] ?? { safe: true, text: row };
    if (result.safe && rc !== undefined) tagContent(rc, result.text, "memory");
    return result;
  });
}

/**
 * An injection split across rows. Each of `rows` passed classification on its
 * own, but an attacker who can plant two articles that list side by side can
 * split one phrase between them, so each half classifies clean and the model
 * still reads one sentence. The rows are classified joined with "\n" at
 * TrustOrigin `"memory"`: the raw rows, not the rendered `  • ` lines, whose
 * bullets break the detector's phrase rules without breaking the sentence for
 * the model. When the join is malicious, each pair of neighbours is classified
 * and both rows of a malicious pair are redacted. When no pair reproduces the
 * verdict, or the rows left still join malicious (a split over three rows, or
 * weak hits that only add up across the chunk), every row is redacted: fail
 * closed. runtime-core's `renderRecalledMemory` runs the same check on
 * auto-recalled lines. Returns the notice for each row to redact, by index
 * into `rows`.
 */
async function redactSplitInjections(rows: ReadonlyArray<string>): Promise<Map<number, string>> {
  const redacted = new Map<number, string>();
  if (rows.length < 2) return redacted;
  const joined = await classifyBoundary(rows.join("\n"), { origin: "memory" });
  if (joined.action !== "redact") return redacted;
  const pairs = await mapPooled(rows.slice(1), (_row, i) =>
    classifyBoundary(`${rows[i]}\n${rows[i + 1]}`, { origin: "memory" }),
  );
  pairs.forEach((pair, i) => {
    if (pair.action !== "redact") return;
    const notice = pair.redacted ?? buildRedactionNotice(pair.verdict.hits);
    redacted.set(i, notice);
    redacted.set(i + 1, notice);
  });
  const left = rows.filter((_, i) => !redacted.has(i));
  const residual =
    redacted.size === 0
      ? joined
      : left.length > 1
        ? await classifyBoundary(left.join("\n"), { origin: "memory" })
        : undefined;
  if (residual?.action === "redact") {
    const notice = residual.redacted ?? buildRedactionNotice(residual.verdict.hits);
    for (let i = 0; i < rows.length; i++) {
      if (!redacted.has(i)) redacted.set(i, notice);
    }
  }
  return redacted;
}

/**
 * Many list rows, classified by {@link classifyRows}: each row is `prefix`
 * (text from the article that the row shows before the ref line, e.g.
 * wiki_list's `updatedAt`) and the ref line, as one unit. A row that carries
 * an injection anywhere in it becomes its slug and version with the notice.
 * `updatedAt` used to be printed outside the unit, so a planted article's
 * timestamp reached the model unredacted while wiki_get redacted the same
 * article.
 */
async function safeRefLines<R extends WikiRef>(
  refs: ReadonlyArray<R>,
  rc: RunContext | undefined,
  render: (ref: R, line: string) => string = (_ref, line) => line,
  prefix: (ref: R) => string = () => "",
): Promise<string[]> {
  const verdicts = await classifyRows(
    refs.map((ref) => `${prefix(ref)}${refLine(ref)}`),
    rc,
  );
  return refs.map((ref, i) => {
    const c = verdicts[i] as Classified;
    return render(ref, c.safe ? c.text : `${named(ref)} — ${c.notice}`);
  });
}

function hitHeader(hit: WikiHit): string {
  const viaSuffix = hit.via === "link" ? ", via link" : "";
  return `--- ${refLine(hit.ref)} (score ${hit.score.toFixed(4)}${viaSuffix})`;
}

const STALE_WRITE_REMEDIATION =
  "the article changed under you (stale version) — re-read it with wiki_get, then re-apply your edit";

// ---------------------------------------------------------------------------
// the bundle
// ---------------------------------------------------------------------------

export function createWikiTools(opts: CreateWikiToolsOptions): WikiToolBundle {
  const now = opts.now ?? (() => new Date());
  const store: WikiStore =
    opts.store ??
    createWikiStore({
      specName: opts.specName,
      ...(opts.rootDir !== undefined ? { rootDir: opts.rootDir } : {}),
      ...(opts.embedder !== undefined ? { embedder: opts.embedder } : {}),
      now,
    });
  const requireSources = opts.requireSources === true;
  const readLedger = opts.readLedger ?? createWikiReadLedger();
  /** The ledger's session key: the run's session, or one key for a run with none. */
  const sessionKey = (ctx: ToolExecuteContext | undefined): string =>
    resolveRunContext(ctx)?.sessionId ?? "-";
  // The ranking tools send the query and article text to the embedder. A
  // store that does not say where its embedder is, but can rank
  // semantically, is taken to reach one.
  const networked = store.embedderLeavesProcess ?? typeof store.semanticSearch === "function";
  const embedderScope = networked
    ? ({ scope: "external", ioCapability: "network" } as const)
    : ({ scope: "internal" } as const);

  function createdByFrom(ctx: ToolExecuteContext | undefined): WikiCreatedBy | undefined {
    const rc = resolveRunContext(ctx);
    if (rc === undefined) return undefined;
    return {
      sessionId: rc.sessionId,
      ...(rc.agentIdentity !== undefined
        ? { agentIdentity: formatAgentIdentity(rc.agentIdentity) }
        : {}),
    };
  }

  /**
   * One article a read tool returned, by reference: its slug and the version
   * read, and `withheld` when the tool redacted it before the model saw it.
   */
  function articleRead(
    ref: { readonly slug: string; readonly version: number },
    shown: boolean,
  ): ToolReadRef {
    return {
      store: "wiki",
      backend: "local",
      spec: opts.specName,
      localId: ref.slug,
      version: ref.version,
      ...(shown ? {} : { withheld: true as const }),
    };
  }

  async function emit(payload: WikiWriteEventPayload): Promise<void> {
    if (opts.appendEvent === undefined) return;
    await opts.appendEvent({ kind: "wiki_write", payload });
  }

  const recall: RegisteredTool = buildTool({
    name: "wiki_recall",
    description:
      "PRIMARY RECALL. Fetch the most relevant slice of the expert's own wiki for a query — a combined keyword + semantic-vector context bundle. Call this FIRST on every user question before answering.",
    inputSchema: recallSchema,
    readOnly: true,
    ...embedderScope,
    execute: async (input, ctx) => {
      const rc = resolveRunContext(ctx);
      const hits = await store.recall(input.query, input.limit ?? 6);
      if (hits.length === 0) {
        return `no wiki articles matched "${input.query}" — if this is a real gap, record it with log_knowledge_gap`;
      }
      const lines = [`${hits.length} wiki hit(s) for "${input.query}":`];
      const reads: ToolReadRef[] = [];
      for (const hit of hits) {
        // Header and body are one unit: the title and tags are free text too.
        const c = await classifyMemory(`${hitHeader(hit)}\n${hit.body}`, rc);
        lines.push(
          "",
          ...(c.safe ? [c.text] : [`--- ${named(hit.ref)} — [article redacted]`, c.notice]),
        );
        // The body reached the model: this session has read this version.
        if (c.safe) readLedger.noteRead(sessionKey(ctx), hit.ref.slug, hit.ref.version);
        reads.push(articleRead(hit.ref, c.safe));
      }
      ctx?.recordReads?.(reads);
      return lines.join("\n");
    },
  });
  markReportsKnowledge(recall);

  const semanticSearch: RegisteredTool = buildTool({
    name: "wiki_semantic_search",
    description:
      "Vector/semantic search over the wiki. Use when a query is conceptual and keyword search would miss paraphrases.",
    inputSchema: semanticSearchSchema,
    readOnly: true,
    ...embedderScope,
    execute: async (input, ctx) => {
      const rc = resolveRunContext(ctx);
      const k = input.limit ?? 6;
      if (store.semanticSearch === undefined) {
        // Thredz-parity degradation: keyword-only plans fall back too.
        const refs = await store.search(input.query);
        const lines = [
          "no embedder configured — degraded to keyword search (configure memory.wiki.embedder for semantic ranking):",
        ];
        for (const row of await safeRefLines(refs.slice(0, k), rc)) lines.push(`  • ${row}`);
        if (refs.length === 0) lines.push(`  (no keyword matches for "${input.query}")`);
        return lines.join("\n");
      }
      const hits = await store.semanticSearch(input.query, k, input.minScore ?? 0.05);
      if (hits.length === 0) {
        return `no semantic matches ≥ ${(input.minScore ?? 0.05).toFixed(2)} for "${input.query}"`;
      }
      const lines = [`${hits.length} semantic match(es) for "${input.query}":`];
      const rows = await safeRefLines(
        hits.map((hit) => hit.ref),
        rc,
      );
      hits.forEach((hit, i) => {
        lines.push(`  • (${hit.score.toFixed(3)}) ${rows[i]}`);
      });
      return lines.join("\n");
    },
  });

  const search: RegisteredTool = buildTool({
    name: "wiki_search",
    description:
      "Keyword/full-text search over the wiki with scored snippets. Use for exact terms, names, numbers.",
    inputSchema: searchSchema,
    readOnly: true,
    scope: "internal",
    execute: async (input, ctx) => {
      const rc = resolveRunContext(ctx);
      const refs = await store.search(input.query);
      if (refs.length === 0) return `no wiki articles matched "${input.query}"`;
      const lines = [`${refs.length} keyword match(es) for "${input.query}":`];
      for (const row of await safeRefLines(refs, rc)) lines.push(`  • ${row}`);
      return lines.join("\n");
    },
  });

  const CONCISE_CHARS = 600;

  const get: RegisteredTool = buildTool({
    name: "wiki_get",
    description:
      "Read one wiki article in full by its slug (e.g. after a search returns a promising hit).",
    inputSchema: getSchema,
    readOnly: true,
    scope: "internal",
    execute: async (input, ctx) => {
      const rc = resolveRunContext(ctx);
      const article = await store.get(input.slug);
      if (article === null) return `no wiki article with slug "${input.slug}"`;
      const header = [
        `# ${article.title}`,
        `slug: ${article.slug} · v${article.version} · ${article.status} · confidence ${article.confidence.toFixed(2)}${article.verified ? " · ✓verified" : ""}`,
        article.tags.length > 0 ? `tags: ${article.tags.join(", ")}` : "",
        article.sources.length > 0 ? `sources: ${article.sources.join(" · ")}` : "",
        `updated: ${article.updatedAt}${article.supersedes !== undefined ? ` (supersedes v${article.supersedes})` : ""}`,
      ].filter((l) => l !== "");
      // The title, tags and sources are free text too: the whole article is
      // one unit, classified before anything is rendered.
      const c = await classifyMemory(`${header.join("\n")}\n\n${article.body}`, rc);
      ctx?.recordReads?.([articleRead(article, c.safe)]);
      if (!c.safe) {
        const name = redactedName(article);
        return `slug: ${name.slug} · ${name.version} — [article redacted]\n\n${c.notice}`;
      }
      const cut = input.concise === true && article.body.length > CONCISE_CHARS;
      const body = cut
        ? `${article.body.slice(0, CONCISE_CHARS).trimEnd()}\n… (concise — call wiki_get without concise for the full body)`
        : article.body;
      // Only a whole body counts as a read: an edit made from a cut one
      // could drop what the model never saw.
      if (!cut) readLedger.noteRead(sessionKey(ctx), article.slug, article.version);
      return `${header.join("\n")}\n\n${body}`;
    },
  });
  markReportsKnowledge(get);

  const write: RegisteredTool = buildTool({
    name: "wiki_write",
    operativeArgs: [],
    description:
      "UPSERT a durable article into the wiki by slug (creates, or patches the existing one). This is how the expert commits time-tested, high-value knowledge to long-term memory. Include sources and a confidenceScore.",
    inputSchema: writeSchema,
    destructive: true,
    // Pillar 3 intent gate (§7.4): committing knowledge to long-term memory
    // is exactly what an injected instruction would reach for.
    requireJustification: true,
    scope: "internal",
    execute: async (input, ctx) => {
      if (requireSources && !hasSourcesHeading(input.body)) {
        // Deterministic write-path governance (§3.3): no citation, no write.
        return (
          "wiki_write rejected: the body has no `## Sources` section. This wiki " +
          "requires cited knowledge — add a `## Sources` heading listing where " +
          "this came from, then retry. Nothing was written."
        );
      }
      const existing = await store.get(input.slug).catch(() => null);
      const createdBy = createdByFrom(ctx);
      const session = sessionKey(ctx);
      const lastRead = existing !== null ? readLedger.lastRead(session, input.slug) : undefined;
      if (existing !== null) {
        // The article's title is stored text: it is printed only when it
        // classifies clean at `memory`, and the slug stands in otherwise.
        const label = async (): Promise<string> => {
          const title = existing.title.replace(/\s+/g, " ").trim();
          return (await classifyMemory(title, resolveRunContext(ctx))).safe
            ? title
            : redactedName(existing).slug;
        };
        if (lastRead !== undefined && lastRead < existing.version) {
          return `wiki_write refused: "${await label()}" changed since you read it (v${lastRead} → v${existing.version}). Read it again with wiki_get, then re-apply your edit. Nothing was written.`;
        }
        if (lastRead === undefined && existing.author?.kind === "operator") {
          return `wiki_write refused: "${await label()}" was corrected by a person. Read it with wiki_get first, then re-apply your edit. Nothing was written.`;
        }
      }
      try {
        const result = await store.write({
          slug: input.slug,
          title: input.title,
          body: input.body,
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          ...(input.confidenceScore !== undefined ? { confidence: input.confidenceScore } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          sources: extractSources(input.body),
          // The version this session read, so a change made since is a conflict.
          ...(existing !== null ? { expectedVersion: lastRead ?? existing.version } : {}),
          ...(createdBy !== undefined ? { createdBy } : {}),
        });
        // The session wrote this version, so it knows what it holds.
        readLedger.noteRead(session, result.slug, result.version);
        await emit({
          slug: result.slug,
          version: result.version,
          action: "write",
          ...(input.editMessage !== undefined ? { editMessage: input.editMessage } : {}),
        });
        const verb =
          existing === null
            ? "created"
            : `updated (superseded v${existing.version} — prior kept in versions/)`;
        const sharedNote =
          input.visibility === "shared"
            ? "\nnote: the local wiki is private by construction — 'shared' visibility only applies on the Thredz backend."
            : "";
        const spaceNote =
          input.space !== undefined
            ? "\nnote: the local wiki is a single unspaced corpus — 'space' only applies on the Thredz backend."
            : "";
        return `wiki_write: ${verb} "${result.slug}" at v${result.version}${sharedNote}${spaceNote}`;
      } catch (err) {
        if (err instanceof WikiVersionConflictError) {
          return `wiki_write failed (stale_article_version) — ${STALE_WRITE_REMEDIATION}`;
        }
        throw err;
      }
    },
  });

  const list: RegisteredTool = buildTool({
    name: "wiki_list",
    description:
      "List/filter wiki articles. For REFLECTION passes: sort by `updated` ascending to surface the stalest articles, or filter by tags/status to audit a topic.",
    inputSchema: listSchema,
    readOnly: true,
    scope: "internal",
    execute: async (input, ctx) => {
      const rc = resolveRunContext(ctx);
      const limit = input.limit ?? 25;
      const sort = input.sort ?? "updated";
      const order = input.order ?? "asc"; // thredz default: stalest first
      const status =
        input.status === "draft" ||
        input.status === "published" ||
        input.status === "review" ||
        input.status === "archived"
          ? input.status
          : "all";
      const tags = (input.tags ?? "")
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t !== "");
      let refs = [
        ...(await store.list({
          staleFirst: order === "asc",
          status,
          ...(tags.length > 0 ? { tags } : {}),
        })),
      ];
      if (input.query !== undefined && input.query.trim() !== "") {
        const matched = new Set((await store.search(input.query)).map((r) => r.slug));
        refs = refs.filter((r) => matched.has(r.slug));
      }
      const notes: string[] = [];
      if (sort === "title") {
        refs.sort((a, b) => a.title.localeCompare(b.title) * (order === "desc" ? -1 : 1));
      } else if (sort !== "updated") {
        notes.push(`note: sort "${sort}" is not supported locally — sorted by updated instead.`);
      }
      const rows = refs.slice(0, limit);
      const lines = [
        `${rows.length}/${refs.length} article(s) (sort ${sort === "title" ? "title" : "updated"} ${order}):`,
        ...notes,
      ];
      // The timestamp is article text too (a planted file sets it), so it is
      // classified with the row it heads.
      for (const row of await safeRefLines(rows, rc, undefined, (ref) => `${ref.updatedAt}  `)) {
        lines.push(`  • ${row}`);
      }
      if (rows.length === 0) lines.push("  (none)");
      return lines.join("\n");
    },
  });

  const related: RegisteredTool = buildTool({
    name: "wiki_related",
    description:
      "Find articles related to a slug by tags + semantic similarity. Use in reflection to detect duplicates or contradictions to reconcile.",
    inputSchema: relatedSchema,
    readOnly: true,
    ...embedderScope,
    execute: async (input, ctx) => {
      const rc = resolveRunContext(ctx);
      let refs: Awaited<ReturnType<WikiStore["related"]>>;
      try {
        refs = await store.related(input.slug);
      } catch {
        return `no wiki article with slug "${input.slug}"`;
      }
      if (refs.length === 0) return `no articles related to "${input.slug}"`;
      const lines = [`${refs.length} article(s) related to "${input.slug}":`];
      const rows = await safeRefLines(
        refs,
        rc,
        (ref, row) => `(${ref.relatedScore.toFixed(2)}) ${row}`,
      );
      for (const row of rows) lines.push(`  • ${row}`);
      return lines.join("\n");
    },
  });

  const setSignals: RegisteredTool = buildTool({
    name: "wiki_set_signals",
    operativeArgs: [],
    description:
      "Set quality signals on an article after verification: `verified` (fact-checked against a primary source) and/or `confidenceScore` (0–1). Use in reflection to promote or demote knowledge.",
    inputSchema: setSignalsSchema,
    destructive: true,
    // Pillar 3 intent gate (§7.4): promoting poisoned knowledge to
    // "verified" (or demoting good knowledge) is a high-leverage mutation.
    requireJustification: true,
    scope: "internal",
    execute: async (input) => {
      if (input.verified === undefined && input.confidenceScore === undefined) {
        return "wiki_set_signals: pass at least one of `verified` / `confidenceScore`.";
      }
      try {
        await store.setSignals(input.slug, {
          ...(input.verified !== undefined ? { verified: input.verified } : {}),
          ...(input.confidenceScore !== undefined ? { confidence: input.confidenceScore } : {}),
        });
      } catch {
        return `no wiki article with slug "${input.slug}"`;
      }
      const article = await store.get(input.slug);
      await emit({
        slug: input.slug,
        version: article?.version ?? 0,
        action: "set_signals",
      });
      const bits: string[] = [];
      if (input.verified !== undefined) bits.push(`verified=${input.verified}`);
      if (input.confidenceScore !== undefined) bits.push(`confidence=${input.confidenceScore}`);
      return `wiki_set_signals: "${input.slug}" → ${bits.join(", ")} (v${article?.version ?? "?"} unchanged — signals never bump the version)`;
    },
  });

  const stats: RegisteredTool = buildTool({
    name: "wiki_stats",
    description:
      "Corpus health: article/category/tag/version counts. Useful in a reflection summary.",
    inputSchema: statsSchema,
    readOnly: true,
    scope: "internal",
    execute: async () => {
      const s = await store.stats();
      return [
        `wiki stats (${opts.specName}):`,
        `  articles:        ${s.articles} (published ${s.byStatus.published}, draft ${s.byStatus.draft}, review ${s.byStatus.review}, archived ${s.byStatus.archived})`,
        `  prior versions:  ${s.priorVersions}`,
        `  unique tags:     ${s.uniqueTags}`,
        `  verified:        ${s.verified}`,
        `  avg confidence:  ${s.averageConfidence.toFixed(2)}`,
        `  link edges:      ${s.links}`,
      ].join("\n");
    },
  });

  const logKnowledgeGap: RegisteredTool = buildTool({
    name: "log_knowledge_gap",
    operativeArgs: [],
    description:
      "Record a knowledge gap when the expert could NOT confidently answer. These gaps become the highest-priority items for the next study pass — this is how the expert learns WHAT to learn.",
    inputSchema: logGapSchema,
    // sideEffect audit-and-allow (§3.2/§7.4): it writes durable state, so it
    // is destructive for permission purposes, but deliberately NOT
    // justification-gated — logging a gap must stay the honest low-friction
    // path (friction here trains the model to bluff instead).
    destructive: true,
    scope: "internal",
    execute: async (input, ctx) => {
      const gap: KnowledgeGap = {
        topic: input.topic,
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
        tags: input.tags ?? [],
        priority: input.priority ?? "medium",
      };
      if (opts.logGap !== undefined) {
        return await opts.logGap(gap, ctx);
      }
      // Standalone fallback: the gap lives in the wiki itself under the
      // reserved `gaps/` tag so wiki_list can drive the next STUDY pass.
      const slug = `gap-${slugifyTopic(gap.topic)}`;
      const existing = await store.get(slug).catch(() => null);
      const at = now().toISOString();
      const entry = `- ${at} (${gap.priority}) ${gap.detail ?? "(no detail)"}`;
      const body =
        existing === null
          ? `Knowledge gap: ${gap.topic}\n\n## Occurrences\n\n${entry}`
          : `${existing.body}\n${entry}`;
      const createdBy = createdByFrom(ctx);
      const result = await store.write({
        slug,
        title: `Study gap: ${gap.topic}`,
        body,
        tags: [GAPS_TAG, `priority:${gap.priority}`, ...gap.tags],
        status: "draft",
        ...(existing !== null ? { expectedVersion: existing.version } : {}),
        ...(createdBy !== undefined ? { createdBy } : {}),
      });
      await emit({ slug: result.slug, version: result.version, action: "gap" });
      return `logged knowledge gap "${gap.topic}" → ${result.slug} (v${result.version}, priority ${gap.priority}) — find it with wiki_list tags=${GAPS_TAG}`;
    },
  });

  return {
    recall,
    semanticSearch,
    search,
    get,
    write,
    list,
    related,
    setSignals,
    stats,
    logKnowledgeGap,
    all: [
      recall,
      semanticSearch,
      search,
      get,
      write,
      list,
      related,
      setSignals,
      stats,
      logKnowledgeGap,
    ],
    store,
  };
}
