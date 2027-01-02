/**
 * The shapes the attention fold works in: the facts port a caller lends it, the saved
 * read model (ids, kinds, counts, times and templates only, never a body), and the
 * per-harness answer every surface assembles into one inbox.
 */
import type {
  AttentionFreshness,
  AttentionItem,
  AttentionResolution,
  AttentionState,
  CauseKind,
  DecisionClass,
  DeferReason,
  DeployQuorumSubject,
} from "@crewhaus/control-contract";
import type { AdvisorItem } from "@crewhaus/harness-advice/advisor";
import type { AuthoritySnapshot } from "./authority-snapshot";
import type { ConflictSnapshot } from "./conflict-snapshot";

/**
 * What a caller knows about a harness that its records do not say. Home and the CLI build
 * it with one helper over the harness's env chain, so this package never reads an env file
 * and never sees a value except as the `vars` it hands to the session-root resolver.
 */
export type HarnessFacts = {
  /** The env chain's folded names and values (the session root may be relocated there). */
  envVars(dir: string): Readonly<Record<string, string | undefined>>;
  /**
   * The real path of the last file of the env chain that assigns a name, or `undefined` when
   * none does, whatever the process environment holds.
   */
  envNameFile(dir: string, name: string): { readonly file: string } | undefined;
  /** The Advisor's findings as Home last gathered them; absent before its first check. */
  advisorSnapshot?(dir: string): AdvisorSnapshot | undefined;
  /** The agreement's conflicts and proposals as Home last gathered them; absent before. */
  authoritySnapshot?(dir: string): AuthoritySnapshot | undefined;
  /** What the harness knows that disagrees, as Home last found it; absent before. */
  knowledgeConflicts?(dir: string): ConflictSnapshot | undefined;
  /**
   * The pull request a merge decision's work item opened, the commit it was published at, and
   * its repository binding, from the harness's own records; `undefined` when they do not say.
   */
  mergeItem?(
    dir: string,
    ref: string,
  ): { readonly pr: number; readonly binding: string; readonly head: string } | undefined;
};

/**
 * One Advisor finding as the inbox keeps it: its evidence-keyed id, severity, the screen
 * and signal family it came from, its quick action and when its evidence was recorded.
 * The Advisor's prose, a dismissal's reason and an action's comment are not kept.
 */
export type AdvisorFinding = Pick<
  AdvisorItem,
  "id" | "severity" | "screen" | "source" | "action" | "status" | "evidenceAt"
>;

/** The Advisor's open items for one harness, as one sweep gathered them. */
export type AdvisorSnapshot = {
  /** When they were gathered. */
  readonly at: string;
  readonly items: readonly AdvisorFinding[];
};

// ---------------------------------------------------------------------------
// The saved read model
// ---------------------------------------------------------------------------

/** One parked request, as the inbox needs it: no tool input. */
export type ApprovalFact = {
  readonly id: string;
  /** `tool` or `input`. */
  readonly kind: string;
  /** Absent when the record's name is not shaped like a tool's. */
  readonly toolName?: string;
  readonly createdAt: string;
  /** Absent when the record's id is not one a run's minter gives. */
  readonly runId?: string;
  readonly sessionId?: string;
  readonly askDigest?: string;
  readonly requiredClass?: DecisionClass;
  readonly expiresAt?: string;
  readonly deferredUntil?: string;
  readonly ifUnanswered?: string;
  readonly bindingDigest?: string;
  readonly decision?: "grant" | "deny";
  readonly decidedAt?: string;
  readonly decidedVia?: string;
  readonly resolvedBy?: string;
  readonly consumedAt?: string;
  readonly supersededBy?: string;
  readonly expiredAt?: string;
  /** `people` when the request is about a person's records. */
  readonly sensitivity?: string;
  /** The call's class of action, stamped at park. */
  readonly actionClass?: string;
  /** The agreement's own allows covered the call, stamped at park. */
  readonly classAllows?: true;
  /** The agreement's policy revision, stamped at park only under an agreement. */
  readonly agreementRevision?: string;
  /** When, and to whom, it is escalated if it still waits; stamped at park under an agreement. */
  readonly escalation?: { readonly at: string; readonly toClass: DecisionClass };
};

