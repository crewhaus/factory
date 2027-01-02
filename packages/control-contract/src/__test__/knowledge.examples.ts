/** One minimal valid value per knowledge schema. */
import { mintId } from "../index.js";
import { AT, CURSOR, HRN, RECEIPT, SESS } from "./schema-examples.js";

const ITEM_ID = "facts~support~-~mem_0123456789abcdef";
const DIGEST = "ab".repeat(32);
const AUTHOR = { kind: "agent", session: SESS, via: "remember" } as const;
const ORIGIN = { kind: "conversation", session: SESS } as const;
const EVIDENCE = { status: "available", evictsAt: AT } as const;
const FRESH = { asOf: AT, from: "index" } as const;
const ITEM = {
  v: 1,
  id: ITEM_ID,
  ref: {
    harness: HRN,
    store: "facts",
    backend: "local",
    spec: "support",
    localId: "mem_0123456789abcdef",
  },
  title: "Refunds over 500 need a manager",
  preview: "Refunds over 500 need a manager",
  scope: { kind: "spec" },
  lifecycle: "live",
  author: AUTHOR,
  origin: ORIGIN,
  evidence: EVIDENCE,
  tags: ["billing"],
  usage: { runs: 2, recorded: true },
  freshness: { asOf: AT, stale: false },
  operations: [
    { op: "correct", supported: true, cliTwin: null, needs: "h.memory.write" },
    { op: "erase", supported: false, reason: "It is not marked personal.", cliTwin: null },
  ],
} as const;

export const EXAMPLES = {
  knowledgeItem: ITEM,
  knowledgeSummary: {
    harness: HRN,
    total: 1,
    stores: { facts: 1 },
    backends: [
      { tier: "facts", backend: "local", message: "Facts are kept in this harness's folder." },
      { tier: "wiki", backend: "thredz", fellBackAt: AT, message: "Articles are kept in Thredz." },
    ],
    freshness: FRESH,
    usageRecorded: true,
    thredz: "off",
    notes: [{ code: "unreadable", store: "wiki", count: 1, message: "One article is damaged." }],
    savedHere: { since: AT, items: [] },
  },
  knowledgeItemsQuery: {
    type: "facts",
    status: "live",
    scope: "spec",
    tag: "billing",
    used: "most",
    limit: "5",
  },
  knowledgeItemList: {
    items: [ITEM],
    snapshotAt: CURSOR,
    total: 1,
    stores: { facts: 1 },
    freshness: FRESH,
    notes: [],
  },
  knowledgeItemDetail: { item: ITEM, text: "Refunds over 500 need a manager" },
  knowledgeHistory: { item: ITEM_ID, rows: [{ at: AT, what: "created", author: AUTHOR }] },
  knowledgeWhy: {
    item: ITEM_ID,
    why: "From a conversation, which is kept.",
    author: AUTHOR,
    origin: ORIGIN,
    evidence: EVIDENCE,
  },
  knowledgeItemUsage: {
    item: ITEM_ID,
    recorded: true,
    runs: ["run_a"],
    lastUsedAt: AT,
    uses: [{ run: "run_a", at: AT, via: "recall", status: "included", version: 2 }],
    older: ["run_a"],
    decisions: [{ decision: "appr_0123456789abcdef", run: "run_a", at: AT }],
    truncated: true,
    hidden: ["people"],
  },
  knowledgeThredzStatus: {
    harness: HRN,
    declared: true,
    identities: [
      {
        identity: "crew",
        space: "support",
        source: "this harness's .env",
        reachable: true,
        objects: [{ object: "article", read: true, write: true }],
      },
    ],
    leftOut: 2,
    index: { enabled: true, state: "live", asOf: AT },
  },
  searchQueryRequest: { q: "refunds" },
  searchAnswer: {
    items: [
      {
        kind: "facts",
        ref: `${HRN}/knowledge/${ITEM_ID}`,
        title: "Refunds over 500 need a manager",
        snippet: { text: "Refunds over 500", highlights: [[0, 7]] },
        source: { harness: HRN, harnessName: "support", store: "facts", backend: "local" },
        freshness: { asOf: AT, stale: false },
        href: `/#/i/${HRN}/knowledge/${ITEM_ID}`,
      },
    ],
    total: 1,
    facets: { kind: { facts: 1 }, harness: { [HRN]: 1 }, status: { live: 1 } },
    coverage: { kinds: ["facts"], namesOnly: [], thredz: "off" },
  },
  knowledgeCorrectRequest: { text: "Refunds over 400 need a manager", reason: "policy changed" },
  knowledgeForgetRequest: { reason: "out of date" },
  knowledgeMarkRequest: { category: "person" },
  knowledgeReviseRequest: { body: "Refunds take five days.", expectVersion: 2 },
  knowledgeArchiveRequest: { archived: true, expectVersion: 2 },
  knowledgeRollbackRequest: { toVersion: 1, expectVersion: 2 },
  knowledgeSignalsRequest: { verified: true, expectVersion: 2 },
  knowledgeThredzSaveRequest: { expectVersion: 1 },
  knowledgeThredzIndexRequest: { enabled: false },
  knowledgeRecordReviseRequest: { fields: { status: "paid" }, expectUpdatedAt: AT },
  knowledgeWorkingPlanRequest: { scope: "plans" },
  knowledgeWorkingPlan: {
    scope: "plans",
    files: [{ path: "state/support/plans/plan-0001.md", size: 12 }],
    fingerprint: DIGEST,
    restorableDays: 7,
  },
  knowledgeWorkingClearRequest: { scope: "plans", fingerprint: DIGEST },
  knowledgeWorkingRestoreRequest: { stamp: "2026-11-07T00-00-00" },
  knowledgeRetireRequest: {},
  knowledgeErasePlanRequest: { items: [ITEM_ID] },
  knowledgeErasePlan: {
    targets: [{ store: "memory", count: 1 }],
    residue: [{ code: "backups" }],
    refusals: [],
    digest: DIGEST,
  },
  knowledgeEraseRequest: { items: [ITEM_ID], digest: DIGEST, confirmName: "support" },
  knowledgeChanged: { receipt: { ...RECEIPT, id: mintId("cmd") }, item: ITEM_ID },
} as const;
