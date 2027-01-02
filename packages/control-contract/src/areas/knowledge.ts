/**
 * The knowledge area: what a harness knows, read and corrected through the versioned API
 * (#520; `crewhaus/docs` `module-briefs/335-knowledge-index.md`). Static data, like every
 * area module.
 *
 * An item is named by its id (`../knowledge.ts` holds the grammar and the item itself), one
 * path segment: `{item}`. A read answers what the stores hold now, a write goes to the store
 * that owns the item and leaves one receipt, and every receipt's `index` effect says whether
 * search already shows the change.
 *
 * Nothing here deletes ordinary knowledge: a correction keeps what it replaced, and the one
 * operation that deletes (`knowledge.erase`) takes data marked personal only, after a dry
 * run of its own. `search.query` is a POST that only reads, so a query never stands in an
 * address.
 */
import type { CommandReceipt } from "../commands.js";
import type {
  KnowledgeBackend,
  KnowledgeItem,
  KnowledgeRunUse,
  KnowledgeStore,
} from "../knowledge.js";
import type { ListEnvelope, ListTruncated } from "../lists.js";
import { HARNESS_COMMAND, NOT_MODEL_BOUND, READ, WORKSPACE_COMMAND } from "../operations/shared.js";
import { deepFreeze } from "../util.js";
import type { AreaModule } from "./types.js";

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/** How much of the working memory a clear moves to the trash. */
export const WORKING_CLEAR_SCOPES = deepFreeze(["focus", "plans", "goals", "all"] as const);
export type WorkingClearScope = (typeof WORKING_CLEAR_SCOPES)[number];

/** A trash snapshot's stamp: the time it was made, as its folder is named. */
export const TRASH_STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{1,4})?$/;

/** What a harness can keep in Thredz instead of here. Facts are always kept here. */
export const KNOWLEDGE_TIERS = deepFreeze(["facts", "wiki", "goals"] as const);
export type KnowledgeTier = (typeof KNOWLEDGE_TIERS)[number];

/** What a Thredz workspace holds, as Home's capability table names it. */
export const THREDZ_OBJECTS = deepFreeze([
  "article",
  "space",
  "record",
  "schema",
  "goal",
  "task",
  "view",
  "dashboard",
  "listener",
  "webhook",
  "connector",
  "activity",
  "credential",
  "message",
] as const);
export type ThredzObject = (typeof THREDZ_OBJECTS)[number];

/** A list by its use: used most, not used in 30 days, or used at an earlier version than today's. */
export const KNOWLEDGE_USED = deepFreeze(["most", "idle", "older"] as const);
export type KnowledgeUsed = (typeof KNOWLEDGE_USED)[number];

/** The most uses, and the most decisions, one item's usage names. */
export const KNOWLEDGE_USES_MAX = 100;
export const KNOWLEDGE_DECISIONS_MAX = 50;

/** The longest text a correction or an article takes; a request body has a bound of its own. */
export const KNOWLEDGE_TEXT_MAX = 20_000;
export const KNOWLEDGE_BODY_MAX = 200_000;
export const SEARCH_QUERY_MAX = 512;

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Something a read could not cover: a code, how many times, and a sentence. */
export type KnowledgeNote = {
  readonly code: string;
  readonly store: string;
  readonly count: number;
  readonly message: string;
};

export type KnowledgeFreshness = {
  readonly asOf: string;
  /** Whether a built index answered, or the stores themselves. */
  readonly from: "index" | "direct-fold";
};

/** Where one kind of knowledge is kept, and whether it was also written here meanwhile. */
export type KnowledgeBackendView = {
  readonly tier: KnowledgeTier;
  /** What answers for this harness. `unknown` when its spec can't be read. */
  readonly backend: KnowledgeBackend | "unknown";
  /** When a run last kept it here because Thredz could not be reached. */
  readonly fellBackAt?: string;
  readonly message: string;
};

/** Articles kept here while Thredz could not be reached. `knowledge.thredz.save` sends one there. */
export type KnowledgeSavedHere = {
  readonly since: string;
  readonly items: readonly KnowledgeItem[];
};

