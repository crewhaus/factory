/**
 * How every reader folds the approvals rendezvous (#507, #513): first decision
 * wins, a claim outranks the file, and a read never writes.
 *
 * Until 0.9.0 the fold was last-wins: whichever surface wrote last decided, so a
 * Home grant and a CLI deny on the same request could overwrite each other, and a
 * 0.8.x compaction (which rewrote the file from each id's LAST line) could replace
 * the first decision with a later one. Now:
 *
 *  - while no line has set `decision`, the newest line wins (a deferral updates a
 *    pending request this way);
 *  - once a line has set it, a later line may only add `consumedAt` to an
 *    unconsumed grant, `consumedByRun`, or `supersededBy` with `supersededReason` to
 *    an unconsumed record. Every other field keeps its first-decided value, and a
 *    line whose `decision` differs is ignored and counted;
 *  - a readable decision claim (`approvals.d/claims/decision/<appr>.json`) outranks
 *    the file, because the claim is what decided and a compaction cannot rewrite it.
 *    A consume claim (`claims/consume/<appr>.json`) likewise says a grant was spent,
 *    and by which run, whether or not its line reached the file.
 *    It decides the fold too, not only the result: for an id with a claim, a line
 *    whose `decision` differs from the claim's is ignored wherever it sits, so a
 *    flipped line an 0.8.x compaction kept cannot shut out the lines that agree
 *    with the claim (the spend of a grant among them). Read the claims first
 *    ({@link foldWithClaims}), then fold;
 *  - a supersede claim ends its request and asks another in its place, and both are so
 *    from the claim on, whether or not their lines reached the file.
 *
 * A claim that cannot be read is reported as a fault and the file's record is left
 * as it is: a read never repairs. Repairs happen under the lock, in `decide.ts`.
 */
import { closeSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  APPROVAL_ID_RE,
  CANONICAL_RUN_ID_RE,
  DECISION_LOG_REASONS,
  RECEIPT_VIA,
  type ReceiptVia,
  STORED_LOCAL_ACTOR_RE,
  SYSTEM_ACTORS,
  type SupersedeReason,
  isId,
} from "@crewhaus/control-contract";
import { type ClaimContent, readClaim } from "@crewhaus/control-records";
import { openForReadFd, resolveContained } from "@crewhaus/tool-safety/fs";
import { LOG_MAX_BYTES, readFrom } from "@crewhaus/tool-safety/regular-file";
import { fencePath } from "../fence";
import type { ApprovalDecision, PendingApproval } from "../index";
import { freshRequest } from "./fresh";
import { APPROVALS_CLAIMS_DIR, DEFAULT_APPROVALS_FILENAME, approvalsLedger } from "./log";

/**
 * A rendezvous record: seven required strings, nothing else. Tolerant on purpose,
 * so a field a later release adds never makes a record unreadable to an older one.
 */
export function isPendingApprovalShape(value: unknown): value is PendingApproval {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v["id"] === "string" &&
    typeof v["toolName"] === "string" &&
    typeof v["inputHash"] === "string" &&
    typeof v["runId"] === "string" &&
    typeof v["sessionId"] === "string" &&
    typeof v["surface"] === "string" &&
    typeof v["createdAt"] === "string"
  );
}

/**
 * Whether an approval has aged past the cutoff.
 *
 * An UNPARSEABLE `createdAt` counts as EXPIRED. `isPendingApprovalShape` only
 * requires a string, so a hand-edited or corrupted line would otherwise
 * survive every compaction forever — and these records embed the raw tool
 * input, which is by construction a call some policy deemed sensitive enough
 * to need a human. For a file holding that, failing open on a bad timestamp
 * is the wrong direction.
 */
export function approvalIsExpired(approval: PendingApproval, cutoffMs: number): boolean {
  const created = Date.parse(approval.createdAt);
  if (!Number.isFinite(created)) return true;
  return created < cutoffMs;
}

/** The approvals file for a root, through the tenant fence. */
export function approvalsFilePath(rootDir: string): string {
  return fencePath(resolve(rootDir, DEFAULT_APPROVALS_FILENAME));
}

