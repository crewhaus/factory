/**
 * The creation area: how a harness's spec is read and written through the versioned
 * API (#515). Static data, like every area module.
 *
 * Its first operation, `specs.schema`, answers the schema the structured editor
 * renders for one harness (the one Home checks that spec with: the harness's own once
 * it runs its own code here, Home's otherwise), the effective configuration with each
 * setting marked declared or defaulted, the spec's revision every write sends back,
 * and whether the spec is read-only here. No CLI command prints a schema, so the row
 * names no twin. Every write still goes through the guarded spec routes.
 *
 * Repository connections and the project record (#515, #514, #513; module briefs 324 and
 * 336): a connection is Home's own record of a repository a person connected (a code host
 * repository or a local folder), on the `connection` machine; a binding ties one to a
 * harness under a name; the project record is what discovery read from the bound
 * repositories, and what it left out, with a reason. Connections, bindings and the record
 * are control-plane records, never part of a spec.
 */
import type { CommandReceipt } from "../commands.js";
import type { ListEnvelope } from "../lists.js";
import { NO_VERB, READ, WORKSPACE_COMMAND } from "../operations/shared.js";
import { deepFreeze } from "../util.js";
import type { AreaModule } from "./types.js";

/** One diagnostic, anchored to the setting it is about. */
export type SpecSchemaIssue = {
  readonly path: readonly string[];
  readonly message: string;
  readonly code: string | null;
};

/** One setting of the effective configuration. A credential's value comes back redacted. */
export type SpecEffectiveRow = {
  readonly path: string;
  /** The path as segments: a key may hold a `.`. */
  readonly segments: readonly string[];
  readonly value?: unknown;
  /** `declared` when the file says it; `default` when only the schema does. */
  readonly source: "declared" | "default";
};

/** Why a spec takes no write here, and the one command that can help, when there is one. */
export type SpecReadOnlyState = {
  readonly reason: string;
  readonly paths: readonly string[];
  readonly verb: string | null;
};

/** `specs.schema`: the schema and the effective configuration of one harness's spec. */
export type SpecSchemaView = {
  readonly harness: string;
  readonly present: boolean;
  readonly note: string | null;
  readonly verb: string | null;
  readonly specName: string;
  readonly target: string | null;
  /** The JSON schema narrowed to the spec's target; a credential-named part comes back masked. */
  readonly schema: Readonly<Record<string, unknown>> | null;
  readonly schemaSource: "harness" | "manager";
  readonly schemaVersion: string | null;
  readonly schemaNote: string | null;
  readonly effective: readonly SpecEffectiveRow[];
  /** True when the effective rows stopped at their cap with settings left over. */
  readonly effectiveTruncated: boolean;
  readonly effectiveNote: string | null;
  readonly declaredCount: number;
  readonly defaultedCount: number;
  readonly issues: readonly SpecSchemaIssue[];
  /** The revision a write sends back. */
  readonly rev: string;
  readonly readOnly: SpecReadOnlyState | null;
  /** True when the file is larger than Home reads: this is a view of its head. */
  readonly truncated: boolean;
};

// ---------------------------------------------------------------------------
// Repository connections and the project record: vocabulary
// ---------------------------------------------------------------------------

/** A binding's name: the grammar a `repositories:` key takes. */
export const CONNECTION_BINDING_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** `owner/name`, as a code host names a repository. */
export const REPO_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._][A-Za-z0-9._-]{0,99}$/;

/** An ISO week, `2026-W48`: a weekly report's name. */
export const ISO_WEEK_RE = /^\d{4}-W(?:0[1-9]|[1-4][0-9]|5[0-3])$/;

/** A connection's states. Adding one makes no network call: it starts `pending`. */
export const CONNECTION_STATES = deepFreeze([
  "pending",
  "connected",
  "unreachable",
  "removed",
] as const);
export type ConnectionState = (typeof CONNECTION_STATES)[number];

/** Where a repository lives: a code host, or a folder on Home's computer (read in place). */
export const CONNECTION_PROVIDERS = deepFreeze(["github", "local"] as const);
export type ConnectionProvider = (typeof CONNECTION_PROVIDERS)[number];

