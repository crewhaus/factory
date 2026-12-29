/**
 * The fleet approvals inbox — every harness's parked tool-approval requests
 * in one list, and the two writes that settle them.
 *
 * READS FOLD, THEY NEVER LIST. An inbox is polled; polling must never
 * rewrite an operator's approvals ledger. So reads take the JSONL through
 * control-records' tail reader, under the same caps as every other view in
 * this package but from the file's NEWEST end, so a large file shows its
 * latest asks, and fold it the store's way (`foldWithClaims`): the first
 * decision on a request wins, and the decision claims beside the file outrank
 * it, so a line that disagrees with a claim never folds. A final line with no
 * newline is a write still landing: it waits for the next read.
 *
 * WRITES GO THROUGH THE DECISION SERVICE. Grant and deny call control-service's
 * `decisions.resolve`, the one decision path the CLI takes too: it decides by the
 * signed-in member's class and records that member, through the store's
 * `decide`, which takes the session root's lock and publishes an exclusive
 * decision claim. The first decision on a request wins, from Home, the CLI or a
 * channel, and a later one is answered with the winner. The CLI
 * (`crewhaus approvals`) and the runtime's re-resolve path read through the
 * same store, so a manager can never write a shape they do not recognize.
 *
 * THE FILE LIVES WHERE THE SESSIONS DO. `approvals.jsonl` sits beside the
 * session files, so a harness that relocated its session root with
 * `CREWHAUS_SESSION_DIR` relocated its approvals too — the inbox resolves
 * the root the same env-override-aware, containment-checked way the sessions
 * browser does (§3.7).
 */
import { constants, accessSync } from "node:fs";
import { join } from "node:path";
import { APPROVAL_ID_RE } from "@crewhaus/control-contract";
import { readTail } from "@crewhaus/control-records";
import type { DecisionActor, Decisions } from "@crewhaus/control-service";
import { namedFromInside } from "@crewhaus/harness-supervisor";
import {
  type ApprovalDecision,
  type PendingApproval,
  foldWithClaims,
} from "@crewhaus/session-store";
import { MAX_JSONL_BYTES, MAX_JSONL_LINES } from "./constants";
import { maskDeep } from "./mask";
import { resolveContained } from "./safety";
import { approvalsRootOf } from "./sessions";

export const APPROVALS_FILENAME = "approvals.jsonl";
export { APPROVAL_ID_RE };

export function isApprovalId(id: string): boolean {
  return APPROVAL_ID_RE.test(id);
}

/** One inbox row. The tool input is rendered VERBATIM (masked) — an approver
 *  cannot judge a call they cannot see. */
export type ApprovalRow = {
  readonly id: string;
  readonly harnessId: string;
  readonly harnessDir: string;
  readonly specName: string;
  readonly toolName: string;
  /** Verbatim tool input, credential-masked; `null` when the reader may not read content. */
  readonly input: unknown;
  /** Set when the input exists but this reader may not read it. */
  readonly inputWithheld?: true;
  /** Set when it is withheld because its conversation used private profile notes. */
  readonly hidden?: readonly ["people"];
  /** Empty unless the input is served beside it. */
  readonly inputHash: string;
  readonly surface: string;
  readonly createdAt: string;
  readonly status: "pending" | "granted" | "granted-always" | "denied" | "consumed" | "superseded";
  /**
   * Who decided, as Home shows it: the person's display name while a live grant covering this
   * harness is theirs, else "a person"; `null` while it waits and when no person decided it.
   */
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  /** The grant was recorded with a standing rule: a narrow, expiring `alwaysAllow`
   *  in the harness's `.crewhaus/settings.json` covers the call it was made from. */
  readonly always?: boolean;
  /** The run that parked on this approval — the grant-and-resume link. */
  readonly runId: string;
  readonly sessionId: string;
  /** The `crewhaus daemon`/run route a UI links to for the parked run. */
  readonly parkedRun: {
    readonly harnessId: string;
    readonly runId: string;
    readonly sessionId: string;
  };
};

export type ApprovalsView = {
  readonly approvals: readonly ApprovalRow[];
  readonly pending: number;
  /** Harness ids whose approvals file was capped mid-read. */
  readonly truncatedHarnesses: readonly string[];
  /** Harnesses whose sessions folder lies outside them: their approvals are not read. */
  readonly unreachableHarnesses: ReadonlyArray<{ readonly id: string; readonly specName: string }>;
};