export type ApprovalFold = {
  /** One record per id, in file order of each id's first line. */
  readonly records: PendingApproval[];
  /** Lines that tried to change a decision already made, and were ignored. */
  readonly ignored: number;
  /** The same count, per id, for a reader that shows one record. */
  readonly ignoredById: ReadonlyMap<string, number>;
};

/** What a later line may add to a decided record, and nothing else. */
function addToDecided(current: PendingApproval, line: PendingApproval): PendingApproval {
  let next = current;
  const extra = line as PendingApproval & { readonly consumedByRun?: unknown };
  if (
    current.decision === "grant" &&
    current.consumedAt === undefined &&
    typeof line.consumedAt === "string"
  ) {
    next = { ...next, consumedAt: line.consumedAt };
  }
  if (
    (next as { consumedByRun?: unknown }).consumedByRun === undefined &&
    typeof extra.consumedByRun === "string"
  ) {
    // The run that spent a grant, carried through when a writer records it.
    next = { ...next, consumedByRun: extra.consumedByRun } as PendingApproval;
  }
  if (
    current.consumedAt === undefined &&
    current.supersededBy === undefined &&
    typeof line.supersededBy === "string"
  ) {
    next = {
      ...next,
      supersededBy: line.supersededBy,
      ...(typeof line.supersededReason === "string"
        ? { supersededReason: line.supersededReason }
        : {}),
    };
  }
  return next;
}

/** The fields a decided line sets, and a spend adds. */
const DECISION_FIELDS = [
  "decision",
  "decidedBy",
  "decidedAt",
  "decidedByPrincipal",
  "decidedVia",
  "always",
  "consumedAt",
  "consumedByRun",
] as const;

/**
 * A line with every decision and spend field removed: what is left of a line that
 * disagrees with its id's claim, when it is the only line that says the request exists.
 */
function undecided(line: PendingApproval): PendingApproval {
  const kept: Record<string, unknown> = { ...line };
  for (const field of DECISION_FIELDS) Reflect.deleteProperty(kept, field);
  return kept as PendingApproval;
}

export type FoldOptions = {
  /**
   * Each id's decision as its claim records it. For an id named here, a line whose
   * `decision` differs is ignored even before any line has decided, so the lines
   * that agree with the claim are the ones that fold: a grant's spend among them.
   */
  readonly claimed?: ReadonlyMap<string, ApprovalDecision>;
};

/**
 * Fold rendezvous lines, already parsed, into one record per id: first decision
 * wins (see the module docblock). Pure: it reads no file and no claim. A caller
 * that has the claims passes each id's choice as `claimed`.
 */
export function foldApprovalRecords(
  objects: Iterable<unknown>,
  opts: FoldOptions = {},
): ApprovalFold {
  const byId = new Map<string, PendingApproval>();
  const ignoredById = new Map<string, number>();
  let ignored = 0;
  const ignore = (id: string): void => {
    ignored += 1;
    ignoredById.set(id, (ignoredById.get(id) ?? 0) + 1);
  };
  for (const value of objects) {
    if (!isPendingApprovalShape(value)) continue;
    const current = byId.get(value.id);
    const claimed = opts.claimed?.get(value.id);
    if (claimed !== undefined && value.decision !== undefined && value.decision !== claimed) {
      // The claim decided otherwise. The line still says the request exists.
      if (current === undefined) byId.set(value.id, undecided(value));
      ignore(value.id);
      continue;
    }
    if (current === undefined || current.decision === undefined) {
      byId.set(value.id, value);
      continue;
    }
    if (value.decision !== current.decision) {
      ignore(value.id);
      continue;
    }
    byId.set(value.id, addToDecided(current, value));
  }
  return { records: [...byId.values()], ignored, ignoredById };
}

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

/**
 * What a decision claim records: enough to rebuild the decided line, and nothing a
 * person typed. Claims are kept after the TTL sweep drops their record, so the
 * free-text display name (`decidedBy`) is NOT stored here: it lives only in the
 * rendezvous line, which the sweep drops. A repair rebuilds the decided line
 * without it. The decider is kept as a stored actor (`decidedByPrincipal`: a `prn_`
 * id or a keyed digest), never as text.
 */
