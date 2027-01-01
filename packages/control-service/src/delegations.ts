/**
 * The delegation service: an owner's rule that lets the control plane resolve one narrow
 * kind of `ship` decision on the owner's behalf (#517, #513, module brief 325).
 *
 * - **Turning a rule on is the owner's.** `enable`, `update` and `resume` need the owner's
 *   authority (`decisions.mayManageRules`), the consequences page's digest as it is now
 *   and the harness's name typed to confirm. A maintainer only `propose`s: one owner-class
 *   request the owner answers from the page. A system actor, an anonymous caller and a
 *   service credential are refused before anything is read, on a harness with or without
 *   an approver list.
 * - **A rule binds to what it was turned on under**: the active deployment's ceiling
 *   digest and policy revision. A rule is read only from records: the ceiling only from
 *   the active deployment, never the saved spec.
 * - **Applying a rule** (`apply`, one pass) never runs on a read. It resolves a pending
 *   decision only when the rule is active, bound and in scope, its owner still holds the
 *   owner's authority, the operator lets work in, every gate the action requires passed
 *   for the exact revision, and the rule's cap and one-at-a-time condition hold. The
 *   rollback plan is written before anything acts, the decision is taken through the
 *   same first-decision-wins claim a person's takes, and the action runs as a receipted
 *   command under the rule's authority. The effect re-checks everything, uncached.
 * - **Every write** goes through the harness's control lock (`casAppend`), never the
 *   mutating lease, so a revoke or a pause lands at once even while an eval runs.
 * - **Reads** (`list`, `get`, `preview`) take no lock and write nothing: `preview` reads
 *   the digest key and never creates it.
 *
 * Nothing is delegable until an area registers an action (`DelegatedAction`): with none,
 * every request to turn a rule on answers `unsupported`.
 */
import { createHash } from "node:crypto";
import {
  BOOTSTRAP_PRINCIPAL,
  type LocalIdentity,
  loadAccessSnapshot,
} from "@crewhaus/access-control";
import {
  type CommandReceipt,
  type DelegationAction,
  type DelegationList,
  type DelegationLogLine,
  type DelegationLogView,
  type DelegationPage,
  type DelegationRevisionView,
  type DelegationRuleRow,
  type DelegationRuleView,
  type DelegationSubject,
  type DelegationTerms,
  type DelegationTermsRequest,
  HARNESS_ID_RE,
  LIVE_RULE_STATES,
  type SuspendReason,
  canonicalJson,
  isId,
  isRef,
  memberMayDecide,
  mintId,
  parseActor,
  verifyDecision,
} from "@crewhaus/control-contract";
import {
  type ConsequenceCommand,
  type ConsequenceLine,
  type EffectiveRuleState,
  type GateId,
  type GateVerdict,
  type Watch,
  authorizeDelegated,
  commandLineOf,
  decidedByText,
  effectiveRuleState,
  isSuspendReason,
  normalizeRuleTerms,
  renderConsequences,
  ruleLabelOf,
  ruleTermsProblem,
} from "@crewhaus/control-contract/delegation";
import {
  type ActionDecisionRow,
  type ApproverRead,
  CONSEQUENCES_LABEL,
  DELEGATION_HOST_LABEL,
  DELEGATION_TERMS_LABEL,
  type LedgerRecord,
  PROPOSAL_TTL_MS,
  type ProposalRow,
  actionDecisionOverdue,
  actionDecisionState,
  appendDelegationLog,
  casAppendForLine,
  casAppendForLineLocked,
  casAppendLocked,
  claimedLog,
  createApproverReader,
  createDelegationReader,
  decisionsLedger,
  delegationRuleOf,
  delegationsLedger,
  endedWatches,
  ensureDigestKey,
  foldStanding,
  intakeVerdict,
  keyedDigest,
  ledgerAppendRefusal,
  logComplete,
  openActionDecisionLocked,
  openClaims,
  pauseOfEnd,
  proposalState,
  readActionDecisions,
  readDelegationLog,
  readDelegations,
  readDeployments,
  readDigestKey,
  readPage,
  readProposals,
  refreshOperatorRecord,
  rollbackPauseOf,
  ruleUses,
  withDelegationLog,
  withLedgerLock,
  withLedgerLockOrRefusal,
  writeOwedMoves,
} from "@crewhaus/control-records";
import type { SafeFsFailure } from "@crewhaus/tool-safety/fs";
import { shipDecisionPolicy } from "./agreement";
import { type Commands, type SettleAnswer, receiptOf } from "./commands";
import type { DecisionActor, Decisions } from "./decisions";
import { isServiceActor } from "./deployments";
import type {
  AuditSinkFor,
  DelegatedAction,
  DelegatedActionScope,
  DelegationAuditRecord,
  Executor,
  ExecutorContext,
  PendingRollback,
  RetireRevoker,
  RollbackState,
  Settlement,
} from "./executor";
import { commandsLedgerOf } from "./ledgers";
import { outcomeOf } from "./refusal";
import { isSpent, notDecided, notSpent } from "./unwritten";

const DAY_MS = 86_400_000;
/**
 * How long a grant that is handed to its executor waits for the spend before a pass takes it for
 * not carried out: the effect runs only after the spend.
 */
export const UNANSWERED_MS = 10 * 60_000;
/** The window a consequences page's evidence counts over. */
const EVIDENCE_DAYS = 30;
/** A view of the application log reads at most this many lines. */
const LOG_VIEW_LINES = 2000;
/** A rule's history, as `get` shows it, reads at most this many rows. */
const HISTORY_ROWS = 500;

/** Said on every read: where rules are applied, and what happens otherwise. */
export const APPLY_NOTE =
  "Rules are applied while Home is running and whenever `crewhaus delegations apply` runs. Otherwise these decisions wait for a person.";

/** What turning a rule on answers when no registered action serves it. */
export const NOTHING_DELEGABLE = "Nothing can be delegated this way yet.";

/** What a page that cannot be drawn for this harness answers, in place of the reason. */
export const PAGE_UNBUILDABLE = "This page could not be built for this harness.";

/** What a harness whose active agreement allows no delegation answers. */
export const NOT_ALLOWED =
  "Nothing can be delegated on this harness yet. Its agreement doesn't allow it.";

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

/** The harness a call is about: its live directory, its id, and the name a person types. */
export type DelegationHarness = {
  readonly dir: string;
  readonly id: string;
  readonly name?: string;
};

export type DelegationRefusal = {
  readonly ok: false;
  readonly code:
    | "forbidden"
    | "invalid"
    | "unsupported"
    | "not-allowed"
    | "precondition-failed"
    | "not-found"
    | "conflict"
    | "already-decided"
    | "unavailable";
  readonly reason: string;
  /** The permission the caller lacks. */
  readonly needs?: string;
  /** The page as it is now, on a stale digest. */
  readonly page?: DelegationPage;
};

export type DelegationWrite = {
  readonly ok: true;
  readonly rule?: DelegationRuleRow;
  readonly rules?: readonly DelegationRuleRow[];
  readonly view?: DelegationRuleView;
  readonly proposal?: string;
};

export type PreviewAnswer =
  | { readonly ok: true; readonly page: DelegationPage }
  | DelegationRefusal;

export type ApplySummary = {
  /** Whether the pass found anything to do; nothing is written when it did not. */
  readonly ran: boolean;
  /** The receipt the pass's writes name. */
  readonly cmd?: string;
  readonly decided: number;
  readonly refused: number;
  readonly notApplied: number;
  readonly suspended: number;
  readonly ended: number;
  readonly watchesStarted: number;
  readonly rolledBack: number;
  readonly rollbackFailed: number;
  readonly kept: number;
  /**
   * The rules whose newest move can't be read, when there are any: none of them allows anything,
   * and none that was due to end was ended.
   */
  readonly unread?: readonly string[];
  /** Why the pass could not run, when it could not. */
  readonly reason?: string;
};

export type DelegationDetailAnswer =
  | {
      readonly ok: true;
      readonly detail: {
        readonly rule: DelegationRuleView;
        readonly terms: DelegationTerms;
        readonly revisions: readonly DelegationRevisionView[];
        readonly log: readonly DelegationLogView[];
        readonly truncated?: { readonly reason: string; readonly verb?: string };
      };
    }
  | DelegationRefusal;

/** What the v1 list and the CLI show, before the transport adds its cursor. */
export type DelegationListing = Omit<DelegationList, "snapshotAt"> & {
  /** What could not be read, one sentence each. */
  readonly unreadable: readonly string[];
};

type Write<T> = T & { readonly actor: DecisionActor; readonly cmd: string };

export type Delegations = {
  list(harness: DelegationHarness): DelegationListing;
  get(harness: DelegationHarness, rule: string): DelegationDetailAnswer;
  preview(
    harness: DelegationHarness,
    request: {
      readonly action: DelegationAction;
      readonly terms?: DelegationTermsRequest;
      /** A request that waits: the page answers it, drawn from the terms it asked for. */
      readonly proposal?: string;
    },
  ): Promise<PreviewAnswer>;
  enable(
    harness: DelegationHarness,
    request: Write<{
      readonly action: DelegationAction;
      readonly terms?: DelegationTermsRequest;
      readonly consequencesDigest: string;
      readonly confirm: string;
      readonly proposal?: string;
    }>,
  ): Promise<DelegationWrite | DelegationRefusal>;
  propose(
    harness: DelegationHarness,
    request: Write<{ readonly action: DelegationAction; readonly terms?: DelegationTermsRequest }>,
  ): Promise<DelegationWrite | DelegationRefusal>;
  /** The page a change or a resume confirms, for a rule that exists. A read. */
  previewRule(
    harness: DelegationHarness,
    request: {
      readonly rule: string;
      readonly mode: "change" | "resume";
      readonly terms?: DelegationTermsRequest;
    },
  ): Promise<PreviewAnswer>;
  update(
    harness: DelegationHarness,
    request: Write<{
      readonly rule: string;
      readonly expect: number;
      readonly terms?: DelegationTermsRequest;
      readonly consequencesDigest: string;
      readonly confirm: string;
    }>,
  ): Promise<DelegationWrite | DelegationRefusal>;
  pause(
    harness: DelegationHarness,
    request: Write<{ readonly rule: string; readonly reason?: "paused-by-member" }>,
  ): Promise<DelegationWrite | DelegationRefusal>;
  resume(
    harness: DelegationHarness,
    request: Write<{
      readonly rule: string;
      readonly expect: number;
      readonly consequencesDigest: string;
      readonly confirm: string;
    }>,
  ): Promise<DelegationWrite | DelegationRefusal>;
  revoke(
    harness: DelegationHarness,
    request: Write<
      | { readonly rule: string; readonly expect?: number; readonly all?: false }
      | { readonly all: true; readonly rule?: undefined; readonly expect?: undefined }
    >,
  ): Promise<DelegationWrite | DelegationRefusal>;
  /** One pass of the sweep. Never called by a read. */
  apply(
    harness: DelegationHarness,
    options: { readonly appliedBy: string; readonly cmd?: string },
  ): Promise<ApplySummary>;
  /** End a watch by hand: the action stays as it is. */
  keepWatch(
    harness: DelegationHarness,
    request: Write<{ readonly watch: string }>,
  ): Promise<DelegationWrite | DelegationRefusal>;
};

export type DelegationsDeps = {
  readonly hangarRoot: string;
  readonly identity: LocalIdentity;
  readonly now: () => number;
  readonly decisions: Decisions;
  readonly commands: Pick<Commands, "submit"> & {
    /**
     * Move an `accepted` receipt this service wrote to its final state. A refused settle
     * leaves the receipt `accepted`, for recovery.
     */
    readonly settle?: (
      ledger: { readonly harness: string },
      id: string,
      settlement: Settlement,
    ) => Promise<SettleAnswer>;
  };
  /** The actions this composition serves (`delegatedActions(areas)`). */
  readonly actions: readonly DelegatedAction[];
  /**
   * Who may decide on a harness, for the pass and the rule writes: under Home, Home's own
   * records. Without one, the harness's projection through a short per-path cache by the
   * service's clock. The effect never reads through it: it reads the head's own reader on
   * the executor's context, uncached.
   */
  readonly approvers?: (harnessDir: string) => ApproverRead;
  /** The harness's audit log, where one is configured: a record beside each rule write. */
  readonly audit?: AuditSinkFor;
};

// ---------------------------------------------------------------------------
// Records the service reads
// ---------------------------------------------------------------------------

/** The active deployment's delegation ceiling, its digest and its policy revision. */
export type ActiveCeiling = {
  readonly raw: Readonly<Record<string, unknown>>;
  readonly maxDays: number;
  readonly digest: string;
  readonly policyRevision: string;
};

export type CeilingRead =
  | { readonly state: "none" }
  | { readonly state: "unreadable"; readonly reason: string }
  | { readonly state: "present"; readonly ceiling: ActiveCeiling };