/** What a harness may do with a bound repository: read it, or also propose work on it. */
export const CONNECTION_SCOPES = deepFreeze(["read", "propose"] as const);
export type ConnectionScope = (typeof CONNECTION_SCOPES)[number];

/** What one project source is. */
export const PROJECT_SOURCE_KINDS = deepFreeze(["file", "commit", "issue", "document"] as const);
export type ProjectSourceKind = (typeof PROJECT_SOURCE_KINDS)[number];

/** Whether discovery kept a source, left it out, or a person excluded it. */
export const PROJECT_SOURCE_STATES = deepFreeze(["included", "omitted", "excluded"] as const);
export type ProjectSourceState = (typeof PROJECT_SOURCE_STATES)[number];

/** Why discovery left a source out. Closed: a client words each one. */
export const PROJECT_OMISSION_REASONS = deepFreeze([
  "secret-shaped",
  "binary",
  "too-large",
  "encrypted",
  "unsupported",
  "outside-root",
  "link",
  "submodule",
  "cap-reached",
  "excluded",
  "instructions",
  "unreadable",
] as const);
export type ProjectOmissionReason = (typeof PROJECT_OMISSION_REASONS)[number];

/** How a delivered pull request ended, as the outcome tracker recorded it. */
export const PROJECT_OUTCOMES = deepFreeze([
  "open",
  "merged",
  "merged-with-changes",
  "declined",
  "reverted",
] as const);
export type ProjectOutcome = (typeof PROJECT_OUTCOMES)[number];

/** Where a connection's credential comes from: the NAME of a variable in the harness's env. */
export type ConnectionCredentialRef = { readonly kind: "env"; readonly name: string };

/** One connection, as a reader sees it. `path` reaches only a reader who manages the registry. */
export type ConnectionView = {
  readonly id: string;
  readonly kind: "repository";
  readonly provider: ConnectionProvider;
  readonly state: ConnectionState;
  /** `owner/name` for a hosted repository, the folder's name for a local one. */
  readonly label: string;
  readonly repo?: string;
  readonly path?: string;
  readonly credentialRef?: ConnectionCredentialRef;
  /** The stored actor that added it. */
  readonly owner: string;
  readonly at: string;
  readonly hidden?: readonly "path"[];
};

export type ConnectionAnswer = { readonly connection: ConnectionView };

/** `connections.repositories.add`. A hosted repository names `repo`; a local folder `path`. */
export type ConnectionAddRequest = {
  readonly provider: ConnectionProvider;
  readonly repo?: string;
  readonly path?: string;
  readonly credentialRef?: ConnectionCredentialRef;
};

/** `connections.bind`: a connection, bound to the harness under a name. */
export type ConnectionBindRequest = {
  readonly name: string;
  readonly connection: string;
  readonly scope: ConnectionScope;
  readonly base?: string;
};

/** One of a harness's bindings, with its last sync. */
export type RepositoryBindingView = {
  readonly name: string;
  readonly connection: string;
  readonly provider: ConnectionProvider;
  readonly scope: ConnectionScope;
  readonly repo?: string;
  readonly base?: string;
  readonly boundAt: string;
  readonly syncedAt?: string;
  readonly headSha?: string;
  readonly sync?: "ok" | "failed";
  readonly why?: string;
};

/** `project.discover`: the issues a person picks, as `<binding>#<n>`. */
export type ProjectDiscoverRequest = { readonly issues?: readonly string[] };

/** `project.sources.exclude`: leave a source out of what a model sees, or take it back. */
export type ProjectExcludeRequest = { readonly excluded: boolean };

/** One project source. Its title and reference need content access. */
export type ProjectSourceView = {
  readonly id: string;
  readonly kind: ProjectSourceKind;
  readonly binding?: string;
  readonly state: ProjectSourceState;
  readonly reason?: ProjectOmissionReason;
  readonly happenedAt?: string;
  readonly seenAt: string;
  readonly chunks: number;
  readonly suspicious: number;
  readonly title?: string;
  readonly ref?: string;
  readonly hidden?: readonly "content"[];
};

/** One stored excerpt: its span in the source, its text, and the check's verdict on it. */
export type ProjectChunkView = {
  /** Where the excerpt sits in the source's text: its first and its last character, plus one. */
  readonly span: readonly number[];
  readonly text: string;
  readonly verdict: "clean" | "suspicious" | "redacted";
};