export type DecisionClaim = {
  readonly choice: ApprovalDecision;
  readonly decidedAt: string;
  readonly decidedByPrincipal?: string;
  readonly decidedVia?: ReceiptVia;
  readonly always?: true;
  /**
   * The agreement's fallback decided it, and no person did: a deny, never a grant, with
   * the system actor that applied it (`appliedBy`) and no `decidedByPrincipal`.
   */
  readonly resolvedBy?: "policy";
  readonly appliedBy?: string;
};

/**
 * What a supersede claim records: the fresh request and why. For `run-cancelled`,
 * `supersededBy` names the cancelled run instead, and no fresh request exists.
 */
export type SupersedeClaim = {
  readonly supersededBy: string;
  readonly reason: SupersedeReason;
  /** When the fresh request was parked, so a repair parks it with the same time. */
  readonly parkedAt: string;
  /** Who superseded it, as a stored actor (a `prn_` id or a keyed digest), never text. */
  readonly byPrincipal?: string;
  /** The surface its log line names, so a line added later names the same one. */
  readonly via?: string;
};

/**
 * What a fallback claim records: a deferral and when it ends, or that the harness is paused for the
 * request.
 */
export type FallbackClaim = { readonly outcome: "defer" | "pause-lane"; readonly until?: string };

/** What a consume claim records: when the grant was spent, and by which run. */
export type ConsumeClaim = {
  readonly consumedAt: string;
  readonly consumedByRun: string;
};

export type ClaimFault = { readonly id: string; readonly reason: string };

export type ReadDecisionClaim = { readonly content: ClaimContent; readonly claim: DecisionClaim };
export type ReadSupersedeClaim = {
  readonly content: ClaimContent;
  readonly claim: SupersedeClaim;
};
export type ReadConsumeClaim = { readonly content: ClaimContent; readonly claim: ConsumeClaim };

export type ClaimsRead = {
  readonly decisions: ReadonlyMap<string, ReadDecisionClaim>;
  readonly supersedes: ReadonlyMap<string, ReadSupersedeClaim>;
  readonly consumes: ReadonlyMap<string, ReadConsumeClaim>;
  readonly faults: readonly ClaimFault[];
};

function isStoredPrincipal(value: unknown): boolean {
  return isId("prn", value) || (typeof value === "string" && STORED_LOCAL_ACTOR_RE.test(value));
}

/**
 * A decision claim's record, or why it is not one. A field it does not know is
 * ignored, and never carried into the record.
 */
export function parseDecisionClaim(
  record: Readonly<Record<string, unknown>>,
): DecisionClaim | string {
  const { choice, decidedAt, decidedByPrincipal, decidedVia, always, resolvedBy, appliedBy } =
    record;
  if (choice !== "grant" && choice !== "deny") return "its choice is not grant or deny";
  if (resolvedBy !== undefined) {
    if (resolvedBy !== "policy") return "its resolvedBy is not policy";
    if (choice !== "deny") return "a fallback only ever denies";
    if (decidedByPrincipal !== undefined) return "a fallback names no decider";
    if (!(SYSTEM_ACTORS as readonly unknown[]).includes(appliedBy)) {
      return "its appliedBy is not a system actor";
    }
  } else if (appliedBy !== undefined) {
    return "an appliedBy needs resolvedBy policy";
  }
  if (typeof decidedAt !== "string") return "its decidedAt is not a string";
  if (decidedByPrincipal !== undefined && !isStoredPrincipal(decidedByPrincipal)) {
    return "its decidedByPrincipal is not a stored actor";
  }
  if (decidedVia !== undefined && !(RECEIPT_VIA as readonly unknown[]).includes(decidedVia)) {
    return "its decidedVia is not a known surface";
  }
  if (always !== undefined && always !== true) return "its always is not true";
  return {
    choice,
    decidedAt,
    ...(typeof decidedByPrincipal === "string" ? { decidedByPrincipal } : {}),
    ...(decidedVia !== undefined ? { decidedVia: decidedVia as ReceiptVia } : {}),
    ...(always === true && choice === "grant" ? { always: true as const } : {}),
    ...(resolvedBy === "policy"
      ? { resolvedBy: "policy" as const, appliedBy: appliedBy as string }
      : {}),
  };
}

/**
 * A supersede claim's record, or why it is not one. `supersededBy` is a fresh
 * request's `appr_` id, except for `run-cancelled`, where it is the cancelled
 * run's canonical id: a withdrawn request is replaced by nothing.
 */