/** One request's state, the inbox's own rule: only `"pending"` waits on a person.
 *  Exported for the command menu, which indexes what is pending by it. */
export function statusOf(a: PendingApproval): ApprovalRow["status"] {
  // A replaced request is settled whatever it said before; first, as
  // `effectiveDecisionState` puts it.
  if (a.supersededBy !== undefined) return "superseded";
  // #383 — a standing allow is the terminal state whether or not the parked
  // call was since consumed (mirrors the CLI's approvalStatus).
  if (a.decision === "grant" && a.always === true) return "granted-always";
  if (a.consumedAt !== undefined) return "consumed";
  if (a.decision === "grant") return "granted";
  if (a.decision === "deny") return "denied";
  return "pending";
}

/** Fold one harness's approvals log the store's way: first decision wins, and
 *  the decision claims beside it outrank it. Never compacts, never evicts,
 *  never repairs. The session root is contained in the harness: a root that
 *  lies outside it once every link is followed is unreachable, lists nothing
 *  and says `unreachable`, and nothing under it is read. Inside a contained
 *  root, a log that is a link out of that root lists nothing. */
export function foldApprovals(harnessDir: string): {
  readonly approvals: readonly PendingApproval[];
  readonly truncated: boolean;
  readonly unreachable?: true;
} {
  const root = approvalsRootOf(harnessDir);
  if (root === undefined) return { approvals: [], truncated: false, unreachable: true };
  const read = readTail(root, APPROVALS_FILENAME, {
    maxLines: MAX_JSONL_LINES,
    maxBytes: MAX_JSONL_BYTES,
    followLeafSymlink: true,
  });
  if (read.state !== "read") return { approvals: [], truncated: false };
  const approvals = foldWithClaims(root, read.records).records;
  return { approvals, truncated: read.truncated };
}

export type ApprovalHarness = {
  readonly id: string;
  readonly dir: string;
  readonly specName: string;
  /** The harness's groups, which a name is scoped to with its id. */
  readonly groups?: readonly string[];
};

/** The scoped display name of a principal on a harness, or `undefined` where Home shows none. */
export type ApprovalLabelOf = (
  principal: unknown,
  harness: { readonly id: string; readonly groups: readonly string[] },
) => string | undefined;

/** The words a person's decision is shown with when Home names no one for it. */
export const UNNAMED_DECIDER = "a person";

/**
 * Who decided a row, as the inbox shows it: the scoped name of the person who decided, or
 * "a person" when Home names no one for them on this harness. `null` while it waits, and for
 * a request an agreement or a delegated rule decided, since no person did. The free text a
 * record keeps for who decided is never shown.
 */
export function decidedByLabel(
  a: PendingApproval,
  harness: { readonly id: string; readonly groups: readonly string[] },
  labelOf: ApprovalLabelOf | undefined,
): string | null {
  if (a.decision !== "grant" && a.decision !== "deny") return null;
  const resolvedBy: unknown = (a as { readonly resolvedBy?: unknown }).resolvedBy;
  if (resolvedBy === "policy" || resolvedBy === "delegation") return null;
  const stored = typeof a.decidedBy === "string" ? a.decidedBy.trim() : undefined;
  const named =
    labelOf?.(a.decidedByPrincipal, harness) ??
    (stored !== undefined && /^prn_/.test(stored) ? labelOf?.(stored, harness) : undefined);
  return named ?? UNNAMED_DECIDER;
}

/** Whether a request's input is served, and if not, why. */
export type InputShown = "shown" | "no-content" | "people";

/** What a served request says in place of an input withheld as private profile notes are. */
export const PEOPLE_HIDDEN = { inputWithheld: true, hidden: ["people"] } as const;

/**
 * Whether a reader is served a request's input: only with the harness's content, and only
 * when the people check (`shown`, `requestShownOf`'s answer for it) says so. The check is
 * asked of no one who may not read the content. For them, and with no check given, the
 * request's own mark decides.
 *
 * First consumers: this inbox and the decisions of `api/v1`.
 */
export function inputShown(
  record: Pick<PendingApproval, "sensitivity">,
  content: boolean,
  shown?: () => boolean,
): InputShown {
  const marked = record.sensitivity === "people";
  if (!content) return marked ? "people" : "no-content";
  return (shown?.() ?? !marked) ? "shown" : "people";
}