export type ProjectSourceAnswer = {
  readonly source: ProjectSourceView & { readonly body?: readonly ProjectChunkView[] };
};

/** `project.outcomes.list`: delivered pull requests by how they ended, from the tracker. */
export type ProjectOutcomeView = {
  readonly work: string;
  readonly pr: number;
  readonly outcome: ProjectOutcome;
  readonly at: string;
};

export type ProjectOutcomesAnswer = {
  readonly harness: string;
  readonly present: boolean;
  readonly note: string | null;
  readonly verb: string | null;
  readonly counts: Readonly<Record<ProjectOutcome, number>>;
  readonly items: readonly ProjectOutcomeView[];
  readonly truncated: boolean;
};

/** `project.sources.list`: the sources, the harness's bindings, and why the list is empty. */
export type ProjectSourceList = ListEnvelope<ProjectSourceView> & {
  readonly bindings: readonly RepositoryBindingView[];
  readonly present: boolean;
  readonly note: string | null;
  readonly verb: string | null;
};

/** One weekly report file. */
export type ProjectReportRow = { readonly week: string; readonly at: string };

export type ProjectReportsAnswer = {
  readonly harness: string;
  readonly present: boolean;
  readonly note: string | null;
  readonly verb: string | null;
  readonly items: readonly ProjectReportRow[];
};

/** One report. Its text needs content access; usage is `present: false` until a feed exists. */
export type ProjectReportAnswer = {
  readonly harness: string;
  readonly week: string;
  readonly present: boolean;
  readonly note: string | null;
  readonly verb: string | null;
  readonly text?: string;
  readonly usage: { readonly present: boolean; readonly note: string | null };
  readonly hidden?: readonly "content"[];
};

/** What a connection or project command answers: its receipt, and what it left undone. */
export type ProjectCommandAnswer = {
  readonly receipt: CommandReceipt;
  readonly connection?: string;
  readonly problem?: string;
};

// ---------------------------------------------------------------------------
// The module
// ---------------------------------------------------------------------------

const TWINS = {
  repoList: { argv: ["repo", "list"] },
  repoShow: { argv: ["repo", "show", "{con}"] },
  repoAdd: { argv: ["repo", "add", "{repoSlug}"] },
  repoRemove: { argv: ["repo", "remove", "{con}"] },
  repoBind: {
    argv: ["repo", "bind", "{binding}", "{con}", "--scope", "{scope}", "--harness", "{hrn}"],
  },
  repoUnbind: { argv: ["repo", "unbind", "{binding}", "--harness", "{hrn}"] },
  repoSync: { argv: ["repo", "sync", "{binding}", "--harness", "{hrn}"] },
  discover: { argv: ["project", "discover", "--harness", "{hrn}"] },
  sources: { argv: ["project", "sources", "--harness", "{hrn}"] },
  source: { argv: ["project", "sources", "{src}", "--harness", "{hrn}"] },
  exclude: { argv: ["project", "exclude", "{src}", "--harness", "{hrn}"] },
  outcomes: { argv: ["project", "outcomes", "--harness", "{hrn}"] },
  reports: { argv: ["project", "reports", "--harness", "{hrn}"] },
  report: { argv: ["project", "report", "--week", "{week}", "--harness", "{hrn}"] },
} as const;

const CONNECTION = "/api/v1/connections/{con}";
const BINDINGS = "/api/v1/harnesses/{h}/connections";
const PROJECT = "/api/v1/harnesses/{h}/project";
const NOT_TO_A_MODEL = {
  none: true,
  reason: "Checked against a closed grammar and stored as a record; no model reads it.",
} as const;

