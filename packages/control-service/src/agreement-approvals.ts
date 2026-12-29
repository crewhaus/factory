/**
 * The owner's approval of the settings a creator chose (`dec_`, kind `agreement-approval`).
 *
 * A person who is not an owner may create a harness. It starts with an owner's settings at
 * their safest, and one decision carries what they chose to the owner. The decision holds
 * ids and digests; the settings stay frozen in the creation session.
 *
 * Granting is three moves: pending → granted, one commit at the revision the settings were
 * chosen for, granted → consumed. It answers `stale`, and writes nothing, when the spec
 * moved, the frozen settings changed or the session is gone. A folder that cannot be written
 * now keeps the approval: it answers `unavailable`, and the row stays granted. So does a
 * process that dies in between: {@link finishAgreementApprovals} completes the row, and since the commit
 * names the revision it replaces, the settings are written once.
 *
 * Only an owner decides, in person: never a service credential, and no delegation rule
 * covers the kind. Where the harness has no approver list yet, as a new one has none, Home's
 * own owner is the one who decides. A Home that records no owner is decided for by its local
 * user or its own key, and never by a person it names.
 */
import type { LocalIdentity } from "@crewhaus/access-control";
import { loadAccessSnapshot } from "@crewhaus/access-control";
import {
  AGREEMENT_APPROVAL_KIND,
  type AgreementApprovalSubject,
  mintId,
} from "@crewhaus/control-contract";
import {
  type AgreementApprovalRow,
  type ApproverRead,
  type LedgerRecord,
  PROPOSAL_TTL_MS,
  agreementApprovalOf,
  agreementApprovalState,
  casAppend,
  casAppendForLine,
  decisionsLedger,
  moveRefusal,
  readAgreementApprovals,
} from "@crewhaus/control-records";
import { type ApprovalPrincipal, needsClassReason } from "@crewhaus/session-store";
import type { ResolveAnswer } from "./approval-resolve";
import { homeRootOf, mayDecideAtClass } from "./decide-class";
import { isSpent, notDecided } from "./unwritten";

/** What the frozen settings would do to the harness's spec now, or did. */
export type AgreementApply =
  /** They can be written: the spec and the frozen settings are the ones that were sent. */
  | { readonly state: "ready" }
  /** The spec already holds every one of them. */
  | { readonly state: "applied" }
  /** The spec, the frozen settings or the session changed: nothing was written. */
  | { readonly state: "stale"; readonly reason: string }
  /** The spec with them in it is refused: nothing was written. */
  | { readonly state: "refused"; readonly reason: string }
  /** The spec or the frozen settings cannot be read or written now; a later try may do it. */
  | { readonly state: "unwritable"; readonly reason: string };

/**
 * The part a head lends, since the creation engine and the spec's writer live above this
 * package: read what granting would do, and write it as one commit.
 */
export type AgreementApprovalPort = {
  readonly read: (harnessDir: string, row: AgreementApprovalRow) => Promise<AgreementApply>;
  readonly commit: (
    harnessDir: string,
    row: AgreementApprovalRow,
  ) => Promise<Exclude<AgreementApply, { readonly state: "ready" }>>;
};

/** Why a head that lends no {@link AgreementApprovalPort} refuses. */
export const AGREEMENT_NOT_DECIDED_HERE =
  "this is decided in Home, or with `crewhaus approvals` on Home's computer";

/** What a grant answers when it is recorded and its settings are not written yet. */
export const GRANT_KEPT =
  "Your approval is kept, but the settings could not be written yet. Grant it again once the folder can be written.";

/** What a grant answers when nothing can be read to decide it by. */
export const GRANT_NOT_READ =
  "Nothing was decided: the settings cannot be read now. Try again once the folder can be read.";

/** Why a request was superseded when its setup's settings changed before anyone decided. */
const RE_ASKED = "re-asked";

const changed = (row: AgreementApprovalRow, next: Partial<AgreementApprovalRow>) => ({
  ...row,
  ...next,
});

const latest = (harnessDir: string, id: string): AgreementApprovalRow | undefined => {
  const read = readAgreementApprovals(harnessDir);
  return read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
};

/**
 * Take back every request of one setup that still waits, but for the one with `except`'s
 * binding: each ends `superseded`, reason `re-asked`. Nothing a person decided is touched.
 *
 * First consumers: {@link fileAgreementApproval}, and a generate whose settings need nobody.
 */
export async function withdrawAgreementApprovals(
  harnessDir: string,
  input: { readonly crs: string; readonly now: number; readonly except?: string },
): Promise<void> {
  const read = readAgreementApprovals(harnessDir);
  if (read.state !== "present") return;
  for (const row of read.rows) {
    if (row.state !== "pending" || row.subject.crs !== input.crs) continue;
    if (row.bindingDigest === input.except) continue;
    const next = changed(row, {
      state: "superseded",
      supersededAt: new Date(input.now).toISOString(),
      supersededReason: RE_ASKED,
    });
    const cas = await casAppend(decisionsLedger(harnessDir), row.id, "pending", next);
    if (!cas.ok && cas.claimed !== true) {
      throw new Error(`control-service: the earlier request was not taken back: ${cas.reason}`);
    }
  }
}