export type KnowledgeSummary = {
  readonly harness: string;
  readonly total: number;
  readonly stores: Readonly<Partial<Record<KnowledgeStore, number>>>;
  readonly backends: readonly KnowledgeBackendView[];
  readonly freshness: KnowledgeFreshness;
  readonly usageRecorded: boolean;
  readonly thredz: "live" | "cached" | "off";
  readonly notes: readonly KnowledgeNote[];
  readonly truncated?: ListTruncated;
  readonly savedHere?: KnowledgeSavedHere;
};

export type KnowledgeItemsQuery = {
  readonly type?: KnowledgeStore;
  /** A lifecycle, or the store's own word. */
  readonly status?: string;
  readonly scope?: KnowledgeItem["scope"]["kind"];
  readonly backend?: KnowledgeBackend;
  readonly tag?: string;
  /** Only live items whose use can be on record, in the order the word names. */
  readonly used?: KnowledgeUsed;
  readonly cursor?: string;
  readonly limit?: number;
};

export type KnowledgeItemList = ListEnvelope<KnowledgeItem> & {
  readonly total: number;
  readonly stores: Readonly<Partial<Record<KnowledgeStore, number>>>;
  readonly freshness: KnowledgeFreshness;
  readonly notes: readonly KnowledgeNote[];
};

/** One item, with what it says. Personal data has neither field, for anyone. */
export type KnowledgeItemDetail = {
  readonly item: KnowledgeItem;
  /** The whole of a fact, a plan, a goal or a lesson. Masked. */
  readonly text?: string;
  /** An article's or a document's body. Masked. */
  readonly body?: string;
};

export type KnowledgeHistoryRow = {
  readonly at?: string;
  readonly what:
    | "created"
    | "corrected"
    | "superseded"
    | "expired"
    | "archived"
    | "version"
    | "marked";
  readonly id?: string;
  readonly version?: number;
  readonly author?: KnowledgeItem["author"];
  readonly reason?: string;
  readonly body?: string;
};

export type KnowledgeHistory = {
  readonly item: string;
  readonly rows: readonly KnowledgeHistoryRow[];
};

export type KnowledgeWhy = {
  readonly item: string;
  /** One sentence. */
  readonly why: string;
  readonly author: KnowledgeItem["author"];
  readonly origin: KnowledgeItem["origin"];
  readonly evidence: KnowledgeItem["evidence"];
};

/** One use of one item: the run it was in, when, how it got there and the version that run saw. */
export type KnowledgeItemUse = Pick<KnowledgeRunUse, "at" | "via" | "status" | "version"> & {
  readonly run: string;
};

/** The runs an item was in. `recorded: false` says nothing was recorded, not that nothing happened. */
export type KnowledgeItemUsage = {
  readonly item: string;
  readonly recorded: boolean;
  readonly runs: readonly string[];
  readonly lastUsedAt?: string;
  /** Newest first, at most {@link KNOWLEDGE_USES_MAX}. */
  readonly uses?: readonly KnowledgeItemUse[];
  /** The runs that saw a version below today's. */
  readonly older?: readonly string[];
  /** Decisions made in those runs, newest first, at most {@link KNOWLEDGE_DECISIONS_MAX}. */
  readonly decisions?: readonly {
    readonly decision: string;
    readonly run: string;
    readonly at: string;
  }[];
  /** `uses` or `decisions` was cut at its most. */
  readonly truncated?: boolean;
  /** What was left out for this reader, by its class: never a count. */
  readonly hidden?: readonly string[];
  readonly note?: string;
};

// ---------------------------------------------------------------------------
// Thredz
// ---------------------------------------------------------------------------

/** What Home can do with one kind of object, for one identity. */
export type ThredzCapability = {
  readonly object: ThredzObject;
  readonly read: boolean;
  readonly write: boolean;
  /** Why not, or what it needs. Always there when either is `false`. */
  readonly reason?: string;
};