export function parseSupersedeClaim(
  record: Readonly<Record<string, unknown>>,
): SupersedeClaim | string {
  const { supersededBy, reason, parkedAt } = record;
  if (!(DECISION_LOG_REASONS.supersede as readonly unknown[]).includes(reason)) {
    return "its reason is not a supersede reason";
  }
  if (reason === "run-cancelled") {
    if (typeof supersededBy !== "string" || !CANONICAL_RUN_ID_RE.test(supersededBy)) {
      return "its supersededBy is not a run id";
    }
  } else if (typeof supersededBy !== "string" || !APPROVAL_ID_RE.test(supersededBy)) {
    return "its supersededBy is not an approval id";
  }
  if (typeof parkedAt !== "string") return "its parkedAt is not a string";
  const { byPrincipal, via } = record;
  return {
    supersededBy,
    reason: reason as SupersedeReason,
    parkedAt,
    ...(isStoredPrincipal(byPrincipal) ? { byPrincipal: byPrincipal as string } : {}),
    ...(typeof via === "string" && SURFACE_RE.test(via) ? { via } : {}),
  };
}

/** What a surface's name may hold. */
const SURFACE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** A fallback claim's record, or why it is not one: a deferral ends at a time. */
export function parseFallbackClaim(
  record: Readonly<Record<string, unknown>>,
): FallbackClaim | string {
  const { outcome, until } = record;
  if (outcome === "pause-lane") return { outcome };
  if (outcome !== "defer") return "its outcome is not a fallback";
  const ms = typeof until === "string" ? Date.parse(until) : Number.NaN;
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== until)
    return "its until is not a time";
  return { outcome, until };
}

/**
 * Whether a record's supersede withdrew it (its run was cancelled, the person it was
 * about was erased, or the grant its conversation used was revoked), rather than replaced
 * it: nothing is asked in its place.
 */
export function wasWithdrawn(record: Pick<PendingApproval, "supersededReason">): boolean {
  return (
    record.supersededReason === "run-cancelled" ||
    record.supersededReason === "people-erased" ||
    record.supersededReason === "people-grant-revoked"
  );
}

/** A consume claim's record, or why it is not one. */
export function parseConsumeClaim(
  record: Readonly<Record<string, unknown>>,
): ConsumeClaim | string {
  const { consumedAt, consumedByRun } = record;
  if (typeof consumedAt !== "string" || Number.isNaN(Date.parse(consumedAt))) {
    return "its consumedAt is not a time";
  }
  if (
    typeof consumedByRun !== "string" ||
    consumedByRun.length === 0 ||
    consumedByRun.length > 256
  ) {
    return "its consumedByRun is not a run id";
  }
  return { consumedAt, consumedByRun };
}

/**
 * The record with a decision claim applied: the claim's decision fields replace the
 * file's. The display name (`decidedBy`, which a claim does not hold) is kept only
 * from the decided line that claim wrote: the same choice at the same instant.
 */
export function applyDecisionClaim(record: PendingApproval, claim: DecisionClaim): PendingApproval {
  const sameLine = record.decision === claim.choice && record.decidedAt === claim.decidedAt;
  const {
    decision: _decision,
    decidedBy: _decidedBy,
    decidedAt: _decidedAt,
    decidedByPrincipal: _principal,
    decidedVia: _via,
    always: _always,
    resolvedBy: _resolvedBy,
    appliedBy: _appliedBy,
    ...rest
  } = record;
  return {
    ...rest,
    decision: claim.choice,
    ...(sameLine && record.decidedBy !== undefined ? { decidedBy: record.decidedBy } : {}),
    decidedAt: claim.decidedAt,
    ...(claim.decidedByPrincipal !== undefined
      ? { decidedByPrincipal: claim.decidedByPrincipal }
      : {}),
    ...(claim.decidedVia !== undefined ? { decidedVia: claim.decidedVia } : {}),
    ...(claim.always === true ? { always: true } : {}),
    ...(claim.resolvedBy === "policy" && claim.appliedBy !== undefined
      ? { resolvedBy: "policy" as const, appliedBy: claim.appliedBy }
      : {}),
  };
}

