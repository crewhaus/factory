/**
 * The knowledge area's zod schemas. Responses pass unknown fields through.
 * `knowledge.type-checks.ts` holds each one to its type.
 */
import { z } from "zod";
import {
  KNOWLEDGE_BODY_MAX,
  KNOWLEDGE_TEXT_MAX,
  KNOWLEDGE_TIERS,
  KNOWLEDGE_USED,
  SEARCH_QUERY_MAX,
  THREDZ_OBJECTS,
  TRASH_STAMP_RE,
  WORKING_CLEAR_SCOPES,
} from "../areas/knowledge.js";
import { KNOWLEDGE_LIFECYCLES, KNOWLEDGE_STORES, parseKnowledgeId } from "../knowledge.js";
import { PAGE_LIMIT_MAX } from "../lists.js";
import { SEARCH_KINDS } from "../search.js";
import {
  commandReceipt,
  cursorString,
  harnessId,
  listEnvelope,
  sessionId,
  storedActor,
} from "./core.js";

const count = z.number().int().nonnegative();

function oneOf<const T extends readonly [string, ...string[]]>(list: T) {
  return z.enum(list as unknown as [T[number], ...T[number][]]);
}

const store = oneOf(KNOWLEDGE_STORES);
const backend = z.enum(["local", "thredz"]);
const versionOf = z.union([z.number(), z.string()]);
const reach = z.enum(["live", "cached", "off"]);
const timestamp = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), "expected a timestamp");
const itemId = z
  .string()
  .refine((value) => parseKnowledgeId(value) !== undefined, "expected an item id");
/** A version a write names: the one it read. */
const version = z.number().int().min(1).max(999_999_999);
const digest = z.string().regex(/^[0-9a-f]{64}$/);

const truncated = z.object({ reason: z.string(), verb: z.string().optional() }).passthrough();

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const author = z
  .object({
    kind: z.enum(["agent", "operator", "extractor", "sync", "upstream", "unknown"]),
    actor: storedActor.optional(),
    session: z.string().optional(),
    agentIdentity: z.string().optional(),
    via: z.string().optional(),
    cmd: z.string().optional(),
  })
  .passthrough();

const origin = z
  .object({
    kind: z.enum([
      "conversation",
      "tool-result",
      "document",
      "feedback",
      "sync",
      "thredz",
      "operator",
      "unknown",
    ]),
    session: z.string().optional(),
    toolUseIds: z.array(z.string()).optional(),
    sources: z.array(z.string()).optional(),
    fromHarness: z.string().optional(),
  })
  .passthrough();

const evidence = z
  .object({
    status: z.enum(["available", "evicted", "frozen", "not-recorded"]),
    evictsAt: z.string().optional(),
    evictedAt: z.string().optional(),
  })
  .passthrough();