/** One key a harness uses with Thredz: the crew's, or a role's. Never its value. */
export type ThredzIdentityView = {
  /** `crew`, or `role:<name>`. */
  readonly identity: string;
  readonly space?: string;
  /** A label for where the value comes from. Absent when there is none to use. */
  readonly source?: string;
  readonly reachable: boolean;
  readonly note?: string;
  readonly objects: readonly ThredzCapability[];
};

export type KnowledgeThredzStatus = {
  readonly harness: string;
  readonly declared: boolean;
  readonly note?: string;
  readonly identities: readonly ThredzIdentityView[];
  /** How many more keys the harness names than were looked at. Absent: none. */
  readonly leftOut?: number;
  /** Home's own setting: whether article and record names are read for search. */
  readonly index: {
    readonly enabled: boolean;
    readonly state: "live" | "cached" | "off";
    readonly asOf?: string;
  };
};

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export type SearchQueryRequest = {
  readonly q: string;
  readonly harness?: string;
  readonly kinds?: readonly string[];
  readonly includeHidden?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
};

export type KnowledgeCorrectRequest = {
  readonly text: string;
  readonly tags?: readonly string[];
  readonly reason: string;
};
export type KnowledgeForgetRequest = { readonly reason: string };
export type KnowledgeMarkRequest = { readonly category: "person" | null };
export type KnowledgeReviseRequest = {
  readonly title?: string;
  readonly body: string;
  readonly tags?: readonly string[];
  readonly expectVersion: number;
};
export type KnowledgeArchiveRequest = {
  readonly archived: boolean;
  readonly expectVersion: number;
};
export type KnowledgeRollbackRequest = {
  readonly toVersion: number;
  readonly expectVersion: number;
};
export type KnowledgeSignalsRequest = {
  readonly verified?: boolean;
  readonly confidence?: number;
  readonly expectVersion: number;
};
export type KnowledgeThredzSaveRequest = {
  /** The local article's version, as it was read. */
  readonly expectVersion: number;
  /** The version in Thredz, to replace an article that is already there. */
  readonly expectThredzVersion?: number;
};
export type KnowledgeThredzIndexRequest = { readonly enabled: boolean };
export type KnowledgeRecordReviseRequest = {
  /** Only these fields change. */
  readonly fields: Readonly<Record<string, string | number | boolean | null>>;
  readonly expectUpdatedAt: string;
};
export type KnowledgeWorkingPlanRequest = {
  readonly scope: WorkingClearScope;
  /** A conversation's own working memory, by its session. */
  readonly session?: string;
  readonly spec?: string;
};
/** What a clear would move. Writes nothing. */
export type KnowledgeWorkingPlan = {
  readonly scope: WorkingClearScope;
  readonly files: readonly { readonly path: string; readonly size: number }[];
  /** Send it back with the clear: a change since then refuses it. */
  readonly fingerprint: string;
  /** How long the trash keeps them. */
  readonly restorableDays: number;
};
export type KnowledgeWorkingClearRequest = KnowledgeWorkingPlanRequest & {
  readonly fingerprint: string;
};
export type KnowledgeWorkingRestoreRequest = { readonly stamp: string };
export type KnowledgeRetireRequest = { readonly reason?: string };
export type KnowledgeErasePlanRequest = {
  readonly items: readonly string[];
  /** Also what the conversations they came from left behind. */
  readonly includeSources?: boolean;
};

/** What an erasure would remove and what would stay. No text, no folder. */
export type KnowledgeErasePlan = {
  readonly targets: readonly { readonly store: string; readonly count: number }[];
  readonly residue: readonly { readonly code: string; readonly until?: string }[];
  readonly refusals: readonly { readonly item: string; readonly reason: string }[];
  /** Send it back with the erasure: a change since then refuses it. */
  readonly digest: string;
};
export type KnowledgeEraseRequest = KnowledgeErasePlanRequest & {
  readonly digest: string;
  readonly confirmName: string;
};