/** The record with a supersede claim applied. */
export function applySupersedeClaim(
  record: PendingApproval,
  claim: SupersedeClaim,
): PendingApproval {
  return { ...record, supersededBy: claim.supersededBy, supersededReason: claim.reason };
}

/**
 * The record with a consume claim applied: spent, and by which run. Only a grant
 * can be spent, so any other record comes back as it is.
 */
export function applyConsumeClaim(record: PendingApproval, claim: ConsumeClaim): PendingApproval {
  if (record.decision !== "grant") return record;
  return { ...record, consumedAt: claim.consumedAt, consumedByRun: claim.consumedByRun };
}

/**
 * Whether a record answers a call made in `resumeScope`: its binding names that
 * scope, or, for a record parked before grants were bound, the scope is its own
 * session. One rule for every lookup (the store's `get`, the runtime's replay and
 * place searches), so a grant or a deny is found only where it was asked.
 */
export function recordInScope(
  record: Pick<PendingApproval, "binding" | "sessionId">,
  resumeScope: string,
): boolean {
  const binding: unknown = record.binding;
  if (binding === undefined) return resumeScope === `session:${record.sessionId}`;
  if (typeof binding !== "object" || binding === null) return false;
  const bound = (binding as { readonly resumeScope?: unknown }).resumeScope;
  return typeof bound === "string" && bound !== "" && bound === resumeScope;
}

/**
 * The claim names of one kind on disk, or `undefined` when the directory exists and
 * cannot be listed (every claim is then read one by one, and refused one by one).
 */
function claimIds(root: string, kind: string): ReadonlySet<string> | undefined {
  const at = resolveContained(root, join(APPROVALS_CLAIMS_DIR, kind));
  if (!at.ok) return at.code === "not-found" ? new Set() : undefined;
  let names: readonly string[];
  try {
    names = readdirSync(at.real);
  } catch (err) {
    return (err as { code?: unknown }).code === "ENOENT" ? new Set() : undefined;
  }
  const ids = new Set<string>();
  for (const name of names) {
    if (name.endsWith(".json")) ids.add(name.slice(0, -".json".length));
  }
  return ids;
}

/**
 * The decision, supersede and consume claims for `ids`, read with control-records'
 * `readClaim` on the session root's ledger. A fallback claim adds nothing to a record, and
 * one that can't be read is a fault like any other. Synchronous; creates nothing. Each
 * claims directory is listed once, and a claim is read only for an id in `ids`.
 */
export function readClaims(rootDir: string, ids: Iterable<string>): ClaimsRead {
  const ledger = approvalsLedger(rootDir);
  const decisionIds = claimIds(ledger.root, "decision");
  const supersedeIds = claimIds(ledger.root, "supersede");
  const consumeIds = claimIds(ledger.root, "consume");
  const fallbackIds = claimIds(ledger.root, "fallback");
  const decisions = new Map<string, ReadDecisionClaim>();
  const supersedes = new Map<string, ReadSupersedeClaim>();
  const consumes = new Map<string, ReadConsumeClaim>();
  const faults: ClaimFault[] = [];
  const read = <T>(
    kind: string,
    id: string,
    listed: ReadonlySet<string> | undefined,
    parse: (record: Readonly<Record<string, unknown>>) => T | string,
  ): { readonly content: ClaimContent; readonly claim: T } | undefined => {
    if (listed !== undefined && !listed.has(id)) return undefined;
    const answer = readClaim(ledger, `${kind}/${id}`);
    if (!answer.ok) {
      if (answer.code !== "not-found") faults.push({ id, reason: answer.reason });
      return undefined;
    }
    const claim = parse(answer.content.record);
    if (typeof claim === "string") {
      faults.push({ id, reason: `the ${kind} claim for ${id} is not readable: ${claim}` });
      return undefined;
    }
    return { content: answer.content, claim };
  };
  for (const id of ids) {
    if (!APPROVAL_ID_RE.test(id)) continue;
    const decision = read("decision", id, decisionIds, parseDecisionClaim);
    if (decision !== undefined) decisions.set(id, decision);
    const supersede = read("supersede", id, supersedeIds, parseSupersedeClaim);
    if (supersede !== undefined) supersedes.set(id, supersede);
    const consume = read("consume", id, consumeIds, parseConsumeClaim);
    if (consume !== undefined) consumes.set(id, consume);
    read("fallback", id, fallbackIds, parseFallbackClaim);
  }
  return { decisions, supersedes, consumes, faults };
}

