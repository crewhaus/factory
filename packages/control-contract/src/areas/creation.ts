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
import type { Deployment } from "../shapes.js";
import { deepFreeze } from "../util.js";
import type { AreaModule, CommandKindDecl } from "./types.js";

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

/**
 * The API origin of the GitHub server a connection's credential is for: an `https:` origin
 * (a lowercase host, an optional port, no path), or an `http:` loopback one for a server on
 * this computer. Absent means GitHub's own, `https://api.github.com`.
 */
export const CONNECTION_API_ORIGIN_RE =
  /^(?:https:\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?|http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]))(?::[1-9][0-9]{0,4})?$/;

/** An ISO week, `2026-W48`: a weekly report's name. */
export const ISO_WEEK_RE = /^\d{4}-W(?:0[1-9]|[1-4][0-9]|5[0-3])$/;

/**
 * A connection's states. Adding a repository makes no network call: it starts `pending`. A
 * GitHub App starts `creating` while its owner is on GitHub; an installation starts
 * `pending`, and waits (`waiting`) when an organization's owners must approve it.
 */
export const CONNECTION_STATES = deepFreeze([
  "pending",
  "connected",
  "unreachable",
  "removed",
  "creating",
  "waiting",
  "needs-permissions",
  "suspended",
  "failed",
] as const);
export type ConnectionState = (typeof CONNECTION_STATES)[number];

/**
 * What a connection is: a repository, a GitHub App Home registered, or one installation of
 * such an app on an account. The kinds share one machine; each starts at its own entry.
 */
export const CONNECTION_KINDS = deepFreeze([
  "repository",
  "github-app",
  "github-installation",
] as const);
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

/** The state a new connection of each kind starts in: one of the machine's entries. */
export const CONNECTION_KIND_ENTRY = deepFreeze({
  repository: "pending",
  "github-app": "creating",
  "github-installation": "pending",
} as const satisfies Record<ConnectionKind, ConnectionState>);

/** The states a connection of each kind can be in: the machine's moves, narrowed per kind. */
export const CONNECTION_KIND_STATES = deepFreeze({
  repository: ["pending", "connected", "unreachable", "removed"],
  "github-app": ["creating", "connected", "failed", "removed"],
  "github-installation": [
    "pending",
    "waiting",
    "connected",
    "suspended",
    "needs-permissions",
    "removed",
  ],
} as const satisfies Record<ConnectionKind, readonly ConnectionState[]>);

/** Where a repository lives: a code host, or a folder on Home's computer (read in place). */
export const CONNECTION_PROVIDERS = deepFreeze(["github", "local"] as const);
export type ConnectionProvider = (typeof CONNECTION_PROVIDERS)[number];

/** What a harness may do with a bound repository: read it, or also propose work on it. */
export const CONNECTION_SCOPES = deepFreeze(["read", "propose"] as const);
export type ConnectionScope = (typeof CONNECTION_SCOPES)[number];

/**
 * What one project source is. `usage` is one event name of a usage file a person connected,
 * with its daily counts.
 */
export const PROJECT_SOURCE_KINDS = deepFreeze([
  "file",
  "commit",
  "issue",
  "document",
  "usage",
] as const);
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
  "timed-out",
  "private-field",
] as const);
export type ProjectOmissionReason = (typeof PROJECT_OMISSION_REASONS)[number];

/**
 * What a discovery can leave unread as a whole, in words: a repository, the rest of one past
 * a cap or the deadline, or the folders in it that could not be opened. None of them names
 * anything in the project.
 */
export const PROJECT_UNREAD_PARTS = deepFreeze([
  "the repository",
  "the folder",
  "the history",
  "the rest of the tree",
  "the rest of the files",
  "the rest of the issues",
  "the rest of the commits",
  "some folders",
] as const);
export type ProjectUnreadPart = (typeof PROJECT_UNREAD_PARTS)[number];

/** How a delivered pull request ended, as the outcome tracker recorded it. */
export const PROJECT_OUTCOMES = deepFreeze([
  "open",
  "merged",
  "merged-with-changes",
  "declined",
  "reverted",
] as const);
export type ProjectOutcome = (typeof PROJECT_OUTCOMES)[number];

/** A weekly report's sections, in the order it shows them. */
export const PROJECT_REPORT_SECTIONS = deepFreeze([
  "changed",
  "outcomes",
  "declined",
  "quality",
  "spend",
  "next",
  "summary",
] as const);
export type ProjectReportSectionId = (typeof PROJECT_REPORT_SECTIONS)[number];

/** What a report's claim may link to: each is a kind of ref Home resolves. */
export const PROJECT_REPORT_REF_KINDS = deepFreeze([
  "source",
  "work",
  "evalrun",
  "harness",
] as const);
export type ProjectReportRefKind = (typeof PROJECT_REPORT_REF_KINDS)[number];

/** The kinds of usage file a person can connect, by its name's ending. */
export const PROJECT_USAGE_FORMATS = deepFreeze(["jsonl", "csv"] as const);
export type ProjectUsageFormat = (typeof PROJECT_USAGE_FORMATS)[number];

/**
 * What a line of a usage read's left-out list is about: fields, rows, event names, the file,
 * or the versions of rows that were counted without them.
 */
export const PROJECT_USAGE_PARTS = deepFreeze([
  "field",
  "row",
  "event",
  "file",
  "version",
] as const);
export type ProjectUsagePart = (typeof PROJECT_USAGE_PARTS)[number];

/**
 * Where a connection's credential comes from: the NAME of a variable in the harness's env,
 * or a GitHub App installation (`connection`, a `github-installation`) that Home mints a
 * short-lived token from for one repository (`repoId`, GitHub's numeric id).
 */
export type ConnectionCredentialRef =
  | ConnectionEnvCredentialRef
  | { readonly kind: "installation"; readonly connection: string; readonly repoId: number };

/** A credential named by the variable that holds it: what a person adds by hand. */
export type ConnectionEnvCredentialRef = { readonly kind: "env"; readonly name: string };

/** One connection, as a reader sees it. `path` reaches only a reader who manages the registry. */
export type ConnectionView = {
  readonly id: string;
  readonly kind: ConnectionKind;
  readonly provider: ConnectionProvider;
  readonly state: ConnectionState;
  /** `owner/name` for a hosted repository, the folder's name for a local one. */
  readonly label: string;
  readonly repo?: string;
  /** The web address of the server it is on, when that is not GitHub's own. */
  readonly server?: string;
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
  readonly credentialRef?: ConnectionEnvCredentialRef;
  /**
   * The API origin of the server the credential is for, when it is not GitHub's own
   * (`CONNECTION_API_ORIGIN_RE`). The credential is lent to that server only.
   */
  readonly apiOrigin?: string;
};

/** `connections.bind`: a connection, bound to the harness under a name. */
export type ConnectionBindRequest = {
  readonly name: string;
  readonly connection: string;
  readonly scope: ConnectionScope;
  readonly base?: string;
};

/**
 * What a person does about a failed check that another check alone would not fix, and the
 * commands that do it, in order.
 */
export type ProjectNextStep = {
  readonly text: string;
  readonly commands: readonly string[];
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
  /** When a check of it last went well; `null` when none has. */
  readonly lastOkAt: string | null;
  readonly headSha?: string;
  readonly sync?: "ok" | "failed";
  readonly why?: string;
  /** Absent when checking again is all there is to do, or `why` says what is. */
  readonly nextStep?: ProjectNextStep;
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
  /** The earliest source whose text is the same as this one's, over every source. */
  readonly sameAs: string | null;
  readonly hidden?: readonly "content"[];
};

/** Whether usage is known for a harness, and the one sentence that says so. */
export type ProjectUsageNote = { readonly present: boolean; readonly note: string | null };