/** One `dec_` decision, its newest row. */
export type DecisionFact = {
  readonly id: string;
  readonly kind: string;
  readonly state: string;
  /** Which of the decision's moves this is; absent from a fact saved before it was kept. */
  readonly gen?: number;
  readonly createdAt: string;
  readonly expiresAt?: string;
  readonly requiredClass?: DecisionClass;
  readonly decision?: "grant" | "deny";
  readonly decidedAt?: string;
  readonly decidedVia?: string;
  readonly resolvedBy?: string;
  readonly consumedAt?: string;
  readonly supersededAt?: string;
  readonly expiredAt?: string;
  readonly deferredUntil?: string;
  readonly ifUnanswered?: string;
  /** A standing-rule request: `allow` or `delegate`. */
  readonly ruleKind?: string;
  /** A delegation request's action. */
  readonly delegationAction?: string;
  /** A change adoption's change. */
  readonly chg?: string;
  /** A protected environment's quorum: the version it is about. */
  readonly quorum?: DeployQuorumSubject;
  /** A merge's work item, `<harness>/work/<wi>`. */
  readonly subject?: string;
};

/** One review-queue entry, its newest line. */
export type ReviewFact = {
  readonly id: string;
  readonly reviewKind: string;
  readonly ts: string;
  readonly status: "open" | "resolved";
  readonly resolvedTs?: string;
  /** It points at a session's turn, so a rating can settle it at its source. */
  readonly adjudicable?: true;
};

/** One graph run paused for a decision: where it waits, and its node's name when it is one. */
export type CheckpointFact = {
  readonly grun: string;
  readonly ckpt: string;
  readonly node?: string;
  readonly at: string;
};

/**
 * What people did about one item, folded from the actions ledger in order through the
 * `attention` machine. A line its lifecycle does not allow is counted and leaves it open.
 */
export type ItemOverlay = {
  readonly state: AttentionState;
  /** The evidence the newest state-changing line was about. */
  readonly evidenceRev: string;
  readonly at: string;
  /**
   * The round the overlay was made in, for an item that waits on a record of its own: the
   * item's `since` when its lines were written. Every field it carries was made in this
   * round. Absent for lines written without one, which are judged by `at`.
   */
  readonly round?: string;
  readonly via?: string;
  readonly how?: AttentionResolution;
  readonly assignee?: string;
  readonly deferredUntil?: string;
  readonly deferReason?: DeferReason;
  /** Until when each member hid it from themselves. */
  readonly snoozes?: Readonly<Record<string, string>>;
  readonly anomalies?: number;
  /** Which of the item's actions was folded last; absent from one saved before it was kept. */
  readonly gen?: number;
};

/** One run, its newest row, with the session its first row named. */
export type RunFact = {
  readonly id: string;
  readonly state: string;
  readonly at: string;
  readonly failureClass?: string;
  readonly session?: string;
  readonly deployment?: string;
  readonly specHash?: string;
  /** The execution that ran it, as the row it started with names it: `run_` and 16 hex. */
  readonly execution?: string;
};

/** Which failure-message cluster a session's failure of one class fell in. */
export type FailureSignature = {
  readonly session: string;
  readonly failureClass: string;
  readonly signature: string;
};

/** A section re-read only when its file changed: `stamp` is what was seen last. */
export type Section<T> = {
  readonly stamp: string;
  readonly facts: readonly T[];
  readonly truncated?: true;
};

export type AttentionModel = {
  readonly v: 2;
  /** `dec_` decisions by id: their newest row. */
  decisions: Record<string, DecisionFact>;
  /** Runs by id, oldest-seen first, at most {@link RUNS_KEPT}. */
  runs: Record<string, RunFact>;
  runsTruncated?: true;
  approvals: Section<ApprovalFact> & {
    readonly unreachable?: true;
    /** The session root is not the harness's default one: no `--dir` command reaches it. */
    readonly relocated?: true;
  };
  review: Section<ReviewFact>;
  failures: Section<FailureSignature> & { readonly unreadable?: true };
  /** Graph runs paused for a decision, newest folders first. */
  checkpoints: Section<CheckpointFact>;
  /** What people did about items, by item id, oldest-seen first. */
  overlays: Record<string, ItemOverlay>;
};

/** At most this many items keep what people did about them; past it the oldest-seen go first. */
export const OVERLAYS_KEPT = 5_000;

/** At most this many runs are kept by a model; past it the oldest-seen go first. */
export const RUNS_KEPT = 2_000;

// ---------------------------------------------------------------------------
// One harness's answer
// ---------------------------------------------------------------------------

/**
 * Where an item's runs came from, with their times, before groups are merged. How each failed
 * and the execution that ran it are for the delivery planner, and are not served.
 */