/** The connection and project half of the creation area, spread into `CREATION_MODULE`. */
export const PROJECT_OPERATIONS = [
  {
    ...READ,
    id: "connections.list",
    method: "GET",
    path: "/api/v1/connections",
    permission: "home.read",
    request: "listQuery",
    response: "connectionList",
    cliTwin: TWINS.repoList,
    qualifiers: [],
  },
  {
    ...READ,
    id: "connections.get",
    method: "GET",
    path: CONNECTION,
    permission: "home.read",
    request: "noBody",
    response: "connectionAnswer",
    cliTwin: TWINS.repoShow,
    qualifiers: [],
  },
  {
    ...WORKSPACE_COMMAND,
    idempotency: "required",
    id: "connections.repositories.add",
    method: "POST",
    path: "/api/v1/connections/repositories",
    permission: "home.registry.manage",
    request: "connectionAddRequest",
    response: "projectCommandAnswer",
    cliTwin: TWINS.repoAdd,
    qualifiers: [],
    modelBound: { repo: NOT_TO_A_MODEL, path: NOT_TO_A_MODEL },
  },
  {
    ...WORKSPACE_COMMAND,
    id: "connections.remove",
    method: "DELETE",
    path: CONNECTION,
    permission: "home.registry.manage",
    request: "emptyRequest",
    response: "projectCommandAnswer",
    cliTwin: TWINS.repoRemove,
    qualifiers: [],
  },
  {
    receipt: "harness",
    idempotency: "accepted",
    id: "connections.bind",
    method: "POST",
    path: BINDINGS,
    permission: "h.connection.manage",
    request: "connectionBindRequest",
    response: "projectCommandAnswer",
    cliTwin: TWINS.repoBind,
    qualifiers: [],
    modelBound: { name: NOT_TO_A_MODEL, base: NOT_TO_A_MODEL },
  },
  {
    receipt: "harness",
    idempotency: "accepted",
    id: "connections.unbind",
    method: "DELETE",
    path: `${BINDINGS}/{name}`,
    permission: "h.connection.manage",
    request: "emptyRequest",
    response: "projectCommandAnswer",
    cliTwin: TWINS.repoUnbind,
    qualifiers: [],
  },
  {
    receipt: "harness",
    // It reaches the code host: every caller names its attempt.
    idempotency: "required",
    id: "connections.sync",
    method: "POST",
    path: `${BINDINGS}/{name}/sync`,
    permission: "h.connection.manage",
    request: "emptyRequest",
    response: "projectCommandAnswer",
    cliTwin: TWINS.repoSync,
    qualifiers: [],
  },
  {
    receipt: "harness",
    idempotency: "required",
    id: "project.discover",
    method: "POST",
    path: `${PROJECT}/discover`,
    permission: "h.job.run",
    request: "projectDiscoverRequest",
    response: "projectCommandAnswer",
    cliTwin: TWINS.discover,
    qualifiers: [],
  },
  {
    ...READ,
    id: "project.sources.list",
    method: "GET",
    path: `${PROJECT}/sources`,
    permission: "h.read",
    request: "listQuery",
    response: "projectSourceList",
    cliTwin: TWINS.sources,
    qualifiers: ["content-fields"],
  },
  {
    ...READ,
    id: "project.sources.get",
    method: "GET",
    path: `${PROJECT}/sources/{src}`,
    permission: "h.read",
    request: "noBody",
    response: "projectSourceAnswer",
    cliTwin: TWINS.source,
    qualifiers: ["content-fields"],
  },
  {
    receipt: "harness",
    idempotency: "accepted",
    id: "project.sources.exclude",
    method: "POST",
    path: `${PROJECT}/sources/{src}/exclude`,
    permission: "h.settings.write",
    request: "projectExcludeRequest",
    response: "projectCommandAnswer",
    cliTwin: TWINS.exclude,
    qualifiers: [],
  },
  {
    ...READ,
    id: "project.outcomes.list",
    method: "GET",
    path: `${PROJECT}/outcomes`,
    permission: "h.read",
    request: "noBody",
    response: "projectOutcomesAnswer",
    cliTwin: TWINS.outcomes,
    qualifiers: [],
  },
  {
    ...READ,
    id: "project.reports.list",
    method: "GET",
    path: `${PROJECT}/reports`,
    permission: "h.read",
    request: "noBody",
    response: "projectReportsAnswer",
    cliTwin: TWINS.reports,
    qualifiers: [],
  },
  {
    ...READ,
    id: "project.reports.get",
    method: "GET",
    path: `${PROJECT}/reports/{week}`,
    permission: "h.read",
    request: "noBody",
    response: "projectReportAnswer",
    cliTwin: TWINS.report,
    qualifiers: ["content-fields"],
  },
] as const;

const ALL_OPERATOR = <const S extends readonly string[]>(states: S) =>
  Object.fromEntries(states.map((s) => [s, "operator"])) as Record<S[number], "operator">;

