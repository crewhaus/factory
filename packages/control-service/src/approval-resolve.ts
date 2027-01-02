/**
 * One way a tool approval (`appr_…`) is decided, for every surface: the decision service
 * (`createDecisions`, which Home and the CLI call) and a channel daemon's buttons both
 * call {@link resolveToolApproval}, so a rule or a request to the owner is made in exactly
 * one place.
 *
 * The caller says who is asking (`who`, the principal the authorizer judges), what the
 * store records for them (`storeActor`) and the stored actor a rule or a request names
 * (`storedBy`, asked only once a decision is made). On a harness with an approver
 * projection, only a member whose class reaches the request's decides, as that member
 * (session-store's `principalAuthorizer`).
 *
 * A grant with `always` also makes a standing rule: the narrowest allow that covers the
 * approved call, for 30 days unless `days` says otherwise. The pattern is worked out
 * before anything is decided, so a call no rule can name grants nothing and answers
 * `invalid`. Only the owner makes a rule: a member's `always` grants once and files a
 * request (`dec_`, kind `standing-rule-proposal`) the owner grants or denies.
 *
 * Its static imports reach no Home package (access-control, harness-supervisor,
 * harness-registry, deployment-controller, preflight), so a compiled channel daemon loads
 * it: `@crewhaus/control-service/approval-resolve`.
 */
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  APPROVAL_ID_RE,
  type DecisionState,
  type ReceiptVia,
  memberMayDecide,
  mintId,
} from "@crewhaus/control-contract";
import {
  type ActionDecisionRow,
  type AgreementApprovalRow,
  type ApproverRead,
  type ChangeAdoptionRow,
  PROPOSAL_TTL_MS,
  type ProposalRow,
  type StandingRuleRow,
  casAppendForLine,
  decisionsLedger,
  namedFromInside,
  readApproverProjection,
} from "@crewhaus/control-records";
import { loadSettingsRules } from "@crewhaus/permission-engine";
import {
  type ApprovalActor,
  type ApprovalAuthorizer,
  type ApprovalPrincipal,
  type PendingApproval,
  createPendingApprovalStore,
  foldReadOnly,
  needsClassReason,
  principalAuthorizer,
} from "@crewhaus/session-store";
import { CREDENTIAL_FORM_WORDS } from "@crewhaus/spec-patch";
import { dueBeforeAct } from "./fallbacks";
import {
  DEFAULT_RULE_DAYS,
  type RuleWriteAnswer,
  createStandingRule,
  ruleDaysProblem,
  ruleEnd,
  standingPatternFor,
  standingRuleRefusal,
  widenedPatternProblem,
} from "./rules";
import { orUnwritten, unwritten } from "./unwritten";

export type ResolveHooks = {
  /**
   * Run the standing rule's step as a command of its own: `run` is called with the
   * receipt's id, which the rule's row keeps.
   */
  readonly ruleCommand?: (
    run: (cmd: string | undefined) => Promise<RuleWriteAnswer>,
  ) => Promise<RuleWriteAnswer>;
};

export type ResolveAnswer = {
  readonly outcome:
    | "decided"
    | "already-decided"
    | "stale"
    | "expired"
    | "forbidden"
    | "not-found"
    | "invalid"
    /**
     * Nothing could be written now, and nothing is wrong with the request: trying again may
     * do it. A grant that was recorded is kept.
     */
    | "unavailable";
  /** The tool approval as it now stands; `null` for a request to the owner, or none. */
  readonly record: PendingApproval | null;
  readonly winner?: PendingApproval;
  readonly reason?: string;
  /** The standing rule this decision made. */
  readonly rule?: StandingRuleRow;
  /** The grant stands; its standing rule could not be made, for this reason. */
  readonly ruleError?: string;
  /** The request to the owner this decision filed or decided. */
  readonly proposal?: ProposalRow;
  /** The change-adoption decision this decided. */
  readonly adoption?: ChangeAdoptionRow;
  /** The merge or rollout decision this decided. */
  readonly actionDecision?: ActionDecisionRow;
  /** The owner's approval of a creator's settings this decided. `consumed`: they are written. */
  readonly agreement?: AgreementApprovalRow;
};