/**
 * Whether an earlier request still answers for the same choices: it waits, it was denied, or
 * it was granted and the spec holds what it granted. One that expired, was set aside, or
 * whose settings are no longer in the spec does not, so the owner is asked anew.
 */
function stillAnswers(row: AgreementApprovalRow, applied: boolean, now: number): boolean {
  const state = agreementApprovalState(row, now);
  if (state === "consumed") return applied;
  return state === "pending" || state === "granted" || state === "denied";
}

/**
 * Ask the owner for what a creator chose. The same choices for the same spec are one
 * decision, however often they are sent, for as long as it answers for them
 * ({@link stillAnswers}). Other choices for the same setup take back the request that waits,
 * so an owner is asked for one thing.
 *
 * First consumers: Home's `creation.generate` and `crewhaus create generate`.
 */
export async function fileAgreementApproval(
  harnessDir: string,
  input: {
    readonly subject: AgreementApprovalSubject;
    readonly bindingDigest: string;
    readonly proposedBy: string;
    readonly now: number;
    /** Whether the spec already holds these settings: an earlier grant then still answers. */
    readonly applied: boolean;
  },
): Promise<string> {
  const read = readAgreementApprovals(harnessDir);
  if (read.state === "unreadable") {
    throw new Error(`control-service: the owner's decisions cannot be read: ${read.reason}`);
  }
  const id = mintId("dec", { now: input.now });
  const same =
    read.state === "present"
      ? read.rows.find(
          (r) =>
            r.bindingDigest === input.bindingDigest && stillAnswers(r, input.applied, input.now),
        )
      : undefined;
  if (same === undefined) {
    // The request that waits is taken back only for one that can be asked in its place.
    const closed = await moveRefusal(decisionsLedger(harnessDir), id);
    if (closed !== undefined) {
      throw new Error(`control-service: the owner could not be asked: ${closed.reason}`);
    }
  }
  await withdrawAgreementApprovals(harnessDir, {
    crs: input.subject.crs,
    now: input.now,
    ...(same !== undefined ? { except: input.bindingDigest } : {}),
  });
  if (same !== undefined) return same.id;
  const { crs, specRev, rows, rowsDigest } = input.subject;
  const row: AgreementApprovalRow = {
    id,
    kind: AGREEMENT_APPROVAL_KIND,
    createdAt: new Date(input.now).toISOString(),
    expiresAt: new Date(input.now + PROPOSAL_TTL_MS).toISOString(),
    requiredClass: "owner",
    subject: { crs, specRev, rows: [...rows], rowsDigest },
    bindingDigest: input.bindingDigest,
    proposedBy: input.proposedBy,
    state: "pending",
  };
  if (agreementApprovalOf(row as unknown as LedgerRecord) === undefined) {
    throw new Error("control-service: the owner could not be asked: the request is malformed");
  }
  const filed = await casAppendForLine(decisionsLedger(harnessDir), id, null, row);
  if (!filed.ok || !filed.applied) {
    throw new Error(
      `control-service: the owner could not be asked${filed.ok ? "" : `: ${filed.reason}`}`,
    );
  }
  return id;
}

export type AgreementJudge = {
  readonly hangarRoot: string;
  readonly approvers: (harnessDir: string) => ApproverRead;
  readonly now: () => number;
};

/**
 * Whether this person is the owner such a decision waits for. A harness with an approver
 * list asks that list. One with none asks Home's access records, whose owner decides. While
 * those name no owner, because there are none or they hold no owner, only a caller no
 * principal names decides: the local user, or Home's own key. A named person never does by
 * this rule, whoever asked. Records that cannot be read let nobody decide.
 */
export function mayApproveAgreement(
  harnessDir: string,
  who: ApprovalPrincipal,
  actor: { readonly kind: "principal" | "local" | "anonymous"; readonly identity?: LocalIdentity },
  judge: AgreementJudge,
): boolean {
  if (who.service === true || actor.kind === "anonymous") return false;
  const read = judge.approvers(harnessDir);
  const root = homeRootOf(judge.hangarRoot);
  let records: ReturnType<typeof loadAccessSnapshot>;
  try {
    records = loadAccessSnapshot(root);
  } catch {
    return false;
  }
  const owner = records.state === "present" ? records.snapshot.owner : undefined;
  if (read.state === "absent" && records.state !== "unreadable" && owner === undefined) {
    return who.principal === undefined;
  }
  return mayDecideAtClass({
    read,
    who,
    requiredClass: "owner",
    now: judge.now(),
    homeRoot: root,
    homeOwner: () => owner,
  });
}

/**
 * Spend a granted decision: one commit, then `consumed`. It ends `superseded` when the
 * settings are out of date or the spec refuses them, each with its own reason. A commit that
 * could not be written leaves it `granted`, for the next try.
 */
