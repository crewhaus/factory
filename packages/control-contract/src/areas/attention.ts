/**
 * The attention area: one list of everything that needs a person across the harnesses a
 * caller may read, each item derived read-only from a record another part of the system
 * already keeps (#517, #513, module brief 331), and what a person does about one: decide
 * it, assign it, put it off, or discuss it. Static data, like every area module: the
 * closed vocabularies an item uses, the `attention` lifecycle, the operations and their
 * twins, the events its writers append, and the pure part of an item's id.
 *
 * An item's id is derived from what it is about, never minted: `attIdFromDigest` over the
 * sha256 of {@link attentionKey}, so the same evidence names the same item in every
 * process. Hashing is `@crewhaus/attention`'s, which keeps this entry free of
 * `node:crypto`. An item is home-scoped (`home/attention/att_…`), as the core declares
 * the kind, and lists the harness it is about.
 *
 * Nothing here is keyed by a kind or a failure class: Home's masker hides a value under a
 * key named like a credential (`credential`, `auth`), so every breakdown is an array of
 * rows, and template params are named around the masker's words.
 */
import { encodeBase32 } from "../base32.js";
import type { CommandReceipt } from "../commands.js";
import type { DecisionClass, DeferReason } from "../decisions.js";
import type { EmptyReason } from "../lists.js";
import { HARNESS_COMMAND, NOT_MODEL_BOUND, READ, WORKSPACE_COMMAND } from "../operations/shared.js";
import { deepFreeze } from "../util.js";
import type { AreaModule } from "./types.js";

// ---------------------------------------------------------------------------
// Vocabularies
// ---------------------------------------------------------------------------

/** Decide: a choice is waiting. Fix: something is broken. Consider: it would run better. */
export const ATTENTION_BANDS = deepFreeze(["decide", "fix", "consider"] as const);

export type AttentionBand = (typeof ATTENTION_BANDS)[number];

/**
 * Every kind an item may be, with its band. Closed per build: a later area's kind is a
 * new row here in its own change. `decision` is a pending `dec_` decision of a kind no
 * row claims yet (a merge, a rollout), shown with its decision kind as a param.
 * `checkpoint` is a graph run paused for a decision, and `deploy-approval` a version
 * waiting on a protected environment's quorum.
 */
export const ATTENTION_KIND_ROWS = deepFreeze([
  { kind: "permission", band: "decide" },
  { kind: "question", band: "decide" },
  { kind: "review", band: "decide" },
  { kind: "standing-rule-proposal", band: "decide" },
  { kind: "quality-adoption", band: "decide" },
  { kind: "decision", band: "decide" },
  { kind: "checkpoint", band: "decide" },
  { kind: "deploy-approval", band: "decide" },
  { kind: "credential", band: "fix" },
  { kind: "provider-limit", band: "fix" },
  { kind: "budget", band: "fix" },
  { kind: "spec", band: "fix" },
  { kind: "run-failures", band: "fix" },
  { kind: "security", band: "fix" },
  { kind: "quality-regression", band: "consider" },
  { kind: "setup", band: "consider" },
  // The agreement (#517): a settings-layer allow outranks one of its asks, and an
  // often-approved call the agreement could name as a class limit.
  { kind: "policy-conflict", band: "decide" },
  { kind: "authority-proposal", band: "consider" },
  // Delegated merges (#517): a pull request this harness opened, ready for a person or a
  // rule to merge, and what a merge rule's watch did.
  { kind: "merge-ready", band: "decide" },
  { kind: "delegation-alert", band: "fix" },
  // What a harness knows (#520): two facts, two articles or two project sources that name
  // one subject and say different things. Choosing between them changes a record.
  { kind: "source-conflict", band: "decide" },
] as const);

export const ATTENTION_KINDS = deepFreeze(ATTENTION_KIND_ROWS.map((row) => row.kind));

export type AttentionKind = (typeof ATTENTION_KIND_ROWS)[number]["kind"];

/** The band a kind sits in, or `undefined` for a word that is not a kind. Pure. */
export function attentionBandOf(kind: unknown): AttentionBand | undefined {
  return ATTENTION_KIND_ROWS.find((row) => row.kind === kind)?.band;
}

/** An item's lifecycle, on the `attention` machine. */
export const ATTENTION_STATES = deepFreeze([
  "open",
  "assigned",
  "deferred",
  "resolved",
  "expired",
  "superseded",
] as const);

export type AttentionState = (typeof ATTENTION_STATES)[number];

/** Where an item was read from. */
export const ATTENTION_SOURCE_KINDS = deepFreeze([
  "approval",
  "decision",
  "review",
  "advisor",
  "runs",
  "checkpoint",
  "producer",
] as const);

export type AttentionSourceKind = (typeof ATTENTION_SOURCE_KINDS)[number];

/**
 * What groups failed runs. The first three may group runs of several harnesses; the rest
 * group within one.
 */
export const CAUSE_KINDS = deepFreeze([
  "credential",
  "provider-limit",
  "deployment",
  "budget",
  "spec",
  "message",
  "failure-class",
] as const);

export type CauseKind = (typeof CAUSE_KINDS)[number];

/** The cause kinds that may group runs of more than one harness. */
export const CROSS_HARNESS_CAUSES = deepFreeze([
  "credential",
  "provider-limit",
  "deployment",
] as const);

/** How an item stopped needing a person. */
export const ATTENTION_RESOLUTIONS = deepFreeze([
  "decided",
  "cleared",
  "dismissed",
  "acted",
  "answered",
  "fallback",
] as const);

export type AttentionResolution = (typeof ATTENTION_RESOLUTIONS)[number];

/** What a piece of evidence is. */
export const ATTENTION_EVIDENCE_KINDS = deepFreeze([
  "run",
  "decision",
  "review",
  "advisor",
  "incident",
  "file",
  // Something a harness knows (`<harness>/knowledge/<item>`), and a project source it read
  // (`<harness>/source/src_…`).
  "knowledge",
  "source",
] as const);

/**
 * Every title, why-now, reason and if-unanswered text an item may carry: closed ids that
 * each surface turns into its own words. A param is an id, a slug, a tool or model name,
 * a class or a count, never a person's text, a tool input or a model's words.
 */