/** `records` with every readable claim applied. */
export function applyClaims(
  records: readonly PendingApproval[],
  claims: ClaimsRead,
): PendingApproval[] {
  return records.map((record) => {
    let next = record;
    const decision = claims.decisions.get(record.id);
    if (decision !== undefined) next = applyDecisionClaim(next, decision.claim);
    const supersede = claims.supersedes.get(record.id);
    if (supersede !== undefined) next = applySupersedeClaim(next, supersede.claim);
    const consume = claims.consumes.get(record.id);
    if (consume !== undefined) next = applyConsumeClaim(next, consume.claim);
    return next;
  });
}

/**
 * The requests that supersede claims ask in the place of `records` and whose own line is not in
 * the file yet (`parked` names what is), each with its own claims applied. Answers them with the
 * claims read for them.
 */
export function askedByClaims(
  rootDir: string,
  parked: Set<string>,
  records: readonly PendingApproval[],
  claims: ClaimsRead,
): { readonly records: readonly PendingApproval[]; readonly claims: readonly ClaimsRead[] } {
  const all: PendingApproval[] = [];
  const read: ClaimsRead[] = [];
  let from = records;
  let by = claims;
  for (;;) {
    const asked = from.flatMap((record) => {
      const claim = by.supersedes.get(record.id)?.claim;
      if (claim === undefined || wasWithdrawn(record) || parked.has(claim.supersededBy)) return [];
      parked.add(claim.supersededBy);
      return [freshRequest(record, claim.supersededBy, claim.parkedAt) as PendingApproval];
    });
    if (asked.length === 0) return { records: all, claims: read };
    by = readClaims(
      rootDir,
      asked.map((record) => record.id),
    );
    from = applyClaims(asked, by);
    all.push(...from);
    read.push(by);
  }
}

/** Each id's claimed choice, for {@link foldApprovalRecords}' `claimed`. */
export function claimedChoices(claims: ClaimsRead): Map<string, ApprovalDecision> {
  const claimed = new Map<string, ApprovalDecision>();
  for (const [id, read] of claims.decisions) claimed.set(id, read.claim.choice);
  return claimed;
}

export const NO_CLAIMS: ClaimsRead = {
  decisions: new Map(),
  supersedes: new Map(),
  consumes: new Map(),
  faults: [],
};

export type ClaimFold = ApprovalFold & {
  /** Claims that exist and could not be read: their records are left as the file says. */
  readonly faults: readonly ClaimFault[];
  readonly claims: ClaimsRead;
};

/**
 * Fold rendezvous lines the way every reader and writer does: read the session
 * root's claims for the ids the lines name, fold first-decision-wins with each
 * claim's choice deciding (so a line that disagrees with a claim is ignored), then
 * apply the claims, the requests they ask in the place of others included. `select` limits
 * the ids whose claims are read and whose records come back. Synchronous and read-only: it
 * creates nothing, and a claim it cannot read is a fault, never a repair.
 */
export function foldWithClaims(
  rootDir: string,
  objects: readonly unknown[],
  opts: { readonly select?: (line: PendingApproval) => boolean } = {},
): ClaimFold {
  const ids = new Set<string>();
  const parked = new Set<string>();
  for (const value of objects) {
    if (!isPendingApprovalShape(value)) continue;
    parked.add(value.id);
    if (opts.select?.(value) ?? true) ids.add(value.id);
  }
  const claims = ids.size === 0 ? NO_CLAIMS : readClaims(rootDir, ids);
  const folded = foldApprovalRecords(objects, { claimed: claimedChoices(claims) });
  const lined =
    opts.select === undefined ? folded.records : folded.records.filter((r) => ids.has(r.id));
  const records = applyClaims(lined, claims);
  const asked = askedByClaims(rootDir, parked, records, claims);
  const read = [claims, ...asked.claims];
  return {
    records: [...records, ...asked.records],
    ignored: folded.ignored,
    ignoredById: folded.ignoredById,
    faults: read.flatMap((each) => each.faults),
    claims:
      asked.claims.length === 0
        ? claims
        : {
            decisions: new Map(read.flatMap((each) => [...each.decisions])),
            supersedes: new Map(read.flatMap((each) => [...each.supersedes])),
            consumes: new Map(read.flatMap((each) => [...each.consumes])),
            faults: read.flatMap((each) => each.faults),
          },
  };
}

