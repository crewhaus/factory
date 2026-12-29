/**
 * The agreement's fallbacks, applied at the deadline (#517).
 *
 * A decision the harness raised carries, from its park, what it becomes when nobody answers
 * by its deadline: `deny`, `continue-independent` (a deny that tells the run to carry on
 * without it), `defer` (put off once, by the deadline's own length), or `pause-lane` (the
 * harness's intake is paused, and the request keeps waiting for a person). Each is applied
 * at most once, recorded as the agreement's: `resolvedBy: "policy"`, the agreement's
 * revision, and the system actor that applied it (`appliedBy`), never a person and never a
 * grant. A claim that exists first wins: a fallback after a person's decision changes
 * nothing, and a person deciding after a fallback is told it was already decided.
 *
 * {@link applyDueFallbacks} reads only the harness's own records: the approvals in its
 * session root and its decision ledger. It never reads Home's directory or the attention
 * overlays, so a head that holds the decision applies the fallback the same way with Home
 * running or not. A tool approval (`appr_`) is due at the later of its deadline and the
 * time `decisions.defer` moved it to; a `dec_` decision at its own recorded deadline, which
 * an attention overlay never moves.
 *
 * A `pause-lane` fallback is done in two steps, each an exclusive claim in the ledger that
 * holds the request: `fallback/<id>` records the agreement's outcome (so a fallback after a
 * person's claim loses), and `fallback-paused/<id>` records that the harness's intake was
 * paused for it. Only a pass given a way to pause (`FallbackOptions.pause`) takes either,
 * and the second only once the pause is in the operator record; a pause that fails is
 * tried again by the next pass, and a completed one is never due again.
 */
import { effectiveDecisionState } from "@crewhaus/control-contract";
import {
  type ActionDecisionRow,
  type LedgerRecord,
  actionDecisionOverdue,
  actionDecisionState,
  casAppend,
  decisionsLedger,
  ledgerAppendRefusal,
  lockProblem,
  publishClaim,
  readActionDecisions,
  readClaim,
  writeOwedMoves,
} from "@crewhaus/control-records";
import {
  ApprovalsUnavailableError,
  type PendingApproval,
  approvalsLedger,
  closedSessionRoot,
  containedSessionRoot,
  createPendingApprovalStore,
  foldReadOnly,
  writeOwedLines,
} from "@crewhaus/session-store";
import { type Unwritten, dueFirst, isSpent, namedFromEither } from "./unwritten";

/** One fallback applied by a pass. */
export type AppliedFallback = {
  readonly ref: string;
  readonly outcome: "deny" | "continue-independent" | "defer" | "pause-lane" | "expired";
};

export type FallbackPass = {
  readonly applied: readonly AppliedFallback[];
  /** A `pause-lane` fallback was applied: the caller pauses the harness, once. */
  readonly pause: boolean;
  /** Why a source could not be read, or a due fallback not applied; the next pass tries again. */
  readonly problems: readonly string[];
};

export type FallbackOptions = {
  readonly now: number;
  /** A system actor (`sys:scheduler`, `sys:runtime`): never a person. */
  readonly appliedBy: string;
  /** The session root to read; the harness's own when it lies inside the harness. */
  readonly rootDir?: string;
  /**
   * Why the sessions its environment files name can't be opened, as `closedSessionRoot` says it:
   * the pass names it. Without `rootDir` and this, the harness's own folder is looked at.
   */
  readonly closed?: string;
  /**
   * Pause the harness's intake for a deadline, answering whether the operator record now
   * says paused. Absent: a due `pause-lane` fallback is left for a pass that can pause.
   */
  readonly pause?: () => Promise<boolean>;
};

/** The claim that records a `pause-lane` fallback's pause as done. */
const pausedClaim = (id: string): string => `fallback-paused/${id}`;