export const TITLE_TEMPLATES = deepFreeze([
  // Titles
  "permission.ask",
  "question.ask",
  "review.open",
  "standing-rule-proposal.pending",
  "delegation-proposal.pending",
  "quality-adoption.pending",
  "decision.pending",
  "checkpoint.waiting",
  "deploy-approval.pending",
  "deploy-approval.ready",
  "credential.failing",
  "provider-limit.hit",
  "budget.exhausted",
  "spec.failing",
  "deployment.failing",
  "run-failures.message",
  "run-failures.class",
  "advisor.spec-unreadable",
  "advisor.preflight-blocked",
  "advisor.crash-looping",
  "advisor.parked",
  "advisor.terminal",
  "advisor.quality-regressed",
  "advisor.incident-open",
  "advisor.dream-overdue",
  "advisor.budget-exceeded",
  "advisor.budget-near",
  "advisor.budget-absent",
  "advisor.spec-issue",
  "advisor.evals-none",
  "advisor.evals-no-baseline",
  "advisor.advice-waiting",
  "advisor.policy-flip-ready",
  "advisor.candidate-underperforming",
  "advisor.audition-ready",
  "advisor.escalation-rate-high",
  "advisor.judge-spend-dominates",
  "advisor.model-retiring",
  "advisor.pin-not-served",
  "advisor.other",
  "policy-conflict.setting-allows",
  "authority-proposal.narrow-limit",
  // Why now
  "why.waiting",
  "why.asked-again",
  "why.runs-failed",
  "why.review-open",
  "why.decision-open",
  "why.graph-paused",
  "why.deploy-blocked",
  "why.deploy-approved",
  "why.advisor-critical",
  "why.advisor-warn",
  "why.advisor-suggestion",
  "why.setting-outranks-agreement",
  "why.approved-often",
  // Recommendations
  "recommend.refused-before",
  // What a budget can do
  "budget.raise-spec",
  "budget.raise-period",
  // What a deferral did
  "note.deadline-unchanged",
  // If no one answers
  "if-unanswered.continue-independent",
  "if-unanswered.defer",
  "if-unanswered.pause-lane",
  "if-unanswered.deny",
  "if-unanswered.waits",
  "if-unanswered.expires",
  // Delegated merges: a pull request ready to merge, why a rule did not merge it, and
  // what a merge rule's watch did.
  "merge-ready.pending",
  "why.merge-not-applied",
  "delegation-alert.rollback-pending",
  "delegation-alert.rolled-back",
  "delegation-alert.rollback-failed",
  "delegation-alert.suspended",
  "delegation-alert.ending",
  // Two things a harness knows that disagree, or two project sources that do. What they are
  // about and what they say are content, so a param holds neither.
  "source-conflict.knowledge",
  "source-conflict.dated-sources",
  "why.sources-disagree",
  "why.newer-source-disagrees",
] as const);

export type TitleTemplate = (typeof TITLE_TEMPLATES)[number];

// ---------------------------------------------------------------------------
// What a person may do about an item
// ---------------------------------------------------------------------------

/**
 * Every choice an item may offer, closed by its kind. `decide` and `act` are carried out
 * by `attention.resolve`: `decide` settles a record, and `act` does something about a
 * problem. `open` is a place to go, never carried out from the inbox.
 */
export const ATTENTION_CHOICE_ROWS = deepFreeze([
  { kind: "permission", choice: "grant", does: "decide" },
  { kind: "permission", choice: "deny", does: "decide" },
  { kind: "permission", choice: "grant-always", does: "decide" },
  { kind: "permission", choice: "grant-propose", does: "decide" },
  { kind: "review", choice: "pass", does: "decide" },
  { kind: "review", choice: "fail", does: "decide" },
  { kind: "review", choice: "up", does: "decide" },
  { kind: "review", choice: "down", does: "decide" },
  { kind: "standing-rule-proposal", choice: "grant", does: "decide" },
  { kind: "standing-rule-proposal", choice: "deny", does: "decide" },
  { kind: "standing-rule-proposal", choice: "review", does: "open" },
  { kind: "quality-adoption", choice: "grant", does: "decide" },
  { kind: "quality-adoption", choice: "deny", does: "decide" },
  { kind: "quality-adoption", choice: "adopt", does: "open" },
  { kind: "decision", choice: "grant", does: "decide" },
  { kind: "decision", choice: "deny", does: "decide" },
  { kind: "decision", choice: "review", does: "open" },
  { kind: "checkpoint", choice: "approve", does: "decide" },
  { kind: "checkpoint", choice: "reject", does: "decide" },
  { kind: "deploy-approval", choice: "approve", does: "decide" },
  { kind: "deploy-approval", choice: "deny", does: "decide" },
  { kind: "deploy-approval", choice: "promote", does: "act" },
  { kind: "credential", choice: "acknowledge", does: "act" },
  { kind: "credential", choice: "inspect", does: "open" },
  { kind: "provider-limit", choice: "acknowledge", does: "act" },
  { kind: "provider-limit", choice: "inspect", does: "open" },
  { kind: "budget", choice: "raise-spec", does: "open" },
  { kind: "budget", choice: "raise-period", does: "open" },
  { kind: "budget", choice: "wait-for-renewal", does: "act" },
  { kind: "budget", choice: "acknowledge", does: "act" },
  { kind: "budget", choice: "act", does: "act" },
  { kind: "budget", choice: "open", does: "open" },
  { kind: "spec", choice: "acknowledge", does: "act" },
  { kind: "spec", choice: "inspect", does: "open" },
  { kind: "spec", choice: "act", does: "act" },
  { kind: "spec", choice: "open", does: "open" },
  { kind: "run-failures", choice: "acknowledge", does: "act" },
  { kind: "run-failures", choice: "inspect", does: "open" },
  { kind: "security", choice: "act", does: "act" },
  { kind: "security", choice: "open", does: "open" },
  { kind: "quality-regression", choice: "act", does: "act" },
  { kind: "quality-regression", choice: "open", does: "open" },
  { kind: "setup", choice: "act", does: "act" },
  { kind: "setup", choice: "open", does: "open" },
  { kind: "policy-conflict", choice: "keep-agreement", does: "open" },
  { kind: "policy-conflict", choice: "keep-setting", does: "act" },
  { kind: "authority-proposal", choice: "apply", does: "open" },
  { kind: "authority-proposal", choice: "decline", does: "act" },
  { kind: "merge-ready", choice: "merge", does: "decide" },
  { kind: "merge-ready", choice: "not-yet", does: "decide" },
  { kind: "delegation-alert", choice: "acknowledge", does: "act" },
  { kind: "delegation-alert", choice: "inspect", does: "open" },
  { kind: "delegation-alert", choice: "resume", does: "open" },
  { kind: "delegation-alert", choice: "turn-off", does: "open" },
  { kind: "source-conflict", choice: "prefer-a", does: "act" },
  { kind: "source-conflict", choice: "prefer-b", does: "act" },
  { kind: "source-conflict", choice: "keep-both", does: "act" },
  { kind: "source-conflict", choice: "later", does: "act" },
] as const);