/**
 * What the last read of a usage file left out. `name` is a dropped field's plain name, or,
 * for a row, the field it was dropped for. A `version` is left out of a row that is counted
 * all the same. `count` is how many; the end of a file larger than
 * one read takes has none, since nobody counted its rows.
 */
export type ProjectUsageOmission = {
  readonly of: ProjectUsagePart;
  readonly reason: ProjectOmissionReason;
  readonly name?: string;
  readonly count?: number;
};

/** The last read of a usage file. `okAt` is the last one that went well. */
export type ProjectUsageRead = {
  readonly at: string;
  readonly okAt: string | null;
  readonly state: "ok" | "failed";
  readonly why?: string;
  readonly events: number;
  readonly newest: string | null;
  readonly omitted: readonly ProjectUsageOmission[];
};

/** `project.usage.get`: the connected usage file, if any, and its last read. */
export type ProjectUsageAnswer = {
  readonly harness: string;
  readonly present: boolean;
  readonly note: string | null;
  readonly verb: string | null;
  readonly format?: ProjectUsageFormat;
  readonly boundAt?: string;
  /** Where the file is. It reaches only a reader who may change it. */
  readonly path?: string;
  readonly read?: ProjectUsageRead;
  /** As a binding's, for a file that could not be read. */
  readonly nextStep?: ProjectNextStep;
  readonly hidden?: readonly "path"[];
};

/** `project.usage.connect`: the file, by its absolute path. */
export type ProjectUsageConnectRequest = { readonly path: string };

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

/** One part of a binding the last discovery did not read, and why. It names no content. */
export type ProjectUnreadView = {
  readonly binding?: string;
  readonly part: ProjectUnreadPart;
  readonly reason: ProjectOmissionReason;
  /** How many files, issues or commits it stands for, where that is known. */
  readonly count?: number;
};