// ---------------------------------------------------------------------------
// Answers to a write
// ---------------------------------------------------------------------------

/** An accepted change: its receipt, and the item it made, when it made one. */
export type KnowledgeChanged = {
  readonly receipt: CommandReceipt;
  readonly item?: string;
  readonly version?: number;
  /** A trash snapshot's stamp, to restore what a clear moved. */
  readonly stamp?: string;
  /** What an erasure removed, by store. */
  readonly removed?: Readonly<Record<string, number>>;
};

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

const K = "/api/v1/harnesses/{h}/knowledge";
const ITEM = `${K}/items/{item}`;
const API = (op: string): string =>
  `\`crewhaus api ${op} --body-file <file>\` sends the same request.`;

const TWINS = {
  status: { argv: ["knowledge", "status"] },
  list: { argv: ["knowledge", "list"] },
  show: { argv: ["knowledge", "show", "{item}"] },
  history: { argv: ["knowledge", "show", "{item}", "--history"] },
  why: { argv: ["knowledge", "why", "{item}"] },
  usage: { argv: ["knowledge", "usage", "{item}"] },
  reindex: { argv: ["knowledge", "reindex"] },
  forget: { argv: ["memory", "forget", "{fact}", "--yes"] },
  retire: { argv: ["lessons", "retire", "{lesson}"] },
  restore: { argv: ["state", "restore", "--trash", "{stamp}"] },
} as const;

const WHY_NO_TWIN = {
  correct:
    "`crewhaus memory correct <fact> --text-file <file> --reason <reason>` makes the same change.",
  mark: "`crewhaus memory mark <fact> --personal` (or `--not-personal`) makes the same change.",
  revise:
    "`crewhaus wiki write <article> --body-file <file> --expect <version>` makes the same change.",
  archive:
    "`crewhaus wiki archive <article> --expect <version>` makes the same change; `--undo` reverses it.",
  rollback:
    "`crewhaus wiki rollback <article> --to <version> --expect <version>` makes the same change.",
  clear: "`crewhaus state clear --scope <scope>` lists what it would move, then moves it.",
  erase: "`crewhaus knowledge erase <item>` lists what it would delete, then deletes it.",
  search: "`crewhaus knowledge search <words>` searches from the terminal.",
} as const;

/** Text a model reads later, where recall or a wiki tool brings it into a run. */
const REMEMBERED = { origin: "memory", at: "run-entry" } as const;
const REASON = {
  none: true,
  reason: "Kept in the history for people; no model reads it.",
} as const;

/** A change to one item. */
const CHANGE = { ...HARNESS_COMMAND, response: "knowledgeChanged" } as const;