/** Whether a `pause-lane` fallback of `id` has its pause done, in `ledger`. */
function pauseDone(ledger: Parameters<typeof readClaim>[0], id: string): boolean {
  return readClaim(ledger, pausedClaim(id)).ok;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * The harness's default session root, when it lies inside the harness. A caller whose
 * harness names another one in its environment files passes `rootDir` (Home's sweep does).
 * Nothing here reads Home's packages, so a compiled daemon may load this module.
 */
function sessionRootOf(harnessDir: string): string | undefined {
  try {
    return containedSessionRoot(harnessDir, {});
  } catch {
    return undefined;
  }
}

/** Why the approvals can't be looked at, so that no root is never taken for no approvals. */
function closedOf(
  harnessDir: string,
  options: Pick<FallbackOptions, "rootDir" | "closed">,
): string | undefined {
  if (options.closed !== undefined || options.rootDir !== undefined) return options.closed;
  return closedSessionRoot(harnessDir, {});
}

/**
 * Whether a pass has something to do: a decision of the harness past its deadline with a fallback
 * to apply, or records that can't be read, which the pass names. Reads only.
 */
export function hasDueFallback(
  harnessDir: string,
  options: Omit<FallbackOptions, "appliedBy">,
): boolean {
  if (closedOf(harnessDir, options) !== undefined) return true;
  const root = options.rootDir ?? sessionRootOf(harnessDir);
  if (root !== undefined) {
    try {
      const folded = foldReadOnly(root);
      if (folded.state === "unreadable") return true;
      const ledger = approvalsLedger(root);
      for (const record of folded.records) {
        const state = effectiveDecisionState(record, null, options.now);
        if (state.overdue !== true || state.fallback === undefined) continue;
        // A pause-lane whose pause is done waits for a person, with nothing left to apply.
        if (state.fallback === "pause-lane" && pauseDone(ledger, record.id)) continue;
        return true;
      }
    } catch {
      // An unreadable root is the pass's problem to report.
      return true;
    }
  }
  const read = readActionDecisions(harnessDir);
  if (read.state === "unreadable") return true;
  return (
    read.state === "present" && read.rows.some((r) => actionDecisionDue(harnessDir, r, options.now))
  );
}

/** When a `dec_` decision's one policy deferral ends, from its claim; `undefined` without one. */
function deferredUntilOf(claim: ReturnType<typeof readClaim>): number | undefined {
  if (!claim.ok) return undefined;
  const until = (claim.content.record as { until?: unknown }).until;
  const ms = typeof until === "string" ? Date.parse(until) : Number.NaN;
  return Number.isFinite(ms) && iso(ms) === until ? ms : undefined;
}

/**
 * Whether a `dec_` decision has a fallback still to apply at `now`: past its deadline, and
 * neither paused for already nor put off past `now` by its one deferral.
 */
function actionDecisionDue(harnessDir: string, row: ActionDecisionRow, now: number): boolean {
  if (!actionDecisionOverdue(row, now)) return false;
  const ledger = decisionsLedger(harnessDir);
  if (row.ifUnanswered === "pause-lane") return !pauseDone(ledger, row.id);
  // A deferral that can't be read, or holds no time, is due: applying it says what is wrong.
  const until = deferredUntilOf(readClaim(ledger, `fallback/${row.id}`));
  return until === undefined || now >= until;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** How many decisions one problem names. */
const NAMED = 5;

/** The due fallbacks that could not be applied, in one line: which, and why the first was not. */
function notApplied(failed: readonly { readonly ref: string; readonly why: string }[]): string[] {
  const [first] = failed;
  if (first === undefined) return [];
  const named = failed.slice(0, NAMED).map((f) => f.ref);
  const more = failed.length > NAMED ? ` and ${failed.length - NAMED} more` : "";
  return [`no fallback could be applied to ${named.join(", ")}${more}: ${first.why}`];
}

/** Write what a due fallback makes of a decision: whether this pass did, or another was first. */
async function settled(harnessDir: string, next: ActionDecisionRow): Promise<boolean> {
  const row = next as unknown as LedgerRecord;
  const cas = await casAppend(decisionsLedger(harnessDir), next.id, "pending", row);
  // One that is claimed is settled: every reader sees it, and only its line is missing.
  if (!cas.ok && cas.claimed !== true) throw new NotAppliedError(cas.reason);
  return isSpent(cas);
}

/** A due fallback of one decision that can't be recorded, or whose earlier claim can't be read. */
class NotAppliedError extends Error {}

/** Apply one `dec_` decision's due fallback, once. It throws when that can't be recorded. */
async function applyToActionDecision(
  harnessDir: string,
  row: ActionDecisionRow,
  options: FallbackOptions,
): Promise<AppliedFallback | undefined> {
  const fallback = row.ifUnanswered;
  if (fallback === undefined) return undefined;
  const ledger = decisionsLedger(harnessDir);
  if (fallback === "deny" || fallback === "continue-independent") {
    const decided: ActionDecisionRow = {
      ...row,
      state: "denied",
      decision: "deny",
      decidedAt: iso(options.now),
      resolvedBy: "policy",
      appliedBy: options.appliedBy,
    };
    // The claim a person's decision takes: whoever is first wins.
    return (await settled(harnessDir, decided)) ? { ref: row.id, outcome: fallback } : undefined;
  }
  const prior = readClaim(ledger, `fallback/${row.id}`);
  if (fallback === "defer") {
    // The one deferral is the claim's `until`: the decisions ledger keeps no second
    // pending row, so the row's own deadline stays as it was opened.
    const until = deferredUntilOf(prior);
    if (prior.ok) {
      if (until === undefined) throw new NotAppliedError("its deferral holds no time");
      // Past it, the decision ends as expired, never a second fallback.
      if (options.now < until) return undefined;
      const ended: ActionDecisionRow = { ...row, state: "expired", expiredAt: iso(options.now) };
      return (await settled(harnessDir, ended)) ? { ref: row.id, outcome: "expired" } : undefined;
    }
    // One that is there and can't be read may have run out: nobody decides past it unread.
    if (prior.code !== "not-found") throw new NotAppliedError(prior.reason);
    const created = Date.parse(row.createdAt);
    const due = Date.parse(row.expiresAt);
    const length = Number.isFinite(created) && Number.isFinite(due) ? due - created : 0;
    const published = publishClaim(ledger, `fallback/${row.id}`, {
      outcome: "defer",
      at: iso(options.now),
      until: iso(Math.max(due, options.now) + Math.max(length, 60_000)),
      appliedBy: options.appliedBy,
    });
    if (!published.ok && published.code !== "exists") throw new NotAppliedError(published.reason);
    return published.ok ? { ref: row.id, outcome: "defer" } : undefined;
  }
  // pause-lane: the outcome's claim, once; the pause itself is the caller's second step.
  if (prior.ok) return { ref: row.id, outcome: "pause-lane" };
  const published = publishClaim(ledger, `fallback/${row.id}`, {
    outcome: "pause-lane",
    at: iso(options.now),
    appliedBy: options.appliedBy,
  });
  if (published.ok) return { ref: row.id, outcome: "pause-lane" };
  // Another pass claimed it first: its pause may still be owed.
  if (published.code !== "exists") throw new NotAppliedError(published.reason);
  return { ref: row.id, outcome: "pause-lane" };
}

/**
 * Apply every due fallback of one harness, each at most once. Reads and writes only the
 * harness's own session root and decision ledger. A due `pause-lane` is applied only when
 * `options.pause` is given: its outcome is claimed, the harness is paused through it once
 * for the pass, and only then is the pause recorded as done (Home's sweep pauses through a
 * `controls.pause` command under the same system actor). `pause` in the answer says the
 * pass paused the harness. One request or decision whose fallback can't be applied holds
 * back no other one: `problems` names it, and the next pass tries again.
 */
export async function applyDueFallbacks(
  harnessDir: string,
  options: FallbackOptions,
): Promise<FallbackPass> {
  const applied: AppliedFallback[] = [];
  const problems: string[] = [];
  /** The pause-lane fallbacks whose outcome is claimed and whose pause is still owed. */
  const owed: { readonly ledger: Parameters<typeof readClaim>[0]; readonly ref: string }[] = [];
  const closed = closedOf(harnessDir, options);
  if (closed !== undefined) problems.push(`the approvals cannot be read: ${closed}`);
  const root = options.rootDir ?? sessionRootOf(harnessDir);
  if (root !== undefined) {
    let records: ReturnType<typeof foldReadOnly>["records"] = [];
    try {
      const folded = foldReadOnly(root);
      records = folded.records;
      if (folded.state === "unreadable") {
        problems.push(`the approvals cannot be read: ${folded.reason}`);
      }
    } catch (err) {
      problems.push(`the approvals cannot be read: ${messageOf(err)}`);
    }
    const ledger = approvalsLedger(root);
    const due = records.filter((record) => {
      const state = effectiveDecisionState(record, null, options.now);
      if (state.overdue !== true || state.fallback === undefined) return false;
      if (state.fallback !== "pause-lane") return true;
      return options.pause !== undefined && !pauseDone(ledger, record.id);
    });
    if (due.length > 0) {
      const store = createPendingApprovalStore({ rootDir: root, now: () => new Date(options.now) });
      const failed: { readonly ref: string; readonly why: string }[] = [];
      // Asked once, before the first: whether the approvals can be opened and locked at all. Any
      // later error is the trouble of the request it met, and of no other.
      let ready = due;
      try {
        await writeOwedLines(root);
      } catch (err) {
        ready = [];
        failed.push(...due.map(({ id }) => ({ ref: id, why: messageOf(err) })));
      }
      for (const record of ready) {
        let answer: Awaited<ReturnType<typeof store.applyFallback>>;
        try {
          answer = await store.applyFallback(record.id, { appliedBy: options.appliedBy });
        } catch (err) {
          failed.push({ ref: record.id, why: messageOf(err) });
          continue;
        }
        if (answer.outcome === "applied" && answer.applied === "pause-lane") {
          owed.push({ ledger, ref: record.id });
        } else if (answer.outcome === "applied" && answer.applied !== undefined) {
          applied.push({ ref: record.id, outcome: answer.applied });
        } else if (answer.outcome === "expired") {
          applied.push({ ref: record.id, outcome: "expired" });
        } else if (
          answer.outcome === "already-decided" &&
          record.ifUnanswered === "pause-lane" &&
          readClaim(ledger, `fallback/${record.id}`).ok &&
          effectiveDecisionState(answer.record ?? record, null, options.now).overdue === true
        ) {
          // Claimed by an earlier pass whose pause did not happen: it is owed still.
          owed.push({ ledger, ref: record.id });
        }
      }
      problems.push(...notApplied(failed));
    }
  }
  await writeOwedMoves(decisionsLedger(harnessDir));
  const read = readActionDecisions(harnessDir);
  if (read.state === "unreadable") problems.push(`the decisions cannot be read: ${read.reason}`);
  if (read.state === "present") {
    const failed: { readonly ref: string; readonly why: string }[] = [];
    for (const row of read.rows) {
      if (row.state !== "pending" || row.ifUnanswered === undefined) continue;
      if (actionDecisionState(row, options.now) !== "pending") continue;
      if (!actionDecisionDue(harnessDir, row, options.now)) continue;
      if (row.ifUnanswered === "pause-lane" && options.pause === undefined) continue;
      let done: AppliedFallback | undefined;
      try {
        done = await applyToActionDecision(harnessDir, row, options);
      } catch (err) {
        failed.push({ ref: row.id, why: messageOf(err) });
        if (err instanceof NotAppliedError) continue;
        // The lock: it would be the same for each of the others.
        break;
      }
      if (done?.outcome === "pause-lane") {
        owed.push({ ledger: decisionsLedger(harnessDir), ref: row.id });
      } else if (done !== undefined) applied.push(done);
    }
    problems.push(...notApplied(failed));
    // What was just decided stands without its line: said, since only a person can open the file.
    const closed = applied.some(({ ref }) => ref.startsWith("dec_"))
      ? ledgerAppendRefusal(decisionsLedger(harnessDir))
      : undefined;
    if (closed !== undefined) {
      problems.push(`the decisions stand, but their lines can't be written yet: ${closed.reason}`);
    }
  }
  let paused = false;
  if (owed.length > 0 && options.pause !== undefined) {
    let ok = false;
    let why = "the operator record does not say paused";
    try {
      ok = await options.pause();
    } catch (err) {
      why = err instanceof Error ? err.message : String(err);
    }
    if (!ok) problems.push(`the harness could not be paused (${why}); the next pass tries again`);
    else {
      paused = true;
      for (const { ledger, ref } of owed) {
        const row = { outcome: "paused", at: iso(options.now), appliedBy: options.appliedBy };
        // No row follows this claim.
        const done = publishClaim(ledger, pausedClaim(ref), row, { recordsLater: true });
        if (done.ok || done.code === "exists") applied.push({ ref, outcome: "pause-lane" });
        else problems.push(`the pause for ${ref} could not be recorded (${done.code})`);
      }
    }
  }
  return { applied, pause: paused, problems };
}

/**
 * Before a person's act on one request (a decision, a deferral, a supersede): its due
 * fallback, applied first as `sys:runtime`, so a late act answers already decided by the
 * agreement. A due `pause-lane` is left to the next pass that can pause the harness.
 * `where.record` is a tool approval the caller has just read, so it is not read again.
 */
export async function applyDueBeforeAct(
  ref: string,
  where: {
    readonly harnessDir?: string;
    readonly rootDir?: string;
    readonly record?: PendingApproval;
  },
  now: number,
): Promise<void> {
  if (ref.startsWith("appr_") && where.rootDir !== undefined) {
    let { record } = where;
    try {
      record ??= foldReadOnly(where.rootDir).records.find((r) => r.id === ref);
    } catch {
      return;
    }
    if (record === undefined || record.ifUnanswered === "pause-lane") return;
    const state = effectiveDecisionState(record, null, now);
    if (state.overdue !== true || state.fallback === undefined) return;
    const store = createPendingApprovalStore({ rootDir: where.rootDir, now: () => new Date(now) });
    await store.applyFallback(ref, { appliedBy: "sys:runtime" });
    return;
  }
  if (ref.startsWith("dec_") && where.harnessDir !== undefined) {
    const read = readActionDecisions(where.harnessDir);
    const row = read.state === "present" ? read.rows.find((r) => r.id === ref) : undefined;
    if (row === undefined || row.ifUnanswered === "pause-lane") return;
    if (!actionDecisionOverdue(row, now)) return;
    await applyToActionDecision(where.harnessDir, row, { now, appliedBy: "sys:runtime" });
  }
}

/**
 * {@link applyDueBeforeAct}, answering why the act has to wait while what is due can't be written
 * or its earlier deferral can't be read: until then nobody else decides the request.
 */
export async function dueBeforeAct(
  ref: string,
  where: Parameters<typeof applyDueBeforeAct>[1],
  now: number,
): Promise<Unwritten | undefined> {
  const { harnessDir, rootDir } = where;
  try {
    await applyDueBeforeAct(ref, where, now);
    return undefined;
  } catch (err) {
    if (err instanceof NotAppliedError) return dueFirst(err.message);
    if (err instanceof ApprovalsUnavailableError) {
      return dueFirst(namedFromEither([harnessDir, rootDir], err.message));
    }
    // Of a decision's ledger, only taking the lock throws.
    if (!ref.startsWith("dec_") || harnessDir === undefined) throw err;
    return dueFirst(`the record can't be locked: ${lockProblem(decisionsLedger(harnessDir), err)}`);
  }
}