/** Fold every registered harness's approvals into one inbox, newest first. */
export function approvalsInbox(
  harnesses: readonly ApprovalHarness[],
  opts: {
    readonly includeSettled?: boolean;
    /** Whether the reader may read this harness's content; the tool input is withheld otherwise. */
    readonly showsContent?: (harnessId: string) => boolean;
    /**
     * The people check of one request, for a reader of the content; absent, one marked as
     * about people has its input withheld and any other has not.
     */
    readonly requestShown?: (
      harness: Pick<ApprovalHarness, "id" | "dir">,
      record: PendingApproval,
    ) => boolean;
    /** Who decided, by name, scoped to the harness; absent, every person reads "a person". */
    readonly labelOf?: ApprovalLabelOf;
  } = {},
): ApprovalsView {
  const rows: ApprovalRow[] = [];
  const truncatedHarnesses: string[] = [];
  const unreachableHarnesses: Array<{ id: string; specName: string }> = [];
  for (const harness of harnesses) {
    const { approvals, truncated, unreachable } = foldApprovals(harness.dir);
    if (truncated) truncatedHarnesses.push(harness.id);
    if (unreachable === true) {
      unreachableHarnesses.push({ id: harness.id, specName: harness.specName });
    }
    const content = opts.showsContent?.(harness.id) ?? true;
    for (const a of approvals) {
      const status = statusOf(a);
      if (opts.includeSettled !== true && status !== "pending") continue;
      const { requestShown } = opts;
      const shown = inputShown(
        a,
        content,
        requestShown === undefined ? undefined : () => requestShown(harness, a),
      );
      rows.push({
        id: a.id,
        harnessId: harness.id,
        harnessDir: harness.dir,
        specName: harness.specName,
        toolName: a.toolName,
        // Verbatim, then masked: the approver sees the real call, never a
        // credential that happened to be an argument to it. A reader who may not read
        // this harness's content sees that it is withheld, not what it says.
        input: shown === "shown" ? maskDeep(a.input ?? null) : null,
        ...(shown === "no-content" ? { inputWithheld: true as const } : {}),
        ...(shown === "people" ? PEOPLE_HIDDEN : {}),
        inputHash: shown === "shown" ? a.inputHash : "",
        surface: a.surface,
        createdAt: a.createdAt,
        status,
        decidedBy: decidedByLabel(
          a,
          { id: harness.id, groups: harness.groups ?? [] },
          opts.labelOf,
        ),
        decidedAt: a.decidedAt ?? null,
        ...(a.always === true ? { always: true } : {}),
        runId: a.runId,
        sessionId: a.sessionId,
        parkedRun: { harnessId: harness.id, runId: a.runId, sessionId: a.sessionId },
      });
    }
  }
  rows.sort((x, y) => (x.createdAt < y.createdAt ? 1 : x.createdAt > y.createdAt ? -1 : 0));
  return {
    approvals: rows,
    pending: rows.filter((r) => r.status === "pending").length,
    truncatedHarnesses,
    unreachableHarnesses,
  };
}

/** Why a decision is refused when the harness's sessions folder is outside it. */
const UNREACHABLE_REASON = "this harness's sessions folder is outside the harness";

export type ResolveApprovalResult =
  | { readonly outcome: "resolved"; readonly approval: PendingApproval }
  | { readonly outcome: "not-found" }
  | { readonly outcome: "unreachable"; readonly reason: string }
  /** Another decision came first; `approval` is the record as it left it. */
  | { readonly outcome: "already-decided"; readonly approval: PendingApproval }
  /** The request is spent or replaced, so there is nothing left to decide. */
  | { readonly outcome: "stale"; readonly approval: PendingApproval }
  | { readonly outcome: "expired"; readonly approval: PendingApproval }
  | { readonly outcome: "forbidden"; readonly reason: string }
  | { readonly outcome: "invalid"; readonly reason: string };

/** Why the approvals under `root` are not reached: this account may not read them, or they lie outside. */
function unreachedReason(root: string | undefined): string {
  try {
    if (root !== undefined) accessSync(join(root, APPROVALS_FILENAME), constants.R_OK);
  } catch (err) {
    const { code } = err as { code?: unknown };
    if (code === "EACCES" || code === "EPERM")
      return `${APPROVALS_FILENAME} can't be read (${code})`;
  }
  return UNREACHABLE_REASON;
}