/** Every choice id, once, in the order the rows list them. */
export const ATTENTION_CHOICE_IDS: readonly string[] = deepFreeze([
  ...new Set(ATTENTION_CHOICE_ROWS.map((row) => row.choice)),
]);

/** The choices `attention.resolve` carries out. */
export const ATTENTION_ACT_CHOICES: readonly string[] = deepFreeze([
  ...new Set(
    ATTENTION_CHOICE_ROWS.filter((row) => row.does !== "open").map((row) => row.choice as string),
  ),
]);

/** What a kind's choice does, or `undefined` for a choice the kind does not offer. Pure. */
export function attentionChoiceDoes(
  kind: unknown,
  choice: unknown,
): "decide" | "act" | "open" | undefined {
  return ATTENTION_CHOICE_ROWS.find((row) => row.kind === kind && row.choice === choice)?.does;
}

/** Why a person sets a problem or a suggestion aside. */
export const DISMISS_REASONS = deepFreeze([
  "not-a-problem",
  "known",
  "handled-elsewhere",
  "not-now",
  "other",
] as const);

export type DismissReason = (typeof DISMISS_REASONS)[number];

/**
 * The jobs an Advisor finding's `act` choice may start: each is worded on its own, because
 * what it does (and whether it spends model credits) is what a person confirms.
 */
export const ATTENTION_JOBS = deepFreeze([
  "doctor",
  "compile",
  "optimize",
  "dream-run",
  "eval",
  "route-propose",
  "route-status",
  "models-explain",
  "models-audit",
] as const);

export type AttentionJob = (typeof ATTENTION_JOBS)[number];

/** The console screens an Advisor finding's `open` choice may go to: where its fix lives. */
export const ATTENTION_PLACES = deepFreeze([
  "overview",
  "approvals",
  "spec",
  "runs",
  "schedulers",
  "evals",
  "memory",
  "feedback",
  "costs",
  "models",
  "creds",
  "channels",
  "security",
  "deploy",
  "dev",
] as const);

export type AttentionPlace = (typeof ATTENTION_PLACES)[number];

/** What a person did about an item, as its actions line and its event name it. */
export const ATTENTION_ACTION_EVENTS = deepFreeze([
  "resolved",
  "assigned",
  "unassigned",
  "deferred",
  "undeferred",
  "snoozed",
  "dismissed",
  "reopened",
  "acknowledged",
  "message",
] as const);

export type AttentionActionEvent = (typeof ATTENTION_ACTION_EVENTS)[number];

/** A discussion message holds at most this many bytes. */
export const ATTENTION_MESSAGE_MAX_BYTES = 8 * 1024;

/** A note beside a verdict or a dismissal holds at most this many bytes. */
export const ATTENTION_NOTE_MAX_BYTES = 2 * 1024;

// ---------------------------------------------------------------------------
// The protected-environment quorum
// ---------------------------------------------------------------------------

/**
 * The kind of the `dec_` decision that asks a protected environment's quorum whether a
 * version may go there, opened when a promotion or an activation is blocked.
 */
export const DEPLOY_QUORUM_KIND = "deploy-quorum";

/** A registered spec's name, as an item or a command may hold it. */
export const SPEC_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/** An environment's name, the same way. */
export const ENVIRONMENT_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;

/** A registered version, or a deployment's id. */
export const SPEC_VERSION_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

/** A spec's content revision, `sha256:` and 64 hex. */
export const SPEC_REVISION_RE = /^sha256:[0-9a-f]{64}$/;

/** What a quorum decision is about: one version of one spec, for one environment. */
export type DeployQuorumSubject = {
  readonly spec: string;
  readonly environment: string;
  readonly version: string;
  /** The content an approval binds: `sha256:` and 64 hex. */
  readonly specHash: string;
};

// ---------------------------------------------------------------------------
// The item
// ---------------------------------------------------------------------------

/** A closed template and its params: ids, slugs, names, classes and counts only. */
export type AttentionText = {
  readonly template: string;
  readonly params: Readonly<Record<string, string | number>>;
};

export type AttentionEvidence = {
  readonly kind: string;
  readonly ref: string;
  readonly label: string;
};

/** One way to settle an item, with who may take it and the command that does, when one does. */
export type AttentionChoice = {
  readonly id: string;
  readonly needs: DecisionClass;
  readonly cliTwin: string | null;
  /** Why there is no command, when there is none. */
  readonly nullReason?: string;
  /** The permission this choice needs beyond the one to decide. */
  readonly permission?: string;
  /** An `act` choice: the job it starts, one of {@link ATTENTION_JOBS}. */
  readonly job?: AttentionJob;
  /** An `open` choice: the screen it goes to, one of {@link ATTENTION_PLACES}. */
  readonly place?: AttentionPlace;
};

export type AttentionCause = {
  readonly id: string;
  readonly kind: CauseKind;
  /** A plain label built from the cause's own names (a provider, an env name, a class). */
  readonly label: string;
};

export type AttentionFreshness = {
  readonly asOf: string;
  readonly mode: "projection" | "direct-fold";
  /** The read stopped at its caps, or could not open the records: the answer is behind them. */
  readonly stale?: boolean;
  /** What this read could not do, in plain words (messages unreadable, say). */
  readonly note?: string;
};