/**
 * A connection's lifecycle. A sync that reached the host moves it to `connected`, one that
 * did not to `unreachable`; each state lists its own move so a repeated sync is a legal row.
 * Later connection kinds add their states to this one entry.
 */
export const CONNECTION_MACHINE = {
  states: [...CONNECTION_STATES],
  entry: ["pending"],
  terminal: ["removed"],
  transitions: {
    pending: ["connected", "unreachable", "removed"],
    connected: ["connected", "unreachable", "removed"],
    unreachable: ["connected", "unreachable", "removed"],
    removed: [],
  },
  recoveryOwner: {
    ...ALL_OPERATOR(["pending", "connected", "unreachable"] as const),
    removed: "none",
  },
} as const;

export const PROJECT_COMMAND_KINDS = [
  {
    id: "connections.repositories.add",
    permission: "home.registry.manage",
    idempotent: true,
    effect: "local",
    cliTwin: TWINS.repoAdd,
  },
  {
    id: "connections.remove",
    permission: "home.registry.manage",
    idempotent: true,
    effect: "local",
    cliTwin: TWINS.repoRemove,
  },
  {
    id: "connections.bind",
    permission: "h.connection.manage",
    idempotent: true,
    effect: "local",
    cliTwin: TWINS.repoBind,
  },
  {
    id: "connections.unbind",
    permission: "h.connection.manage",
    idempotent: true,
    effect: "local",
    cliTwin: TWINS.repoUnbind,
  },
  {
    id: "connections.sync",
    permission: "h.connection.manage",
    // It reaches the code host: the reconciler reads the binding's last sync first.
    idempotent: false,
    effect: "external",
    cliTwin: TWINS.repoSync,
  },
  {
    id: "project.discover",
    permission: "h.job.run",
    // It reaches the code host: the reconciler reads the sources log first.
    idempotent: false,
    effect: "external",
    cliTwin: TWINS.discover,
  },
  {
    id: "project.sources.exclude",
    permission: "h.settings.write",
    idempotent: true,
    effect: "local",
    cliTwin: TWINS.exclude,
  },
] as const satisfies AreaModule["commandKinds"];

export const PROJECT_EVENT_FAMILIES = [
  {
    family: "connection",
    // Payloads are ids, digests and states only.
    types: [
      { type: "connection.added", sensitivity: "internal" },
      { type: "connection.state", sensitivity: "internal" },
      { type: "connection.removed", sensitivity: "internal" },
      { type: "connection.bound", sensitivity: "internal" },
      { type: "connection.unbound", sensitivity: "internal" },
      { type: "connection.synced", sensitivity: "internal" },
    ],
  },
  {
    family: "project",
    types: [
      { type: "project.discovered", sensitivity: "internal" },
      { type: "project.report", sensitivity: "internal" },
    ],
  },
] as const satisfies AreaModule["eventFamilies"];

/** The stored excerpts: never served by the raw file browser. */
export const PROJECT_RAW_EXCLUSIONS = [".crewhaus/run/project/bodies/"] as const;

/**
 * Creation sessions (#515, module brief 337): a person's way from "what would you like help
 * with?" to a generated harness, durable under Home's root. A session, its steps and the
 * resources it made are control-plane records: ids, states, codes and times.
 */
export const CREATION_OUTCOMES = deepFreeze([
  "maintain-project",
  "research-topic",
  "help-customers",
  "recurring-work",
  "something-else",
] as const);
export type CreationOutcome = (typeof CREATION_OUTCOMES)[number];

/** A session's steps. `build`, `rehearse` and `activate` stay `pending` until they ship. */
export const CREATION_STEPS = deepFreeze([
  "context",
  "discover",
  "reflect",
  "agreement",
  "generate",
  "build",
  "rehearse",
  "activate",
] as const);
export type CreationStep = (typeof CREATION_STEPS)[number];

/** A step's states. */
export const CREATION_STEP_STATES = deepFreeze([
  "pending",
  "working",
  "succeeded",
  "failed",
  "needs-user-action",
  "cancelled",
  "skipped",
  "unknown",
] as const);
export type CreationStepState = (typeof CREATION_STEP_STATES)[number];