export type GroupRun = {
  readonly id: string;
  readonly at: string;
  readonly harness: string;
  readonly failureClass?: string;
  readonly execution?: string;
};

/** Runs failing for one cause, before the groups of several harnesses are merged. */
export type GroupDraft = {
  readonly kind: "credential" | "provider-limit" | "budget" | "spec" | "run-failures";
  readonly cause: { readonly id: string; readonly kind: CauseKind; readonly label: string };
  /** Title params: names, classes and counts only. */
  readonly params: Readonly<Record<string, string | number>>;
  readonly titleTemplate: string;
  readonly runs: readonly GroupRun[];
  /**
   * Runs of this cause that `runs` leaves out, such as those that failed before the newest
   * success. The delivery planner alone reads them: no item names or counts them.
   */
  readonly earlier?: readonly GroupRun[];
  /** The group is about people: only a reader who may see such items hears of it. */
  readonly sensitivity?: "people";
  /** The newest success after these failures, when one cleared them. */
  readonly clearedAt?: string;
  /** An item this one replaced (a newer spec failing the same way). */
  readonly previousKey?: string;
  readonly superseded?: true;
  readonly note?: string;
};

/**
 * An item with the time its newest evidence was seen, for ordering, and what the delivery
 * planner reads beside it: how soon a person hears of it (`urgency`, from its producer) and
 * when, and to whom, a waiting request is escalated (`escalation`, from its record). Neither
 * is served on the item.
 */
export type Drafted = {
  readonly item: AttentionItem;
  readonly latestAt: number;
  readonly urgency?: "immediate" | "digest";
  readonly escalation?: { readonly at: string; readonly toClass: DecisionClass };
};

/** A decision as metrics count it. */
export type MetricDecision = {
  readonly kind: string;
  readonly createdAt: string;
  readonly decidedAt?: string;
  readonly decidedVia?: string;
  readonly resolvedBy?: string;
  readonly askDigest?: string;
  /** The park's class of action. */
  readonly actionClass?: string;
  /** The agreement's own allows covered this ask. */
  readonly classAllows?: true;
  /** Set only on a park made under an agreement: its policy revision. */
  readonly agreementRevision?: string;
};

/** What one harness's records say needs a person. */
export type HarnessAttention = {
  readonly harness: string;
  readonly items: readonly Drafted[];
  readonly groups: readonly GroupDraft[];
  /** Its session root lies outside it: its approvals were not read. */
  readonly unreachable?: true;
  /** Some source stopped at its caps. */
  readonly truncated?: true;
  /** No Advisor findings have been gathered for it yet. */
  readonly advisorUnchecked?: true;
  readonly decisions: readonly MetricDecision[];
  readonly freshness: AttentionFreshness;
  /**
   * Its run ledger was not read to its end: a run that failed, or one that succeeded since,
   * may be missing here. `freshness.stale` says as much of any of its ledgers.
   */
  readonly runsBehind?: true;
  /**
   * Runs of it failed, and no spec of it that parses was found to say which credential they
   * used, though there may soon be one: a group of them is named as well as can be known.
   */
  readonly specUnread?: true;
  /** What people did about its items, for the groups several harnesses share. */
  readonly overlays: Readonly<Record<string, ItemOverlay>>;
  /** The member reading, whose own snoozes hide an item. */
  readonly viewer?: string;
};

/** How one harness is read for a list. */
export type ItemContext = {
  readonly harness: string;
  readonly dir: string;
  readonly now: number;
  /** Bodies (tool input, review excerpts) only for a caller who may read the content. */
  readonly content: boolean;
  /**
   * Whether this caller may read what a conversation says, asked before one is quoted to a
   * content reader; `undefined` is one whose id is not known, which could be any. Absent
   * means shown.
   */
  readonly sessionShown?: (session: string | undefined) => boolean;
  /**
   * Whether this caller may read what a parked request's conversation and run wrote, asked
   * whether or not they read the content: a request that is private to them is allowed once,
   * never from now on. Absent, every request counts as private.
   */
  readonly requestShown?: (
    request: Pick<ApprovalFact, "id" | "runId" | "sessionId" | "sensitivity">,
  ) => boolean;
  readonly freshness: AttentionFreshness;
  /**
   * Whether the read of its run ledger ended before the ledger did; a caller that does not
   * know leaves it out, and a read that is stale then counts as one.
   */
  readonly runsBehind?: boolean;
  /** The member reading, as a stored actor: their own snoozes hide an item from them. */
  readonly viewer?: string;
};