export type AttentionItem = {
  /** `home/attention/att_…`. */
  readonly ref: string;
  readonly kind: AttentionKind;
  readonly band: AttentionBand;
  /** The harness it is about; a group across harnesses lists them in `harnesses`. */
  readonly harness?: string;
  readonly harnesses?: readonly string[];
  readonly source: { readonly kind: AttentionSourceKind; readonly id: string };
  readonly title: AttentionText;
  readonly whyNow: AttentionText;
  /** The newest runs it affects (at most 50) and how many there are. */
  readonly affected: { readonly runs: readonly string[]; readonly count: number };
  readonly evidence: readonly AttentionEvidence[];
  readonly choices: readonly AttentionChoice[];
  readonly recommendation?: { readonly choiceId: string; readonly reason: AttentionText };
  /** Only a real deadline: one an agreement set, or the record's time to live. */
  readonly deadline?: { readonly at: string; readonly source: "agreement" | "ttl" };
  readonly ifUnanswered?: { readonly template: string };
  readonly requiredClass: DecisionClass;
  readonly state: AttentionState;
  readonly resolution?: {
    readonly how: AttentionResolution;
    readonly at: string;
    readonly via?: string;
  };
  readonly cause?: AttentionCause;
  /** The first characters of the decision's binding digest, when it has one. */
  readonly binding?: { readonly digestPrefix: string };
  /** Moves only when the evidence does: 16 hex characters. */
  readonly evidenceRev: string;
  /** The oldest evidence time, never when the item was first seen. */
  readonly since: string;
  /** How many asks this one folds, and when the same ask was last refused. */
  readonly asks?: { readonly count: number; readonly refusedAt?: string };
  /** The item this one replaced. */
  readonly previous?: string;
  /** Tool input, question text or an excerpt: only for a caller who may read the content. */
  readonly body?: unknown;
  /** There is content this caller may not read. */
  readonly bodyWithheld?: true;
  /** Why it is withheld, when a conversation it is from used private profile notes. */
  readonly hidden?: readonly "people"[];
  /** `people` when it is about a person's records: Home withholds it from a caller who may not see those. */
  readonly sensitivity?: "people";
  /** The member it is assigned to. Assignment grants nothing. */
  readonly assignee?: string;
  /**
   * Put off until then. `deadlineMoved`: its own deadline moved with it (a request); a
   * problem or a decision with no such move is hidden from the open list until then.
   */
  readonly deferral?: {
    readonly until: string;
    readonly reasonCode?: DeferReason;
    readonly deadlineMoved: boolean;
  };
  /** Hidden from this viewer's open list until then. */
  readonly snoozedUntil?: string;
  /** It was dismissed or acknowledged, and newer evidence opened it again. */
  readonly previously?: {
    readonly how: AttentionResolution;
    readonly at: string;
    readonly evidenceRev: string;
  };
  /** Recorded actions that its lifecycle does not allow: kept, counted, never applied. */
  readonly anomalies?: number;
  readonly freshness: AttentionFreshness;
};

/** A verdict on an item: one of its choices, and what it was read as. */
export type AttentionResolveRequest = {
  readonly choice: string;
  /** The item's state or evidence revision when it was read. */
  readonly expect?: string;
  readonly note?: string;
};

export type AttentionAssignRequest = {
  /** The member to assign it to. */
  readonly to: string;
};

export type AttentionDeferRequest = {
  readonly until: string;
  readonly reason: DeferReason;
};

export type AttentionSnoozeRequest = {
  readonly harness: string;
  readonly until: string;
};

export type AttentionDismissRequest = {
  readonly reasonCode: DismissReason;
  readonly note?: string;
};

export type AttentionNoteRequest = {
  readonly note?: string;
};

export type AttentionMessageRequest = {
  readonly text: string;
};

/** An action's answer: its receipt, and the item as the action left it. */
export type AttentionActed = {
  readonly receipt: CommandReceipt;
  /** `home/attention/att_…`. */
  readonly ref: string;
  readonly harness: string;
  readonly event: AttentionActionEvent;
  readonly state: AttentionState;
  /** What else happened, as a closed sentence (a job was queued, say). */
  readonly detail?: string;
  /** The job a choice queued. */
  readonly job?: string;
};

/** One message of an item's discussion. */
export type AttentionMessage = {
  readonly at: string;
  /** The writer, as a stored actor. */
  readonly by: string;
  readonly via: string;
  readonly text: string;
};

/** A person an answer mentions by id (an assignee, a message's writer), with their name. */
export type AttentionPerson = { readonly id: string; readonly name: string };

export type AttentionMessages = {
  readonly ref: string;
  readonly items: readonly AttentionMessage[];
  /** The name of each writer Home knows by name: the ids stay for technical details. */
  readonly people?: readonly AttentionPerson[];
  readonly truncated?: { readonly reason: string; readonly verb?: string };
  readonly empty?: { readonly reason: EmptyReason; readonly remedy?: string };
};

export type AttentionListQuery = {
  readonly harness?: string;
  readonly kind?: AttentionKind;
  readonly band?: AttentionBand;
  /** `open` (the default) lists what still needs a person; `all` adds what ended. */
  readonly state?: "open" | "all";
  readonly limit?: number;
  readonly cursor?: string;
};

/** What the reader may do about the items of one harness. Home decides again as they act. */
export type AttentionYou = {
  readonly harness: string;
  /** They may act on its items: decide, assign, put off, set aside, discuss. */
  readonly act: boolean;
  /** The highest class they decide at here; `null` when they decide nothing. */
  readonly class: DecisionClass | null;
  /** They may read what its items hold, and its discussions. */
  readonly content: boolean;
  /** Which of the permissions this answer's choices name they hold here. */
  readonly can: readonly string[];
};

export type AttentionList = {
  readonly items: readonly AttentionItem[];
  readonly next?: string;
  readonly snapshotAt: string;
  readonly truncated?: { readonly reason: string; readonly verb?: string };
  readonly empty?: { readonly reason: EmptyReason; readonly remedy?: string };
  /** Harnesses whose decisions cannot be read here, whether or not anything is listed. */
  readonly unreachable?: readonly string[];
  /** Harnesses Home has not gathered Advisor findings for yet. */
  readonly advisorUnchecked?: readonly string[];
  /** The name of every harness this answer mentions, for display. */
  readonly names?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  /** The name of each member its items are assigned to, when Home knows it. */
  readonly people?: readonly AttentionPerson[];
  /** What the reader may do in each harness this answer's items are about. Home's alone. */
  readonly you?: readonly AttentionYou[];
};

export type AttentionMetricsQuery = {
  readonly harness?: string;
  /** A window like `30d`, `12h` or `90m`; 30 days when absent. */
  readonly since?: string;
};

/** Open items of one kind, and how long they have waited (milliseconds). */
export type AttentionOpenRow = {
  readonly kind: string;
  readonly open: number;
  readonly p50Ms: number | null;
  readonly p90Ms: number | null;
};

/** Settled decisions of one kind, and how long they took. */
export type AttentionResolutionRow = {
  readonly kind: string;
  readonly resolved: number;
  readonly p50Ms: number | null;
  readonly p90Ms: number | null;
};

/** Settled decisions by the door they came through. */
export type AttentionViaRow = {
  readonly decidedVia: string;
  readonly resolved: number;
  readonly p50Ms: number | null;
  readonly p90Ms: number | null;
};