export const knowledgeItem = z
  .object({
    v: z.literal(1),
    id: z.string(),
    ref: z
      .object({
        harness: z.string(),
        store,
        backend,
        spec: z.string(),
        partition: z.string().optional(),
        localId: z.string(),
        version: versionOf.optional(),
      })
      .passthrough(),
    title: z.string(),
    preview: z.string().optional(),
    scope: z
      .object({ kind: z.enum(["spec", "session", "tenant", "shared"]), id: z.string().optional() })
      .passthrough(),
    lifecycle: oneOf(KNOWLEDGE_LIFECYCLES),
    status: z.string().optional(),
    version: versionOf.optional(),
    versions: count.optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    expiresAt: z.string().optional(),
    author,
    origin,
    evidence,
    confidence: z.number().optional(),
    verified: z.boolean().optional(),
    supersedes: itemId.optional(),
    supersededBy: itemId.optional(),
    correctionOf: itemId.optional(),
    tags: z.array(z.string()),
    category: z.literal("person").optional(),
    usage: z
      .object({
        runs: count,
        lastUsedAt: z.string().optional(),
        recorded: z.boolean(),
        older: count.optional(),
      })
      .passthrough()
      .optional(),
    freshness: z.object({ asOf: z.string(), stale: z.boolean() }).passthrough(),
    operations: z.array(
      z
        .object({
          op: z.string(),
          supported: z.boolean(),
          reason: z.string().optional(),
          cliTwin: z.string().nullable(),
          needs: z.string().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const note = z
  .object({ code: z.string(), store: z.string(), count, message: z.string() })
  .passthrough();

const freshness = z
  .object({ asOf: z.string(), from: z.enum(["index", "direct-fold"]) })
  .passthrough();

const storeCounts = z.record(store, count);

export const knowledgeSummary = z
  .object({
    harness: harnessId,
    total: count,
    stores: storeCounts,
    backends: z.array(
      z
        .object({
          tier: oneOf(KNOWLEDGE_TIERS),
          backend: z.enum(["local", "thredz", "unknown"]),
          fellBackAt: timestamp.optional(),
          message: z.string(),
        })
        .passthrough(),
    ),
    freshness,
    usageRecorded: z.boolean(),
    thredz: reach,
    notes: z.array(note),
    truncated: truncated.optional(),
    savedHere: z
      .object({ since: timestamp, items: z.array(knowledgeItem) })
      .passthrough()
      .optional(),
  })
  .passthrough();

/** A filter's word: a lifecycle or a store's own status. */
const word = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/i);
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const tag = z.string().regex(/^[^\x00-\x1f\x7f]{1,64}$/);

export const knowledgeItemsQuery = z
  .object({
    type: store.optional(),
    status: word.optional(),
    scope: z.enum(["spec", "session", "tenant", "shared"]).optional(),
    backend: backend.optional(),
    tag: tag.optional(),
    used: oneOf(KNOWLEDGE_USED).optional(),
    limit: z.coerce.number().int().min(1).max(PAGE_LIMIT_MAX).optional(),
    cursor: cursorString.optional(),
  })
  .strict();

export const knowledgeItemList = listEnvelope.extend({
  items: z.array(knowledgeItem),
  total: count,
  stores: storeCounts,
  freshness,
  notes: z.array(note),
});

export const knowledgeItemDetail = z
  .object({ item: knowledgeItem, text: z.string().optional(), body: z.string().optional() })
  .passthrough();

export const knowledgeHistory = z
  .object({
    item: itemId,
    rows: z.array(
      z
        .object({
          at: z.string().optional(),
          what: z.enum([
            "created",
            "corrected",
            "superseded",
            "expired",
            "archived",
            "version",
            "marked",
          ]),
          id: z.string().optional(),
          version: count.optional(),
          author: author.optional(),
          reason: z.string().optional(),
          body: z.string().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export const knowledgeWhy = z
  .object({ item: itemId, why: z.string(), author, origin, evidence })
  .passthrough();

export const knowledgeItemUsage = z
  .object({
    item: itemId,
    recorded: z.boolean(),
    runs: z.array(z.string()),
    lastUsedAt: z.string().optional(),
    uses: z
      .array(
        z
          .object({
            run: z.string(),
            at: z.string(),
            via: z.enum(["recall", "tool", "tail", "retrieve"]),
            status: z.enum(["included", "warned", "redacted", "split-redacted"]),
            version: versionOf.optional(),
          })
          .passthrough(),
      )
      .optional(),
    older: z.array(z.string()).optional(),
    decisions: z
      .array(z.object({ decision: z.string(), run: z.string(), at: z.string() }).passthrough())
      .optional(),
    truncated: z.boolean().optional(),
    hidden: z.array(z.string()).optional(),
    note: z.string().optional(),
  })
  .passthrough();

export const knowledgeThredzStatus = z
  .object({
    harness: harnessId,
    declared: z.boolean(),
    note: z.string().optional(),
    identities: z.array(
      z
        .object({
          identity: z.string(),
          space: z.string().optional(),
          source: z.string().optional(),
          reachable: z.boolean(),
          note: z.string().optional(),
          objects: z.array(
            z
              .object({
                object: oneOf(THREDZ_OBJECTS),
                read: z.boolean(),
                write: z.boolean(),
                reason: z.string().optional(),
              })
              .passthrough(),
          ),
        })
        .passthrough(),
    ),
    leftOut: count.optional(),
    index: z
      .object({ enabled: z.boolean(), state: reach, asOf: timestamp.optional() })
      .passthrough(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export const searchQueryRequest = z
  .object({
    q: z.string().min(1).max(SEARCH_QUERY_MAX),
    /** A harness by its id or its short name; one the caller may not read finds nothing. */
    harness: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
      .optional(),
    kinds: z.array(oneOf(SEARCH_KINDS)).min(1).max(SEARCH_KINDS.length).optional(),
    includeHidden: z.boolean().optional(),
    cursor: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,256}$/)
      .optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

const tally = z.record(count);

export const searchAnswer = z
  .object({
    items: z.array(
      z
        .object({
          kind: oneOf(SEARCH_KINDS),
          ref: z.string(),
          title: z.string(),
          snippet: z
            .object({ text: z.string(), highlights: z.array(z.tuple([count, count])) })
            .passthrough()
            .optional(),
          source: z
            .object({
              harness: z.string(),
              harnessName: z.string(),
              store: store.optional(),
              backend: backend.optional(),
            })
            .passthrough(),
          updatedAt: z.string().optional(),
          freshness: z.object({ asOf: z.string(), stale: z.boolean() }).passthrough(),
          owner: z
            .object({
              kind: z.enum(["member", "agent", "harness-owner"]),
              name: z.string().optional(),
            })
            .passthrough()
            .optional(),
          href: z.string(),
        })
        .passthrough(),
    ),
    next: z.string().optional(),
    total: count,
    facets: z.object({ kind: tally, harness: tally, status: tally }).passthrough(),
    coverage: z
      .object({ kinds: z.array(z.string()), namesOnly: z.array(z.string()), thredz: reach })
      .passthrough(),
    empty: z.object({ reason: z.string(), remedy: z.string().optional() }).passthrough().optional(),
    truncated: truncated.optional(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

const reason = z.string().min(1).max(1000);
const tags = z.array(tag).max(32);
const title = z.string().min(1).max(300);

export const knowledgeCorrectRequest = z
  .object({ text: z.string().min(1).max(KNOWLEDGE_TEXT_MAX), tags: tags.optional(), reason })
  .strict();
export const knowledgeForgetRequest = z.object({ reason }).strict();
export const knowledgeMarkRequest = z.object({ category: z.literal("person").nullable() }).strict();
export const knowledgeReviseRequest = z
  .object({
    title: title.optional(),
    body: z.string().min(1).max(KNOWLEDGE_BODY_MAX),
    tags: tags.optional(),
    expectVersion: version,
  })
  .strict();
export const knowledgeArchiveRequest = z
  .object({ archived: z.boolean(), expectVersion: version })
  .strict();
export const knowledgeRollbackRequest = z
  .object({ toVersion: version, expectVersion: version })
  .strict();
export const knowledgeSignalsRequest = z
  .object({
    verified: z.boolean().optional(),
    confidence: z.number().min(0).max(1).optional(),
    expectVersion: version,
  })
  .strict()
  .refine(
    (body) => body.verified !== undefined || body.confidence !== undefined,
    "Name verified, confidence or both.",
  );
export const knowledgeThredzSaveRequest = z
  .object({ expectVersion: version, expectThredzVersion: version.optional() })
  .strict();
export const knowledgeThredzIndexRequest = z.object({ enabled: z.boolean() }).strict();
export const knowledgeRecordReviseRequest = z
  .object({
    fields: z
      .record(
        z.string().regex(/^[A-Za-z_][A-Za-z0-9_ .-]{0,127}$/),
        z.union([z.string().max(KNOWLEDGE_TEXT_MAX), z.number(), z.boolean(), z.null()]),
      )
      .refine((fields) => {
        const named = Object.keys(fields).length;
        return named >= 1 && named <= 50;
      }, "Name from 1 to 50 fields."),
    expectUpdatedAt: timestamp,
  })
  .strict();

const working = {
  scope: oneOf(WORKING_CLEAR_SCOPES),
  session: sessionId.optional(),
  spec: z
    .string()
    .regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/)
    .optional(),
};
export const knowledgeWorkingPlanRequest = z.object(working).strict();
export const knowledgeWorkingPlan = z
  .object({
    scope: oneOf(WORKING_CLEAR_SCOPES),
    files: z.array(z.object({ path: z.string(), size: count }).passthrough()),
    fingerprint: digest,
    restorableDays: count,
  })
  .passthrough();
export const knowledgeWorkingClearRequest = z.object({ ...working, fingerprint: digest }).strict();
export const knowledgeWorkingRestoreRequest = z
  .object({ stamp: z.string().regex(TRASH_STAMP_RE) })
  .strict();
export const knowledgeRetireRequest = z.object({ reason: reason.optional() }).strict();

const erased = {
  items: z.array(itemId).min(1).max(100),
  includeSources: z.boolean().optional(),
};
export const knowledgeErasePlanRequest = z.object(erased).strict();
export const knowledgeErasePlan = z
  .object({
    targets: z.array(z.object({ store: z.string(), count }).passthrough()),
    residue: z.array(z.object({ code: z.string(), until: z.string().optional() }).passthrough()),
    refusals: z.array(z.object({ item: z.string(), reason: z.string() }).passthrough()),
    digest,
  })
  .passthrough();
export const knowledgeEraseRequest = z
  .object({ ...erased, digest, confirmName: z.string().min(1).max(200) })
  .strict();

export const knowledgeChanged = z
  .object({
    receipt: commandReceipt,
    item: z.string().optional(),
    version: count.optional(),
    stamp: z.string().optional(),
    removed: z.record(count).optional(),
  })
  .passthrough();

export const KNOWLEDGE_SCHEMAS = {
  knowledgeItem,
  knowledgeSummary,
  knowledgeItemsQuery,
  knowledgeItemList,
  knowledgeItemDetail,
  knowledgeHistory,
  knowledgeWhy,
  knowledgeItemUsage,
  knowledgeThredzStatus,
  searchQueryRequest,
  searchAnswer,
  knowledgeCorrectRequest,
  knowledgeForgetRequest,
  knowledgeMarkRequest,
  knowledgeReviseRequest,
  knowledgeArchiveRequest,
  knowledgeRollbackRequest,
  knowledgeSignalsRequest,
  knowledgeThredzSaveRequest,
  knowledgeThredzIndexRequest,
  knowledgeRecordReviseRequest,
  knowledgeWorkingPlanRequest,
  knowledgeWorkingPlan,
  knowledgeWorkingClearRequest,
  knowledgeWorkingRestoreRequest,
  knowledgeRetireRequest,
  knowledgeErasePlanRequest,
  knowledgeErasePlan,
  knowledgeEraseRequest,
  knowledgeChanged,
} as const;