export const KNOWLEDGE_MODULE = {
  area: "knowledge",
  operations: [
    {
      ...READ,
      id: "knowledge.summary",
      method: "GET",
      path: K,
      permission: "h.read",
      request: "noBody",
      response: "knowledgeSummary",
      cliTwin: TWINS.status,
      qualifiers: ["content-fields"],
    },
    {
      ...READ,
      id: "knowledge.items.list",
      method: "GET",
      path: `${K}/items`,
      permission: "h.read",
      request: "knowledgeItemsQuery",
      response: "knowledgeItemList",
      cliTwin: TWINS.list,
      qualifiers: ["content-fields"],
    },
    {
      ...READ,
      id: "knowledge.items.get",
      method: "GET",
      path: ITEM,
      permission: "h.read.content",
      request: "noBody",
      response: "knowledgeItemDetail",
      cliTwin: TWINS.show,
      qualifiers: [],
    },
    {
      ...READ,
      id: "knowledge.items.history",
      method: "GET",
      path: `${ITEM}/history`,
      permission: "h.read.content",
      request: "noBody",
      response: "knowledgeHistory",
      cliTwin: TWINS.history,
      qualifiers: [],
    },
    {
      ...READ,
      id: "knowledge.items.why",
      method: "GET",
      path: `${ITEM}/why`,
      permission: "h.read.content",
      request: "noBody",
      response: "knowledgeWhy",
      cliTwin: TWINS.why,
      qualifiers: [],
    },
    {
      ...READ,
      id: "knowledge.items.usage",
      method: "GET",
      path: `${ITEM}/usage`,
      permission: "h.read",
      request: "noBody",
      response: "knowledgeItemUsage",
      cliTwin: TWINS.usage,
      qualifiers: [],
    },
    {
      ...READ,
      id: "knowledge.thredz.status",
      method: "GET",
      path: `${K}/thredz`,
      permission: "h.read",
      request: "noBody",
      response: "knowledgeThredzStatus",
      cliTwin: null,
      noTwinReason: "`crewhaus api knowledge.thredz.status` reads it.",
      qualifiers: [],
    },
    {
      ...READ,
      id: "search.query",
      method: "POST",
      path: "/api/v1/search",
      permission: "home.read",
      noReceiptReason:
        "It only reads. It is a POST so that a query stays out of addresses and their logs.",
      request: "searchQueryRequest",
      response: "searchAnswer",
      cliTwin: null,
      noTwinReason: WHY_NO_TWIN.search,
      qualifiers: ["filtered", "content-fields"],
      modelBound: {
        q: {
          none: true,
          reason: "Matched against names and words; no model reads it, and it is not kept.",
        },
      },
    },
    {
      ...CHANGE,
      id: "knowledge.facts.correct",
      method: "POST",
      path: `${ITEM}/correct`,
      permission: "h.memory.write",
      request: "knowledgeCorrectRequest",
      cliTwin: null,
      noTwinReason: WHY_NO_TWIN.correct,
      qualifiers: [],
      modelBound: { text: REMEMBERED, tags: REMEMBERED, reason: REASON },
    },
    {
      ...CHANGE,
      id: "knowledge.facts.forget",
      method: "POST",
      path: `${ITEM}/forget`,
      permission: "h.memory.write",
      request: "knowledgeForgetRequest",
      cliTwin: TWINS.forget,
      qualifiers: [],
      modelBound: { reason: REASON },
    },
    {
      ...CHANGE,
      id: "knowledge.facts.mark",
      method: "POST",
      path: `${ITEM}/mark`,
      permission: "h.memory.write",
      request: "knowledgeMarkRequest",
      cliTwin: null,
      noTwinReason: WHY_NO_TWIN.mark,
      qualifiers: [],
    },
    {
      ...CHANGE,
      id: "knowledge.wiki.revise",
      method: "POST",
      path: `${ITEM}/revise`,
      permission: "h.memory.write",
      idempotency: "required-for-services",
      request: "knowledgeReviseRequest",
      cliTwin: null,
      noTwinReason: WHY_NO_TWIN.revise,
      qualifiers: [],
      modelBound: { title: REMEMBERED, body: REMEMBERED, tags: REMEMBERED },
    },
    {
      ...CHANGE,
      id: "knowledge.wiki.archive",
      method: "POST",
      path: `${ITEM}/archive`,
      permission: "h.memory.write",
      idempotency: "required-for-services",
      request: "knowledgeArchiveRequest",
      cliTwin: null,
      noTwinReason: WHY_NO_TWIN.archive,
      qualifiers: [],
    },
    {
      ...CHANGE,
      id: "knowledge.wiki.rollback",
      method: "POST",
      path: `${ITEM}/rollback`,
      permission: "h.memory.write",
      idempotency: "required-for-services",
      request: "knowledgeRollbackRequest",
      cliTwin: null,
      noTwinReason: WHY_NO_TWIN.rollback,
      qualifiers: [],
    },
    {
      ...CHANGE,
      id: "knowledge.wiki.signals",
      method: "POST",
      path: `${ITEM}/signals`,
      permission: "h.memory.write",
      idempotency: "required-for-services",
      request: "knowledgeSignalsRequest",
      cliTwin: null,
      noTwinReason: API("knowledge.wiki.signals"),
      qualifiers: [],
    },
    {
      ...CHANGE,
      id: "knowledge.thredz.trash",
      method: "POST",
      path: `${ITEM}/trash`,
      permission: "h.memory.write",
      idempotency: "required-for-services",
      request: "emptyRequest",
      cliTwin: null,
      noTwinReason: API("knowledge.thredz.trash"),
      qualifiers: [],
    },
    {
      ...CHANGE,
      id: "knowledge.thredz.untrash",
      method: "POST",
      path: `${ITEM}/untrash`,
      permission: "h.memory.write",
      idempotency: "required-for-services",
      request: "emptyRequest",
      cliTwin: null,
      noTwinReason: API("knowledge.thredz.untrash"),
      qualifiers: [],
    },
    {
      ...CHANGE,
      id: "knowledge.thredz.save",
      method: "POST",
      path: `${ITEM}/save-to-thredz`,
      permission: "h.memory.write",
      idempotency: "required-for-services",
      request: "knowledgeThredzSaveRequest",
      cliTwin: null,
      noTwinReason: API("knowledge.thredz.save"),
      qualifiers: [],
    },
    {
      ...WORKSPACE_COMMAND,
      id: "knowledge.thredz.index",
      method: "POST",
      path: "/api/v1/knowledge/thredz-index",
      permission: "home.settings.manage",
      request: "knowledgeThredzIndexRequest",
      response: "knowledgeChanged",
      cliTwin: null,
      noTwinReason: API("knowledge.thredz.index"),
      qualifiers: [],
    },
    {
      ...CHANGE,
      id: "knowledge.records.revise",
      method: "POST",
      path: `${ITEM}/revise-fields`,
      permission: "h.memory.write",
      idempotency: "required-for-services",
      request: "knowledgeRecordReviseRequest",
      cliTwin: null,
      noTwinReason: API("knowledge.records.revise"),
      qualifiers: [],
      // An agent reads a Thredz record through its MCP tools.
      modelBound: { fields: { origin: "mcp", at: "run-entry" } },
    },
    {
      ...READ,
      id: "knowledge.working.plan",
      method: "POST",
      path: `${K}/working/plan`,
      permission: "h.memory.write",
      noReceiptReason: "It only lists what a clear would move.",
      request: "knowledgeWorkingPlanRequest",
      response: "knowledgeWorkingPlan",
      cliTwin: null,
      noTwinReason: WHY_NO_TWIN.clear,
      qualifiers: [],
    },
    {
      ...CHANGE,
      id: "knowledge.working.clear",
      method: "POST",
      path: `${K}/working/clear`,
      permission: "h.memory.write",
      request: "knowledgeWorkingClearRequest",
      cliTwin: null,
      noTwinReason: WHY_NO_TWIN.clear,
      qualifiers: [],
    },
    {
      ...CHANGE,
      id: "knowledge.working.restore",
      method: "POST",
      path: `${K}/working/restore`,
      permission: "h.memory.write",
      request: "knowledgeWorkingRestoreRequest",
      cliTwin: TWINS.restore,
      qualifiers: [],
    },
    {
      ...CHANGE,
      id: "knowledge.lessons.retire",
      method: "POST",
      path: `${ITEM}/retire`,
      permission: "h.feedback.write",
      request: "knowledgeRetireRequest",
      cliTwin: TWINS.retire,
      qualifiers: [],
      modelBound: { reason: REASON },
    },
    {
      ...CHANGE,
      id: "knowledge.evidence.keep",
      method: "POST",
      path: `${ITEM}/keep-evidence`,
      permission: "h.memory.write",
      request: "emptyRequest",
      cliTwin: null,
      noTwinReason: API("knowledge.evidence.keep"),
      qualifiers: [],
    },
    {
      ...READ,
      id: "knowledge.erase.plan",
      method: "POST",
      path: `${K}/erase/plan`,
      permission: "h.retention.manage",
      noReceiptReason: "A dry run writes nothing.",
      request: "knowledgeErasePlanRequest",
      response: "knowledgeErasePlan",
      cliTwin: null,
      noTwinReason: WHY_NO_TWIN.erase,
      qualifiers: [],
    },
    {
      ...CHANGE,
      id: "knowledge.erase",
      method: "POST",
      path: `${K}/erase`,
      permission: "h.retention.manage",
      request: "knowledgeEraseRequest",
      cliTwin: null,
      noTwinReason: WHY_NO_TWIN.erase,
      qualifiers: [],
      modelBound: { confirmName: NOT_MODEL_BOUND.name },
    },
    {
      ...WORKSPACE_COMMAND,
      id: "knowledge.reindex",
      method: "POST",
      path: `${K}/reindex`,
      permission: "h.job.run",
      request: "emptyRequest",
      response: "knowledgeChanged",
      cliTwin: TWINS.reindex,
      qualifiers: [],
    },
  ],
  // The `knowledge` ref kind is the core's.
  refKinds: [],
  eventFamilies: [],
  machines: {},
  commandKinds: [
    // A correction's successor names its receipt, so a lost settlement is looked up, never redone.
    {
      id: "knowledge.facts.correct",
      permission: "h.memory.write",
      idempotent: false,
      effect: "local",
      cliTwin: null,
    },
    {
      id: "knowledge.facts.forget",
      permission: "h.memory.write",
      idempotent: true,
      effect: "local",
      cliTwin: TWINS.forget,
    },
    {
      id: "knowledge.facts.mark",
      permission: "h.memory.write",
      idempotent: true,
      effect: "local",
      cliTwin: null,
    },
    // On a harness that keeps its wiki in Thredz these reach Thredz.
    {
      id: "knowledge.wiki.revise",
      permission: "h.memory.write",
      idempotent: false,
      effect: "external",
      cliTwin: null,
    },
    {
      id: "knowledge.wiki.archive",
      permission: "h.memory.write",
      idempotent: true,
      effect: "external",
      cliTwin: null,
    },
    {
      id: "knowledge.wiki.rollback",
      permission: "h.memory.write",
      idempotent: false,
      effect: "external",
      cliTwin: null,
    },
    {
      id: "knowledge.wiki.signals",
      permission: "h.memory.write",
      idempotent: false,
      effect: "external",
      cliTwin: null,
    },
    {
      id: "knowledge.thredz.trash",
      permission: "h.memory.write",
      idempotent: false,
      effect: "external",
      cliTwin: null,
    },
    {
      id: "knowledge.thredz.untrash",
      permission: "h.memory.write",
      idempotent: false,
      effect: "external",
      cliTwin: null,
    },
    {
      id: "knowledge.thredz.save",
      permission: "h.memory.write",
      idempotent: false,
      effect: "external",
      cliTwin: null,
    },
    {
      id: "knowledge.thredz.index",
      permission: "home.settings.manage",
      idempotent: true,
      effect: "local",
      cliTwin: null,
    },
    {
      id: "knowledge.records.revise",
      permission: "h.memory.write",
      idempotent: false,
      effect: "external",
      cliTwin: null,
    },
    {
      id: "knowledge.working.clear",
      permission: "h.memory.write",
      idempotent: false,
      effect: "local",
      cliTwin: null,
    },
    {
      id: "knowledge.working.restore",
      permission: "h.memory.write",
      idempotent: false,
      effect: "local",
      cliTwin: TWINS.restore,
    },
    {
      id: "knowledge.lessons.retire",
      permission: "h.feedback.write",
      idempotent: true,
      effect: "local",
      cliTwin: TWINS.retire,
    },
    {
      id: "knowledge.evidence.keep",
      permission: "h.memory.write",
      idempotent: true,
      effect: "local",
      cliTwin: null,
    },
    {
      id: "knowledge.erase",
      permission: "h.retention.manage",
      idempotent: false,
      effect: "local",
      cliTwin: null,
    },
    {
      id: "knowledge.reindex",
      permission: "h.job.run",
      idempotent: true,
      effect: "local",
      cliTwin: TWINS.reindex,
    },
  ],
  permissions: [],
} as const satisfies AreaModule;