/** `sha256:` over a ceiling's canonical JSON: what a rule binds to. */
export function ceilingDigestOf(ceiling: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(ceiling), "utf8").digest("hex")}`;
}

/**
 * The ceiling as the active deployment's record holds it, parsed: `maxDays` a whole
 * number from 1 to 90; every other member passed to the action that reads it.
 */
export function ceilingOf(
  record: Readonly<Record<string, unknown>> | undefined,
): ActiveCeiling | undefined {
  const raw = record?.["delegation"];
  const policyRevision = record?.["policyRevision"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  if (typeof policyRevision !== "string" || policyRevision === "") return undefined;
  const maxDays = (raw as Record<string, unknown>)["maxDays"];
  if (!Number.isSafeInteger(maxDays) || (maxDays as number) < 1 || (maxDays as number) > 90) {
    return undefined;
  }
  return {
    raw: raw as Readonly<Record<string, unknown>>,
    maxDays: maxDays as number,
    digest: ceilingDigestOf(raw),
    policyRevision,
  };
}

/** The ceiling of the harness's active deployment only: a prepared one allows nothing. */
export function activeCeiling(harnessDir: string): CeilingRead {
  const read = readDeployments(harnessDir);
  if (read.state === "unreadable") return { state: "unreadable", reason: read.reason };
  if (read.state === "absent" || read.active === undefined) return { state: "none" };
  const ceiling = ceilingOf(read.active);
  return ceiling === undefined ? { state: "none" } : { state: "present", ceiling };
}

/**
 * Whether a rule's enabling owner still holds the owner's authority: with no approver
 * list the harness is single-owner, so yes; with one, by it, now; with one that cannot be
 * read, could not tell (`undefined`).
 */
export function ownerHolds(read: ApproverRead, owner: string, now: number): boolean | undefined {
  if (read.state === "absent") return true;
  if (read.state !== "present") return undefined;
  return memberMayDecide(read.projection, owner, "owner", now);
}

const isLive = (state: string): boolean => (LIVE_RULE_STATES as readonly string[]).includes(state);

const iso = (ms: number): string => new Date(ms).toISOString();

const dayOf = (ms: number): string => iso(ms).slice(0, 10);

function lockRefused(
  answer: unknown,
): answer is { readonly code: string; readonly reason: string } {
  return typeof answer === "object" && answer !== null && "code" in answer && "path" in answer;
}

function refusal(
  code: DelegationRefusal["code"],
  reason: string,
  extra: Partial<Pick<DelegationRefusal, "needs" | "page">> = {},
): DelegationRefusal {
  return { ok: false, code, reason, ...extra };
}

/** A rule's row without the keys a later row must not inherit. */
function carried(rule: DelegationRuleRow): DelegationRuleRow {
  const { reason: _reason, ...rest } = rule;
  return rest as DelegationRuleRow;
}

/**
 * The rule as a list shows it, from its row and its application lines: its uses and state
 * count every claimed use, and its last action is the last one that acted.
 */
export function ruleViewOf(
  rule: DelegationRuleRow,
  lines: readonly DelegationLogLine[],
  now: number,
): DelegationRuleView {
  const uses = ruleUses(claimedLog(lines), rule.id);
  const state = effectiveRuleState(rule, now, uses);
  let last: DelegationLogLine | undefined;
  for (const line of lines) if (line.event === "acted" && line.rule === rule.id) last = line;
  return {
    id: rule.id,
    action: rule.action,
    state: state.state,
    revision: rule.revision,
    label: ruleLabelOf(rule.action),
    endsAt: rule.expiresAt,
    uses,
    ...(rule.maxUses !== undefined ? { maxUses: rule.maxUses } : {}),
    ...(last !== undefined
      ? {
          lastAction: {
            at: last.at,
            ...(last.decision !== undefined ? { decision: last.decision } : {}),
            ...(last.cmd !== undefined ? { cmd: last.cmd } : {}),
          },
        }
      : {}),
    ...(state.state === "suspended" && isSuspendReason(rule.reason)
      ? { suspendedReason: rule.reason }
      : {}),
  };
}

/** A receipt in the harness's own ledger, as its newest move leaves it now; `undefined`: none. */
export function readReceipt(harnessDir: string, id: string): CommandReceipt | undefined {
  const fold = foldStanding(commandsLedgerOf(harnessDir));
  if (!fold.ok) return undefined;
  const found = fold.objects.get(id);
  return found === undefined ? undefined : receiptOf(found.record);
}

/** The application lines, whole, for a write; a read that cannot be made reads as none. */
function wholeLog(harnessDir: string): DelegationLogLine[] {
  const read = readDelegationLog(harnessDir);
  return read.state === "present" ? [...read.lines] : [];
}

/** A subject's revision as an application line may hold it. */
const REVISION_TEXT_RE = /^[A-Za-z0-9:_.-]{1,200}$/;

/** A verdict as the log keeps it: ids, codes and times only, whatever a gate answered. */
function gateLine(verdict: GateVerdict): NonNullable<DelegationLogLine["gates"]>[number] {
  const time = (value: unknown, fallback: string): string =>
    typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : fallback;
  return {
    gate: verdict.gate,
    outcome: verdict.outcome,
    boundTo:
      typeof verdict.boundTo === "string" && REVISION_TEXT_RE.test(verdict.boundTo)
        ? verdict.boundTo
        : "unreadable",
    evidence: (Array.isArray(verdict.evidence) ? verdict.evidence : []).filter(isRef).slice(0, 20),
    at: time(verdict.at, iso(0)),
    freshUntil: time(verdict.freshUntil, iso(0)),
    ...(typeof verdict.reason === "string" && /^[a-z][a-z0-9_-]{0,47}$/.test(verdict.reason)
      ? { reason: verdict.reason }
      : {}),
  };
}

/** What the effect, the sweep and a gate are shown about a harness. */
function ctxOf(harnessDir: string, now: number, hangarRoot: string | undefined) {
  return { harnessDir, now, ...(hangarRoot !== undefined ? { hangarRoot } : {}) };
}

/** What a refusal at the effect supersedes the grant with, and what its line says. */
function effectRefusal(verdict: ReturnType<typeof verifyDecision>): {
  readonly supersede?: "rule-revoked" | "revision-changed";
  readonly reason: string;
} {
  if (verdict.ok) return { reason: "rule-revoked" };
  if (verdict.reason === "revision-changed") {
    return { supersede: "revision-changed", reason: "revision-changed" };
  }
  if (verdict.reason === "decider-not-authorized")
    return { supersede: "rule-revoked", reason: "rule-revoked" };
  if (verdict.reason === "expired") return { reason: "decision-expired" };
  return { reason: "already-spent" };
}

/** A decision row as `verifyDecision` reads it. */
function recordViewOf(row: ActionDecisionRow) {
  return {
    id: row.id,
    createdAt: row.createdAt,
    kind: row.kind,
    actionClass: row.actionClass,
    expiresAt: row.expiresAt,
    requiredClass: row.requiredClass,
    subject: row.subject,
    ...(row.decision !== undefined ? { decision: row.decision } : {}),
    ...(row.decidedAt !== undefined ? { decidedAt: row.decidedAt } : {}),
    ...(row.decidedByPrincipal !== undefined ? { decidedByPrincipal: row.decidedByPrincipal } : {}),
    ...(row.resolvedBy !== undefined ? { resolvedBy: row.resolvedBy } : {}),
    ...(row.delegation !== undefined ? { delegation: row.delegation } : {}),
    ...(row.appliedBy !== undefined ? { appliedBy: row.appliedBy } : {}),
    ...(row.consumedAt !== undefined ? { consumedAt: row.consumedAt } : {}),
    ...(row.supersededBy !== undefined ? { supersededBy: row.supersededBy } : {}),
  };
}

/** The decision a receipt's target names, when it names one. */
function decisionOfTarget(target: string): string | undefined {
  const parts = target.split("/");
  return parts.length === 3 && parts[1] === "decision" && isId("dec", parts[2])
    ? parts[2]
    : undefined;
}

/** The command a rollback receipt's target names: the action's own receipt. */
function commandOfTarget(target: string): string | undefined {
  const parts = target.split("/");
  return parts.length === 3 && parts[1] === "cmd" && isId("cmd", parts[2]) ? parts[2] : undefined;
}

/** `{policy}` for a fresh ship decision under the active agreement, or nothing. */
export function withShipPolicy(harnessDir: string): { readonly policy?: OpenActionDecisionPolicy } {
  const policy = shipDecisionPolicy(harnessDir);
  return policy === undefined ? {} : { policy };
}

type OpenActionDecisionPolicy = NonNullable<
  Parameters<typeof openActionDecisionLocked>[1]["policy"]
>;

/**
 * Supersede a grant that is not carried out, and ask again in its place: a fresh pending decision
 * for the same subject, at its current revision when it is known. A person decides it, or a rule
 * that still applies. Both are one step under the control lock, so that of two callers one asks
 * again. While the new decision can't be written down, nothing is changed and the grant is kept: the
 * next pass asks again for one that nobody carried out. A decision that is spent stays so, and is
 * asked again once.
 */
export async function reask(
  harnessDir: string,
  row: ActionDecisionRow,
  reason:
    | "rule-revoked"
    | "revision-changed"
    | "paused"
    | "re-asked"
    | "budget"
    | "decider-revoked",
  revision: string | undefined,
  now: number,
): Promise<string | undefined> {
  const ledger = decisionsLedger(harnessDir);
  const fresh: Parameters<typeof openActionDecisionLocked>[1] = {
    kind: row.kind,
    subject: {
      ref: row.subject.ref,
      revision:
        revision !== undefined && REVISION_TEXT_RE.test(revision) ? revision : row.subject.revision,
    },
    requiredClass: row.requiredClass,
    proposedBy: row.proposedBy,
    now,
    // The active agreement's deadline for ship decisions, when it declares one.
    ...withShipPolicy(harnessDir),
  };
  const end = (ended: ActionDecisionRow, by?: string) =>
    casAppendLocked(ledger, ended.id, ended.state, {
      ...ended,
      state: "superseded",
      supersededAt: iso(now),
      supersededReason: reason,
      ...(by !== undefined ? { supersededBy: by } : {}),
    } as unknown as LedgerRecord);
  try {
    const asked = await withLedgerLock(ledger, async () => {
      const read = readActionDecisions(harnessDir);
      const rows = read.state === "present" ? read.rows : [];
      // What was last done with it is not known: it is left as it is.
      if (read.state === "present" && read.unread?.has(row.id)) return undefined;
      const at = rows.findIndex((r) => r.id === row.id);
      if (rows[at]?.state !== row.state) return undefined;
      const spent = row.state === "consumed";
      if (spent && rows.slice(at + 1).some((r) => sameQuestion(r, row))) return undefined;
      const opened = await openActionDecisionLocked(harnessDir, fresh);
      if (!opened.ok) return undefined;
      if (spent || isSpent(await end(row, opened.row.id))) return opened.row.id;
      // The one it replaces could not be ended, so it is not replaced.
      await end(opened.row);
      return undefined;
    });
    return typeof asked === "string" ? asked : undefined;
  } catch {
    // The lock can't be taken now: nothing is changed.
    return undefined;
  }
}

/**
 * Whether a rule spent a grant on this subject at this revision and the action did not
 * happen: a person decides it from there, until the subject has another revision.
 */
const triedBefore = (
  lines: readonly DelegationLogLine[],
  subject: ActionDecisionRow["subject"],
): boolean =>
  lines.some(
    (line) =>
      line.event === "refused" &&
      line.reason === "effect-failed" &&
      line.subject?.ref === subject.ref &&
      line.subject.revision === subject.revision,
  );

/** Whether two decisions are about the same thing at the same revision. */
const sameQuestion = (a: ActionDecisionRow, b: ActionDecisionRow): boolean =>
  a.kind === b.kind && a.subject.ref === b.subject.ref && a.subject.revision === b.subject.revision;

/**
 * One content-free record in the harness's audit log, where it has one: ids, codes and
 * counts, never a subject, a path or text. A sink that fails never stops the write it sits
 * beside.
 */
export async function auditDelegation(
  sink: AuditSinkFor | undefined,
  harnessDir: string,
  record: DelegationAuditRecord,
): Promise<void> {
  try {
    await sink?.(harnessDir)?.append(record);
  } catch {
    // The rule's own record is the authority; its audit copy is best effort.
  }
}

/**
 * Whether an intake verdict is closed by the budget alone: nothing an operator did. A
 * decision re-asked for it says `budget`, and it still fails closed.
 */
function budgetOnly(operator: ReturnType<typeof intakeVerdict>): boolean {
  return (
    operator.state === "closed" &&
    operator.reasons.length > 0 &&
    operator.reasons.every((r) => r.kind === "budget")
  );
}

/**
 * Whether the operator holds a harness's work back now, read uncached: paused, disabled, or a
 * record that can't be read. A stop of the budget alone is none.
 *
 * First consumer: the merges a person approved, which Home carries out later on its own.
 */
export function operatorHolds(harnessDir: string): boolean {
  const operator = intakeVerdict(harnessDir, { read: refreshOperatorRecord });
  return operator.state !== "open" && !budgetOnly(operator);
}

/**
 * The code every delegated action's executor runs first, around the action's own effect.
 * It reads the subject's current revision on its host first. Then, holding the
 * application log's lock over the log read whole, it reads the rule, the decision, the
 * active deployment, the operator record and the approver list, uncached, checks the
 * grant with `verifyDecision`'s delegated branch, the use cap and the one-at-a-time
 * condition, every claimed use counted (`claimedLog`), that no rollback which pauses the
 * rule began, and that no rule tried this subject
 * at this revision and did not get it done, and writes its own `decided` line
 * as the claim in the same step: two effects at once never both pass a cap of one, and a
 * revoke, a pause or a change to the rule that lands before the claim wins. Any failure
 * leaves the grant unspent: it is logged `refused`, superseded where a person must now
 * decide, and asked again. A decision or rule the receipt names that is not on record is
 * logged `refused` too. A decision that already holds an open claim is that claim's to
 * settle: nothing is written for it and nothing acts. Otherwise the grant is consumed,
 * the effect runs, and `acted` is logged with the command's id, which opens the watch. An
 * effect whose outcome is unknown is logged `outcome-unknown`, and its claim keeps
 * counting until a later `acted` or `refused` line of the same command settles it.
 *
 * First consumers: the areas that register a delegated action.
 */
export function delegatedExecutor(
  action: Pick<DelegatedAction, "currentRevision" | "oneAtATime" | "rollbackKind">,
  run: (ctx: ExecutorContext, decision: ActionDecisionRow) => Promise<Settlement>,
): Executor {
  return async (ctx) => {
    const { receipt, harnessDir } = ctx;
    const now = ctx.now();
    const authority = receipt.authority;
    const decisionId = decisionOfTarget(receipt.target);
    if (authority?.kind !== "delegation" || decisionId === undefined) {
      return { state: "rejected", outcome: outcomeOf("forbidden") };
    }
    /** The decision row as last read: what a line says about its subject. */
    let known: ActionDecisionRow | undefined;
    /** One line about this decision under the receipt's authority. */
    const lineOf = (event: DelegationLogLine["event"], reason?: string): DelegationLogLine => ({
      v: 1,
      at: iso(ctx.now()),
      event,
      rule: authority.rule,
      revision: authority.revision,
      decision: decisionId,
      ...(known !== undefined ? { subject: known.subject } : {}),
      cmd: receipt.id,
      ...(known?.appliedBy !== undefined ? { appliedBy: known.appliedBy } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    /** Append one line of this claim's own, after it landed; `true` only when it is on disk. */
    const log = async (event: DelegationLogLine["event"], reason?: string): Promise<boolean> => {
      try {
        return (await appendDelegationLog(harnessDir, lineOf(event, reason))).ok;
      } catch {
        return false;
      }
    };
    type Why = { readonly supersede?: Parameters<typeof reask>[2]; readonly reason: string };
    /**
     * Under the log's lock: nothing for a decision another command already claimed (that
     * claim is settled by its own executor), otherwise the line `decide` answers, from the
     * rows as they are inside the lock.
     */
    type Section =
      | { readonly ok: false }
      | { readonly ok: true; readonly held: true }
      | {
          readonly ok: true;
          readonly held?: undefined;
          readonly why?: Why;
          readonly landed: boolean;
          readonly row?: ActionDecisionRow;
        };
    const section = async (
      decide: (lines: readonly DelegationLogLine[]) => {
        readonly why?: Why;
        readonly row?: ActionDecisionRow;
      },
    ): Promise<Section> => {
      try {
        const answer = await withDelegationLog(
          harnessDir,
          ({ lines, append, complete }): Section => {
            // A log with a segment that cannot be read may hide a claimed use: nothing is
            // claimed and nothing runs, and the decision goes back to a person.
            if (!complete) return { ok: false };
            if (openClaims(lines).has(decisionId)) return { ok: true, held: true };
            const { why, row } = decide(lines);
            const written = append(
              why !== undefined ? lineOf("refused", why.reason) : lineOf("decided"),
            );
            return {
              ok: true,
              ...(why !== undefined ? { why } : {}),
              landed: written.ok,
              ...(row !== undefined ? { row } : {}),
            };
          },
        );
        return answer.ok ? answer : { ok: false };
      } catch {
        return { ok: false };
      }
    };
    /** A decision or rows to act under, read now and uncached. */
    const rowsNow = () => {
      const decisions = readActionDecisions(harnessDir);
      const rules = readDelegations(harnessDir);
      return {
        row:
          decisions.state === "present"
            ? decisions.rows.find((r) => r.id === decisionId)
            : undefined,
        rule:
          rules.state === "present" ? rules.rows.find((r) => r.id === authority.rule) : undefined,
      };
    };
    const first = rowsNow();
    known = first.row;
    if (first.row === undefined || first.rule === undefined) {
      // A decision or a rule that cannot be read is not one to act under: a person decides.
      const refused = await section(() =>
        first.row === undefined
          ? { why: { reason: "decision-missing" } }
          : { why: { supersede: "rule-revoked", reason: "rule-revoked" }, row: first.row },
      );
      if (refused.ok && refused.held !== true && refused.row?.state === "granted") {
        await reask(harnessDir, refused.row, "rule-revoked", undefined, now);
      }
      return {
        state: "rejected",
        outcome: outcomeOf(refused.ok && refused.held === true ? "conflict" : "not_found"),
      };
    }
    // The one slow read, the subject's revision on its host, comes before any check: the
    // check reads every record again under the log's lock.
    let subjectRevision: string | undefined;
    try {
      subjectRevision = await action.currentRevision(
        first.row.subject,
        ctxOf(harnessDir, now, ctx.hangarRoot),
      );
    } catch {
      subjectRevision = undefined;
    }
    // The check and the claim are one step under the log's lock, over the rule, the
    // decision, the deployment, the operator record and the approver list as they are
    // inside it: a revoke, a pause or a change that lands first always wins. Nothing in it
    // runs a gate, reads the host or acts.
    const claim = await section((lines) => {
      const { row, rule } = rowsNow();
      if (row === undefined) return { why: { reason: "decision-missing" } };
      known = row;
      if (rule === undefined) {
        return { why: { supersede: "rule-revoked", reason: "rule-revoked" }, row };
      }
      const ceiling = activeCeiling(harnessDir);
      const bound =
        ceiling.state === "present" &&
        ceiling.ceiling.digest === rule.ceilingDigest &&
        ceiling.ceiling.policyRevision === rule.policyRevision &&
        row.delegation?.rule === authority.rule &&
        row.delegation.revision === authority.revision;
      const operator = intakeVerdict(harnessDir, { read: refreshOperatorRecord });
      // Who may decide, as the head reads it (Home's own records under Home), now.
      const holdsNow = ownerHolds(
        (ctx.approvers ?? createApproverReader())(harnessDir),
        rule.owner,
        now,
      );
      const view = claimedLog(lines);
      const state = effectiveRuleState(rule, now, ruleUses(view, rule.id));
      const stands =
        bound &&
        !owesPause(rule, rollbackPauseOf(lines, rule.id)?.since) &&
        !owesPause(rule, rollbackGivenAt(harnessDir, lines, rule.id, action.rollbackKind));
      const verdict = verifyDecision({
        decision: recordViewOf(row),
        consumer: { runId: "", resumeScope: "" },
        approvers: { state: "absent" },
        now,
        delegation: {
          ruleState: stands ? state : { state: "suspended", revision: state.revision },
          ownerHolds: holdsNow,
          subjectRevision,
        },
      });
      // One at a time, by the log as it is now: an action another decision claimed counts.
      let alone = false;
      try {
        alone = action.oneAtATime(view, row.subject) === true;
      } catch {
        alone = false;
      }
      const why: Why | undefined =
        operator.state !== "open"
          ? budgetOnly(operator)
            ? { supersede: "budget", reason: "budget" }
            : { supersede: "paused", reason: "paused" }
          : !verdict.ok
            ? verdict.reason === "decider-not-authorized" &&
              stands &&
              holdsNow === true &&
              state.state === "exhausted"
              ? // The rule stands and its uses are spent: a person decides this one.
                { supersede: "re-asked", reason: "uses-exhausted" }
              : effectRefusal(verdict)
            : triedBefore(lines, row.subject)
              ? { supersede: "re-asked", reason: "already-tried" }
              : !alone
                ? { supersede: "re-asked", reason: "one-at-a-time" }
                : undefined;
      return { ...(why !== undefined ? { why } : {}), row };
    });
    if (!claim.ok || claim.held === true || !claim.landed) {
      // Nothing was claimed: nothing is spent and nothing acts. A decision another command
      // claimed is that command's to settle; any other one the pass hands back to a person.
      return {
        state: "rejected",
        outcome: outcomeOf(claim.ok && claim.held === true ? "conflict" : "unavailable"),
      };
    }
    const why = claim.why;
    const row = claim.row;
    if (why !== undefined || row === undefined) {
      if (why?.supersede !== undefined && row?.state === "granted") {
        await reask(harnessDir, row, why.supersede, subjectRevision, now);
      }
      return {
        state: "rejected",
        outcome: outcomeOf(row === undefined ? "not_found" : "conflict"),
      };
    }
    const consumed = await casAppendForLine(decisionsLedger(harnessDir), row.id, "granted", {
      ...row,
      state: "consumed",
      consumedAt: iso(now),
    } as unknown as LedgerRecord);
    if (!isSpent(consumed)) {
      // The use is given back. A grant that could not be spent is asked again by the next pass that
      // finds its decisions can be written.
      await log("refused", consumed.ok ? "already-spent" : "not-dispatched");
      return notSpent(consumed, receipt.kind, row.subject.ref);
    }
    let settle: Settlement;
    try {
      settle = await run(ctx, row);
    } catch {
      settle = { state: "unknown", outcome: outcomeOf("internal") };
    }
    if (settle.state === "unknown") {
      // Whether it acted is not known: the claim stays open and keeps counting.
      if (!(await log("outcome-unknown"))) {
        return {
          ...settle,
          effects: [
            ...(settle.effects ?? []),
            {
              kind: "delegation.unknown",
              status: "failed",
              note: "the action's outcome is unknown; its line in the application log could not be written",
            },
          ],
        };
      }
      return settle;
    }
    const recorded = await log(
      settle.state === "succeeded" ? "acted" : "refused",
      settle.state === "succeeded" ? undefined : "effect-failed",
    );
    if (settle.state === "succeeded") {
      await auditDelegation(ctx.audit, harnessDir, {
        event: "act",
        rule: authority.rule,
        revision: authority.revision,
        decision: decisionId,
        cmd: receipt.id,
        actor: receipt.actor,
        outcome: recorded ? "acted" : "not-recorded",
      });
    }
    if (!recorded && settle.state === "succeeded") {
      // The action ran and its record did not land: the receipt carries that as a failed
      // effect, so the missing watch and use count are on record where a person reads.
      return {
        ...settle,
        effects: [
          ...(settle.effects ?? []),
          {
            kind: "delegation.acted",
            status: "failed",
            note: "the action ran; its line in the application log could not be written",
          },
        ],
      };
    }
    return settle;
  };
}

/**
 * Whether a rule is on although a rollback that began at `since` (epoch ms) pauses it: nobody
 * wrote the rule after that. A later row is its owner's word, and stands.
 */
const owesPause = (rule: DelegationRuleRow, since: number | undefined): boolean =>
  since !== undefined && isLive(rule.state) && Date.parse(rule.at) <= since;

/**
 * When a rule's action was last given to be rolled back (epoch ms) while the log says neither that
 * the rollback is under way nor how it ended: its process stopped, or that could not be written
 * down. `undefined` when there is none; always, while the commands can't be read. They are read only
 * for a watch that is open.
 */
function rollbackGivenAt(
  harnessDir: string,
  lines: readonly DelegationLogLine[],
  rule: string,
  rollbackKind: string,
): number | undefined {
  const open = new Set(
    openWatches(lines)
      .filter(({ line }) => line.rule === rule)
      .map(({ line }) => line.cmd as string)
      .filter((cmd) => pendingRollbackOf(lines, cmd) === undefined),
  );
  if (open.size === 0) return undefined;
  const fold = foldStanding(commandsLedgerOf(harnessDir));
  if (!fold.ok) return Number.POSITIVE_INFINITY;
  let newest: number | undefined;
  for (const { record } of fold.objects.values()) {
    if (record["kind"] !== rollbackKind) continue;
    const { target, acceptedAt } = receiptOf(record);
    const cmd = commandOfTarget(target);
    const at = Date.parse(acceptedAt);
    if (cmd === undefined || !open.has(cmd) || !Number.isFinite(at)) continue;
    newest = Math.max(newest ?? at, at);
  }
  return newest;
}

const COMMIT_RE = /^[0-9a-f]{40}$/;

/**
 * The rollback under way that the log holds for a command, with when it was written down. A
 * line that does not name one whole counts as none.
 *
 * First consumers: the apply pass, and the work item's merge as a reader sees it.
 */
export function pendingRollbackOf(
  lines: readonly DelegationLogLine[],
  cmd: string,
): (PendingRollback & { readonly at: number }) | undefined {
  for (const line of lines) {
    if (line.event !== "rollback-pending" || line.cmd !== cmd) continue;
    const { pr, headSha, until: text } = line.watch ?? {};
    const until = typeof text === "string" ? Date.parse(text) : Number.NaN;
    if (!Number.isSafeInteger(pr) || (pr as number) < 1) continue;
    if (typeof headSha !== "string" || !COMMIT_RE.test(headSha)) continue;
    if (!Number.isFinite(until)) continue;
    return { pr: pr as number, headSha, until, at: Date.parse(line.at) };
  }
  return undefined;
}

/** What the claim of a rollback's last step answers. */
export type RollbackClaim = "claimed" | "over" | "unwritten";

/** Whether the last step of a command's rollback is claimed: it goes to its end from there. */
const isMerging = (lines: readonly DelegationLogLine[], cmd: string): boolean =>
  lines.some((line) => line.event === "rollback-merging" && line.cmd === cmd);

/**
 * The code every delegated rollback's executor runs first: a rollback undoes only what a
 * rule did, so the action its target names must have acted under the same rule and
 * revision the receipt's authority names. It does not ask whether the rule still applies:
 * a rollback restores a state already accepted, and outlives a pause or a revoke. A watch
 * that is over is rolled back by nobody: a member may have kept the change meanwhile.
 *
 * `run` is handed the rollback under way, when the log holds one, and answers one it started:
 * that is written down here, once for each action, before the command settles. Right before the
 * step that can't be taken back it asks `claim`, which looks for the end of the watch and writes
 * the claim down in one step under the log's lock: `over` and `unwritten` take no such step.
 * From the claim on, nobody keeps the change ({@link Delegations.keepWatch}), and the rollback
 * goes to its end.
 *
 * First consumers: the areas that register a delegated action.
 */
export function delegatedRollbackExecutor(
  run: (
    ctx: ExecutorContext,
    acted: DelegationLogLine,
    pending: PendingRollback | undefined,
    claim: () => Promise<RollbackClaim>,
  ) => Promise<Settlement & { readonly started?: PendingRollback }>,
): Executor {
  return async (ctx) => {
    const { receipt, harnessDir } = ctx;
    const authority = receipt.authority;
    const acted = commandOfTarget(receipt.target);
    if (
      authority?.kind !== "delegation" ||
      authority.clause !== "rollback" ||
      acted === undefined
    ) {
      return { state: "rejected", outcome: outcomeOf("forbidden") };
    }
    const read = readDelegationLog(harnessDir);
    const lines = read.state === "present" ? read.lines : [];
    const line = lines.find(
      (l) =>
        l.event === "acted" &&
        l.cmd === acted &&
        l.rule === authority.rule &&
        l.revision === authority.revision,
    );
    if (line === undefined) {
      // What it would undo may be in the part of the log that can't be read. The rest of that part
      // stops nothing here: `claim` takes no last step while any of it is missing.
      const isWhole = read.state !== "present" || logComplete(read.anomalies);
      return isWhole
        ? { state: "rejected", outcome: outcomeOf("not_found") }
        : { state: "unknown", outcome: outcomeOf("unavailable") };
    }
    if (endedWatches(lines).has(acted)) {
      return { state: "rejected", outcome: outcomeOf("conflict") };
    }
    /** A line of this rollback's own, about the action it undoes. */
    const lineOf = (event: DelegationLogLine["event"]): DelegationLogLine => ({
      v: 1,
      at: iso(ctx.now()),
      event,
      rule: line.rule,
      revision: line.revision,
      ...(line.decision !== undefined ? { decision: line.decision } : {}),
      ...(line.subject !== undefined ? { subject: line.subject } : {}),
      cmd: acted,
    });
    const claim = async (): Promise<RollbackClaim> => {
      try {
        const answer = await withDelegationLog(
          harnessDir,
          ({ lines: now, append, complete }): RollbackClaim => {
            if (endedWatches(now).has(acted)) return "over";
            // A log that can't be read whole may hide that a member kept the change.
            if (!complete) return "unwritten";
            // An earlier try whose answer is not known claimed it already.
            if (isMerging(now, acted)) return "claimed";
            return append(lineOf("rollback-merging")).ok ? "claimed" : "unwritten";
          },
        );
        return typeof answer === "string" ? answer : "unwritten";
      } catch {
        return "unwritten";
      }
    };
    try {
      const { started, ...settle } = await run(ctx, line, pendingRollbackOf(lines, acted), claim);
      if (started !== undefined) {
        const { pr, headSha, until } = started;
        await withDelegationLog(harnessDir, ({ lines: now, append }) => {
          if (pendingRollbackOf(now, acted) !== undefined || endedWatches(now).has(acted)) return;
          append({
            ...lineOf("rollback-pending"),
            reason: "regression",
            watch: { pr, headSha, until: iso(until) },
          });
        });
      }
      return settle;
    } catch {
      return { state: "unknown", outcome: outcomeOf("internal") };
    }
  };
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

type PageParts = {
  readonly page: DelegationPage;
  readonly terms: DelegationTerms;
  readonly ceiling: ActiveCeiling;
  readonly served: DelegatedAction;
  readonly digest?: string;
  readonly hostDigest?: string;
  readonly termsDigest?: string;
};

/** A rule write: a row built from the row it replaces, or a pass's rebuild from the current one. */
type RuleWrite =
  | { readonly from: DelegationRuleRow | null; readonly row: DelegationRuleRow }
  | {
      readonly id: string;
      readonly rebase: (current: DelegationRuleRow) => DelegationRuleRow | undefined;
    }
  /** Every rule of the harness, each as it is under the lock. */
  | { readonly every: (current: DelegationRuleRow) => DelegationRuleRow | undefined };

/** A write of rules that was refused, with the rows that stand all the same. */
type Unwritten = DelegationRefusal & { readonly stood?: readonly DelegationRuleRow[] };

/** The refusal a caller answers with: without what it kept for itself. */
function refusedAs({ stood: _stood, ...refused }: Unwritten): DelegationRefusal {
  return refused;
}

/** Why a request to the owner was not filed. */
const notFiled = (why: string): string =>
  `the request can't be written down now, so nobody was asked: ${why}`;

