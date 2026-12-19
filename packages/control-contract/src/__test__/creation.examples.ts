/** One minimal valid value per creation schema. */
import { mintId } from "../index.js";
import { CURSOR, RECEIPT } from "./schema-examples.js";

const AT = "2026-11-28T00:00:00.000Z";
const HRN = "hrn_0123456789abcdef";
const CONNECTION = {
  id: mintId("con"),
  kind: "repository",
  provider: "github",
  state: "connected",
  label: "acme/widgets",
  repo: "acme/widgets",
  credentialRef: { kind: "env", name: "WIDGETS_HOST_VARIABLE" },
  owner: mintId("prn"),
  at: AT,
} as const;
const BINDING = {
  name: "widgets",
  connection: CONNECTION.id,
  provider: "github",
  scope: "read",
  repo: "acme/widgets",
  base: "main",
  boundAt: AT,
  syncedAt: AT,
  lastOkAt: AT,
  headSha: "a".repeat(40),
  sync: "ok",
} as const;
const SOURCE = {
  id: mintId("src"),
  kind: "file",
  binding: "widgets",
  state: "included",
  seenAt: AT,
  chunks: 1,
  suspicious: 0,
  title: "README.md",
  ref: "README.md",
  sameAs: null,
} as const;
const USAGE = { present: false, note: "Usage unknown: no usage data is connected" } as const;
const REF = { scope: "harness", kind: "source", id: SOURCE.id, label: "Source" } as const;
const SECTION = {
  id: "changed",
  heading: "What changed",
  by: "records",
  lines: [{ text: "New file: README.md", refs: [REF] }],
} as const;
const CHUNK = { span: [0, 12], text: "Widgets docs", verdict: "clean" } as const;

export const EXAMPLES = {
  connectionView: CONNECTION,
  connectionList: { items: [CONNECTION], snapshotAt: CURSOR },
  connectionAnswer: { connection: CONNECTION },
  connectionAddRequest: { provider: "github", repo: "acme/widgets" },
  connectionBindRequest: { name: "widgets", connection: CONNECTION.id, scope: "read" },
  repositoryBindingView: BINDING,
  projectDiscoverRequest: { issues: ["widgets#7"] },
  projectExcludeRequest: { excluded: true },
  projectSourceView: SOURCE,
  projectChunkView: CHUNK,
  projectSourceList: {
    items: [SOURCE],
    snapshotAt: CURSOR,
    bindings: [BINDING],
    unread: [{ binding: "widgets", part: "the rest of the tree", reason: "cap-reached" }],
    usage: USAGE,
    readAt: AT,
    present: true,
    note: null,
    verb: null,
  },
  projectSourceAnswer: { source: { ...SOURCE, body: [CHUNK] } },
  projectOutcomesAnswer: {
    harness: HRN,
    present: true,
    note: null,
    verb: null,
    counts: { open: 0, merged: 1, "merged-with-changes": 0, declined: 0, reverted: 0 },
    items: [{ work: mintId("wi"), pr: 12, outcome: "merged", at: AT }],
    truncated: false,
  },
  projectReportsAnswer: {
    harness: HRN,
    present: true,
    note: null,
    verb: null,
    items: [{ week: "2026-W48", at: AT }],
  },
  projectReportAnswer: {
    harness: HRN,
    week: "2026-W48",
    present: true,
    note: null,
    verb: null,
    text: "# Week 2026-W48",
    sections: [SECTION],
    usage: USAGE,
  },
  projectReportRef: REF,
  projectReportSection: SECTION,
  projectUsageAnswer: {
    harness: HRN,
    present: true,
    note: "Observed: 12 events, newest 2026-11-27",
    verb: null,
    format: "csv",
    boundAt: AT,
    path: "/srv/exports/usage.csv",
    read: {
      at: AT,
      okAt: AT,
      state: "ok",
      events: 12,
      newest: "2026-11-27",
      omitted: [
        { of: "field", reason: "private-field", name: "visitor", count: 12 },
        { of: "file", reason: "cap-reached" },
      ],
    },
  },
  projectUsageConnectRequest: { path: "/srv/exports/usage.csv" },
  projectCommandAnswer: { receipt: RECEIPT, connection: CONNECTION.id },
  specSchemaView: {
    harness: "hrn_0123456789abcdef",
    present: true,
    note: null,
    verb: "crewhaus init",
    specName: "support",
    target: "cli",
    schema: { $ref: "#/definitions/cli", definitions: { cli: { type: "object" } } },
    schemaSource: "manager",
    schemaVersion: null,
    schemaNote: null,
    effective: [
      {
        path: "agent.max_tokens",
        segments: ["agent", "max_tokens"],
        value: 4096,
        source: "declared",
      },
    ],
    effectiveTruncated: false,
    effectiveNote: null,
    declaredCount: 1,
    defaultedCount: 0,
    issues: [],
    rev: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    readOnly: null,
    truncated: false,
  },
};