// ---------------------------------------------------------------------------
// The agreement (Setup › Authority, #517)
// ---------------------------------------------------------------------------

/** The presets an agreement may start from. */
export const AUTHORITY_PRESET_IDS = deepFreeze(["observe", "prepare", "operate"] as const);

/** One class as a person reads it. */
export type AuthorityClassView = {
  readonly class: string;
  readonly label: string;
  readonly policy?: string;
  readonly policyText: string;
  readonly limits: readonly string[];
  readonly otherwise: string;
};

/** The active agreement: what a harness does on its own, and what it asks first. */
export type AuthorityView = {
  readonly present: boolean;
  readonly note: string;
  readonly verb: string;
  readonly policyRevision?: string;
  readonly preset?: { readonly id: string; readonly label: string; readonly describe: string };
  readonly rows: readonly AuthorityClassView[];
  readonly decisions: ReadonlyArray<{ readonly class: string; readonly text: string }>;
  /** `null` when the agreement cannot be read: unknown, never "off". */
  readonly checksOnThisComputer: boolean | null;
  readonly conflicts: ReadonlyArray<{
    readonly setting: string;
    readonly agreement: string;
    readonly class: string;
  }>;
  readonly fallbackNote: string;
  /** Whether the reader may change the agreement (Home only: the spec's security surface). */
  readonly you?: { readonly edit: boolean };
};

export type AuthorityPreviewRequest = {
  readonly preset?: (typeof AUTHORITY_PRESET_IDS)[number];
};

/** One rule an agreement would write, and what outranks what. */
export type AuthorityPreviewRow = {
  readonly rule: { readonly type: string; readonly pattern: string };
  readonly class: string;
  readonly source: "agreement";
  readonly allows: string;
  readonly overrides?: readonly string[];
  readonly overriddenBy?: readonly string[];
};

/** Every permission an agreement creates, computed from the saved spec: nothing is written. */
export type AuthorityPreview = {
  readonly present: boolean;
  readonly note: string;
  readonly verb: string;
  readonly preset?: string;
  readonly rows: readonly AuthorityPreviewRow[];
  readonly conflicts: ReadonlyArray<{ readonly setting: string; readonly agreement: string }>;
  readonly notes: readonly string[];
};

export type AttentionMetrics = {
  readonly since: string;
  readonly asOf: string;
  readonly harnesses: number;
  readonly open: readonly AttentionOpenRow[];
  readonly resolution: readonly AttentionResolutionRow[];
  readonly resolutionByVia: readonly AttentionViaRow[];
  /** Decisions an agreement's fallback settled because no one did. */
  readonly fallbacks: number;
  /** Asks repeated within 30 days of the same ask. */
  readonly reasks: number;
  /**
   * Asks the harness's own agreement would have allowed, as each park stamped it; `null`
   * when no ask in the window carries a stamp (not measured).
   */
  readonly avoidableAsks: number | null;
  readonly unreachable?: readonly string[];
};

/** A harness row's attention counts, served under `areas.attention`. */
export type AttentionOverview = {
  readonly decide: number;
  readonly fix: number;
  readonly consider: number;
  readonly unreachable?: true;
};

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

/** `att_` and 26 Crockford characters. */
export const ATTENTION_ID_RE = /^att_[0-9a-hjkmnp-tv-z]{26}$/;

/**
 * The text an item's id is the digest of: `v1|<scope>|<kind>|<key>`. `scope` is the
 * harness id, or `home` for a group across harnesses; `key` holds only ids, kinds, names,
 * classes and digests. Pure.
 */
export function attentionKey(scope: string, kind: string, key: string): string {
  return `v1|${scope}|${kind}|${key}`;
}

/** `att_` and the first 26 base32 characters of a digest (at least 17 bytes). Pure. */
export function attIdFromDigest(bytes: Uint8Array): string {
  if (bytes.length < 17)
    throw new RangeError("control-contract: an att_ id needs 17 or more digest bytes");
  return `att_${encodeBase32(bytes).slice(0, 26)}`;
}