async function spend(
  harnessDir: string,
  row: AgreementApprovalRow,
  port: AgreementApprovalPort,
  now: () => number,
): Promise<ResolveAnswer> {
  const ledger = decisionsLedger(harnessDir);
  // The spec is not written while what becomes of this grant can't be recorded.
  const closed = await moveRefusal(ledger, row.id);
  if (closed !== undefined) {
    const reason = `${GRANT_KEPT} (${closed.reason})`;
    return { outcome: "unavailable", record: null, agreement: row, reason };
  }
  const done = await port.commit(harnessDir, row);
  if (done.state === "unwritable") {
    return { outcome: "unavailable", record: null, agreement: row, reason: GRANT_KEPT };
  }
  const at = new Date(now()).toISOString();
  const next =
    done.state === "applied"
      ? changed(row, { state: "consumed", consumedAt: at })
      : changed(row, {
          state: "superseded",
          supersededAt: at,
          supersededReason: done.state === "refused" ? "not-applied" : "revision-changed",
        });
  const cas = await casAppendForLine(ledger, row.id, "granted", next);
  if (!cas.ok && cas.claimed !== true) {
    const saved = done.state === "applied" ? "The settings are saved, but what" : "What";
    const reason = `${saved} became of this approval can't be recorded yet: ${cas.reason}. Grant it again to finish it.`;
    return { outcome: "unavailable", record: null, agreement: row, reason };
  }
  // Another process finished the same grant first: the row says how.
  const settled = isSpent(cas) ? next : (latest(harnessDir, row.id) ?? next);
  return settled.state === "consumed"
    ? { outcome: "decided", record: null, agreement: settled }
    : {
        outcome: done.state === "refused" ? "invalid" : "stale",
        record: null,
        agreement: settled,
        ...("reason" in done ? { reason: done.reason } : {}),
      };
}

/** Decide an agreement approval: `createDecisions` calls this for the kind. */
export async function resolveAgreementApproval(
  input: {
    readonly harnessDir: string;
    readonly row: AgreementApprovalRow;
    readonly choice: "grant" | "deny";
    readonly expect?: string;
    readonly allowed: boolean;
    readonly by: () => Promise<string>;
  },
  port: AgreementApprovalPort | undefined,
  now: () => number,
): Promise<ResolveAnswer> {
  const { harnessDir, row } = input;
  if (!input.allowed) {
    return {
      outcome: "forbidden",
      record: null,
      agreement: row,
      reason: needsClassReason("owner"),
    };
  }
  if (port === undefined) {
    return {
      outcome: "forbidden",
      record: null,
      agreement: row,
      reason: AGREEMENT_NOT_DECIDED_HERE,
    };
  }
  // A grant whose commit did not finish is finished by granting it again.
  if (row.state === "granted" && input.choice === "grant") {
    return spend(harnessDir, row, port, now);
  }
  const state = agreementApprovalState(row, now());
  if (state === "expired") return { outcome: "expired", record: null, agreement: row };
  if (state !== "pending") return { outcome: "already-decided", record: null, agreement: row };
  if (input.expect !== undefined && input.expect !== "pending") {
    return {
      outcome: "stale",
      record: null,
      agreement: row,
      reason: "the decision is pending",
    };
  }
  if (input.choice === "grant") {
    const would = await port.read(harnessDir, row);
    if (would.state === "unwritable") {
      return { outcome: "unavailable", record: null, agreement: row, reason: GRANT_NOT_READ };
    }
    if (would.state === "stale" || would.state === "refused") {
      return {
        outcome: would.state === "stale" ? "stale" : "invalid",
        record: null,
        agreement: row,
        reason: would.reason,
      };
    }
  }
  const decided = changed(row, {
    state: input.choice === "grant" ? "granted" : "denied",
    decision: input.choice,
    decidedAt: new Date(now()).toISOString(),
    decidedByPrincipal: await input.by(),
  });
  // The first decision wins: its generation claim decides.
  const cas = await casAppendForLine(decisionsLedger(harnessDir), row.id, "pending", decided);
  // A grant that is claimed is given, so its settings are written, or it says that they wait.
  if (!cas.ok && (cas.claimed !== true || input.choice === "deny")) {
    return { ...notDecided(cas), agreement: row };
  }
  if (cas.ok && !cas.applied) {
    const winner = latest(harnessDir, row.id) ?? row;
    // Granted meanwhile, and its settings may still wait: finished, as above.
    return winner.state === "granted" && input.choice === "grant"
      ? spend(harnessDir, winner, port, now)
      : { outcome: "already-decided", record: null, agreement: winner };
  }
  if (input.choice === "deny") return { outcome: "decided", record: null, agreement: decided };
  return spend(harnessDir, decided, port, now);
}

/**
 * Finish every granted approval of one harness whose commit was not recorded: a process that
 * died, or a folder that could not be written. Recovery runs it once per harness; it answers
 * how many it settled, and one that still cannot be written is not one of them.
 */
export async function finishAgreementApprovals(
  harnessDir: string,
  port: AgreementApprovalPort,
  now: () => number,
): Promise<number> {
  const read = readAgreementApprovals(harnessDir);
  if (read.state !== "present") return 0;
  let settled = 0;
  for (const row of read.rows) {
    if (row.state !== "granted") continue;
    const answer = await spend(harnessDir, row, port, now);
    if (answer.outcome !== "unavailable") settled += 1;
  }
  return settled;
}