/** Why a new rule was not turned on: the yes to a request for it may be given already. */
const notOn = (why: string): string =>
  `the rule is not on yet, since it can't be written down now: ${why}. Turn it on again.`;

/** Why a member's keep was not taken. */
const notKept = (why: string): string =>
  `this can't be written down now, so nothing was changed: ${why}`;

const NONE_UNREAD: ReadonlyMap<string, string> = new Map();

/** Why a rule is neither shown, changed nor stopped while its newest move can't be read. */
const notKnown = (why: string): string =>
  `what was last changed about this rule can't be read, so nothing was done with it: ${why}`;

/** What stands of a write that is not done for every rule, which rules can still act, and why. */
function stoodWords(
  stood: readonly DelegationRuleRow[],
  open: readonly string[],
  why: ReadonlySet<string>,
): string {
  const [first] = stood;
  const stands =
    first === undefined
      ? undefined
      : isLive(first.state)
        ? "this is decided and that stands"
        : `${stood.length === 1 ? "the rule is stopped" : `${stood.length} rules are stopped`} and that stands: ${stood.length === 1 ? "it decides" : "they decide"} nothing from now on`;
  const still =
    open.length === 0
      ? undefined
      : `${open.join(", ")} ${open.length === 1 ? "is" : "are"} not stopped and can still act. Ask again`;
  return [stands, still, ...why].filter((part) => part !== undefined).join(". ");
}