export type ToolApprovalRequest = {
  /** The harness the decision is about; absent: none could be told, so single-owner mode. */
  readonly harnessDir?: string;
  /** The session root the approvals live in. */
  readonly rootDir: string;
  /** The `appr_…` id. */
  readonly ref: string;
  readonly choice: "grant" | "deny";
  /** Whom the authorizer and the owner check judge. */
  readonly who: ApprovalPrincipal;
  /** What the store records as the decider. */
  readonly storeActor: ApprovalActor;
  /** The stored actor a rule or a request to the owner names; asked once a decision is made. */
  readonly storedBy: () => Promise<string>;
  readonly via: ReceiptVia;
  /** A grant that also makes a standing rule. */
  readonly always?: boolean;
  /** How long the standing rule lasts, 1-365; default 30. */
  readonly days?: number;
  /** A wider glob for the rule than the call's own value: the owner's, with `confirm`. */
  readonly pattern?: string;
  /** The tool's name, typed to confirm a wider `pattern`. */
  readonly confirm?: string;
  /** Decide only when the request is in this state now. */
  readonly expect?: DecisionState;
  /** The approvals store's TTL, in days. */
  readonly ttlDays?: number;
};

export type ToolApprovalDeps = {
  readonly now: () => number;
  /** The approver projection reader; the default caches for one second. */
  readonly approvers?: (harnessDir: string) => ApproverRead;
  /** See {@link Judged}. */
  readonly ownsHome?: (who: ApprovalPrincipal) => boolean;
};

type Judged = {
  readonly approvers: (harnessDir: string) => ApproverRead;
  readonly now: () => number;
  /**
   * Whether the person owns the Home this is decided in, asked where a harness has no list
   * of who may approve. Not given: nobody does.
   */
  readonly ownsHome?: (who: ApprovalPrincipal) => boolean;
};

/** Why a call cannot become a standing rule, in words. */
export const NARROW_WORDS: Readonly<Record<string, string>> = {
  undeclared: "the tool does not say which argument decides where it acts",
  "no-scoping-argument": "no argument of the tool decides where it acts",
  "not-parsed": "the call's input does not parse",
  "no-value": "the call names no place to allow",
  "several-places": "the call acts on more than one place",
  "not-representable": "the call's value cannot be written as a rule",
  "every-value": "the call acts on every value at once",
  "carries-credential": "the call's value carries a credential, which a rule must not hold",
};

/**
 * The authorizer a decision on a harness uses: the projection's, or, with no harness,
 * single-owner mode recording the principal when there is one. A service principal
 * decides `operator` requests only, with a harness or without one.
 */
export function authorizerFor(
  harnessDir: string | undefined,
  who: ApprovalPrincipal,
  deps: Judged,
): ApprovalAuthorizer {
  if (harnessDir !== undefined) {
    return principalAuthorizer(harnessDir, who, { reader: deps.approvers, now: deps.now });
  }
  return ({ requiredClass }) => {
    if (who.service === true && requiredClass !== "operator") {
      return { ok: false, reason: needsClassReason(requiredClass) };
    }
    return who.principal !== undefined ? { ok: true, principal: who.principal } : { ok: true };
  };
}

/**
 * Whether `who` may make and end standing rules on the harness: its owner. A harness with
 * an approver projection has the owner that names. One without is its Home's owner's, as
 * `ownsHome` answers it: where no owner is on record, a caller whom no record names is the
 * owner. Never a service, and nobody when the projection or the records cannot be read.
 */
export function mayManage(
  harnessDir: string | undefined,
  who: ApprovalPrincipal,
  deps: Judged,
): boolean {
  if (harnessDir === undefined || who.service === true) return false;
  const read = deps.approvers(harnessDir);
  if (read.state === "absent") return deps.ownsHome?.(who) === true;
  if (read.state !== "present" || who.principal === undefined) return false;
  return memberMayDecide(read.projection, who.principal, "owner", deps.now());
}

const runRule = (
  hooks: ResolveHooks | undefined,
  run: (cmd: string | undefined) => Promise<RuleWriteAnswer>,
): Promise<RuleWriteAnswer> =>
  hooks?.ruleCommand !== undefined ? hooks.ruleCommand(run) : run(undefined);

/** What allowing a request about people from now on answers: a rule holds the call's words. */
export const PEOPLE_ONCE =
  "A request from a conversation that used private notes is allowed once, never from now on.";