/** A session's states. */
export const CREATION_SESSION_STATES = deepFreeze([
  "open",
  "generated",
  "ready",
  "activated",
  "cancelled",
] as const);
export type CreationSessionState = (typeof CREATION_SESSION_STATES)[number];

/** What a step waiting for a person needs. Closed: a client words each one. */
export const CREATION_REMEDIES = deepFreeze([
  "connect-github",
  "await-org-approval",
  "install-app-on-repo",
  "set-model-credential",
  "allow-code-execution",
  "answer-question",
  "fix-spec",
  "rate-limited",
  "rediscover-sources",
  "install-runtime-packages",
  "owner-acknowledgement",
  "resolve-conflict",
] as const);
export type CreationRemedy = (typeof CREATION_REMEDIES)[number];

/** What a session made, so a resume reuses it and a cleanup removes only it. */
export const CREATION_RESOURCE_KINDS = deepFreeze([
  "harness-dir",
  "spec-file",
  "eval-file",
  "knowledge-file",
  "registry-entry",
  "clone",
  "upload",
  "connection",
] as const);
export type CreationResourceKind = (typeof CREATION_RESOURCE_KINDS)[number];

/** Why a session left a link out, beyond discovery's own reasons. */
export const CREATION_LINK_OMISSIONS = deepFreeze(["private-address", "redirect-refused"] as const);

/**
 * A step's lifecycle. A step that succeeded may run again (sources changed), and one that did
 * part of its work goes back to `pending` (links read, a repository still unread); a cancelled
 * or skipped one is done.
 */
export const CREATION_STEP_MACHINE = {
  states: [...CREATION_STEP_STATES],
  entry: ["pending"],
  terminal: ["cancelled", "skipped"],
  transitions: {
    pending: ["working", "skipped", "cancelled"],
    working: ["succeeded", "failed", "needs-user-action", "cancelled", "unknown", "pending"],
    succeeded: ["working", "cancelled"],
    failed: ["working", "skipped", "cancelled"],
    "needs-user-action": ["working", "skipped", "cancelled"],
    unknown: ["working", "succeeded", "failed", "cancelled"],
    cancelled: [],
    skipped: [],
  },
  recoveryOwner: {
    ...ALL_OPERATOR([
      "pending",
      "working",
      "succeeded",
      "failed",
      "needs-user-action",
      "unknown",
    ] as const),
    cancelled: "none",
    skipped: "none",
  },
} as const;

/** A session's lifecycle. `ready` and `activated` arrive with build and rehearse. */
export const CREATION_SESSION_MACHINE = {
  states: [...CREATION_SESSION_STATES],
  entry: ["open"],
  terminal: ["activated", "cancelled"],
  transitions: {
    open: ["generated", "cancelled"],
    generated: ["ready", "cancelled"],
    ready: ["activated", "cancelled"],
    activated: [],
    cancelled: [],
  },
  recoveryOwner: {
    ...ALL_OPERATOR(["open", "generated", "ready"] as const),
    activated: "none",
    cancelled: "none",
  },
} as const;

export const CREATION_MODULE = {
  area: "creation",
  operations: [
    {
      ...READ,
      id: "specs.schema",
      method: "GET",
      path: "/api/v1/harnesses/{h}/spec/schema",
      permission: "h.read",
      request: "noBody",
      response: "specSchemaView",
      cliTwin: null,
      noTwinReason: NO_VERB,
      qualifiers: [],
    },

    ...PROJECT_OPERATIONS,
  ],
  grammars: [
    // A project source.
    { prefix: "src", grammar: "ulid" },
    // One source in a creation session's tray. Its path or link is never in an id.
    { prefix: "csrc", grammar: "ulid" },
  ],
  refKinds: [{ kind: "source", scope: "harness", ids: [{ prefix: "src", grammar: "ulid" }] }],
  eventFamilies: [...PROJECT_EVENT_FAMILIES],
  machines: {
    connection: CONNECTION_MACHINE,
    creationStep: CREATION_STEP_MACHINE,
    creationSession: CREATION_SESSION_MACHINE,
  },
  commandKinds: [...PROJECT_COMMAND_KINDS],
  permissions: [],
  rawExclusions: [...PROJECT_RAW_EXCLUSIONS],
} as const satisfies AreaModule;