/** Whether a rule in this state can act, or be made to act again: what stops rules ends it. */
const mayActAgain = (rule: DelegationRuleRow): boolean =>
  isLive(rule.state) || rule.state === "suspended";

/** Whether an earlier, unfinished try made this same rule: turning it on again finishes it. */
const sameRule = (earlier: DelegationRuleRow | undefined, row: DelegationRuleRow): boolean =>
  earlier !== undefined &&
  earlier.id === row.id &&
  isLive(earlier.state) &&
  earlier.decision === row.decision &&
  earlier.termsDigest === row.termsDigest;

/** Whether two reads of a rule are the same row: same state, revision, time and receipt. */
function sameRow(a: DelegationRuleRow, b: DelegationRuleRow): boolean {
  return a.state === b.state && a.revision === b.revision && a.at === b.at && a.cmd === b.cmd;
}

export function createDelegations(deps: DelegationsDeps): Delegations {
  // By the service's own clock, so a demotion is read within a second of it.
  const approvers = deps.approvers ?? createApproverReader({ now: deps.now });
  const cached = createDelegationReader({ now: deps.now });

  /** The audit record beside a rule row a person's write landed. */
  const ruleAudit = (
    dir: string,
    event: "enable" | "change" | "resume" | "revoke",
    row: DelegationRuleRow,
  ): Promise<void> =>
    auditDelegation(deps.audit, dir, {
      event,
      rule: row.id,
      revision: row.revision,
      ...(row.decision !== undefined ? { decision: row.decision } : {}),
      cmd: row.cmd,
      actor: row.by ?? row.owner,
      outcome: row.state,
    });

  const servedFor = (action: DelegationAction): DelegatedAction | undefined =>
    action === "assistant" ? undefined : deps.actions.find((a) => a.action === action);

  /** Why this caller is never the one who acts, or `undefined`. Checked before any read. */
  const personless = (actor: DecisionActor): string | undefined => {
    if (actor.kind === "anonymous") return "Only someone signed in to this Home can do this.";
    if (actor.kind !== "principal") return undefined;
    // A sweep's principal (`sys:<name>`) and anything else that is not a member is no one.
    if (
      parseActor(actor.principal)?.form === "system" ||
      (!isId("prn", actor.principal) && actor.principal !== BOOTSTRAP_PRINCIPAL)
    ) {
      return "The system never turns a delegation rule on, changes or resumes one: a person does.";
    }
    if (actor.service === true || isServiceActor(deps.hangarRoot, actor.principal)) {
      return "A service credential never manages a delegation rule: a person does.";
    }
    return undefined;
  };

  const ownerOnly = (dir: string, actor: DecisionActor): DelegationRefusal | undefined => {
    const no = personless(actor);
    if (no !== undefined) return refusal("forbidden", no, { needs: "h.standing-rule.manage" });
    return deps.decisions.mayManageRules(dir, actor)
      ? undefined
      : refusal(
          "forbidden",
          "Only this harness's owner turns a delegation rule on, changes it or ends it.",
          {
            needs: "h.standing-rule.manage",
          },
        );
  };

  /** A maintainer's act (propose, pause, keep): any local user on a single-owner harness. */
  const maintainerOnly = (
    dir: string,
    actor: DecisionActor,
    needs: string,
  ): DelegationRefusal | undefined => {
    const no = personless(actor);
    if (no !== undefined) return refusal("forbidden", no, { needs });
    const read = approvers(dir);
    if (read.state === "absent") return undefined;
    if (read.state !== "present") {
      return refusal(
        "forbidden",
        `This harness's list of who may approve cannot be read (${read.reason}); rewrite it with \`crewhaus access sync\`.`,
        { needs },
      );
    }
    const who = deps.decisions.principalOf(actor, dir);
    return who.principal !== undefined &&
      memberMayDecide(read.projection, who.principal, "maintainer", deps.now())
      ? undefined
      : refusal("forbidden", "Needs a maintainer or the owner.", { needs });
  };

  const evidenceOf = (dir: string, served: DelegatedAction, now: number) => {
    const since = now - EVIDENCE_DAYS * DAY_MS;
    const read = readActionDecisions(dir);
    let approved = 0;
    let refused = 0;
    if (read.state === "present") {
      for (const row of read.rows) {
        if (row.kind !== served.decisionKind || row.decidedByPrincipal === undefined) continue;
        const at = Date.parse(row.decidedAt ?? "");
        if (!Number.isFinite(at) || at < since) continue;
        if (row.decision === "grant") approved += 1;
        else if (row.decision === "deny") refused += 1;
      }
    }
    let rolledBack = 0;
    for (const line of wholeLog(dir)) {
      const at = Date.parse(line.at);
      if (line.event === "rolled-back" && Number.isFinite(at) && at >= since) rolledBack += 1;
    }
    return approved + refused + rolledBack === 0
      ? null
      : { days: EVIDENCE_DAYS, approved, refused, rolledBack };
  };

  /**
   * Terms a change or a request answer is drawn from: each part the request gives, and
   * the base's part where it gives none, so a part left out is kept.
   */
  const mergeTerms = (
    base: DelegationTermsRequest | undefined,
    request: DelegationTermsRequest | undefined,
  ): DelegationTermsRequest => {
    const days = request?.days !== undefined ? request.days : base?.days;
    const maxUses = request?.maxUses !== undefined ? request.maxUses : base?.maxUses;
    const scope = request?.scope !== undefined ? request.scope : base?.scope;
    return {
      ...(days !== undefined ? { days } : {}),
      ...(maxUses !== undefined ? { maxUses } : {}),
      ...(scope !== undefined ? { scope } : {}),
    };
  };

  /**
   * A request that waits for a delegation rule of this action, and the terms it asked for
   * as `propose` stored them; a refusal when there is none, or it was answered. One whose yes was
   * given and whose rule was never recorded (`owed`) is finished by turning the rule on again.
   */
  const askedOf = (
    dir: string,
    id: string,
    action: DelegationAction,
  ):
    | {
        readonly proposal: ProposalRow;
        readonly terms: DelegationTerms;
        readonly owed?: string;
      }
    | DelegationRefusal => {
    if (!isId("dec", id)) return refusal("not-found", "No request for this rule waits here.");
    const read = readProposals(dir);
    const proposal = read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
    const terms = proposal?.terms;
    if (proposal === undefined || terms?.ruleKind !== "delegate" || terms.action !== action) {
      return refusal("not-found", "No request for this rule waits here.");
    }
    if (proposal.state === "granted" && proposal.rule !== undefined) {
      const rules = readDelegations(dir);
      const whole =
        rules.state === "absent" || (rules.state === "present" && !rules.anomalies.length);
      const kept = rules.state === "present" && rules.rows.some((r) => r.id === proposal.rule);
      if (whole && !kept) return { proposal, terms: terms.terms, owed: proposal.rule };
    }
    if (proposalState(proposal, deps.now()) !== "pending") {
      return refusal("already-decided", "That request has already been answered.");
    }
    return { proposal, terms: terms.terms };
  };

  /**
   * The consequences page from the records as they are now. `key: "read"` never creates
   * the digest key (a read); `"ensure"` does (a write that binds to the digest).
   */
  const pageFor = async (
    harness: DelegationHarness,
    action: DelegationAction,
    termsRequest: DelegationTermsRequest | undefined,
    command: ConsequenceCommand,
    key: "read" | "ensure",
    endsAt?: number,
  ): Promise<PageParts | DelegationRefusal> => {
    if (action === "assistant") {
      return refusal(
        "unsupported",
        "Rules for the assistant are set up in Home's settings, not on a harness.",
      );
    }
    const served = servedFor(action);
    if (served === undefined) return refusal("unsupported", NOTHING_DELEGABLE);
    if (!HARNESS_ID_RE.test(harness.id)) {
      return refusal(
        "unavailable",
        "This harness has no id yet: register it with `crewhaus harness adopt`.",
      );
    }
    const name = harness.name;
    if (name === undefined)
      return refusal("unavailable", "This harness has no name to confirm with.");
    const read = activeCeiling(harness.dir);
    if (read.state === "unreadable") return refusal("unavailable", read.reason);
    if (read.state === "none") return refusal("not-allowed", NOT_ALLOWED);
    const { ceiling } = read;
    const scope = served.scopeOf(ceiling.raw);
    if (scope === undefined) {
      return refusal("not-allowed", "This harness's agreement doesn't allow delegating this.");
    }
    const problem = ruleTermsProblem({
      action,
      terms: termsRequest,
      ceiling: { maxDays: ceiling.maxDays },
      scopeFields: scope.fields,
    });
    if (problem !== undefined) return refusal("invalid", problem);
    const terms = normalizeRuleTerms(termsRequest, { maxDays: ceiling.maxDays });
    const now = deps.now();
    let host: readonly ConsequenceLine[];
    try {
      host = await served.previewTerms(scope, ctxOf(harness.dir, now, deps.hangarRoot));
    } catch {
      return refusal("unavailable", "What the host says about this could not be read.");
    }
    const input = {
      action,
      harness: { id: harness.id, name },
      terms,
      ceiling: { digest: ceiling.digest, policyRevision: ceiling.policyRevision },
      requiredGates: served.requiredGates,
      host,
      evidence: evidenceOf(harness.dir, served, now),
      endsOn: dayOf(endsAt ?? now + terms.days * DAY_MS),
      command,
    };
    let rendered: ReturnType<typeof renderConsequences>;
    try {
      rendered = renderConsequences(input);
    } catch {
      // The templates' own words for what went wrong stay out of the screen.
      return refusal("invalid", PAGE_UNBUILDABLE);
    }
    const keyRead =
      key === "ensure" ? await ensureDigestKey(harness.dir) : await readDigestKey(harness.dir);
    if (keyRead.state === "unreadable") return refusal("unavailable", keyRead.reason);
    const hmac = keyRead.state === "present" ? keyRead.hmac : undefined;
    const digest =
      hmac === undefined
        ? undefined
        : await keyedDigest(hmac, CONSEQUENCES_LABEL, [canonicalJson(rendered.material)]);
    if (digest !== undefined) {
      // The same page with its digest on the CLI line: the material, and so the digest,
      // do not depend on that line.
      try {
        rendered = renderConsequences({ ...input, digest });
      } catch {
        return refusal("invalid", PAGE_UNBUILDABLE);
      }
    }
    const verb = commandLineOf(rendered.argv);
    if (verb === undefined) return refusal("invalid", PAGE_UNBUILDABLE);
    const termsDigest =
      hmac === undefined
        ? undefined
        : await keyedDigest(hmac, DELEGATION_TERMS_LABEL, [canonicalJson(terms)]);
    const hostDigest =
      hmac === undefined || host.length === 0
        ? undefined
        : await keyedDigest(hmac, DELEGATION_HOST_LABEL, [
            canonicalJson(rendered.material["host"]),
          ]);
    const page: DelegationPage = {
      action,
      title: rendered.title,
      sections: rendered.sections,
      text: rendered.text,
      ...(digest !== undefined ? { consequencesDigest: digest } : {}),
      ...(digest === undefined ? { note: "Turning it on sets up this harness's key first." } : {}),
      confirmName: name,
      verb: `crewhaus ${verb}`,
    };
    return {
      page,
      terms,
      ceiling,
      served,
      ...(digest !== undefined ? { digest } : {}),
      ...(termsDigest !== undefined ? { termsDigest } : {}),
      ...(hostDigest !== undefined ? { hostDigest } : {}),
    };
  };

  /**
   * Write rule rows under the harness's control lock, each a compare-and-set against the
   * row as it is on disk now, read again under the lock and uncached. A write built from
   * a row (`from`) lands only while that row is still the current one, at the same
   * revision; a row that moved since answers `conflict`. A pass's write (`rebase`) is
   * built from the current row itself, and skipped when what it records no longer holds.
   *
   * What lets a rule act is written down or not done. What stops one is claimed whatever happens to
   * its line, for each of the rules, and a claimed stop is one every reader of the rules sees. A
   * refusal names those that stand all the same (`stood`) and those that are still on, a rule whose
   * newest move can't be read among them.
   */
  const writeRules = async (
    dir: string,
    writes: readonly RuleWrite[],
    before?: () => Promise<DelegationRefusal | undefined>,
  ): Promise<DelegationWrite | Unwritten> => {
    for (const write of writes) {
      if ("row" in write && delegationRuleOf(write.row as unknown as LedgerRecord) === undefined) {
        return refusal("invalid", "The rule would hold something a rule may not.");
      }
    }
    const answer = await withLedgerLockOrRefusal(delegationsLedger(dir), async () => {
      const first = await before?.();
      if (first !== undefined) return first;
      const read = readDelegations(dir);
      if (read.state === "unreadable") return refusal("unavailable", read.reason);
      const rows = read.state === "present" ? read.rows : [];
      const unread = (read.state === "present" ? read.unread : undefined) ?? NONE_UNREAD;
      const each = writes.flatMap((write) =>
        "every" in write
          ? [...rows.map((r) => r.id), ...unread.keys()].map((id) => ({ id, rebase: write.every }))
          : [write],
      );
      const written: DelegationRuleRow[] = [];
      const claimed: DelegationRuleRow[] = [];
      const moved: string[] = [];
      const open: string[] = [];
      const why = new Set<string>();
      for (const write of each) {
        const id = "row" in write ? write.row.id : write.id;
        const hidden = unread.get(id);
        if (hidden !== undefined) {
          if ("row" in write && isLive(write.row.state)) {
            return refusal("unavailable", notKnown(hidden));
          }
          open.push(id);
          why.add(`What was last changed about it can't be read: ${hidden}`);
          continue;
        }
        const current = rows.find((r) => r.id === id);
        let row: DelegationRuleRow;
        if ("row" in write) {
          const holds =
            write.from === null
              ? current === undefined
              : current !== undefined && sameRow(current, write.from);
          if (!holds) {
            moved.push(id);
            continue;
          }
          row = write.row;
        } else {
          if (current === undefined) continue;
          const next = write.rebase(current);
          if (next === undefined) continue;
          if (delegationRuleOf(next as unknown as LedgerRecord) === undefined) {
            return refusal("invalid", "The rule would hold something a rule may not.");
          }
          row = next;
        }
        const put = isLive(row.state) ? casAppendForLineLocked : casAppendLocked;
        const cas = await put(
          delegationsLedger(dir),
          row.id,
          current?.state ?? null,
          row as unknown as LedgerRecord,
        );
        if (!cas.ok) {
          // No line names a new rule yet, so no reader knows it: it is not on.
          if (cas.claimed === true && current !== undefined) claimed.push(row);
          else if (isLive(row.state)) {
            return refusal(
              "unavailable",
              current === undefined ? notOn(cas.reason) : notDecided(cas).reason,
            );
          } else open.push(id);
          why.add(`The record can't be written now: ${cas.reason}`);
          continue;
        }
        const earlier =
          cas.applied || cas.current === null ? undefined : delegationRuleOf(cas.current);
        if (!cas.applied && (current !== undefined || !sameRule(earlier, row))) {
          // One that another writer ended meanwhile needs no stop.
          if ("row" in write) moved.push(id);
          else if (earlier === undefined || mayActAgain(earlier)) {
            open.push(id);
            why.add("It was changed while this was being written");
          }
          continue;
        }
        written.push(earlier ?? row);
      }
      if (claimed.length + open.length + moved.length > 0) {
        const stood = [...written, ...claimed];
        return {
          ...(claimed.length + open.length > 0
            ? refusal("unavailable", stoodWords(stood, open, why))
            : refusal("conflict", "The rule changed while this was being written; read it again.")),
          ...(stood.length > 0 ? { stood } : {}),
        };
      }
      return {
        ok: true as const,
        rules: written,
        ...(written[0] !== undefined ? { rule: written[0] } : {}),
      };
    });
    return lockRefused(answer) ? refusal("unavailable", answer.reason) : answer;
  };

  const readRule = (
    dir: string,
    id: string,
  ):
    | { readonly rule: DelegationRuleRow; readonly state: EffectiveRuleState }
    | DelegationRefusal => {
    const read = readDelegations(dir);
    if (read.state === "unreadable") return refusal("unavailable", read.reason);
    const hidden = read.state === "present" ? read.unread?.get(id) : undefined;
    if (hidden !== undefined) return refusal("unavailable", notKnown(hidden));
    const rule = read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
    if (rule === undefined)
      return refusal("not-found", "This harness has no delegation rule by that id.");
    // Every claimed use counts, as the list and the effect count them.
    return {
      rule,
      state: effectiveRuleState(rule, deps.now(), ruleUses(claimedLog(wholeLog(dir)), id)),
    };
  };

  const confirmProblem = (
    harness: DelegationHarness,
    confirm: string,
  ): DelegationRefusal | undefined =>
    harness.name !== undefined && confirm === harness.name
      ? undefined
      : refusal("invalid", `Type ${harness.name ?? "the harness's name"} to confirm.`);

  // -------------------------------------------------------------------------
  // The pass
  // -------------------------------------------------------------------------

  type Plan = {
    readonly rules: DelegationRuleRow[];
    readonly lines: DelegationLogLine[];
    readonly ceiling: CeilingRead;
    /** `false` when a segment of the log could not be read: no rule applies this pass. */
    readonly complete: boolean;
  };

  const ZERO = {
    decided: 0,
    refused: 0,
    notApplied: 0,
    suspended: 0,
    ended: 0,
    watchesStarted: 0,
    rolledBack: 0,
    rollbackFailed: 0,
    kept: 0,
  };

  /**
   * Settle each claim the executor could not finish: a `decided` line no line of its own
   * command settled, and an `outcome-unknown` one, for any registered action. Its receipt
   * says how the effect ended: `succeeded` writes `acted`, `failed` or `rejected` writes
   * `refused`, each with the claim's own command, under the log's lock. A refusal says whether
   * the grant was spent on it (`effect-failed`) or not: the effect runs only after the spend, so
   * nothing was tried then (`not-dispatched`). A receipt still running, accepted or unknown
   * leaves the claim counted, unless its decision ended unspent.
   */
  const settleOpenClaims = async (dir: string, lines: DelegationLogLine[]): Promise<void> => {
    const served = new Set(deps.actions.map((a) => a.executeKind));
    const open = openClaims(lines);
    const decisions = open.size === 0 ? undefined : readActionDecisions(dir);
    const unspent = new Set(
      (decisions?.state === "present" ? decisions.rows : [])
        .filter((row) => row.state !== "granted" && row.state !== "consumed")
        .map((row) => row.id),
    );
    /** Whether a grant was spent; one whose newest move can't be read counts as spent. */
    const isSpentNow = (id: string): boolean =>
      decisions?.state !== "present" ||
      decisions.unread?.has(id) === true ||
      decisions.rows.find((row) => row.id === id)?.state === "consumed";
    for (const [decision, claim] of open) {
      if (claim.cmd === undefined) continue;
      const receipt = readReceipt(dir, claim.cmd);
      if (receipt !== undefined && !served.has(receipt.kind)) continue;
      const ended =
        receipt?.state === "succeeded"
          ? "acted"
          : receipt?.state === "failed" || receipt?.state === "rejected" || unspent.has(decision)
            ? "refused"
            : undefined;
      if (ended === undefined) continue;
      const claimed = lines[claim.at] as DelegationLogLine;
      try {
        await withDelegationLog(dir, ({ lines: now, append }) => {
          const still = openClaims(now).get(decision);
          if (still === undefined || still.cmd !== claim.cmd) return;
          append({
            v: 1,
            at: iso(deps.now()),
            event: ended,
            rule: claimed.rule,
            revision: claimed.revision,
            decision,
            ...(claimed.subject !== undefined ? { subject: claimed.subject } : {}),
            cmd: claim.cmd,
            ...(claimed.appliedBy !== undefined ? { appliedBy: claimed.appliedBy } : {}),
            ...(ended === "refused"
              ? { reason: isSpentNow(decision) ? "effect-failed" : "not-dispatched" }
              : {}),
          });
        });
      } catch {
        // Left counted: the next pass settles it.
      }
      if (ended === "acted" && receipt !== undefined) {
        await auditDelegation(deps.audit, dir, {
          event: "act",
          rule: claimed.rule,
          revision: claimed.revision,
          decision,
          cmd: claim.cmd,
          actor: receipt.actor,
          outcome: "acted",
        });
      }
    }
    const after = readDelegationLog(dir);
    if (after.state === "present") lines.splice(0, lines.length, ...after.lines);
  };

  const runPass = async (
    harness: DelegationHarness,
    plan: Plan,
    appliedBy: string,
    cmdFor: () => Promise<string | undefined>,
  ): Promise<ApplySummary> => {
    const dir = harness.dir;
    const counts = { ...ZERO };
    const rules = new Map(plan.rules.map((rule) => [rule.id, rule]));
    const lines = plan.lines;
    const projection = approvers(dir);
    const now = deps.now();
    /** Append one line; `true` only when it is on disk. */
    const log = async (line: Omit<DelegationLogLine, "v" | "at">): Promise<boolean> => {
      const full: DelegationLogLine = { v: 1, at: iso(deps.now()), ...line };
      let answer: Awaited<ReturnType<typeof appendDelegationLog>>;
      try {
        answer = await appendDelegationLog(dir, full);
      } catch {
        // A line outside the closed key set is refused before anything is written.
        return false;
      }
      if (answer.ok) lines.push(full);
      return answer.ok;
    };
    /**
     * Move a rule, rebuilt under the lock from its row as it is now, uncached: a pass
     * that read an older row never writes over a newer revision. `holds` says whether
     * the move still applies to that row. `true` when the row was written.
     */
    const move = async (
      rule: DelegationRuleRow,
      state: DelegationRuleRow["state"],
      reason: SuspendReason | undefined,
      holds: (current: DelegationRuleRow) => boolean,
    ): Promise<boolean> => {
      const cmd = await cmdFor();
      if (cmd === undefined) return false;
      const written = await writeRules(dir, [
        {
          id: rule.id,
          rebase: (current) => {
            rules.set(current.id, current);
            if (!holds(current)) return undefined;
            return {
              ...carried(current),
              at: iso(deps.now()),
              state,
              by: appliedBy,
              cmd,
              ...(reason !== undefined ? { reason } : {}),
            };
          },
        },
      ]);
      const row = written.ok ? written.rule : written.stood?.[0];
      if (row === undefined) return false;
      rules.set(rule.id, row);
      return true;
    };
    /** Whether a suspension's reason still holds for a rule's current row. */
    const suspendHolds = (current: DelegationRuleRow, reason: SuspendReason): boolean => {
      if (!isLive(current.state)) return false;
      switch (reason) {
        case "ceiling-changed":
          return (
            plan.ceiling.state !== "present" ||
            plan.ceiling.ceiling.digest !== current.ceilingDigest
          );
        case "policy-changed":
          return (
            plan.ceiling.state !== "present" ||
            plan.ceiling.ceiling.policyRevision !== current.policyRevision
          );
        case "owner-authority-changed":
          return ownerHolds(projection, current.owner, now) === false;
        default:
          return true;
      }
    };
    const suspend = async (rule: DelegationRuleRow, reason: SuspendReason): Promise<void> => {
      if (!isLive(rule.state)) return;
      if (await move(rule, "suspended", reason, (current) => suspendHolds(current, reason))) {
        counts.suspended += 1;
      }
    };

    /**
     * Pause a rule for a rollback, unless its owner wrote it after `since`: `paused` when this
     * did it, `off` when there is nothing to pause, and `owed` while the rule is still on and
     * its pause can't be written down.
     */
    const pauseFor = async (
      id: string,
      reason: SuspendReason,
      since = Number.POSITIVE_INFINITY,
    ): Promise<"paused" | "off" | "owed"> => {
      const isDue = (current: DelegationRuleRow): boolean => owesPause(current, since);
      const latest = rules.get(id);
      if (latest === undefined || !isDue(latest)) return "off";
      if (await move(latest, "suspended", reason, isDue)) {
        counts.suspended += 1;
        return "paused";
      }
      return isDue(rules.get(id) ?? latest) ? "owed" : "off";
    };

    type Watching = {
      readonly row: DelegationRuleRow;
      readonly served: DelegatedAction;
      readonly watch: Watch;
      readonly base: {
        readonly rule: string;
        readonly revision: number;
        readonly cmd: string;
        readonly decision?: string;
        readonly subject?: DelegationLogLine["subject"];
      };
    };
    let isWhole = plan.complete;
    const reread = (): void => {
      const read = readDelegationLog(dir);
      if (read.state !== "present") return;
      lines.splice(0, lines.length, ...read.lines);
      isWhole = logComplete(read.anomalies);
    };
    /** Whether what a rollback would undo is in a part of the log that can't be read now. */
    const isHidden = ({ base }: Watching): boolean =>
      !isWhole &&
      !(
        lines.some((line) => line.event === "acted" && line.cmd === base.cmd) &&
        lines.some((line) => line.event === "planned" && line.decision === base.decision)
      );
    /** Hand an action's rollback to its executor, and read what the log says then. */
    const submitRollback = async ({ row, served, base }: Watching) => {
      const submitted = await deps.commands.submit({
        kind: served.rollbackKind,
        actor: "sys:executor",
        target: `${harness.id}/cmd/${base.cmd}`,
        ledger: { harness: dir },
        via: "system",
        authority: {
          kind: "delegation",
          rule: row.id,
          revision: base.revision,
          clause: "rollback",
        },
      });
      reread();
      return submitted;
    };
    const auditRollback = ({ row, base }: Watching, cmd: string, outcome: SuspendReason) =>
      auditDelegation(deps.audit, dir, {
        event: "rollback",
        rule: row.id,
        revision: base.revision,
        ...(base.decision !== undefined ? { decision: base.decision } : {}),
        cmd,
        actor: "sys:executor",
        outcome,
      });
    /**
     * End a watch with how its rollback ended. First its rule is paused, then the end is written
     * down, in one step with a look at the log: a watch that is over by then, since a member kept
     * the change, stays as it ended. While either can't be written nothing is closed or counted,
     * and the next pass comes back to it.
     */
    const endRollback = async (
      watching: Watching,
      event: "rolled-back" | "rollback-failed",
      cmd: string,
    ): Promise<void> => {
      const { row, base } = watching;
      if (endedWatches(lines).has(base.cmd)) return;
      const paused = await pauseFor(row.id, event, pendingRollbackOf(lines, base.cmd)?.at);
      if (paused === "owed") return;
      const line: DelegationLogLine = {
        v: 1,
        at: iso(deps.now()),
        ...base,
        event,
        reason: "regression",
      };
      let isWritten = false;
      try {
        await withDelegationLog(dir, ({ lines: now, append }) => {
          if (!endedWatches(now).has(base.cmd)) isWritten = append(line).ok;
        });
      } catch {
        // Not closed: read again by the next pass.
      }
      reread();
      if (isWritten) {
        await auditRollback(watching, cmd, event);
        if (event === "rolled-back") counts.rolledBack += 1;
        else counts.rollbackFailed += 1;
        return;
      }
      const other = pauseOfEnd(lines, base.cmd);
      if (paused !== "paused" || other === undefined || other === event) return;
      // It ended another way meanwhile: its pause says that one.
      const isMine = (rule: DelegationRuleRow): boolean =>
        rule.state === "suspended" && rule.reason === event;
      await move(rules.get(row.id) ?? row, "suspended", other, isMine);
    };
    /**
     * One look at a rollback under way. Its rule is paused first, unless its owner resumed it
     * since; then the rollback is finished when it is ready, and ended when it is done, failed,
     * or not settled by its time. Finishing it does not wait for the pause.
     */
    const followRollback = async (watching: Watching): Promise<void> => {
      const { row, served, watch, base } = watching;
      const pending = pendingRollbackOf(lines, base.cmd);
      if (pending === undefined) return;
      await pauseFor(row.id, "rollback-pending", pending.at);
      const look = async (): Promise<RollbackState> => {
        if (isHidden(watching)) return "wait";
        try {
          return (
            (await served.rollbackState?.(
              watch,
              pending,
              ctxOf(dir, deps.now(), deps.hangarRoot),
            )) ?? "wait"
          );
        } catch {
          return "wait";
        }
      };
      let said = await look();
      let cmd = base.cmd;
      if (said === "ready") {
        const submitted = await submitRollback(watching);
        if (submitted.ok) cmd = submitted.receipt.id;
        const state = submitted.ok ? submitted.receipt.state : "unknown";
        if (state === "succeeded") said = "done";
        else if (state === "failed" || state === "rejected") said = "failed";
        // Whether it merged is not known: read again by the next pass, or now when its time is up.
        else if (deps.now() < pending.until) return;
        else said = (await look()) === "done" ? "done" : "failed";
      }
      if (said === "wait" && deps.now() < pending.until) return;
      await endRollback(watching, said === "done" ? "rolled-back" : "rollback-failed", cmd);
    };
    /**
     * Start an action's rollback, and follow it when it does not end in the same step. While what it
     * would undo can't be read it waits, for as long as the action is watched.
     */
    const rollBack = async (watching: Watching): Promise<void> => {
      const { served, watch, base } = watching;
      if (isHidden(watching) && deps.now() < Date.parse(watch.until)) return;
      const submitted = await submitRollback(watching);
      const cmd = submitted.ok ? submitted.receipt.id : base.cmd;
      if (
        served.rollbackState !== undefined &&
        pendingRollbackOf(lines, base.cmd) !== undefined &&
        !endedWatches(lines).has(base.cmd)
      ) {
        await auditRollback(watching, cmd, "rollback-pending");
        await followRollback(watching);
        return;
      }
      const done = submitted.ok && submitted.receipt.state === "succeeded";
      await endRollback(watching, done ? "rolled-back" : "rollback-failed", cmd);
    };

    // Ends a clock or a cap reached, once.
    for (const rule of [...rules.values()]) {
      const state = effectiveRuleState(rule, now, ruleUses(lines, rule.id));
      if (!state.materialized && (state.state === "expired" || state.state === "exhausted")) {
        const ended = state.state;
        const holds = (current: DelegationRuleRow): boolean => {
          const again = effectiveRuleState(current, now, ruleUses(lines, current.id));
          return !again.materialized && again.state === ended;
        };
        if (await move(rule, ended, undefined, holds)) counts.ended += 1;
      }
    }

    // A rule whose rollback began is paused before any decision is looked at. One that is still
    // on and can't be paused now decides nothing; its rollback is followed all the same.
    const held = new Set<string>();
    for (const id of [...rules.keys()]) {
      const due = rollbackPauseOf(lines, id);
      if (due !== undefined && (await pauseFor(id, due.reason, due.since)) === "owed") held.add(id);
      // One that was given and left no line is closed below, where its rule is paused.
      const rule = rules.get(id);
      const kind = deps.actions.find((a) => a.action === rule?.action)?.rollbackKind;
      if (rule === undefined || kind === undefined || !isLive(rule.state)) continue;
      if (owesPause(rule, rollbackGivenAt(dir, lines, id, kind))) held.add(id);
    }

    // Owner authority, the policy and the ceiling, re-read every pass.
    const claimedNow = claimedLog(lines);
    for (const rule of [...rules.values()]) {
      if (effectiveRuleState(rule, now, ruleUses(claimedNow, rule.id)).state !== "active") continue;
      if (plan.ceiling.state === "present") {
        if (plan.ceiling.ceiling.digest !== rule.ceilingDigest) {
          await suspend(rule, "ceiling-changed");
          continue;
        }
        if (plan.ceiling.ceiling.policyRevision !== rule.policyRevision) {
          await suspend(rule, "policy-changed");
          continue;
        }
      }
      if (ownerHolds(projection, rule.owner, now) === false) {
        await suspend(rule, "owner-authority-changed");
      }
    }

    // Claims whose effect ended without a line of their own: each is settled from its
    // receipt, once the receipt says how the effect ended. One still running or unknown
    // keeps counting.
    await settleOpenClaims(dir, lines);

    // The decisions an active rule may resolve, oldest first.
    const operator = intakeVerdict(dir, { read: refreshOperatorRecord });
    const decisions = readActionDecisions(dir);
    // A rule's grant that was not carried out is asked again, once that can be written: one refused
    // after it was given, and one not spent for a while since, also when a command claimed its use:
    // it can't be spent any more once it is replaced. A log that can't be read whole may hide the
    // claim of one that is being carried out.
    if (plan.complete && ledgerAppendRefusal(decisionsLedger(dir)) === undefined) {
      const open = openClaims(lines);
      let inUse = false;
      for (const row of decisions.state === "present" ? decisions.rows : []) {
        if (row.state !== "granted" || row.delegation === undefined) continue;
        const last = lines.filter((line) => line.decision === row.id).at(-1);
        const refused = last?.event === "refused" && !open.has(row.id);
        const waited = now - Date.parse(row.decidedAt ?? "");
        if (!refused && !(waited >= UNANSWERED_MS)) continue;
        const asked = await reask(dir, row, "re-asked", undefined, now);
        if (asked !== undefined && open.has(row.id)) inUse = true;
      }
      if (inUse) await settleOpenClaims(dir, lines);
    }
    const pending =
      decisions.state === "present"
        ? decisions.rows
            // Past its deadline a decision is the agreement's fallback's, never a rule's.
            .filter(
              (row) =>
                actionDecisionState(row, now) === "pending" && !actionDecisionOverdue(row, now),
            )
            .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
        : [];
    for (const decision of pending) {
      // A log with a segment that cannot be read may hide a claimed use: no rule is
      // active for this pass, and every decision waits for a person.
      if (!plan.complete) break;
      const served = deps.actions.find((a) => a.decisionKind === decision.kind);
      if (served === undefined) continue;
      // Uses and one at a time count every claimed use, settled or not.
      const view = claimedLog(lines);
      const candidates = [...rules.values()]
        .filter(
          (rule) =>
            rule.action === served.action &&
            !held.has(rule.id) &&
            effectiveRuleState(rule, now, ruleUses(view, rule.id)).state === "active",
        )
        .sort((a, b) => (a.id < b.id ? -1 : 1));
      if (candidates.length === 0) continue;
      const scope: DelegatedActionScope | undefined =
        plan.ceiling.state === "present" ? served.scopeOf(plan.ceiling.ceiling.raw) : undefined;
      const holds = (rule: DelegationRuleRow): boolean => {
        if (scope === undefined) return false;
        try {
          return served.inScope(
            rule.terms,
            scope,
            decision.subject,
            ctxOf(dir, now, deps.hangarRoot),
          );
        } catch {
          return false;
        }
      };
      const rule = candidates.find(holds) ?? (candidates[0] as DelegationRuleRow);
      const base = {
        rule: rule.id,
        revision: rule.revision,
        decision: decision.id,
        subject: decision.subject,
        appliedBy,
      };
      if (triedBefore(lines, decision.subject)) {
        const { revision: boundTo } = decision.subject;
        const [at, evidence] = [iso(now), [] as string[]];
        const host = { gate: "host", outcome: "fail", boundTo, evidence, at, freshUntil: at };
        const line = {
          ...base,
          event: "not-applied",
          reason: "already-tried",
          // Said as the gate that keeps it waiting, for whoever decides it.
          ...(served.requiredGates.includes("host") ? { gates: [host] } : {}),
        } as const;
        if (!repeats(lines, line)) await log(line);
        counts.notApplied += 1;
        continue;
      }
      let oneAtATime = false;
      try {
        oneAtATime = served.oneAtATime(view, decision.subject) === true;
      } catch {
        oneAtATime = false;
      }
      const input = {
        decision,
        rule,
        ruleState: effectiveRuleState(rule, now, ruleUses(view, rule.id)),
        ceiling:
          plan.ceiling.state === "present"
            ? {
                digest: plan.ceiling.ceiling.digest,
                policyRevision: plan.ceiling.ceiling.policyRevision,
              }
            : undefined,
        subject: { revision: decision.subject.revision, inScope: holds(rule) },
        requiredGates: [] as GateId[],
        verdicts: [] as GateVerdict[],
        operator,
        ownerHolds: ownerHolds(projection, rule.owner, now),
        now,
        uses: ruleUses(view, rule.id),
        oneAtATime,
      };
      const refuse = async (
        answer: Extract<ReturnType<typeof authorizeDelegated>, { allow: false }>,
        gates?: DelegationLogLine["gates"],
      ): Promise<void> => {
        const event = answer.step === 5 ? "refused" : "not-applied";
        const line = {
          ...base,
          event,
          reason: answer.reason,
          ...(gates !== undefined ? { gates } : {}),
        } as const;
        if (!repeats(lines, line)) {
          if (gates !== undefined) await log({ ...base, event: "checked", gates });
          await log(line);
        }
        if (event === "refused") counts.refused += 1;
        else counts.notApplied += 1;
        if (answer.suspend !== undefined) await suspend(rule, answer.suspend);
      };
      // Checks 1-4 first: a decision that cannot be applied spends no gate.
      const first = authorizeDelegated(input);
      if (!first.allow && first.step <= 4) {
        await refuse(first);
        continue;
      }
      const verdicts: GateVerdict[] = [];
      for (const gate of served.requiredGates) {
        const implementation = served.gates[gate];
        const missing: GateVerdict = {
          gate,
          outcome: "not-run",
          boundTo: decision.subject.revision,
          evidence: [],
          at: iso(now),
          freshUntil: iso(now),
          reason: "no_evidence",
        };
        if (implementation === undefined) {
          verdicts.push(missing);
          continue;
        }
        try {
          const verdict = await implementation.evaluate(decision.subject, {
            bindTo: decision.subject.revision,
            harnessDir: dir,
            now,
            hangarRoot: deps.hangarRoot,
            terms: rule.terms,
          });
          verdicts.push(
            verdict?.gate === gate
              ? verdict
              : { ...missing, outcome: "unknown", reason: "gate_error" },
          );
        } catch {
          verdicts.push({ ...missing, outcome: "unknown", reason: "gate_error" });
        }
      }
      const gates = verdicts.map(gateLine);
      // A gate may take its time: what holds now is read again.
      const fresh = cached.refresh(dir);
      const current =
        fresh.state === "present" ? fresh.rows.find((r) => r.id === rule.id) : undefined;
      const ruleNow = current ?? rule;
      const answer = authorizeDelegated({
        ...input,
        rule: ruleNow,
        ruleState: effectiveRuleState(ruleNow, deps.now(), ruleUses(claimedLog(lines), rule.id)),
        requiredGates: served.requiredGates,
        verdicts,
        now: deps.now(),
      });
      if (!answer.allow) {
        await refuse(answer, gates);
        continue;
      }
      if (!(await log({ ...base, event: "checked", gates }))) {
        counts.refused += 1;
        continue;
      }
      let rollback: Awaited<ReturnType<DelegatedAction["planRollback"]>>;
      try {
        rollback = await served.planRollback(decision.subject, ctxOf(dir, now, deps.hangarRoot));
      } catch {
        rollback = undefined;
      }
      if (rollback === undefined) {
        await log({ ...base, event: "refused", reason: "rollback_unavailable" });
        counts.refused += 1;
        continue;
      }
      // The plan is on disk before anything acts: a plan that could not be written stops
      // here, with the decision still waiting.
      const planned = await log({
        ...base,
        event: "planned",
        plan: rollback as unknown as Readonly<Record<string, unknown>>,
      });
      if (!planned) {
        counts.refused += 1;
        continue;
      }
      const resolved = await deps.decisions.resolveDelegated({
        harnessDir: dir,
        ref: decision.id,
        delegation: { rule: rule.id, revision: rule.revision },
        appliedBy,
      });
      if (resolved.outcome !== "decided") continue;
      counts.decided += 1;
      // The executor claims the use: its `decided` line is written under the log's lock.
      const submitted = await deps.commands.submit({
        kind: served.executeKind,
        actor: "sys:executor",
        target: `${harness.id}/decision/${decision.id}`,
        ledger: { harness: dir },
        via: "system",
        authority: { kind: "delegation", rule: rule.id, revision: rule.revision },
      });
      // The effect ran inline and logged what it did: the next decision counts it.
      const after = readDelegationLog(dir);
      if (after.state === "present") lines.splice(0, lines.length, ...after.lines);
      // A grant no executor answered for goes back to a person. Once the executor wrote
      // its line, that line is the answer.
      if (!submitted.ok || !executorAnswered(lines, decision.id)) {
        const reread = readActionDecisions(dir);
        const granted =
          reread.state === "present" ? reread.rows.find((r) => r.id === decision.id) : undefined;
        if (granted?.state === "granted") {
          await log({ ...base, event: "refused", reason: "not-dispatched" });
          await reask(dir, granted, "re-asked", decision.subject.revision, now);
          counts.refused += 1;
        }
      }
    }

    // Watches: open each action's, read its signals, keep or roll back.
    reread();
    for (const acted of unstarted(lines)) {
      const row = rules.get(acted.rule);
      const served =
        row === undefined ? undefined : deps.actions.find((a) => a.action === row.action);
      if (row === undefined || served === undefined || acted.cmd === undefined) continue;
      let span = 0;
      try {
        span = served.watchMs(row.terms, row.scope, ctxOf(dir, now, deps.hangarRoot));
      } catch {
        span = 0;
      }
      const startedAt = Date.parse(acted.at);
      await log({
        rule: acted.rule,
        revision: acted.revision,
        event: "watch-started",
        cmd: acted.cmd,
        ...(acted.decision !== undefined ? { decision: acted.decision } : {}),
        ...(acted.subject !== undefined ? { subject: acted.subject } : {}),
        watch: {
          startedAt: acted.at,
          until: iso((Number.isFinite(startedAt) ? startedAt : now) + Math.max(0, span)),
          signals: [...served.signalIds],
        },
      });
      counts.watchesStarted += 1;
    }
    for (const open of openWatches(lines)) {
      const row = rules.get(open.line.rule);
      const served =
        row === undefined ? undefined : deps.actions.find((a) => a.action === row.action);
      if (row === undefined || served === undefined || open.watch === undefined) continue;
      const base = {
        rule: open.line.rule,
        revision: open.line.revision,
        cmd: open.watch.cmd,
        ...(open.line.decision !== undefined ? { decision: open.line.decision } : {}),
        ...(open.line.subject !== undefined ? { subject: open.line.subject } : {}),
      };
      const watching = { row, served, watch: { ...open.watch, action: row.action }, base };
      // A rollback under way is followed to its end: what the action's own signals say now
      // changes nothing about it.
      if (served.rollbackState !== undefined && pendingRollbackOf(lines, base.cmd) !== undefined) {
        await followRollback(watching);
        continue;
      }
      let reading: "regression" | "healthy" | "unknown";
      try {
        reading = await served.signals(watching.watch, ctxOf(dir, deps.now(), deps.hangarRoot));
      } catch {
        reading = "unknown";
      }
      if (reading === "regression") {
        await rollBack(watching);
        continue;
      }
      if (deps.now() >= Date.parse(open.watch.until)) {
        await log({
          ...base,
          event: "kept",
          ...(reading === "unknown" ? { reason: "not-measured" } : {}),
        });
        counts.kept += 1;
      }
    }
    // A rule paused for a rollback says how that stands by the log: one paused while it was under
    // way, and one paused for its end before the log could say that it had begun.
    for (const id of plan.complete ? [...rules.keys()] : []) {
      const due = rollbackPauseOf(lines, id);
      if (due === undefined) continue;
      const isOff = (rule: DelegationRuleRow): boolean =>
        rule.state === "suspended" &&
        rule.reason !== due.reason &&
        (rule.reason === "rollback-pending" ||
          ((rule.reason === "rolled-back" || rule.reason === "rollback-failed") &&
            Date.parse(rule.at) <= due.since));
      const rule = rules.get(id);
      if (rule !== undefined && isOff(rule)) await move(rule, "suspended", due.reason, isOff);
    }
    return { ran: true, ...counts };
  };

  // -------------------------------------------------------------------------
  // The methods
  // -------------------------------------------------------------------------

  return {
    list(harness) {
      const dir = harness.dir;
      const now = deps.now();
      const unreadable: string[] = [];
      const read = readDelegations(dir);
      if (read.state === "unreadable")
        unreadable.push(`The delegation rules cannot be read: ${read.reason}`);
      if (read.state === "present" && read.anomalies.length > 0) {
        unreadable.push(
          `Part of the delegation rules cannot be read (${read.anomalies.length} row(s))`,
        );
      }
      const logRead = readDelegationLog(dir, { maxLines: LOG_VIEW_LINES });
      const lines = logRead.state === "present" ? logRead.lines : [];
      const ceiling = activeCeiling(dir);
      if (ceiling.state === "unreadable")
        unreadable.push(`The deployment records cannot be read: ${ceiling.reason}`);
      const rows = read.state === "present" ? read.rows : [];
      const items = rows
        .map((rule) => ruleViewOf(rule, lines, now))
        .sort((a, b) => (a.id < b.id ? 1 : -1));
      const offers =
        ceiling.state === "present"
          ? deps.actions.flatMap((served) => {
              if (served.action === "assistant") return [];
              let scope: DelegatedActionScope | undefined;
              try {
                scope = served.scopeOf(ceiling.ceiling.raw);
              } catch {
                scope = undefined;
              }
              return scope === undefined
                ? []
                : [
                    {
                      action: served.action,
                      label: ruleLabelOf(served.action),
                      verb: `crewhaus delegations preview ${served.action} --harness ${harness.id}`,
                    },
                  ];
            })
          : [];
      const proposalsRead = readProposals(dir);
      const proposals =
        proposalsRead.state === "present"
          ? proposalsRead.rows.flatMap((row: ProposalRow) => {
              const terms = row.terms;
              if (terms.ruleKind !== "delegate" || proposalState(row, now) !== "pending") return [];
              const action = terms.action as DelegationAction;
              return [
                {
                  id: row.id,
                  action,
                  days: terms.days,
                  ...(terms.terms.maxUses !== undefined ? { maxUses: terms.terms.maxUses } : {}),
                  ...(terms.terms.scope !== undefined ? { scope: terms.terms.scope } : {}),
                  createdAt: row.createdAt,
                  expiresAt: row.expiresAt,
                  // Run as it is, it prints the page and the exact command that confirms it.
                  verb: `crewhaus delegations enable ${action} --harness ${harness.id} --days ${terms.days}${terms.terms.maxUses !== undefined ? ` --uses ${terms.terms.maxUses}` : ""} --proposal ${row.id}`,
                },
              ];
            })
          : [];
      return {
        items,
        ...(logRead.state === "present" && logRead.truncated
          ? {
              truncated: {
                reason: "log_cap",
                verb: `crewhaus delegations list --harness ${harness.id}`,
              },
            }
          : {}),
        ...(items.length === 0
          ? {
              empty:
                ceiling.state === "unreadable"
                  ? {
                      reason: "unreadable" as const,
                      remedy: `Whether this harness may delegate is unknown: its deployment records cannot be read (${ceiling.reason}).`,
                      verb: `crewhaus delegations list --harness ${harness.id}`,
                    }
                  : ceiling.state === "present"
                    ? {
                        reason: "no-data" as const,
                        remedy:
                          offers.length === 0
                            ? "Merging, rollouts and routine improvements ask a person. No action can be delegated here yet."
                            : "Merging, rollouts and routine improvements ask a person. You can let this harness do some of them on its own, under rules that expire.",
                      }
                    : {
                        reason: "not-allowed" as const,
                        remedy:
                          "An owner allows delegation in this harness's agreement, then activates that build.",
                      },
            }
          : {}),
        ceiling:
          ceiling.state === "present"
            ? { present: true, maxDays: ceiling.ceiling.maxDays }
            : { present: false },
        offers,
        proposals,
        note: APPLY_NOTE,
        unreadable,
      };
    },

    get(harness, id) {
      const dir = harness.dir;
      const found = readRule(dir, id);
      if ("ok" in found) return found;
      const now = deps.now();
      const logRead = readDelegationLog(dir, { maxLines: LOG_VIEW_LINES });
      const lines = logRead.state === "present" ? logRead.lines : [];
      const history = readPage(delegationsLedger(dir), { limit: HISTORY_ROWS });
      const revisions: DelegationRevisionView[] = [];
      for (const item of [...history.items].reverse()) {
        const row = delegationRuleOf(item.record);
        if (row === undefined || row.id !== id) continue;
        revisions.push({
          revision: row.revision,
          state: row.state,
          at: row.at,
          days: row.terms.days,
          ...(row.reason !== undefined ? { reason: row.reason } : {}),
        });
      }
      const enabledAt = revisions[0]?.at;
      const ownerLabel = ownerLabelOf(found.rule.owner);
      const label = ruleLabelOf(found.rule.action);
      const log: DelegationLogView[] = lines
        .filter((line) => line.rule === id)
        .map((line) => ({
          at: line.at,
          event: line.event,
          revision: line.revision,
          ...(line.decision !== undefined ? { decision: line.decision } : {}),
          ...(line.cmd !== undefined ? { cmd: line.cmd } : {}),
          ...(line.reason !== undefined ? { reason: line.reason } : {}),
          ...(line.gates !== undefined
            ? { gates: line.gates.map((g) => ({ gate: g.gate, outcome: g.outcome })) }
            : {}),
          ...(line.event === "decided"
            ? {
                decidedByText: decidedByText({
                  resolvedBy: "delegation",
                  delegation: { rule: id, revision: line.revision },
                  ruleLabel: label,
                  ...(ownerLabel !== undefined ? { ownerLabel } : {}),
                  ...(enabledAt !== undefined ? { enabledAt } : {}),
                }),
              }
            : {}),
        }));
      const truncated =
        (logRead.state === "present" && logRead.truncated) || history.next !== undefined;
      return {
        ok: true,
        detail: {
          rule: ruleViewOf(found.rule, lines, now),
          terms: found.rule.terms,
          revisions,
          log,
          ...(truncated
            ? {
                truncated: {
                  reason: "history_cap",
                  verb: `crewhaus delegations show ${id} --harness ${harness.id}`,
                },
              }
            : {}),
        },
      };
    },

    async preview(harness, request) {
      // A request's page is drawn from the terms it asked for, read whole here.
      const asked =
        request.proposal !== undefined
          ? askedOf(harness.dir, request.proposal, request.action)
          : undefined;
      if (asked !== undefined && "ok" in asked) return asked;
      const parts = await pageFor(
        harness,
        request.action,
        asked !== undefined ? mergeTerms(asked.terms, request.terms) : request.terms,
        {
          kind: "enable",
          ...(request.proposal !== undefined ? { proposal: request.proposal } : {}),
        },
        "read",
      );
      return "ok" in parts ? parts : { ok: true, page: parts.page };
    },

    async previewRule(harness, request) {
      const found = readRule(harness.dir, request.rule);
      if ("ok" in found) return found;
      const { rule } = found;
      const parts =
        request.mode === "resume"
          ? await pageFor(
              harness,
              rule.action,
              rule.terms,
              { kind: "resume", rule: rule.id, expect: rule.revision },
              "read",
              Date.parse(rule.expiresAt),
            )
          : await pageFor(
              harness,
              rule.action,
              mergeTerms(rule.terms, request.terms),
              { kind: "change", rule: rule.id, expect: rule.revision },
              "read",
            );
      return "ok" in parts ? parts : { ok: true, page: parts.page };
    },

    async enable(harness, request) {
      const dir = harness.dir;
      const no = ownerOnly(dir, request.actor);
      if (no !== undefined) return no;
      // A request is answered only on its own terms: found and checked before the page.
      let proposal: ProposalRow | undefined;
      let asked: DelegationTerms | undefined;
      let owed: string | undefined;
      if (request.proposal !== undefined) {
        const found = askedOf(dir, request.proposal, request.action);
        if ("ok" in found) return found;
        proposal = found.proposal;
        asked = found.terms;
        owed = found.owed;
      }
      const parts = await pageFor(
        harness,
        request.action,
        asked !== undefined ? mergeTerms(asked, request.terms) : request.terms,
        {
          kind: "enable",
          ...(request.proposal !== undefined ? { proposal: request.proposal } : {}),
        },
        "ensure",
      );
      if ("ok" in parts) return parts;
      if (asked !== undefined && canonicalJson(parts.terms) !== canonicalJson(asked)) {
        return refusal(
          "precondition-failed",
          "This request asked for other terms: answer it as asked, or turn on a new rule.",
          { page: parts.page },
        );
      }
      if (parts.digest === undefined || request.consequencesDigest !== parts.digest) {
        return refusal(
          "precondition-failed",
          "What turning this rule on means has changed: read the page again.",
          { page: parts.page },
        );
      }
      const confirm = confirmProblem(harness, request.confirm);
      if (confirm !== undefined) return confirm;
      const now = deps.now();
      const owner = await deps.decisions.storedActorOf(dir, request.actor);
      const id = owed ?? mintId("rule", { now });
      const row: DelegationRuleRow = {
        v: 1,
        at: iso(now),
        id,
        state: "enabled",
        kind: "delegate",
        action: request.action,
        revision: 1,
        scope: { harness: harness.id },
        terms: parts.terms,
        termsDigest: parts.termsDigest as string,
        ceilingDigest: parts.ceiling.digest,
        policyRevision: parts.ceiling.policyRevision,
        consequencesDigest: parts.digest,
        ...(parts.hostDigest !== undefined ? { hostDigest: parts.hostDigest } : {}),
        expiresAt: iso(now + parts.terms.days * DAY_MS),
        ...(parts.terms.maxUses !== undefined ? { maxUses: parts.terms.maxUses } : {}),
        owner,
        by: owner,
        ...(proposal !== undefined ? { decision: proposal.id } : {}),
        cmd: request.cmd,
      };
      const written = await writeRules(dir, [{ from: null, row }], async () => {
        if (proposal === undefined || owed !== undefined) return undefined;
        // The rule is what the owner's yes is for: it is not given while none can be recorded.
        const closed = ledgerAppendRefusal(delegationsLedger(dir));
        if (closed !== undefined) return refusal("unavailable", notDecided(closed).reason);
        // The first decision on the request wins, here as from any other surface.
        const granted = await casAppendForLineLocked(decisionsLedger(dir), proposal.id, "pending", {
          ...proposal,
          state: "granted",
          decision: "grant",
          decidedAt: iso(now),
          decidedByPrincipal: owner,
          rule: id,
        } as unknown as LedgerRecord);
        if (isSpent(granted)) return undefined;
        return granted.ok
          ? refusal("already-decided", "That request has already been answered.")
          : refusal("unavailable", notDecided(granted).reason);
      });
      if (!written.ok) return refusedAs(written);
      const made = written.rule ?? row;
      await ruleAudit(dir, "enable", made);
      return {
        ok: true,
        rule: made,
        view: ruleViewOf(made, [], now),
        ...(proposal !== undefined ? { proposal: proposal.id } : {}),
      };
    },

    async propose(harness, request) {
      const dir = harness.dir;
      const no = maintainerOnly(dir, request.actor, "h.delegation.propose");
      if (no !== undefined) return no;
      const parts = await pageFor(
        harness,
        request.action,
        request.terms,
        { kind: "enable" },
        "read",
      );
      if ("ok" in parts) return parts;
      const now = deps.now();
      const by = await deps.decisions.storedActorOf(dir, request.actor);
      const id = mintId("dec", { now });
      const row: ProposalRow & { readonly cmd: string } = {
        id,
        kind: "standing-rule-proposal",
        createdAt: iso(now),
        expiresAt: iso(now + PROPOSAL_TTL_MS),
        requiredClass: "owner",
        proposedBy: by,
        terms: {
          ruleKind: "delegate",
          action: request.action,
          terms: parts.terms,
          days: parts.terms.days,
        },
        state: "pending",
        cmd: request.cmd,
      };
      const filed = row as unknown as LedgerRecord;
      const cas = await casAppendForLine(decisionsLedger(dir), id, null, filed);
      if (!cas.ok) return refusal("unavailable", notFiled(cas.reason));
      if (!cas.applied) return refusal("conflict", "The request's id was taken; ask again.");
      return { ok: true, proposal: id };
    },

    async update(harness, request) {
      const dir = harness.dir;
      const no = ownerOnly(dir, request.actor);
      if (no !== undefined) return no;
      const found = readRule(dir, request.rule);
      if ("ok" in found) return found;
      const { rule, state } = found;
      if (state.state !== "active") {
        return refusal(
          "conflict",
          state.state === "suspended"
            ? "This rule is paused: resume it first."
            : "This rule has ended: turn on a new one.",
        );
      }
      if (request.expect !== rule.revision) {
        return refusal("conflict", `This rule is at revision ${rule.revision} now; read it again.`);
      }
      const parts = await pageFor(
        harness,
        rule.action,
        mergeTerms(rule.terms, request.terms),
        { kind: "change", rule: rule.id, expect: rule.revision },
        "ensure",
      );
      if ("ok" in parts) return parts;
      if (parts.digest === undefined || request.consequencesDigest !== parts.digest) {
        return refusal(
          "precondition-failed",
          "What this change means has changed: read the page again.",
          {
            page: parts.page,
          },
        );
      }
      const confirm = confirmProblem(harness, request.confirm);
      if (confirm !== undefined) return confirm;
      const now = deps.now();
      const owner = await deps.decisions.storedActorOf(dir, request.actor);
      const { maxUses: _maxUses, hostDigest: _hostDigest, ...base } = carried(rule);
      const row: DelegationRuleRow = {
        ...base,
        at: iso(now),
        state: "revised",
        revision: rule.revision + 1,
        terms: parts.terms,
        termsDigest: parts.termsDigest as string,
        ceilingDigest: parts.ceiling.digest,
        policyRevision: parts.ceiling.policyRevision,
        consequencesDigest: parts.digest,
        ...(parts.hostDigest !== undefined ? { hostDigest: parts.hostDigest } : {}),
        expiresAt: iso(now + parts.terms.days * DAY_MS),
        ...(parts.terms.maxUses !== undefined ? { maxUses: parts.terms.maxUses } : {}),
        owner,
        by: owner,
        cmd: request.cmd,
      };
      const written = await writeRules(dir, [{ from: rule, row }]);
      if (written.ok || written.stood !== undefined) await ruleAudit(dir, "change", row);
      return written.ok
        ? { ok: true, rule: row, view: ruleViewOf(row, wholeLog(dir), now) }
        : refusedAs(written);
    },

    async pause(harness, request) {
      const dir = harness.dir;
      const no = maintainerOnly(dir, request.actor, "h.delegation.suspend");
      if (no !== undefined) return no;
      const found = readRule(dir, request.rule);
      if ("ok" in found) return found;
      const { rule, state } = found;
      if (state.state !== "active") {
        return refusal(
          "conflict",
          state.state === "suspended" ? "This rule is already paused." : "This rule has ended.",
        );
      }
      const now = deps.now();
      const by = await deps.decisions.storedActorOf(dir, request.actor);
      const row: DelegationRuleRow = {
        ...carried(rule),
        at: iso(now),
        state: "suspended",
        reason: "paused-by-member",
        by,
        cmd: request.cmd,
      };
      const written = await writeRules(dir, [{ from: rule, row }]);
      return written.ok
        ? { ok: true, rule: row, view: ruleViewOf(row, wholeLog(dir), now) }
        : refusedAs(written);
    },

    async resume(harness, request) {
      const dir = harness.dir;
      const no = ownerOnly(dir, request.actor);
      if (no !== undefined) return no;
      const found = readRule(dir, request.rule);
      if ("ok" in found) return found;
      const { rule, state } = found;
      if (state.state !== "suspended") {
        return refusal(
          "conflict",
          state.state === "active"
            ? "This rule is not paused."
            : "This rule has ended: turn on a new one.",
        );
      }
      if (request.expect !== rule.revision) {
        return refusal("conflict", `This rule is at revision ${rule.revision} now; read it again.`);
      }
      const parts = await pageFor(
        harness,
        rule.action,
        rule.terms,
        { kind: "resume", rule: rule.id, expect: rule.revision },
        "ensure",
        Date.parse(rule.expiresAt),
      );
      if ("ok" in parts) return parts;
      if (parts.digest === undefined || request.consequencesDigest !== parts.digest) {
        return refusal(
          "precondition-failed",
          "What resuming this rule means has changed: read the page again.",
          {
            page: parts.page,
          },
        );
      }
      const confirm = confirmProblem(harness, request.confirm);
      if (confirm !== undefined) return confirm;
      const now = deps.now();
      const owner = await deps.decisions.storedActorOf(dir, request.actor);
      const { hostDigest: _hostDigest, ...base } = carried(rule);
      const row: DelegationRuleRow = {
        ...base,
        at: iso(now),
        state: "resumed",
        revision: rule.revision + 1,
        termsDigest: parts.termsDigest as string,
        ceilingDigest: parts.ceiling.digest,
        policyRevision: parts.ceiling.policyRevision,
        consequencesDigest: parts.digest,
        ...(parts.hostDigest !== undefined ? { hostDigest: parts.hostDigest } : {}),
        owner,
        by: owner,
        cmd: request.cmd,
      };
      const written = await writeRules(dir, [{ from: rule, row }]);
      if (written.ok || written.stood !== undefined) await ruleAudit(dir, "resume", row);
      return written.ok
        ? { ok: true, rule: row, view: ruleViewOf(row, wholeLog(dir), now) }
        : refusedAs(written);
    },

    async revoke(harness, request) {
      const dir = harness.dir;
      const no = ownerOnly(dir, request.actor);
      if (no !== undefined) return no;
      const read = readDelegations(dir);
      if (read.state === "unreadable") return refusal("unavailable", read.reason);
      const rows = read.state === "present" ? read.rows : [];
      const now = deps.now();
      const lines = wholeLog(dir);
      const unread = (read.state === "present" ? read.unread : undefined) ?? NONE_UNREAD;
      let rule: DelegationRuleRow | undefined;
      if (request.all === true) {
        if (!rows.some(mayActAgain) && unread.size === 0) return { ok: true, rules: [] };
      } else {
        const hidden = unread.get(request.rule);
        if (hidden !== undefined) return refusal("unavailable", notKnown(hidden));
        rule = rows.find((r) => r.id === request.rule);
        if (rule === undefined)
          return refusal("not-found", "This harness has no delegation rule by that id.");
        const state = effectiveRuleState(rule, now, ruleUses(lines, rule.id));
        if (!mayActAgain(rule) || state.state === "revoked")
          return refusal("conflict", "This rule has already ended.");
        if (request.expect !== undefined && request.expect !== rule.revision) {
          return refusal(
            "conflict",
            `This rule is at revision ${rule.revision} now; read it again.`,
          );
        }
      }
      const by = await deps.decisions.storedActorOf(dir, request.actor);
      const revoked = (current: DelegationRuleRow): DelegationRuleRow => ({
        ...carried(current),
        at: iso(now),
        state: "revoked",
        by,
        cmd: request.cmd,
      });
      const written = await writeRules(dir, [
        rule === undefined
          ? { every: (current) => (mayActAgain(current) ? revoked(current) : undefined) }
          : { from: rule, row: revoked(rule) },
      ]);
      const ended = written.ok ? written.rules : written.stood;
      for (const row of ended ?? []) await ruleAudit(dir, "revoke", row);
      return written.ok
        ? {
            ...written,
            ...(written.rules?.length === 1 && written.rule !== undefined
              ? { view: ruleViewOf(written.rule, lines, now) }
              : {}),
          }
        : refusedAs(written);
    },

    async apply(harness, options) {
      if (!HARNESS_ID_RE.test(harness.id)) return { ran: false, ...ZERO, reason: "no-harness-id" };
      const read = cached(harness.dir);
      if (read.state !== "present") return { ran: false, ...ZERO };
      const unread = read.unread === undefined ? {} : { unread: [...read.unread.keys()] };
      if (read.rows.length === 0) return { ran: false, ...ZERO, ...unread };
      // The lines that earlier moves still miss, once they can be written.
      await writeOwedMoves(delegationsLedger(harness.dir));
      await writeOwedMoves(decisionsLedger(harness.dir));
      const logRead = readDelegationLog(harness.dir);
      const plan: Plan = {
        rules: [...read.rows],
        lines: logRead.state === "present" ? [...logRead.lines] : [],
        ceiling: activeCeiling(harness.dir),
        complete: logRead.state !== "present" || logComplete(logRead.anomalies),
      };
      // A receipt is written only when the pass writes a rule row, and names that pass.
      let opened: string | undefined = options.cmd;
      let mine = false;
      const cmdFor = async (): Promise<string | undefined> => {
        if (opened !== undefined) return opened;
        const system = parseActor(options.appliedBy)?.form === "system";
        const submitted = await deps.commands.submit(
          {
            kind: "delegations.apply",
            ...(system ? { actor: options.appliedBy } : {}),
            target: `home/harness/${harness.id}`,
            ledger: { harness: harness.dir },
            via: "system",
          },
          async () => ({ value: undefined }),
        );
        if (!submitted.ok || submitted.replayed) return undefined;
        opened = submitted.receipt.id;
        mine = true;
        return opened;
      };
      let summary: ApplySummary;
      try {
        summary = await runPass(harness, plan, options.appliedBy, cmdFor);
      } catch (err) {
        if (mine && opened !== undefined) {
          await deps.commands.settle?.({ harness: harness.dir }, opened, {
            state: "failed",
            outcome: outcomeOf("internal"),
          });
        }
        throw err;
      }
      if (mine && opened !== undefined) {
        await deps.commands.settle?.({ harness: harness.dir }, opened, { state: "succeeded" });
      }
      return { ...summary, ...unread, ...(opened !== undefined ? { cmd: opened } : {}) };
    },

    async keepWatch(harness, request) {
      const dir = harness.dir;
      const no = maintainerOnly(dir, request.actor, "h.delegation.suspend");
      if (no !== undefined) return no;
      // The look and the line are one step, and the claim of a rollback's last step is too: of
      // the two, the one that is written down first holds.
      let answer: { readonly said: DelegationWrite | DelegationRefusal } | SafeFsFailure;
      try {
        answer = await withDelegationLog(dir, ({ lines, append, complete }) => {
          const open = openWatches(lines).find((w) => w.watch?.cmd === request.watch);
          if (open === undefined) {
            return { said: refusal("not-found", "No watch by that id is open here.") };
          }
          if (isMerging(lines, request.watch)) {
            return { said: refusal("conflict", "Its revert is being merged now.") };
          }
          if (!complete) {
            return { said: refusal("unavailable", notKept("its log can't be read whole")) };
          }
          const written = append({
            v: 1,
            at: iso(deps.now()),
            event: "kept",
            rule: open.line.rule,
            revision: open.line.revision,
            cmd: request.watch,
            ...(open.line.decision !== undefined ? { decision: open.line.decision } : {}),
            ...(open.line.subject !== undefined ? { subject: open.line.subject } : {}),
            reason: "kept-by-member",
          });
          if (written.ok) return { said: { ok: true as const } };
          return { said: refusal("unavailable", notKept(written.reason)) };
        });
      } catch {
        return refusal("unavailable", notKept("the record can't be locked now"));
      }
      return "said" in answer ? answer.said : refusal("unavailable", notKept(answer.reason));
    },
  };

  function ownerLabelOf(owner: string): string | undefined {
    if (!isId("prn", owner)) return undefined;
    try {
      const read = loadAccessSnapshot(deps.hangarRoot);
      if (read.state !== "present") return undefined;
      const row = read.snapshot.principals.find((p) => p.id === owner) as
        | { readonly displayName?: string }
        | undefined;
      return row?.displayName;
    } catch {
      return undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// Watches, as the application log holds them
// ---------------------------------------------------------------------------

/** `acted` lines whose watch has not started yet. */
function unstarted(lines: readonly DelegationLogLine[]): DelegationLogLine[] {
  const started = new Set(
    lines.filter((l) => l.event === "watch-started" && l.cmd !== undefined).map((l) => l.cmd),
  );
  return lines.filter((l) => l.event === "acted" && l.cmd !== undefined && !started.has(l.cmd));
}

/** Watches that started and have not been kept, rolled back or taken over by a person. */
function openWatches(
  lines: readonly DelegationLogLine[],
): { readonly line: DelegationLogLine; readonly watch: Watch | undefined }[] {
  const closed = endedWatches(lines);
  const plans = new Map<string, Readonly<Record<string, unknown>>>();
  for (const line of lines) {
    if (line.event === "planned" && line.decision !== undefined && line.plan !== undefined) {
      plans.set(line.decision, line.plan);
    }
  }
  const out: { line: DelegationLogLine; watch: Watch | undefined }[] = [];
  for (const line of lines) {
    if (line.event !== "watch-started" || line.cmd === undefined || closed.has(line.cmd)) continue;
    const w = line.watch as { startedAt?: unknown; until?: unknown; signals?: unknown } | undefined;
    const watch: Watch | undefined =
      typeof w?.until === "string" && line.subject !== undefined
        ? {
            rule: line.rule,
            revision: line.revision,
            action: "merge",
            subject: line.subject,
            cmd: line.cmd,
            startedAt: typeof w.startedAt === "string" ? w.startedAt : line.at,
            until: w.until,
            signals: (Array.isArray(w.signals) ? w.signals : []) as Watch["signals"],
            plan: (plans.get(line.decision ?? "") ?? {}) as unknown as Watch["plan"],
          }
        : undefined;
    out.push({ line, watch });
  }
  return out;
}

/**
 * Whether the executor wrote its line for this decision after the pass planned it: a
 * `decided` claim or a `refused` line.
 */
function executorAnswered(lines: readonly DelegationLogLine[], decision: string): boolean {
  let planned = -1;
  lines.forEach((line, at) => {
    if (line.decision === decision && line.event === "planned") planned = at;
  });
  if (planned < 0) return false;
  return lines
    .slice(planned + 1)
    .some((l) => l.decision === decision && (l.event === "decided" || l.event === "refused"));
}

/**
 * Whether a refusal says nothing a line already said: the last refusal for this decision
 * under this rule is the same, with the same verdicts for the same reasons. A decision
 * waiting on a gate is not logged again every pass.
 */
function repeats(
  lines: readonly DelegationLogLine[],
  next: Pick<DelegationLogLine, "event" | "rule" | "revision" | "decision" | "reason" | "gates">,
): boolean {
  const signature = (
    line: Pick<DelegationLogLine, "event" | "rule" | "revision" | "reason" | "gates">,
  ) =>
    JSON.stringify([
      line.event,
      line.rule,
      line.revision,
      line.reason ?? "",
      (line.gates ?? []).map((g) => [g.gate, g.outcome, g.reason ?? "", g.boundTo]),
    ]);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] as DelegationLogLine;
    if (line.decision !== next.decision) continue;
    if (line.event === "checked") continue;
    return signature(line) === signature(next);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Retire
// ---------------------------------------------------------------------------

/**
 * Retire's revoker: every rule that has not ended ends with the harness, `revoked` with
 * reason `retired`, under the retire's receipt. The plan reads and writes nothing.
 */
export const DELEGATIONS_REVOKER: RetireRevoker = {
  name: "delegations",
  async plan(ctx) {
    const read = readDelegations(ctx.harnessDir);
    const live = read.state === "present" ? read.rows.filter(mayActAgain).length : 0;
    const ending = live + (read.state === "present" ? (read.unread?.size ?? 0) : 0);
    return ending === 0
      ? []
      : [
          {
            kind: "retire.delegations",
            status: "planned",
            note: `${ending} delegation rule(s) end`,
          },
        ];
  },
  async revoke(ctx) {
    const read = readDelegations(ctx.harnessDir);
    if (read.state === "unreadable") {
      return [{ kind: "retire.delegations", status: "failed", note: "the rules cannot be read" }];
    }
    const live = read.state === "present" ? read.rows.filter(mayActAgain) : [];
    const unread = [
      ...((read.state === "present" ? read.unread : undefined) ?? NONE_UNREAD).keys(),
    ];
    // No rule to end: no effect, so a harness that never had one retires as before.
    if (live.length + unread.length === 0) return [];
    if (ctx.cmd === undefined) {
      return [{ kind: "retire.delegations", status: "failed", note: "no receipt to name" }];
    }
    const cmd = ctx.cmd;
    const ledger = delegationsLedger(ctx.harnessDir);
    let revoked = 0;
    const answer = await withLedgerLock(ledger, async () => {
      for (const rule of live) {
        const next: DelegationRuleRow = {
          ...carried(rule),
          at: iso(ctx.now),
          state: "revoked",
          reason: "retired",
          by: ctx.actor,
          cmd,
        };
        const cas = await casAppendLocked(
          ledger,
          rule.id,
          rule.state,
          next as unknown as LedgerRecord,
        );
        if (isSpent(cas)) revoked += 1;
      }
      return revoked;
    });
    const ok = !lockRefused(answer) && revoked === live.length && unread.length === 0;
    return [
      {
        kind: "retire.delegations",
        status: ok ? "done" : "failed",
        observed: `${revoked} revoked`,
        ...(unread.length > 0
          ? { note: `not ended, since what was last changed can't be read: ${unread.join(", ")}` }
          : {}),
      },
    ];
  },
};