/** What a standing rule made from a decision that does not stand answers. */
export const APPROVAL_GONE =
  "the approval this rule comes from does not stand (withdrawn, ended or not granted), so no standing rule was made";

/**
 * Why tool approval `ref`, in the store at `rootDir`, does not stand as a grant a standing
 * rule may be made from, or `undefined` when it does: the store reads, the record is in
 * it, every claim of it can be read, it was granted, and it was neither superseded nor
 * ended. The store is read whole and never rewritten.
 */
export function approvalStillStands(rootDir: string, ref: string): string | undefined {
  let folded: ReturnType<typeof foldReadOnly>;
  try {
    folded = foldReadOnly(rootDir);
  } catch {
    return APPROVAL_GONE;
  }
  if (folded.state === "unreadable") return APPROVAL_GONE;
  if (folded.faults.some((fault) => fault.id === ref)) return APPROVAL_GONE;
  const record = folded.records.find((r) => r.id === ref);
  if (record === undefined || record.supersededBy !== undefined) return APPROVAL_GONE;
  if (record.expiredAt !== undefined || record.decision !== "grant") return APPROVAL_GONE;
  return undefined;
}

/**
 * The session folder a request to the owner keeps beside its approval's id, so whoever
 * answers it reads the approval where it is: relative to the harness when the folder lies
 * inside it, else absolute. `undefined` for the harness's own `.crewhaus/sessions`.
 */
function keptSessionRoot(harnessDir: string, rootDir: string): string | undefined {
  const harness = resolve(harnessDir);
  const root = resolve(rootDir);
  if (root === join(harness, ".crewhaus", "sessions")) return undefined;
  const rel = relative(harness, root);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return root;
  return rel === "" ? "." : rel;
}

/**
 * Decide tool approval `request.ref` in the store at `request.rootDir`: the pattern a
 * standing rule would take is worked out first, the decision is made through the store's
 * `decide` with the projection's authorizer, and then the owner's rule is made or a
 * member's request to the owner is filed.
 */