/** `project.sources.list`: the sources, the harness's bindings, and why the list is empty. */
export type ProjectSourceList = ListEnvelope<ProjectSourceView> & {
  readonly bindings: readonly RepositoryBindingView[];
  /** What the last discovery did not read, beside the sources it left out one by one. */
  readonly unread: readonly ProjectUnreadView[];
  readonly usage: ProjectUsageNote;
  /** When the project was last read; `null` before the first time. */
  readonly readAt: string | null;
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

/**
 * What a claim is about: a source, a work item or an eval run of the report's own harness
 * (`scope: "harness"`), or a harness in Home (`scope: "home"`). `label` names the target.
 */
export type ProjectReportRef = {
  readonly scope: "harness" | "home";
  readonly kind: ProjectReportRefKind;
  readonly id: string;
  readonly label: string;
};

/** Each linked kind's own id grammar. */
const REPORT_REF_IDS: Readonly<Record<ProjectReportRefKind, RegExp>> = deepFreeze({
  source: /^src_[0-9a-hjkmnp-tv-z]{26}$/,
  work: /^wi_[0-9a-hjkmnp-tv-z]{26}$/,
  evalrun: /^run_[0-9a-f]{16}$/,
  harness: /^hrn_[0-9a-f]{16}$/,
});

/**
 * Whether a claim's target is one Home resolves: a known kind, an id that fits it, and the
 * scope that kind lives in. A stored report is checked with this before a link is drawn.
 */
export function isProjectReportTarget(ref: {
  readonly scope?: unknown;
  readonly kind?: unknown;
  readonly id?: unknown;
}): boolean {
  if (typeof ref.kind !== "string" || typeof ref.id !== "string") return false;
  const grammar = Object.hasOwn(REPORT_REF_IDS, ref.kind)
    ? REPORT_REF_IDS[ref.kind as ProjectReportRefKind]
    : undefined;
  return (
    grammar?.test(ref.id) === true && ref.scope === (ref.kind === "harness" ? "home" : "harness")
  );
}

export type ProjectReportLine = {
  readonly text: string;
  /** The attempt whose pull request the line is about: an id, so never in the words. */
  readonly attempt?: string;
  readonly refs: readonly ProjectReportRef[];
};

/** One section. `by` says who wrote it: CrewHaus from its records, or the harness itself. */
export type ProjectReportSection = {
  readonly id: ProjectReportSectionId;
  readonly heading: string;
  readonly by: "records" | "harness";
  readonly lines: readonly ProjectReportLine[];
};

/**
 * One report. Its text and its sections need content access. `sections` is `null` for a
 * report stored as text only: its claims have no links until the harness writes it again.
 */
export type ProjectReportAnswer = {
  readonly harness: string;
  readonly week: string;
  readonly present: boolean;
  readonly note: string | null;
  readonly verb: string | null;
  readonly text?: string;
  readonly sections?: readonly ProjectReportSection[] | null;
  readonly usage: ProjectUsageNote;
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
  repoGrant: { argv: ["repo", "grant", "{con}", "{prn}"] },
  repoUngrant: { argv: ["repo", "ungrant", "{con}", "{prn}"] },
  repoSync: { argv: ["repo", "sync", "{binding}", "--harness", "{hrn}"] },
  discover: { argv: ["project", "discover", "--harness", "{hrn}"] },
  sources: { argv: ["project", "sources", "--harness", "{hrn}"] },
  source: { argv: ["project", "sources", "{src}", "--harness", "{hrn}"] },
  exclude: { argv: ["project", "exclude", "{src}", "--harness", "{hrn}"] },
  outcomes: { argv: ["project", "outcomes", "--harness", "{hrn}"] },
  reports: { argv: ["project", "reports", "--harness", "{hrn}"] },
  report: { argv: ["project", "report", "--week", "{week}", "--harness", "{hrn}"] },
  usage: { argv: ["project", "usage", "--harness", "{hrn}"] },
  usageConnect: { argv: ["project", "usage", "connect", "{dir}", "--harness", "{hrn}"] },
  usageDisconnect: { argv: ["project", "usage", "disconnect", "--harness", "{hrn}"] },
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
    // In Home's ledger: a harness can hold its own ledger's lock, and neither of these two
    // may wait for it, since either can take access away from that harness.
    ...WORKSPACE_COMMAND,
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
    ...WORKSPACE_COMMAND,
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
    ...WORKSPACE_COMMAND,
    id: "connections.grant",
    method: "PUT",
    path: `${CONNECTION}/users/{prn}`,
    // The planner requires the connection's owner or home.registry.manage.
    permission: "home.read",
    request: "emptyRequest",
    response: "projectCommandAnswer",
    cliTwin: TWINS.repoGrant,
    qualifiers: [],
  },
  {
    ...WORKSPACE_COMMAND,
    id: "connections.ungrant",
    method: "DELETE",
    path: `${CONNECTION}/users/{prn}`,
    permission: "home.read",
    request: "emptyRequest",
    response: "projectCommandAnswer",
    cliTwin: TWINS.repoUngrant,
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
  {
    ...READ,
    id: "project.usage.get",
    method: "GET",
    path: `${PROJECT}/usage`,
    permission: "h.read",
    request: "noBody",
    response: "projectUsageAnswer",
    cliTwin: TWINS.usage,
    qualifiers: [],
  },
  {
    receipt: "harness",
    idempotency: "accepted",
    id: "project.usage.connect",
    method: "POST",
    path: `${PROJECT}/usage`,
    // The handler also asks for `home.registry.manage`, as adding a local folder does.
    permission: "h.settings.write",
    request: "projectUsageConnectRequest",
    response: "projectCommandAnswer",
    cliTwin: TWINS.usageConnect,
    qualifiers: ["human-only"],
    modelBound: { path: NOT_TO_A_MODEL },
  },
  {
    receipt: "harness",
    idempotency: "accepted",
    id: "project.usage.disconnect",
    method: "DELETE",
    path: `${PROJECT}/usage`,
    permission: "h.settings.write",
    request: "emptyRequest",
    response: "projectCommandAnswer",
    cliTwin: TWINS.usageDisconnect,
    qualifiers: ["human-only"],
  },
] as const;

const ALL_OPERATOR = <const S extends readonly string[]>(states: S) =>
  Object.fromEntries(states.map((s) => [s, "operator"])) as Record<S[number], "operator">;

/**
 * A connection's lifecycle, one machine for every kind. A sync that reached the host moves a
 * repository to `connected`, one that did not to `unreachable`; each state lists its own
 * move so a repeated sync is a legal row. A GitHub App is `creating` until its owner comes
 * back from GitHub, then `connected` (or `failed`); an installation an organization's owners
 * must approve is `waiting`; an installation GitHub suspends, or whose app asks for
 * permissions its owner has not accepted, is `suspended` or `needs-permissions` until it is
 * `connected` again. Each kind's first line is its own entry (`CONNECTION_KIND_ENTRY`), and
 * a kind moves only between its own states (`CONNECTION_KIND_STATES`).
 */
export const CONNECTION_MACHINE = {
  states: [...CONNECTION_STATES],
  entry: ["pending", "creating"],
  terminal: ["removed"],
  transitions: {
    pending: ["connected", "unreachable", "removed", "waiting"],
    connected: ["connected", "unreachable", "removed", "suspended", "needs-permissions"],
    unreachable: ["connected", "unreachable", "removed"],
    removed: [],
    creating: ["connected", "failed", "removed"],
    waiting: ["waiting", "connected", "removed"],
    "needs-permissions": ["needs-permissions", "connected", "removed"],
    suspended: ["suspended", "connected", "removed"],
    failed: ["removed"],
  },
  recoveryOwner: {
    ...ALL_OPERATOR([
      "pending",
      "connected",
      "unreachable",
      "creating",
      "waiting",
      "needs-permissions",
      "suspended",
      "failed",
    ] as const),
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
    id: "connections.grant",
    permission: "home.read",
    idempotent: true,
    effect: "local",
    cliTwin: TWINS.repoGrant,
  },
  {
    id: "connections.ungrant",
    permission: "home.read",
    idempotent: true,
    effect: "local",
    cliTwin: TWINS.repoUngrant,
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
  {
    id: "project.usage.connect",
    permission: "h.settings.write",
    idempotent: true,
    effect: "local",
    cliTwin: TWINS.usageConnect,
  },
  {
    id: "project.usage.disconnect",
    permission: "h.settings.write",
    idempotent: true,
    effect: "local",
    cliTwin: TWINS.usageDisconnect,
  },
] as const satisfies AreaModule["commandKinds"];

export const PROJECT_EVENT_FAMILIES = [
  {
    family: "connection",
    // Payloads are ids, digests and states only. On Home's stream these need what
    // `connections.list` asks for; a harness's own stream carries its bindings' events.
    audience: "home.read",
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

/** A session's steps, in the order a person takes them. */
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

/**
 * One rehearsal of a build: it runs once, and how it ended stands. Only `completed` counts
 * for an activation; `skipped` is a build whose shape cannot be rehearsed.
 */
export const REHEARSAL_MACHINE = {
  states: ["running", "completed", "failed", "skipped", "cancelled"],
  entry: ["running"],
  terminal: ["completed", "failed", "skipped", "cancelled"],
  transitions: {
    running: ["completed", "failed", "skipped", "cancelled"],
    completed: [],
    failed: [],
    skipped: [],
    cancelled: [],
  },
  recoveryOwner: {
    running: "operator",
    completed: "none",
    failed: "none",
    skipped: "none",
    cancelled: "none",
  },
} as const;

/** Why a rehearsal recorded a call instead of doing it. */
export const REHEARSAL_HELD_BACK = ["outside", "asked", "code", "external", "unplaced"] as const;
export type RehearsalHeldBack = (typeof REHEARSAL_HELD_BACK)[number];

/** Why a rehearsal failed, or was skipped. */
export const REHEARSAL_REASONS = [
  "model",
  "credentials",
  "budget",
  "timeout",
  "blocked",
  "interrupted",
  "error",
  "rehearsal-unsupported",
] as const;
export type RehearsalReason = (typeof REHEARSAL_REASONS)[number];

/** The shapes a rehearsal can run: those whose agent is one conversation loop. */
export const REHEARSABLE_SHAPES = ["cli", "channel", "managed", "research", "batch"] as const;
export type RehearsableShape = (typeof REHEARSABLE_SHAPES)[number];

/** Whether a rehearsal may run code: not at all, in the sandbox, or on this computer. */
export const REHEARSAL_CODE = ["none", "sandbox", "host"] as const;
export type RehearsalCode = (typeof REHEARSAL_CODE)[number];

/** One case of a harness's own examples, by its id: `rehearsal_01`. */
export const EXAMPLE_CASE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** What a harness's owner may accept for one activation, in place of the evidence. */
export const ACTIVATION_ACKNOWLEDGEMENTS = [
  "rehearsal-unsupported",
  "unbounded-spend",
  "cost-unknown",
] as const;
export type ActivationAcknowledgement = (typeof ACTIVATION_ACKNOWLEDGEMENTS)[number];

/** Where a person runs a build: this computer, or this computer as an installed service. */
export const ACTIVATION_HOSTS = ["here", "service"] as const;
export type ActivationHost = (typeof ACTIVATION_HOSTS)[number];

/**
 * A session's lifecycle. It is `ready` once its build was rehearsed, or its owner accepted
 * one that cannot be, and `activated` once a person activated it.
 */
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

/**
 * The decision that asks a harness's owner for the settings a creator chose and only an owner
 * may grant: permissions, tools, what it is for, where it may publish. Its subject is ids and
 * digests; the settings themselves stay in the creation session.
 */
export const AGREEMENT_APPROVAL_KIND = "agreement-approval";

/** A row of a harness's agreement, by name: `publish`, `tools`, `as-written:permissions.rules`. */
export const AGREEMENT_ROW_ID_RE = /^[a-z][a-zA-Z0-9:._-]{0,120}$/;

/** What an agreement approval is about: the session, the spec's revision and the rows. */
export type AgreementApprovalSubject = {
  /** The creation session (`crs_…`) the choices were made in. */
  readonly crs: string;
  /** The revision of the spec the rows were chosen for: approving another one is refused. */
  readonly specRev: string;
  readonly rows: readonly string[];
  /** The digest of the exact text the choices were frozen in. */
  readonly rowsDigest: string;
};

/** One setting an owner is asked to approve: what it would be, and what it is now. */
export type AgreementSettingView = {
  readonly id: string;
  readonly label: string;
  readonly before?: unknown;
  readonly beforeConsequence: string;
  readonly beforeDetails: readonly string[];
  readonly value?: unknown;
  readonly consequence: string;
  readonly details: readonly string[];
};

/** An agreement approval's subject as the API serves it. */
export type AgreementApprovalSubjectView = Pick<AgreementApprovalSubject, "crs" | "rows"> & {
  /** What each row says: only for a caller who may decide the request, while it waits. */
  readonly settings?: readonly AgreementSettingView[];
  /** Why granting it would write nothing: the spec or the choices changed since. */
  readonly outOfDate?: string;
  /** Why the settings cannot be shown now. */
  readonly settingsUnavailable?: string;
  /** Nobody can grant or deny it now; `settingsUnavailable` says what to do first. */
  readonly undecidable?: true;
};

// ---------------------------------------------------------------------------
// Creation sessions: what a client reads and sends
// ---------------------------------------------------------------------------

/** Where a session was started. */
export const CREATION_FROM = deepFreeze(["home", "cli", "init", "wizard", "demo"] as const);
export type CreationFrom = (typeof CREATION_FROM)[number];

/** A question's id, as the outcome's questionnaire names it. */
export const CREATION_QUESTION_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** A choice a question offers, as a command line or a request names it. */
export const CREATION_CHOICE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A kept spec draft's id. */
export const SPEC_DRAFT_ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;

/** One thing a session made, named without its path: its kind and 16 hex. */
export const CREATION_RESOURCE_ID_RE = /^[a-z][a-z-]{0,31}\.[0-9a-f]{16}$/;

/** The largest file a session takes, in bytes. */
export const CREATION_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

/** How the agreement decides what the harness does on its own. */
export const AGREEMENT_PRESETS = deepFreeze(["observe", "prepare", "operate"] as const);
export type AgreementPreset = (typeof AGREEMENT_PRESETS)[number];

/** One question, with the person's answer when they gave one. */
export type CreationQuestionView = {
  readonly id: string;
  readonly text: string;
  readonly kind: "text" | "choice" | "confirm";
  readonly class: "authority" | "budget" | "scope" | "style";
  readonly choices?: readonly { readonly id: string; readonly label: string }[];
  readonly hint?: string;
  /** What "I don't know" uses. */
  readonly default?: string;
  readonly answer?: string;
  /** What was agreed to about the same setting in place of the answer, in words. */
  readonly agreed?: string;
};

export type CreationOutcomeView = {
  readonly id: CreationOutcome;
  readonly title: string;
  readonly describe: string;
  readonly runsContinuously: boolean;
  readonly questions: readonly CreationQuestionView[];
};

export type CreationShapeView = {
  readonly id: string;
  readonly title: string;
  readonly target: string;
  readonly summary: string;
  readonly scaffolds: readonly string[];
  /** The fields its short form asks for. */
  readonly answers: readonly string[];
};

/** Whether a session may ask a model to read what it was given, and which one. */
export type CreationReflectionView = {
  readonly available: boolean;
  /** `provider/model`, when the owner set Home's model connection. */
  readonly model: string | null;
  /** Why it is not available, for a person. */
  readonly reason: string | null;
};

/** `creation.catalog`: what a new harness can start from. */
export type CreationCatalogAnswer = {
  readonly outcomes: readonly CreationOutcomeView[];
  readonly shapes: readonly CreationShapeView[];
  readonly model: string;
  readonly reflection: CreationReflectionView;
  /** The example harnesses in a local checkout, for a caller who manages Home's harnesses. */
  readonly demo: {
    readonly available: boolean;
    readonly source: string | null;
    readonly starters: readonly string[];
    readonly reason: string | null;
    readonly remedy: string | null;
  };
  /**
   * The templates a trusted publisher signed, in the registry this Home is told to use; empty
   * when it is told of none, or none can be checked.
   */
  readonly registry: readonly {
    readonly name: string;
    readonly version: string;
    readonly description: string;
  }[];
  /** Why that registry offers none; `null` when it does, or when this Home is told of none. */
  readonly registryReason?: string | null;
  /** How many folders Home looks for harnesses in; `null` for a caller who may not see them. */
  readonly scanRootCount: number | null;
  /** Why folders are not shown; `null` when they are. */
  readonly note: string | null;
  /** The permission that shows them, when they are not shown. */
  readonly needs?: string;
};

/** One session in a list. */
export type CreationSummary = {
  readonly id: string;
  /** The name the person gave it, else the repository it works on; `null` before either. */
  readonly name: string | null;
  readonly state: CreationSessionState;
  readonly outcome: CreationOutcome | null;
  readonly template: string | null;
  readonly from: CreationFrom;
  readonly createdAt: string;
  /** Whether the caller started it. */
  readonly mine: boolean;
  /** The first step that is not done; `null` when none is left here. */
  readonly next: CreationStep | null;
  /** The harness it made, once it is registered; `null` again once a cleanup removed it. */
  readonly harness: string | null;
};

export type CreationStepView = {
  readonly step: string;
  readonly state: CreationStepState;
  readonly remedy?: CreationRemedy;
};

/** One source in the tray. `target` is what the person gave: a repository, a link, a file name. */
export type CreationSourceView = {
  readonly id: string;
  readonly kind: "repo" | "path" | "url" | "upload";
  /** `null` for a folder, for a caller who may not see folders on Home's computer. */
  readonly target: string | null;
  readonly included: boolean;
  readonly read?: "read" | "omitted";
  readonly reason?: string;
  /** How many checked excerpts were kept from it. */
  readonly excerpts: number;
};

/** One thing the session understood, with where it came from. */
export type CreationClaimView = {
  readonly id: string;
  readonly kind: "user" | "project" | "inferred";
  /** "You told me", "The project says" or "I inferred". */
  readonly label: string;
  readonly text: string;
  readonly quote?: string;
  /** The source it was read from (`csrc_…`). */
  readonly source?: string;
};

export type CreationIntent = {
  readonly purpose?: string;
  readonly serves?: readonly string[];
  readonly outcomes?: readonly string[];
  readonly excludes?: readonly string[];
};

/** One row of the agreement: what the harness may do, and what that means. */
export type AgreementRowView = {
  readonly id: string;
  readonly label: string;
  readonly control: Readonly<Record<string, unknown>>;
  readonly value?: unknown;
  /** What it means, in plain words. */
  readonly consequence: string;
  /** The same as the spec has it: the cron lines, the tool names, the setting itself. */
  readonly details: readonly string[];
  /** The spec settings it writes. */
  readonly paths: readonly string[];
  /** Whether only an owner sets it beyond its safest value. */
  readonly owner: boolean;
};

/** A check that is known and not required now, with who named it. */
export type CreationSuggestedCheckView = {
  readonly argv: readonly string[];
  readonly from: "you" | "project";
  /** The source it was read from, by id. */
  readonly source?: string;
};

export type CreationAgreementView = {
  readonly rev: number;
  readonly rows: readonly AgreementRowView[];
  /**
   * The rows that wait for the owner's approval if the caller generates. Once the owner was
   * asked: the rows of that request while it waits, whoever looks, with the values it froze.
   */
  readonly pending: readonly string[];
  /**
   * The rows the owner was asked for and did not approve, once the request ended. The rows
   * here are then the ones the harness was made with.
   */
  readonly notApproved?: readonly string[];
  readonly footer: string;
  /** The checks required now, each as the command it runs. */
  readonly checks: readonly (readonly string[])[];
  /** Whether those checks may run on this computer, outside a sandbox. */
  readonly checksOnThisComputer: boolean;
  /** The other checks a person may require: their own, and the ones their project has. */
  readonly suggestedChecks: readonly CreationSuggestedCheckView[];
};

/** How the generated harness would run. Credentials are named, never shown. */
export type CreationDeploymentView = {
  readonly host: string;
  readonly start: readonly string[];
  readonly autostart: boolean;
  readonly requiredConnections: readonly string[];
  readonly install: readonly string[];
  readonly tenantsRoot: string;
  readonly credentialNames: readonly string[];
};

/** Why a session makes no harness yet, in words for the person whose settings they are. */
export type CreationProblemView = {
  /** The question whose answer is at fault; `null` when it is another setting. */
  readonly question: string | null;
  readonly message: string;
};

/**
 * What became of the harness a session made, from the harness's own records: the build an
 * activation would take, and how rehearsing it went.
 */
export type CreationBuiltView = {
  /** The newest prepared build, else the active one; `null` before the first. */
  readonly build: {
    readonly deployment: string;
    readonly state: "prepared" | "active";
    /** How starting it once ended, when that was asked for. */
    readonly startCheck?: "passed" | "failed";
    /** The saved spec is another one than this build's: it has to be built again. */
    readonly stale: boolean;
    /** Whether the setup's last build step made it; an earlier one, or another command, did not. */
    readonly byLastStep: boolean;
  } | null;
  /** The newest rehearsal of that build; `null` when there was none. */
  readonly rehearsal: {
    readonly id: string;
    readonly state: "running" | "completed" | "failed" | "skipped" | "cancelled";
    readonly reason?: RehearsalReason;
    /** Whether it is the one the setup's last rehearsal step ran. */
    readonly byLastStep: boolean;
  } | null;
  /** Whether the setup's last rehearsal step came after its last build: it was of what is there. */
  readonly triedSinceBuild: boolean;
  /** Whether a harness of this shape can be rehearsed at all. */
  readonly rehearsable: boolean;
  /** Whether it keeps running once it is started. */
  readonly runsContinuously: boolean;
  /** Whether code can run in a sandbox here. */
  readonly sandbox: boolean;
  /** The job the setup made for a rehearsal; `null` when that case is not there. */
  readonly example: { readonly id: string; readonly text: string } | null;
  /** What became of the start the last activation asked for; `null` when it asked for none. */
  readonly start: CreationStartView | null;
};

/** `creation.get`: one session, as its owner reads it. */
export type CreationSessionView = CreationSummary & {
  readonly rev: number;
  readonly steps: readonly CreationStepView[];
  /** What is changing it now, in words; `null` when nothing is. */
  readonly busy: string | null;
  readonly sources: readonly CreationSourceView[];
  readonly intent: { readonly rev: number; readonly value: CreationIntent };
  readonly answersRev: number;
  readonly questions: readonly CreationQuestionView[];
  /** The questions that must be answered before a spec can be made. */
  readonly missing: readonly string[];
  /** Why what was said so far makes no harness, and the question to go back to when one is at fault. */
  readonly problem: CreationProblemView | null;
  readonly claims: readonly CreationClaimView[];
  readonly agreement: CreationAgreementView | null;
  readonly deployment: CreationDeploymentView | null;
  /** Its harness's build and rehearsal, once it is made and while its folder is there. */
  readonly built: CreationBuiltView | null;
  readonly reflection: CreationReflectionView;
  readonly cost: {
    /** Millionths of a dollar; `null` when a call had no known price. */
    readonly usdMicros: number | null;
    readonly capUsdMicros: number;
    readonly label: string;
  };
  /**
   * The harness's folder, or the one it was started in, for a caller who may see folders on
   * Home's computer.
   */
  readonly folder: string | null;
  /** How many of the things it made a cleanup could still remove now. */
  readonly made: number;
  /** Whether a cleanup took its harness: the spec file or the registry entry. */
  readonly removed: boolean;
  /** What a cleanup had to leave of a harness, each with why it was kept; else empty. */
  readonly kept: readonly CreationResourceView[];
  /** The decision that asks the owner for what the creator chose. */
  readonly approval: string | null;
  /** Why folders are not shown; `null` when they are. */
  readonly note: string | null;
  readonly needs?: string;
};

export type CreationSessionAnswer = { readonly session: CreationSessionView };

export type CreationStartRequest = {
  readonly outcome?: CreationOutcome;
  /** A shape to start from, in place of an outcome. It is kept as `something-else`. */
  readonly template?: string;
  readonly from?: "home" | "cli";
};

/** One source to add: a connected repository, a folder on Home's computer, or a link. */
export type CreationSourceRequest = {
  /** A repository connection's id, and the name the session reads it under. */
  readonly connection?: string;
  readonly name?: string;
  readonly path?: string;
  readonly url?: string;
};

/** What the router checks of an uploaded file: its name, size and digest. The file is the body. */
export type CreationUploadRequest = {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
};

export type CreationIntentRequest = {
  readonly expectedRev: number;
  readonly edits: CreationIntent;
};

/**
 * One answer, in exactly one of these: a choice, a text, "I don't know", or `answer`, the
 * person's own words read by the kind of question they answer.
 */
export type CreationAnswerRequest = {
  readonly answer?: string;
  readonly choice?: string;
  readonly text?: string;
  readonly unknown?: true;
};

export type CreationAgreementRequest = {
  readonly expectedRev: number;
  readonly preset?: AgreementPreset;
  readonly checks?: readonly (readonly string[])[];
  readonly checksOnThisComputer?: boolean;
  readonly rows?: Readonly<Record<string, unknown>>;
};

export type CreationGenerateRequest = { readonly dir?: string };

/** `check` also starts the build once, which runs its code on Home's computer. */
export type CreationBuildRequest = { readonly check?: boolean };

export type CreationRehearseRequest = {
  /** A case of the harness's own examples. Absent, with no `input`: the one the setup made. */
  readonly case?: string;
  /** A job in a person's own words, in place of a case. */
  readonly input?: string;
  /** Whether it may run code: `none` unless said. */
  readonly code?: RehearsalCode;
  readonly jobsPerWeek?: number;
};

export type CreationActivateRequest = {
  /**
   * The build whose checks the person was shown, by id. Another build is there now: `409`
   * `build_changed`, whose details hold that one's checks, and nothing is written.
   */
  readonly deployment: string;
  readonly host: ActivationHost;
  /** Also start it, when it is one that keeps running. */
  readonly start: boolean;
  readonly acknowledge?: readonly ActivationAcknowledgement[];
};

/**
 * Why a start that was asked for with an activation was not made: its command was refused or
 * failed, or the harness runs already, with this build, an earlier one, or one nobody can name.
 */
export const CREATION_START_WHY = deepFreeze([
  "not-made",
  "runs-this",
  "runs-another",
  "runs-unknown",
] as const);
export type CreationStartWhy = (typeof CREATION_START_WHY)[number];

/** How the start an activation asked for ended, as the session keeps it: an id and closed words. */
export type CreationStartEnd = {
  readonly state: "starting" | "not-started";
  /** The start's own command, when it got that far. */
  readonly cmd?: string;
  readonly why?: CreationStartWhy;
};

/** What became of the start an activation asked for. It never undoes the activation. */
export type CreationStartView = {
  /** Asked to start, its packages are installed first, or not started, with why. */
  readonly state: "starting" | "installing" | "not-started";
  /** The command that does it (the start, or the installation), by id: see `commands.get`. */
  readonly cmd?: string;
  readonly why?: CreationStartWhy;
  readonly message?: string;
  /** The command that starts it, or puts right what stopped it. */
  readonly verb?: string;
};

export type CreationActivateAnswer = {
  readonly receipt: CommandReceipt;
  readonly session: string;
  readonly harness?: string;
  readonly deployment?: Deployment;
  readonly start?: CreationStartView;
};

/** What a rehearsal should have answered, kept as one of the harness's own examples. */
export type CreationCorrectionRequest = { readonly rh: string; readonly expected: string };

export type CreationCorrectionAnswer = {
  readonly receipt: CommandReceipt;
  readonly session: string;
  /** The example it added, by id. */
  readonly case?: string;
};

/** One rehearsal of a build, as a list and its own page show it: ids, codes, counts and a cost. */
export type RehearsalView = {
  readonly id: string;
  readonly harness: string;
  readonly state: "running" | "completed" | "failed" | "skipped" | "cancelled";
  readonly deployment: string;
  readonly artifactDigest: string;
  readonly input: { readonly kind: "case" | "text"; readonly ref?: string };
  /** Calls recorded instead of done, and calls that changed the copy only. */
  readonly effects: { readonly captured: number; readonly local: number };
  /** How often it would have asked a person. */
  readonly asks: number;
  readonly code: RehearsalCode;
  /** `usdMicros` is `null` when the cost is not known. */
  readonly cost: { readonly usdMicros: number | null; readonly unpriced: boolean };
  readonly reason?: RehearsalReason;
  readonly run?: string;
  readonly startedAt: string;
  readonly endedAt?: string;
};

/** One call a rehearsal recorded, with what it was given, masked and cut to a length. */
export type RehearsalCallView = {
  readonly tool: string;
  readonly preview: string;
  readonly why?: RehearsalHeldBack;
};

/** What a rehearsal showed: only for a caller who may read the harness's content. */
export type RehearsalShown = {
  /** What it was asked, when that was kept. */
  readonly job?: string;
  readonly answer: string;
  readonly effects: readonly RehearsalCallView[];
  readonly asked: readonly RehearsalCallView[];
  readonly sources: readonly { readonly tool: string; readonly what: string }[];
  /** The change its pull request would have held; `null` when there was none. */
  readonly diff: string | null;
};

/** `rehearsals.get`: one rehearsal, what it means in cost, and what it showed. */
export type RehearsalAnswer = {
  readonly rehearsal: RehearsalView;
  /** What it could not show, or did as if, in sentences. */
  readonly notes: readonly string[];
  readonly estimate: {
    readonly jobsPerWeek: number;
    readonly from: "given" | "schedule" | "default";
    readonly usdMicrosPerWeek: number | null;
  } | null;
  readonly shown: RehearsalShown | null;
  /** Why nothing is shown; `null` when something is. */
  readonly note: string | null;
  /** The permission that shows it, when that is why. */
  readonly needs?: string;
};

/** `rehearsals.list`: a page of them, and what the next one could be asked for. */
export type RehearsalList = ListEnvelope<RehearsalView> & {
  /** Whether code can run in a sandbox here. */
  readonly sandbox: boolean;
};

export type RehearsalCreateRequest = CreationRehearseRequest & {
  /** The build to rehearse. */
  readonly deployment: string;
};

export type CreationCleanupRequest = {
  /** Only `false` removes anything. */
  readonly dryRun?: boolean;
  /** The things to remove, by id. Absent: everything the session made. */
  readonly resources?: readonly string[];
  /** The harness folder's name, typed: needed for anything the dry run shows a name on. */
  readonly confirmName?: string;
};

export type CreationResourceView = {
  readonly id: string;
  readonly kind: CreationResourceKind;
  /** What it is, for a person: a path, a name or an id. `null` when it names a hidden folder. */
  readonly label: string | null;
  /** The name to type before the harness, its folder or a file in it is removed. */
  readonly confirmName?: string;
  /** Why it stays, for something a cleanup did not remove. */
  readonly kept?: string;
};

/** What every session command answers: its receipt, the session and what the command made. */
export type CreationCommandAnswer = {
  readonly receipt: CommandReceipt;
  readonly session?: string;
  /** The source an add or an exclude acted on. */
  readonly source?: string;
  /** The draft's new revision, for an edit. */
  readonly rev?: number;
  /** `creation.generate`: the harness, and the decision its owner has to make. */
  readonly harness?: string;
  readonly decision?: string;
  /** `creation.resume`: the step to try again. */
  readonly retry?: string | null;
  /** `creation.build` and `creation.rehearse`: the job that does it. */
  readonly job?: string;
  /** `creation.cleanup`: what was, or would be, removed and kept. */
  readonly dryRun?: boolean;
  /** A dry run whose cleanup would be refused; `kept` says why, and what ends that. */
  readonly blocked?: boolean;
  readonly removed?: readonly CreationResourceView[];
  readonly kept?: readonly CreationResourceView[];
};

/** `specs.get`: one harness's spec as Home shows it, with hidden values masked. */
export type SpecFileView = {
  readonly harness: string;
  readonly present: boolean;
  readonly specName: string;
  readonly target: string | null;
  readonly yaml: string;
  /** The revision a write sends back. */
  readonly rev: string;
  readonly readOnly: SpecReadOnlyState | null;
  readonly truncated: boolean;
};

export type SpecEditRequest = {
  readonly path: readonly string[];
  readonly value?: unknown;
  readonly rationale?: string;
};

/** `specs.commit`: a batch of edits, or the whole file. Exactly one of them. */
export type SpecCommitRequest = {
  readonly expectedRev: string;
  readonly edits?: readonly SpecEditRequest[];
  readonly replace?: string;
  readonly confirmName?: string;
  readonly rationale?: string;
};

export type SpecCommitAnswer = {
  readonly receipt: CommandReceipt;
  readonly rev?: string;
  readonly version?: string;
  readonly changed?: boolean;
};

export type SpecDraftRow = {
  readonly id: string;
  readonly at: string | null;
  readonly writer: string | null;
  readonly baseRev: string | null;
};

export type SpecDraftAnswer = SpecDraftRow & {
  readonly harness: string;
  readonly currentRev: string;
  readonly yaml: string | null;
  readonly edits?: unknown;
  readonly diff: string;
};

// ---------------------------------------------------------------------------
// Creation sessions: operations, commands and events
// ---------------------------------------------------------------------------

const CREATE_TWINS = {
  catalog: { argv: ["create", "catalog"] },
  list: { argv: ["create", "list"] },
  show: { argv: ["create", "show", "{crs}"] },
  start: { argv: ["create", "start", "--outcome", "{outcome}"] },
  exclude: { argv: ["create", "exclude", "{crs}", "{csrc}"] },
  discover: { argv: ["create", "discover", "{crs}"] },
  reflect: { argv: ["create", "reflect", "{crs}"] },
  answer: { argv: ["create", "answer", "{crs}", "{question}", "{answer}"] },
  agree: { argv: ["create", "agree", "{crs}", "--preset", "{preset}"] },
  generate: { argv: ["create", "generate", "{crs}"] },
  resume: { argv: ["create", "resume", "{crs}"] },
  cancel: { argv: ["create", "cancel", "{crs}"] },
  cleanup: {
    argv: ["create", "cleanup", "{crs}", "--yes", "--confirm-name", "{folderName}"],
  },
  build: { argv: ["create", "build", "{crs}"] },
  rehearse: { argv: ["create", "rehearse", "{crs}"] },
  gates: { argv: ["create", "gates", "{crs}"] },
  activate: { argv: ["create", "activate", "{crs}", "--deployment", "{dep}"] },
  rehearsals: { argv: ["rehearse", "list", "--harness", "{hrn}"] },
  rehearsal: { argv: ["rehearse", "show", "{rh}", "--harness", "{hrn}"] },
  rehearseBuild: { argv: ["rehearse", "run", "--deployment", "{dep}", "--harness", "{hrn}"] },
  specRev: { argv: ["spec", "rev", "--harness", "{hrn}"] },
  specDrafts: { argv: ["spec", "drafts", "--harness", "{hrn}"] },
  specDraft: { argv: ["spec", "drafts", "{draft}", "--harness", "{hrn}"] },
} as const;

const SESSIONS = "/api/v1/creation";
const SESSION = `${SESSIONS}/{crs}` as const;

/**
 * What a person writes in a session. It is checked in the process that calls the model, so
 * generating writes it as it was given.
 */
const CHECKED_AT_USE = {
  none: true,
  reason:
    "Checked as `api` before the one step of a session that asks a model, which ships turned off. A generated spec or eval file holds it as that person's own words.",
} as const;
const NAMES_AN_UPLOAD = {
  none: true,
  reason:
    "Names the file in the session, for people. The step that asks a model is given the source's id, never this name.",
} as const;
const NAMES_A_RECORD = {
  none: true,
  reason: "Checked and used to read or write a file or a link; no model reads it.",
} as const;
const WRITES_THE_SPEC = {
  none: true,
  reason:
    "Written to the harness's spec by the guarded commit, as an edit made in Home's editor is.",
} as const;
const CHOSEN_FOR_THE_SPEC = {
  none: true,
  reason:
    "Written to the spec as the person's own choices. A row can hold text they wrote, such as what a scheduled run should do, and the spec holds it as their words.",
} as const;

/** A job in a person's own words: the rehearsal's process checks it where it enters the run. */
const REHEARSED = { origin: "api", at: "run-entry" } as const;
/**
 * What a job should have answered, kept as an example: an evaluation gives it to the model that
 * judges, and an optimizer may put it in the instructions. It is checked before it is written.
 */
const KEPT_AS_AN_EXAMPLE = { origin: "api", at: "write" } as const;

const SESSION_COMMAND = {
  ...WORKSPACE_COMMAND,
  permission: "home.registry.manage",
  response: "creationCommandAnswer",
  qualifiers: [],
} as const;

/** A session command that acts on the harness it made: its receipt is in that harness's history. */
const MADE_COMMAND = { ...SESSION_COMMAND, receipt: "harness" } as const;

const ADD_SOURCE_VERB =
  "`crewhaus create add <session> <folder, link or connection>` adds a source from the terminal.";

export const CREATION_SESSION_OPERATIONS = [
  {
    ...READ,
    id: "creation.catalog",
    method: "GET",
    path: `${SESSIONS}/catalog`,
    permission: "home.read",
    request: "noBody",
    response: "creationCatalogAnswer",
    cliTwin: CREATE_TWINS.catalog,
    qualifiers: [],
  },
  {
    ...READ,
    id: "creation.list",
    method: "GET",
    path: SESSIONS,
    permission: "home.read",
    request: "listQuery",
    response: "creationList",
    cliTwin: CREATE_TWINS.list,
    qualifiers: ["filtered"],
  },
  {
    ...SESSION_COMMAND,
    id: "creation.start",
    method: "POST",
    path: SESSIONS,
    request: "creationStartRequest",
    cliTwin: CREATE_TWINS.start,
  },
  {
    ...READ,
    id: "creation.get",
    method: "GET",
    path: SESSION,
    permission: "home.read",
    request: "noBody",
    response: "creationSessionAnswer",
    cliTwin: CREATE_TWINS.show,
    qualifiers: ["filtered"],
  },
  {
    ...SESSION_COMMAND,
    id: "creation.sources.add",
    method: "POST",
    path: `${SESSION}/sources`,
    request: "creationSourceRequest",
    cliTwin: null,
    noTwinReason: ADD_SOURCE_VERB,
    modelBound: { path: NAMES_A_RECORD, url: NAMES_A_RECORD },
  },
  {
    ...SESSION_COMMAND,
    id: "creation.sources.exclude",
    method: "POST",
    path: `${SESSION}/sources/{csrc}/exclude`,
    request: "emptyRequest",
    cliTwin: CREATE_TWINS.exclude,
  },
  {
    ...SESSION_COMMAND,
    id: "creation.uploads.add",
    method: "POST",
    path: `${SESSION}/uploads`,
    request: "creationUploadRequest",
    rawBody: { maxBytes: CREATION_UPLOAD_MAX_BYTES },
    cliTwin: null,
    noTwinReason:
      "`crewhaus create add <session> <file>` adds a file from the terminal. Through the API: `crewhaus api creation.uploads.add --body-file <file>`.",
    modelBound: { name: NAMES_AN_UPLOAD },
  },
  {
    ...SESSION_COMMAND,
    id: "creation.discover",
    method: "POST",
    path: `${SESSION}/discover`,
    idempotency: "required",
    request: "emptyRequest",
    cliTwin: CREATE_TWINS.discover,
  },
  {
    ...SESSION_COMMAND,
    id: "creation.reflect",
    method: "POST",
    path: `${SESSION}/reflect`,
    idempotency: "required",
    request: "emptyRequest",
    cliTwin: CREATE_TWINS.reflect,
  },
  {
    ...SESSION_COMMAND,
    id: "creation.intent.edit",
    method: "PUT",
    path: `${SESSION}/intent`,
    request: "creationIntentRequest",
    cliTwin: null,
    noTwinReason: "`crewhaus api creation.intent.edit` sends this from the terminal.",
    modelBound: { edits: CHECKED_AT_USE },
  },
  {
    ...SESSION_COMMAND,
    id: "creation.answer",
    method: "POST",
    path: `${SESSION}/questions/{q}/answer`,
    request: "creationAnswerRequest",
    cliTwin: CREATE_TWINS.answer,
    modelBound: { answer: CHECKED_AT_USE, text: CHECKED_AT_USE },
  },
  {
    ...SESSION_COMMAND,
    id: "creation.agreement.edit",
    method: "PUT",
    path: `${SESSION}/agreement`,
    request: "creationAgreementRequest",
    cliTwin: CREATE_TWINS.agree,
    modelBound: { checks: CHOSEN_FOR_THE_SPEC, rows: CHOSEN_FOR_THE_SPEC },
  },
  {
    ...SESSION_COMMAND,
    id: "creation.generate",
    method: "POST",
    path: `${SESSION}/generate`,
    request: "creationGenerateRequest",
    cliTwin: CREATE_TWINS.generate,
    modelBound: { dir: NAMES_A_RECORD },
  },
  {
    ...SESSION_COMMAND,
    id: "creation.resume",
    method: "POST",
    path: `${SESSION}/resume`,
    request: "emptyRequest",
    cliTwin: CREATE_TWINS.resume,
  },
  {
    ...SESSION_COMMAND,
    id: "creation.cancel",
    method: "POST",
    path: `${SESSION}/cancel`,
    request: "emptyRequest",
    cliTwin: CREATE_TWINS.cancel,
  },
  {
    ...SESSION_COMMAND,
    id: "creation.cleanup",
    method: "POST",
    path: `${SESSION}/cleanup`,
    request: "creationCleanupRequest",
    cliTwin: CREATE_TWINS.cleanup,
    modelBound: {
      confirmName: {
        none: true,
        reason: "Compared with the folder's name; no model reads it.",
      },
    },
  },
  {
    ...MADE_COMMAND,
    id: "creation.build",
    method: "POST",
    path: `${SESSION}/build`,
    request: "creationBuildRequest",
    cliTwin: CREATE_TWINS.build,
  },
  {
    ...MADE_COMMAND,
    id: "creation.rehearse",
    method: "POST",
    path: `${SESSION}/rehearse`,
    idempotency: "required",
    request: "creationRehearseRequest",
    cliTwin: CREATE_TWINS.rehearse,
    modelBound: { input: REHEARSED },
  },
  {
    ...READ,
    id: "creation.gates",
    method: "GET",
    path: `${SESSION}/gates`,
    permission: "home.read",
    request: "noBody",
    response: "deploymentGatesAnswer",
    cliTwin: CREATE_TWINS.gates,
    qualifiers: ["filtered"],
  },
  {
    ...MADE_COMMAND,
    id: "creation.activate",
    method: "POST",
    path: `${SESSION}/activate`,
    request: "creationActivateRequest",
    response: "creationActivateAnswer",
    cliTwin: CREATE_TWINS.activate,
    qualifiers: ["human-only"],
  },
  {
    ...MADE_COMMAND,
    id: "creation.corrections.add",
    method: "POST",
    path: `${SESSION}/corrections`,
    request: "creationCorrectionRequest",
    response: "creationCorrectionAnswer",
    cliTwin: null,
    noTwinReason: "`crewhaus api creation.corrections.add` sends this from the terminal.",
    modelBound: { expected: KEPT_AS_AN_EXAMPLE },
  },
  {
    ...READ,
    id: "rehearsals.list",
    method: "GET",
    path: "/api/v1/harnesses/{h}/rehearsals",
    permission: "h.read",
    request: "listQuery",
    response: "rehearsalList",
    cliTwin: CREATE_TWINS.rehearsals,
    qualifiers: [],
  },
  {
    ...READ,
    id: "rehearsals.get",
    method: "GET",
    path: "/api/v1/harnesses/{h}/rehearsals/{rh}",
    permission: "h.read",
    request: "noBody",
    response: "rehearsalAnswer",
    cliTwin: CREATE_TWINS.rehearsal,
    qualifiers: [],
  },
  {
    receipt: "harness",
    idempotency: "required",
    id: "rehearsals.create",
    method: "POST",
    path: "/api/v1/harnesses/{h}/rehearsals",
    permission: "h.eval.run",
    request: "rehearsalCreateRequest",
    response: "commandAccepted",
    cliTwin: CREATE_TWINS.rehearseBuild,
    qualifiers: [],
    modelBound: { input: REHEARSED },
  },
  {
    ...READ,
    id: "specs.get",
    method: "GET",
    path: "/api/v1/harnesses/{h}/spec",
    permission: "h.read",
    request: "noBody",
    response: "specFileView",
    cliTwin: CREATE_TWINS.specRev,
    qualifiers: [],
  },
  {
    receipt: "harness",
    idempotency: "accepted",
    id: "specs.commit",
    method: "POST",
    path: "/api/v1/harnesses/{h}/spec/commits",
    permission: "h.spec.edit",
    request: "specCommitRequest",
    response: "specCommitAnswer",
    cliTwin: null,
    noTwinReason:
      "`crewhaus spec replace <file> --expect <revision> --harness <id>` writes a whole spec; `crewhaus spec set` and `spec unset` change one setting.",
    qualifiers: [],
    modelBound: {
      edits: WRITES_THE_SPEC,
      replace: WRITES_THE_SPEC,
      confirmName: { none: true, reason: "Compared with the harness's name; no model reads it." },
      rationale: { none: true, reason: "Kept for people with the change; no model reads it." },
    },
  },
  {
    ...READ,
    id: "specs.drafts.list",
    method: "GET",
    path: "/api/v1/harnesses/{h}/spec/drafts",
    permission: "h.read.content",
    request: "listQuery",
    response: "specDraftList",
    cliTwin: CREATE_TWINS.specDrafts,
    qualifiers: [],
  },
  {
    ...READ,
    id: "specs.drafts.get",
    method: "GET",
    path: "/api/v1/harnesses/{h}/spec/drafts/{draft}",
    permission: "h.read.content",
    request: "noBody",
    response: "specDraftAnswer",
    cliTwin: CREATE_TWINS.specDraft,
    qualifiers: [],
  },
] as const satisfies AreaModule["operations"];

/** A session command's kind: it changes only Home's own records, and says so twice the same way. */
const sessionKind = <const I extends string>(
  id: I,
  cliTwin: CommandKindDecl["cliTwin"],
  rest: { readonly idempotent?: boolean; readonly effect?: "local" | "external" } = {},
) =>
  ({
    id,
    permission: "home.registry.manage",
    idempotent: rest.idempotent ?? true,
    effect: rest.effect ?? "local",
    cliTwin,
  }) as const;

export const CREATION_COMMAND_KINDS = [
  // Starting twice makes two sessions, so an unknown outcome is looked up, never repeated.
  sessionKind("creation.start", CREATE_TWINS.start, { idempotent: false }),
  sessionKind("creation.sources.add", null),
  sessionKind("creation.sources.exclude", CREATE_TWINS.exclude),
  sessionKind("creation.uploads.add", null),
  // Both reach outside: a code host and web pages, or the model provider.
  sessionKind("creation.discover", CREATE_TWINS.discover, {
    idempotent: false,
    effect: "external",
  }),
  sessionKind("creation.reflect", CREATE_TWINS.reflect, {
    idempotent: false,
    effect: "external",
  }),
  sessionKind("creation.intent.edit", null),
  sessionKind("creation.answer", CREATE_TWINS.answer),
  sessionKind("creation.agreement.edit", CREATE_TWINS.agree),
  sessionKind("creation.generate", CREATE_TWINS.generate, { idempotent: false }),
  sessionKind("creation.resume", CREATE_TWINS.resume),
  sessionKind("creation.cancel", CREATE_TWINS.cancel),
  sessionKind("creation.cleanup", CREATE_TWINS.cleanup, { idempotent: false }),
  // Each acts once on the harness the session made, and is looked up there after a stop.
  sessionKind("creation.build", CREATE_TWINS.build, { idempotent: false }),
  // It asks the harness's own model, and reads for real.
  sessionKind("creation.rehearse", CREATE_TWINS.rehearse, {
    idempotent: false,
    effect: "external",
  }),
  sessionKind("creation.activate", CREATE_TWINS.activate, { idempotent: false }),
  sessionKind("creation.corrections.add", null, { idempotent: false }),
  {
    // The packages of the build a person activated, installed before it first starts.
    id: "deployments.install",
    permission: "h.deploy",
    idempotent: false,
    effect: "external",
    cliTwin: null,
    noRowReason: "An activation queues it before the start it was asked for; no caller submits it.",
  },
  {
    id: "rehearsals.create",
    permission: "h.eval.run",
    idempotent: false,
    effect: "external",
    cliTwin: CREATE_TWINS.rehearseBuild,
  },
  {
    id: "creation.model.set",
    permission: "home.settings.manage",
    // Set again after the owner changed it, it would undo what they set since.
    idempotent: false,
    effect: "local",
    cliTwin: null,
    noRowReason: "Home never writes the owner's settings; crewhaus create model submits this.",
  },
  {
    id: "specs.commit",
    permission: "h.spec.edit",
    // The revision it was made from refuses a second write.
    idempotent: true,
    effect: "local",
    cliTwin: null,
  },
] as const satisfies AreaModule["commandKinds"];

/** Ids, states and codes only: never a path, a link, a name or an answer. */
export const CREATION_EVENT_FAMILIES = [
  {
    family: "creation",
    types: [
      { type: "creation.started", sensitivity: "internal" },
      { type: "creation.step.changed", sensitivity: "internal" },
      { type: "creation.needs-you", sensitivity: "internal" },
      { type: "creation.generated", sensitivity: "internal" },
      { type: "creation.built", sensitivity: "internal" },
      { type: "creation.rehearsed", sensitivity: "internal" },
      { type: "creation.activated", sensitivity: "internal" },
      { type: "creation.cancelled", sensitivity: "internal" },
      { type: "creation.cleaned", sensitivity: "internal" },
    ],
  },
  {
    // One rehearsal's moves, on its harness's own stream.
    family: "rehearsal",
    types: [
      { type: "rehearsal.started", sensitivity: "internal" },
      { type: "rehearsal.completed", sensitivity: "internal" },
      { type: "rehearsal.failed", sensitivity: "internal" },
      { type: "rehearsal.skipped", sensitivity: "internal" },
    ],
  },
  {
    family: "spec",
    types: [
      { type: "spec.committed", sensitivity: "internal" },
      { type: "spec.conflicted", sensitivity: "internal" },
    ],
  },
  {
    family: "agreement",
    types: [{ type: "agreement.revised", sensitivity: "internal" }],
  },
] as const satisfies AreaModule["eventFamilies"];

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
    ...CREATION_SESSION_OPERATIONS,
  ],
  grammars: [
    // A project source.
    { prefix: "src", grammar: "ulid" },
    // One source in a creation session's tray. Its path or link is never in an id.
    { prefix: "csrc", grammar: "ulid" },
    // One rehearsal of a build.
    { prefix: "rh", grammar: "ulid" },
  ],
  refKinds: [
    { kind: "rehearsal", scope: "harness", ids: [{ prefix: "rh", grammar: "ulid" }] },
    { kind: "source", scope: "harness", ids: [{ prefix: "src", grammar: "ulid" }] },
    // One block of Home's own settings that its owner sets, by the block's name.
    { kind: "settings", scope: "home", ids: [{ pattern: "model" }, { pattern: "ingress" }] },
  ],
  eventFamilies: [...PROJECT_EVENT_FAMILIES, ...CREATION_EVENT_FAMILIES],
  machines: {
    connection: CONNECTION_MACHINE,
    creationStep: CREATION_STEP_MACHINE,
    creationSession: CREATION_SESSION_MACHINE,
    rehearsal: REHEARSAL_MACHINE,
  },
  commandKinds: [...PROJECT_COMMAND_KINDS, ...CREATION_COMMAND_KINDS],
  permissions: [],
  rawExclusions: [...PROJECT_RAW_EXCLUSIONS],
} as const satisfies AreaModule;