/** The ref of an item id. Pure. */
export function attentionRef(id: string): string {
  return `home/attention/${id}`;
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

/** Where a notice can go: Home's list, this computer, Home's webhook, email and Slack. */
export const NOTIFICATION_SINK_NAMES = ["in-app", "os", "webhook", "email", "slack"] as const;
export type NotificationSinkName = (typeof NOTIFICATION_SINK_NAMES)[number];

/** How a person hears about one harness: everything, only in the daily summary, or nothing. */
export const NOTIFICATION_HARNESS_CHOICES = ["all", "digest", "off"] as const;

/** How Home talks to its mail server; `none` only for one on Home's own computer. */
export const NOTIFICATION_SMTP_SECURITY = ["tls", "starttls", "none"] as const;

/** One sink, whether it can carry a notice to the caller now, and why not. */
export type NotificationSinkRow = {
  readonly sink: NotificationSinkName;
  readonly available: boolean;
  readonly reason: string | null;
  /** Something true of it while it works, such as a webhook going unsigned. */
  readonly note?: string;
};

/** Quiet hours in a person's own IANA time zone. */
export type NotificationQuiet = {
  readonly timezone: string;
  readonly quietWindows: ReadonlyArray<{
    readonly start: string;
    readonly end: string;
    readonly days?: readonly string[];
  }>;
  readonly blackoutDates?: readonly string[];
};

/** A person's own preferences, on top of Home's rules. */
export type NotificationMine = {
  readonly rules?: ReadonlyArray<{ readonly kind: string; readonly enabled: boolean }>;
  readonly mutedGroups?: readonly string[];
  /** By harness id: every notice, only in the daily summary, or none. */
  readonly harnesses?: Readonly<Record<string, (typeof NOTIFICATION_HARNESS_CHOICES)[number]>>;
  readonly quiet?: NotificationQuiet | null;
  readonly letUrgentThrough?: boolean;
  readonly digest?: { readonly at: string; readonly timezone: string } | null;
  readonly sinks?: {
    readonly os?: boolean;
    readonly email?: string | null;
    readonly slack?: boolean;
  };
};

/**
 * `notifications.preferences.put`: the fields given replace, `null` clears. `emailCode` is
 * the six digits a test mailed to the person's address, which confirms it.
 */
export type NotificationPreferencesPut = NotificationMine & { readonly emailCode?: string };

/** `notifications.preferences.get`: the caller's own preferences and where they can be told. */
export type NotificationPreferences = {
  /** With an email address, whether its person confirmed it; it carries nothing until then. */
  readonly mine: NotificationMine & { readonly emailConfirmed?: boolean };
  /** When the caller last saved them; `null` while Home's rules alone apply. */
  readonly updatedAt: string | null;
  readonly owner: boolean;
  readonly sinks: readonly NotificationSinkRow[];
  /** What was sent to the caller in the last 24 hours, by outcome; `truncated`: at least that. */
  readonly last24h: { readonly sent: number; readonly failed: number; readonly truncated: boolean };
};

/** `notifications.test`: one test notice to the caller, on this sink. */
export type NotificationTestRequest = { readonly sink: NotificationSinkName };

/** `notifications.digest`: the caller's daily summary as it would go now. Writes nothing. */
export type NotificationDigest = {
  readonly set: boolean;
  readonly at: string | null;
  readonly timezone: string | null;
  readonly date: string | null;
  readonly waiting: number;
  readonly byBand: ReadonlyArray<{ readonly band: string; readonly count: number }>;
  readonly oldest: ReadonlyArray<{ readonly band: string; readonly refs: readonly string[] }>;
  readonly resolved: number;
  readonly mergeReady: number;
  readonly text: string;
};

/** `notifications.status`: whether Home is telling people, and how its last tick went. */
export type NotificationsStatus = {
  readonly service: {
    readonly present: boolean;
    readonly state: string;
    readonly note: string;
    readonly verb: string | null;
  };
  readonly tick: {
    readonly at: string;
    readonly planned: number;
    readonly sent: number;
    readonly held: number;
    readonly failed: number;
  } | null;
  readonly sinks: readonly NotificationSinkRow[];
  readonly recipients: number;
  readonly records: {
    readonly present: number;
    readonly note: string;
    readonly verb: string | null;
  };
};

/** Home's mail server, as `notifications.settings.*` show and take it. */
export type NotificationSmtp = {
  readonly host: string;
  readonly port: number;
  readonly from: string;
  readonly security: (typeof NOTIFICATION_SMTP_SECURITY)[number];
  readonly username?: string;
};

/** One of Home's rules. */
export type NotificationRuleRow = {
  readonly kind: string;
  readonly enabled: boolean;
  readonly sinks: readonly string[];
  readonly mutedGroups: readonly string[];
};

/** Home's quiet hours: one window at a fixed offset from UTC. */
export type NotificationHomeQuiet = {
  readonly enabled: boolean;
  readonly startHour: number;
  readonly endHour: number;
  readonly utcOffsetMinutes: number;
};

/**
 * `notifications.settings.get`: Home's shared block. The webhook's URL and the mail
 * server's details go only to whoever manages Home's settings; everyone sees whether each
 * is set, and no secret is ever answered.
 */
export type NotificationSettings = {
  readonly rules: readonly NotificationRuleRow[];
  readonly quietHours: NotificationHomeQuiet;
  readonly mutedGroups: readonly string[];
  readonly webhookUrl: string | null;
  readonly webhookSet: boolean;
  readonly webhookSigned: boolean;
  /**
   * Why Home's webhook posts nothing, or null: Home keeps its URL but does not use it, or its
   * signing secret cannot be read. Never the URL, and only whoever manages Home's settings is
   * told what is wrong with it.
   */
  readonly webhookProblem: string | null;
  readonly smtp: NotificationSmtp | null;
  readonly smtpSet: boolean;
  readonly smtpLogin: boolean;
  /** Why Home mails nothing while the mail server's password cannot be read, or null. */
  readonly smtpProblem: string | null;
};

/**
 * `notifications.settings.put`: Home's shared block. `webhookSigningSecret` and
 * `smtpPassword` (the mail server's) are secrets: kept in Home's folder, never answered,
 * never in a receipt's fingerprint. A signing secret of at least 16 bytes is kept as given;
 * null removes either.
 */
export type NotificationSettingsPut = {
  readonly rules?: readonly NotificationRuleRow[];
  readonly quietHours?: NotificationHomeQuiet;
  readonly mutedGroups?: readonly string[];
  readonly webhookUrl?: string | null;
  readonly webhookSigningSecret?: string | null;
  readonly smtp?: NotificationSmtp | null;
  readonly smtpPassword?: string | null;
};

const NOTIFY_PUT_TWIN_REASON =
  "No command sets these: `crewhaus api notifications.preferences.put --body-file <file>` sends the same request.";
const NOTIFY_SETTINGS_TWIN_REASON = "Secret values go in through Home, never on a command line.";

// ---------------------------------------------------------------------------
// The module
// ---------------------------------------------------------------------------

const TWINS = {
  list: { argv: ["inbox", "list"] },
  show: { argv: ["inbox", "show", "{att}"] },
  stats: { argv: ["inbox", "stats"] },
  decide: { argv: ["inbox", "decide", "{att}", "{attChoice}"] },
  assign: { argv: ["inbox", "assign", "{att}", "--to", "{prn}"] },
  unassign: { argv: ["inbox", "unassign", "{att}"] },
  defer: {
    argv: ["inbox", "defer", "{att}", "--until", "{until}", "--reason", "{deferReason}"],
  },
  undefer: { argv: ["inbox", "undefer", "{att}"] },
  snooze: { argv: ["inbox", "snooze", "{att}", "--until", "{until}"] },
  dismiss: { argv: ["inbox", "dismiss", "{att}", "--reason", "{dismissReason}"] },
  reopen: { argv: ["inbox", "reopen", "{att}"] },
  acknowledge: { argv: ["inbox", "acknowledge", "{att}"] },
  messages: { argv: ["inbox", "show", "{att}", "--messages"] },
  notifyStatus: { argv: ["notify", "status"] },
  notifyTest: { argv: ["notify", "test", "--sink", "{sink}"] },
  notifyDigest: { argv: ["notify", "digest", "--preview"] },
  classes: { argv: ["permissions", "classes", "--harness", "{hrn}"] },
  preview: { argv: ["permissions", "preview", "--harness", "{hrn}"] },
  graphResume: {
    argv: [
      "runs",
      "resume",
      "{grun}",
      "--checkpoint",
      "{ckpt}",
      "--decision",
      "{graphDecision}",
      "--harness",
      "{hrn}",
    ],
  },
  deployApprove: {
    argv: [
      "deploy",
      "approve",
      "{specName}",
      "--env",
      "{env}",
      "--version",
      "{version}",
      "--harness",
      "{hrn}",
    ],
  },
} as const;

/** The commands an item's choices show beside `inbox decide`: a pause's, and a quorum's. */
export const ATTENTION_TWINS = deepFreeze({
  graphResume: TWINS.graphResume,
  deployApprove: TWINS.deployApprove,
  decide: TWINS.decide,
  show: TWINS.show,
});

/** Why a message has no twin: its text is never a command's argument. */
const MESSAGE_TWIN_REASON =
  "The message goes in a file you choose: `crewhaus inbox discuss <att> --file <path>`.";

const OPEN_ONWARD = ["resolved", "expired", "superseded"] as const;

/** One item, acted on in one harness it is about: the router checks that harness. */
const ITEM_PATH = "/api/v1/harnesses/{h}/attention/{ref}";

const ACTED = { ...HARNESS_COMMAND, response: "attentionActed" } as const;

const DECIDES = "h.decision.resolve";

export const ATTENTION_MODULE = {
  area: "attention",
  operations: [
    {
      ...READ,
      id: "authority.get",
      method: "GET",
      path: "/api/v1/harnesses/{h}/authority",
      permission: "h.read",
      request: "noBody",
      response: "authorityView",
      cliTwin: TWINS.classes,
      qualifiers: [],
    },
    {
      ...READ,
      id: "authority.preview",
      method: "POST",
      path: "/api/v1/harnesses/{h}/authority/preview",
      permission: "h.read",
      request: "authorityPreviewRequest",
      response: "authorityPreview",
      noReceiptReason: "a read-only table: it computes the rules and writes nothing",
      cliTwin: TWINS.preview,
      qualifiers: [],
    },
    {
      ...READ,
      id: "attention.list",
      method: "GET",
      path: "/api/v1/attention",
      permission: "home.read",
      request: "attentionListQuery",
      response: "attentionList",
      cliTwin: TWINS.list,
      qualifiers: ["filtered", "content-fields"],
    },
    {
      ...READ,
      id: "attention.metrics",
      method: "GET",
      path: "/api/v1/attention/metrics",
      permission: "home.read",
      request: "attentionMetricsQuery",
      response: "attentionMetrics",
      cliTwin: TWINS.stats,
      qualifiers: ["filtered"],
    },
    {
      ...READ,
      id: "attention.get",
      method: "GET",
      path: "/api/v1/attention/{ref}",
      // An item is home-scoped, so its ref names no harness: a harness permission would be
      // refused to every member. The handler looks only in the harnesses the caller reads.
      permission: "home.read",
      request: "noBody",
      response: "attentionItem",
      cliTwin: TWINS.show,
      qualifiers: ["filtered", "content-fields"],
    },
    {
      ...ACTED,
      id: "attention.resolve",
      method: "POST",
      path: `${ITEM_PATH}/resolve`,
      permission: DECIDES,
      request: "attentionResolveRequest",
      cliTwin: TWINS.decide,
      qualifiers: ["class"],
      modelBound: { expect: NOT_MODEL_BOUND.revision, note: NOT_MODEL_BOUND.note },
    },
    {
      ...ACTED,
      id: "attention.assign",
      method: "POST",
      path: `${ITEM_PATH}/assign`,
      permission: DECIDES,
      request: "attentionAssignRequest",
      cliTwin: TWINS.assign,
      qualifiers: [],
    },
    {
      ...ACTED,
      id: "attention.unassign",
      method: "POST",
      path: `${ITEM_PATH}/unassign`,
      permission: DECIDES,
      request: "emptyRequest",
      cliTwin: TWINS.unassign,
      qualifiers: [],
    },
    {
      ...ACTED,
      id: "attention.defer",
      method: "POST",
      path: `${ITEM_PATH}/defer`,
      permission: DECIDES,
      request: "attentionDeferRequest",
      cliTwin: TWINS.defer,
      qualifiers: ["class"],
    },
    {
      ...ACTED,
      id: "attention.undefer",
      method: "POST",
      path: `${ITEM_PATH}/undefer`,
      permission: DECIDES,
      request: "emptyRequest",
      cliTwin: TWINS.undefer,
      qualifiers: ["class"],
    },
    {
      ...ACTED,
      id: "attention.snooze",
      method: "POST",
      path: "/api/v1/me/attention/{ref}/snooze",
      // A snooze hides an item from its own viewer only; the handler also asks that the
      // caller may read the harness the body names.
      permission: "self.preferences",
      request: "attentionSnoozeRequest",
      cliTwin: TWINS.snooze,
      qualifiers: ["self"],
    },
    {
      ...ACTED,
      id: "attention.dismiss",
      method: "POST",
      path: `${ITEM_PATH}/dismiss`,
      permission: DECIDES,
      request: "attentionDismissRequest",
      cliTwin: TWINS.dismiss,
      qualifiers: [],
      modelBound: { note: NOT_MODEL_BOUND.note },
    },
    {
      ...ACTED,
      id: "attention.reopen",
      method: "POST",
      path: `${ITEM_PATH}/reopen`,
      permission: DECIDES,
      request: "attentionNoteRequest",
      cliTwin: TWINS.reopen,
      qualifiers: [],
      modelBound: { note: NOT_MODEL_BOUND.note },
    },
    {
      ...ACTED,
      id: "attention.acknowledge",
      method: "POST",
      path: `${ITEM_PATH}/acknowledge`,
      permission: DECIDES,
      request: "attentionNoteRequest",
      cliTwin: TWINS.acknowledge,
      qualifiers: [],
      modelBound: { note: NOT_MODEL_BOUND.note },
    },
    {
      ...READ,
      id: "attention.messages.list",
      method: "GET",
      path: `${ITEM_PATH}/messages`,
      permission: "h.read.content",
      request: "noBody",
      response: "attentionMessages",
      cliTwin: TWINS.messages,
      qualifiers: [],
    },
    {
      ...ACTED,
      id: "attention.messages.add",
      method: "POST",
      path: `${ITEM_PATH}/messages`,
      permission: DECIDES,
      request: "attentionMessageRequest",
      cliTwin: null,
      noTwinReason: MESSAGE_TWIN_REASON,
      qualifiers: [],
      modelBound: { text: NOT_MODEL_BOUND.note },
    },
    {
      ...READ,
      id: "notifications.status",
      method: "GET",
      path: "/api/v1/notifications/status",
      permission: "home.read",
      request: "noBody",
      response: "notificationsStatus",
      cliTwin: TWINS.notifyStatus,
      qualifiers: [],
    },
    {
      ...READ,
      id: "notifications.preferences.get",
      method: "GET",
      path: "/api/v1/me/notifications",
      permission: "self.preferences",
      request: "noBody",
      response: "notificationPreferences",
      cliTwin: TWINS.notifyStatus,
      qualifiers: ["self"],
    },
    {
      ...WORKSPACE_COMMAND,
      id: "notifications.preferences.put",
      method: "PUT",
      path: "/api/v1/me/notifications",
      permission: "self.preferences",
      request: "notificationPreferencesPut",
      response: "commandAccepted",
      cliTwin: null,
      noTwinReason: NOTIFY_PUT_TWIN_REASON,
      qualifiers: ["self"],
    },
    {
      ...WORKSPACE_COMMAND,
      id: "notifications.test",
      // A test notice leaves Home: a retry names its key, so it is sent no second time.
      idempotency: "required",
      method: "POST",
      path: "/api/v1/me/notifications/test",
      permission: "self.preferences",
      request: "notificationTestRequest",
      response: "commandAccepted",
      cliTwin: TWINS.notifyTest,
      qualifiers: ["self"],
    },
    {
      ...READ,
      id: "notifications.digest",
      method: "GET",
      path: "/api/v1/me/notifications/digest",
      permission: "self.preferences",
      request: "noBody",
      response: "notificationDigest",
      cliTwin: TWINS.notifyDigest,
      qualifiers: ["self"],
    },
    {
      ...READ,
      id: "notifications.settings.get",
      method: "GET",
      path: "/api/v1/notifications/settings",
      permission: "home.read",
      request: "noBody",
      response: "notificationSettings",
      cliTwin: TWINS.notifyStatus,
      qualifiers: [],
    },
    {
      ...WORKSPACE_COMMAND,
      id: "notifications.settings.put",
      method: "PUT",
      path: "/api/v1/notifications/settings",
      permission: "home.settings.manage",
      request: "notificationSettingsPut",
      response: "commandAccepted",
      secretFields: ["webhookSigningSecret", "smtpPassword"],
      modelBound: {
        webhookUrl: { none: true, reason: "Where Home posts its notices; no model reads it." },
        webhookSigningSecret: {
          none: true,
          reason: "Signs Home's webhook posts; no model reads it.",
        },
        smtpPassword: { none: true, reason: "Signs in to the mail server; no model reads it." },
      },
      cliTwin: null,
      noTwinReason: NOTIFY_SETTINGS_TWIN_REASON,
      qualifiers: [],
    },
  ],
  refKinds: [],
  eventFamilies: [
    {
      family: "attention",
      types: [
        { type: "attention.resolved", sensitivity: "internal" },
        { type: "attention.assigned", sensitivity: "internal" },
        { type: "attention.unassigned", sensitivity: "internal" },
        { type: "attention.deferred", sensitivity: "internal" },
        { type: "attention.undeferred", sensitivity: "internal" },
        // Which member hid what from themselves is that member's own.
        { type: "attention.snoozed", sensitivity: "restricted" },
        { type: "attention.dismissed", sensitivity: "internal" },
        { type: "attention.reopened", sensitivity: "internal" },
        { type: "attention.acknowledged", sensitivity: "internal" },
        { type: "attention.message", sensitivity: "internal" },
      ],
    },
  ],
  machines: {
    attention: {
      states: [...ATTENTION_STATES],
      entry: ["open"],
      terminal: ["resolved", "expired", "superseded"],
      transitions: {
        open: ["assigned", "deferred", ...OPEN_ONWARD],
        assigned: ["open", "deferred", ...OPEN_ONWARD],
        deferred: ["open", "assigned", ...OPEN_ONWARD],
        resolved: [],
        expired: [],
        superseded: [],
      },
      recoveryOwner: {
        open: "operator",
        assigned: "operator",
        deferred: "operator",
        resolved: "none",
        expired: "none",
        superseded: "none",
      },
    },
  },
  commandKinds: [
    {
      id: "attention.resolve",
      permission: DECIDES,
      idempotent: false,
      effect: "local",
      cliTwin: TWINS.decide,
    },
    {
      id: "attention.assign",
      permission: DECIDES,
      idempotent: true,
      effect: "local",
      cliTwin: TWINS.assign,
    },
    {
      id: "attention.unassign",
      permission: DECIDES,
      idempotent: true,
      effect: "local",
      cliTwin: TWINS.unassign,
    },
    {
      id: "attention.defer",
      permission: DECIDES,
      idempotent: true,
      effect: "local",
      cliTwin: TWINS.defer,
    },
    {
      id: "attention.undefer",
      permission: DECIDES,
      idempotent: true,
      effect: "local",
      cliTwin: TWINS.undefer,
    },
    {
      id: "attention.snooze",
      permission: "self.preferences",
      idempotent: true,
      effect: "local",
      cliTwin: TWINS.snooze,
    },
    {
      id: "attention.dismiss",
      permission: DECIDES,
      idempotent: true,
      effect: "local",
      cliTwin: TWINS.dismiss,
    },
    {
      id: "attention.reopen",
      permission: DECIDES,
      idempotent: true,
      effect: "local",
      cliTwin: TWINS.reopen,
    },
    {
      id: "attention.acknowledge",
      permission: DECIDES,
      idempotent: true,
      effect: "local",
      cliTwin: TWINS.acknowledge,
    },
    {
      id: "attention.messages.add",
      permission: DECIDES,
      idempotent: false,
      effect: "local",
      cliTwin: null,
    },
    {
      id: "graphs.resume",
      permission: "h.run.submit",
      idempotent: false,
      effect: "local",
      cliTwin: TWINS.graphResume,
      noRowReason: "Home settles a pause through attention.resolve; the CLI submits this itself.",
    },
    {
      id: "deployments.approve",
      permission: DECIDES,
      idempotent: false,
      effect: "local",
      cliTwin: TWINS.deployApprove,
      noRowReason: "Home records a vote through attention.resolve; the CLI submits this itself.",
    },
    {
      id: "notifications.preferences.put",
      permission: "self.preferences",
      idempotent: true,
      effect: "local",
      cliTwin: null,
    },
    {
      id: "notifications.test",
      permission: "self.preferences",
      idempotent: false,
      effect: "external",
      cliTwin: TWINS.notifyTest,
    },
    {
      id: "notifications.settings.put",
      permission: "home.settings.manage",
      idempotent: true,
      effect: "local",
      cliTwin: null,
    },
  ],
  permissions: [],
  // The review queue quotes conversations, each entry one of its own: who may read a quote is
  // decided per entry by the screens that serve it.
  rawExclusions: [".crewhaus/review/"],
} as const satisfies AreaModule;