export async function resolveToolApproval(
  request: ToolApprovalRequest,
  deps: ToolApprovalDeps,
  hooks?: ResolveHooks,
): Promise<ResolveAnswer> {
  if (!APPROVAL_ID_RE.test(request.ref)) {
    return { outcome: "invalid", record: null, reason: `"${request.ref}" is not an approval id` };
  }
  const { now, ownsHome } = deps;
  const judged: Judged = {
    approvers: deps.approvers ?? readApproverProjection,
    now,
    ...(ownsHome !== undefined ? { ownsHome } : {}),
  };
  const { harnessDir, who } = request;
  const root = request.rootDir;
  const always = request.always === true;
  const folded = foldReadOnly(root);
  if (folded.state === "unreadable") {
    return {
      outcome: "unavailable",
      record: null,
      reason: `the approvals can't be read, so nothing was decided: ${folded.reason}`,
    };
  }
  const found = folded.records.find((r) => r.id === request.ref);
  let owner = false;
  let rule: { readonly tool: string; readonly pattern: string; readonly days: number } | undefined;
  if (always) {
    if (request.choice !== "grant") {
      return { outcome: "invalid", record: null, reason: "always applies only to a grant" };
    }
    if (harnessDir === undefined) {
      return {
        outcome: "invalid",
        record: null,
        reason: "a standing rule is kept in a harness, and none was found: pass --dir <harness>",
      };
    }
    const days = request.days ?? DEFAULT_RULE_DAYS;
    const daysProblem = ruleDaysProblem(days);
    if (daysProblem !== undefined) return { outcome: "invalid", record: null, reason: daysProblem };
    const record = found;
    if (record === undefined) return { outcome: "not-found", record: null };
    if (record.sensitivity === "people") {
      return { outcome: "invalid", record, reason: PEOPLE_ONCE };
    }
    owner = mayManage(harnessDir, who, judged);
    if (request.pattern !== undefined) {
      if (!owner) return { outcome: "forbidden", record, reason: needsClassReason("owner") };
      if (request.confirm !== record.toolName) {
        return {
          outcome: "invalid",
          record,
          reason: `a wider rule is confirmed by typing the tool's name, ${record.toolName}`,
        };
      }
      const problem = widenedPatternProblem(
        record.toolName,
        record.input,
        request.pattern,
        harnessDir,
      );
      if (problem !== undefined) return { outcome: "invalid", record, reason: problem };
      rule = { tool: record.toolName, pattern: request.pattern, days };
    } else {
      const narrow = standingPatternFor(record.toolName, record.input, harnessDir);
      if ("refused" in narrow) {
        const words =
          "form" in narrow
            ? `the call's value carries a credential (${CREDENTIAL_FORM_WORDS[narrow.form]}), which a rule must not hold`
            : (NARROW_WORDS[narrow.refused] ?? narrow.refused);
        return {
          outcome: "invalid",
          record,
          reason: `no standing rule can name this call: ${words} (${narrow.refused})`,
        };
      }
      rule = { tool: record.toolName, pattern: narrow.pattern, days };
    }
    if (owner) {
      try {
        loadSettingsRules(harnessDir);
      } catch (err) {
        const reason = namedFromInside(harnessDir, (err as Error).message);
        return { outcome: "invalid", record, reason };
      }
    }
  }

  // A request past its deadline gets the agreement's fallback first (#517).
  if (found !== undefined) {
    const where = { ...(harnessDir !== undefined ? { harnessDir } : {}), rootDir: root };
    const waits = await dueBeforeAct(request.ref, { ...where, record: found }, deps.now());
    if (waits !== undefined) return waits;
  }
  if (rule !== undefined && owner && harnessDir !== undefined) {
    // The yes is for the call and for the rule: it is not given while the rule can't be made.
    const closed = await standingRuleRefusal(harnessDir);
    if (closed !== undefined) return { ...unwritten(closed), record: found ?? null };
  }
  const store = createPendingApprovalStore({
    rootDir: root,
    ...(request.ttlDays !== undefined ? { ttlDays: request.ttlDays } : {}),
    now: () => new Date(deps.now()),
  });
  const answer = await orUnwritten([harnessDir, root], () =>
    store.decide(
      request.ref,
      {
        choice: request.choice,
        actor: request.storeActor,
        via: request.via,
        ...(request.expect !== undefined ? { expect: request.expect } : {}),
        ...(always && owner ? { always: true } : {}),
      },
      { authorize: authorizerFor(harnessDir, who, judged) },
    ),
  );
  if (answer.outcome === "unavailable") return answer;
  const base: ResolveAnswer = {
    outcome: answer.outcome,
    record: answer.record,
    ...(answer.winner !== undefined ? { winner: answer.winner } : {}),
    ...(answer.reason !== undefined ? { reason: answer.reason } : {}),
  };
  const made = rule;
  if (answer.outcome !== "decided" || made === undefined || harnessDir === undefined) return base;
  const nowMs = deps.now();
  const by = await request.storedBy();
  const expiresAt = ruleEnd(nowMs, made.days);
  if (owner) {
    const written = await runRule(hooks, (cmd) =>
      createStandingRule({
        harnessDir,
        tool: made.tool,
        pattern: made.pattern,
        reason: "approval",
        derivedFrom: request.ref,
        derivesFrom: () => approvalStillStands(root, request.ref),
        createdBy: by,
        expiresAt,
        ...(cmd !== undefined ? { cmd } : {}),
        now: nowMs,
      }),
    );
    return written.ok ? { ...base, rule: written.rule } : { ...base, ruleError: written.reason };
  }
  const id = mintId("dec", { now: nowMs });
  const sessionRoot = keptSessionRoot(harnessDir, root);
  const proposal: ProposalRow = {
    id,
    kind: "standing-rule-proposal",
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + PROPOSAL_TTL_MS).toISOString(),
    requiredClass: "owner",
    derivedFrom: request.ref,
    ...(sessionRoot !== undefined ? { sessionRoot } : {}),
    proposedBy: by,
    terms: { ruleKind: "allow", tool: made.tool, pattern: made.pattern, expiresAt },
    state: "pending",
  };
  const filed = await casAppendForLine(decisionsLedger(harnessDir), id, null, proposal);
  if (!filed.ok || !filed.applied) {
    return {
      ...base,
      ruleError: `the request to the owner could not be filed${filed.ok ? "" : `: ${filed.reason}`}`,
    };
  }
  return { ...base, proposal };
}