/**
 * Record a decision through the decision service, so the CLI verbs and the
 * runtime's re-resolve path see exactly the record they expect, and the first
 * decision wins: a request already decided from any surface answers
 * `already-decided`. The decision is recorded as coming through Home, as the
 * member `actor` names, with Home's operator label as its display name.
 *
 * The session root is the harness's own, contained to it: one that lies outside
 * the harness once every link is followed answers `unreachable` before anything
 * is read, and the decision service is never called.
 *
 * `ttlDays` is passed as `Number.MAX_SAFE_INTEGER` deliberately: `resolve`
 * folds the file to find the record, and a manager settling an approval that
 * happens to be a day past its TTL should say "not found" for the right
 * reason (the record is gone) rather than silently miss a record still on
 * disk. Eviction stays the store's own job, on its own schedule.
 */
export async function resolveApproval(args: {
  readonly decisions: Decisions;
  readonly harnessDir: string;
  readonly approvalId: string;
  readonly decision: ApprovalDecision;
  readonly actor: DecisionActor;
}): Promise<ResolveApprovalResult> {
  if (!isApprovalId(args.approvalId)) return { outcome: "not-found" };
  const root = approvalsRootOf(args.harnessDir);
  if (root === undefined || resolveContained(root, APPROVALS_FILENAME) === undefined) {
    return { outcome: "unreachable", reason: unreachedReason(root) };
  }
  const answer = await args.decisions.resolve({
    harnessDir: args.harnessDir,
    rootDir: root,
    ref: args.approvalId,
    choice: args.decision,
    actor: args.actor,
    via: "home",
    ttlDays: Number.MAX_SAFE_INTEGER,
  });
  switch (answer.outcome) {
    case "decided":
      return answer.record === null
        ? { outcome: "not-found" }
        : { outcome: "resolved", approval: answer.record };
    case "not-found":
      return { outcome: "not-found" };
    case "forbidden":
      return {
        outcome: "forbidden",
        reason: answer.reason ?? "not allowed to decide this request",
      };
    case "invalid":
      return { outcome: "invalid", reason: answer.reason ?? "the request is not valid" };
    case "unavailable":
      return {
        outcome: "unreachable",
        reason: namedFromInside(args.harnessDir, answer.reason ?? "try again in a moment"),
      };
    case "already-decided":
    case "stale":
    case "expired":
      return answer.record === null
        ? { outcome: "not-found" }
        : { outcome: answer.outcome, approval: answer.winner ?? answer.record };
  }
}

/**
 * What the route says when a decision is refused: fixed text naming the state,
 * never who decided (`decidedBy` is free text a surface supplied).
 */
export function refusedDecisionMessage(
  outcome: "already-decided" | "stale" | "expired",
  approval: PendingApproval,
): string {
  if (outcome === "expired") return "This request has expired.";
  if (approval.supersededBy !== undefined && approval.supersededReason === "run-cancelled") {
    return "This request was withdrawn: its run was cancelled.";
  }
  if (approval.supersededBy !== undefined) return "This request was replaced by a newer one.";
  if (approval.consumedAt !== undefined) return "This request was already used.";
  if (approval.decision === "grant") return "This request was already granted.";
  if (approval.decision === "deny") return "This request was already denied.";
  return "This request was already settled.";
}

/** Count pending approvals for one harness — the cheap fleet-badge read. */
export function pendingApprovalCount(harnessDir: string): number {
  return pendingApprovalsOf(harnessDir) ?? 0;
}

/**
 * Pending approvals for one harness, or `undefined` when its sessions folder lies outside
 * it: then nothing was read, and the count is unknown rather than none.
 */
export function pendingApprovalsOf(harnessDir: string): number | undefined {
  const folded = foldApprovals(harnessDir);
  if (folded.unreachable === true) return undefined;
  return folded.approvals.filter((a) => statusOf(a) === "pending").length;
}

/** The default (un-relocated) approvals path, for messages. */
export function defaultApprovalsPath(harnessDir: string): string {
  return join(harnessDir, ".crewhaus", "sessions", APPROVALS_FILENAME);
}