// ---------------------------------------------------------------------------
// The read-only fold
// ---------------------------------------------------------------------------

export type ApprovalsFileRead =
  | { readonly state: "absent" }
  | {
      readonly state: "read";
      readonly objects: readonly unknown[];
      /** Every non-empty line, as written. */
      readonly lines: readonly string[];
    }
  | {
      readonly state: "unreadable";
      readonly path: string;
      readonly reason: string;
      readonly code: string;
    };

/** The file's folder is there, or may be, and can't be opened: what is in it is not known. */
function closedFolder(abs: string): ApprovalsFileRead | undefined {
  try {
    realpathSync(dirname(abs));
    return undefined;
  } catch (err) {
    const code = String((err as { code?: unknown }).code);
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    const reason = `the folder ${dirname(abs)} can't be opened: ${code}`;
    return { state: "unreadable", path: abs, reason, code: "permission-denied" };
  }
}

/**
 * `approvals.jsonl` read whole and parsed line by line, never through a link at the
 * name. A line that does not parse is skipped (a torn final line is a write still
 * landing). Whole, because a write path folds through it: a file larger than
 * {@link LOG_MAX_BYTES} is `unreadable`, never read in part.
 */
export function readApprovalsFile(rootDir: string): ApprovalsFileRead {
  const abs = approvalsFilePath(rootDir);
  const tooLarge: ApprovalsFileRead = {
    state: "unreadable",
    path: abs,
    reason: `${abs} is larger than the ${LOG_MAX_BYTES / (1024 * 1024)} MiB that are read of it`,
    code: "too-large",
  };
  const opened = openForReadFd(dirname(abs), basename(abs), {
    maxBytes: LOG_MAX_BYTES,
    followLeafSymlink: false,
  });
  if (!opened.ok) {
    if (opened.code === "not-found") return closedFolder(abs) ?? { state: "absent" };
    if (opened.code === "too-large") return tooLarge;
    return { state: "unreadable", path: abs, reason: opened.reason, code: opened.code };
  }
  let text: string;
  try {
    const bytes = readFrom(opened.fd, 0, LOG_MAX_BYTES + 1, opened.stats.size);
    // It grew while it was read: a part of it is never folded as the whole.
    if (bytes.length > LOG_MAX_BYTES) return tooLarge;
    text = bytes.toString("utf8");
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return {
      state: "unreadable",
      path: abs,
      reason: `${abs} could not be read${typeof code === "string" ? `: ${code}` : ""}`,
      code: "io-error",
    };
  } finally {
    closeSync(opened.fd);
  }
  const objects: unknown[] = [];
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    lines.push(line);
    try {
      objects.push(JSON.parse(line));
    } catch {
      // A torn or foreign line: a reader never aborts on one.
    }
  }
  return { state: "read", objects, lines };
}

export type ReadOnlyFold = {
  readonly state: "absent" | "read" | "unreadable";
  readonly records: PendingApproval[];
  readonly ignored: number;
  readonly ignoredById: ReadonlyMap<string, number>;
  readonly faults: readonly ClaimFault[];
  /** Why the file could not be read, when `state` is `unreadable`. */
  readonly reason?: string;
};

/**
 * Every record in a session root's approvals, folded first-decision-wins with its
 * claims applied. Synchronous, and it writes nothing: no rewrite of the file, no
 * `approvals.d/`, no key. Records come back in file order; nothing is filtered by
 * age, so a caller decides what it shows.
 */
export function foldReadOnly(rootDir: string): ReadOnlyFold {
  const read = readApprovalsFile(rootDir);
  if (read.state !== "read") {
    return {
      state: read.state,
      records: [],
      ignored: 0,
      ignoredById: new Map(),
      faults: [],
      ...(read.state === "unreadable" ? { reason: read.reason } : {}),
    };
  }
  const folded = foldWithClaims(rootDir, read.objects);
  return {
    state: "read",
    records: folded.records,
    ignored: folded.ignored,
    ignoredById: folded.ignoredById,
    faults: folded.faults,
  };
}
