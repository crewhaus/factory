/**
 * Every write to a session root's approvals, under one lock (#507, #513).
 *
 * The lock is `approvals.d/lock`. It ORDERS writes: the shared lock policy steals a
 * lock older than 30 seconds, so a writer paused across a laptop sleep can wake to
 * find another inside. What DECIDES is the claim: `decide` creates
 * `approvals.d/claims/decision/<appr>.json` exclusively, so exactly one decision
 * wins on every surface (Home, the CLI, a channel daemon), even after a lock steal.
 *
 * Inside one `decide` the order is: fold (the whole file and the claims), check,
 * claim, decision-log line, decided rendezvous line. The fold comes first, so a
 * decided line an 0.8.x writer appended counts; the claim comes second, so another
 * writer cannot win after a steal; the log line comes before the rendezvous line,
 * so a repair can tell which half a crash left out.
 *
 * REPAIR ON EVERY LOCKED TOUCH. A claim whose decided line is missing from the file
 * (a crash between claim and append, or a 0.8.x compaction that rewrote the file) is
 * completed by the next writer that takes the lock: it writes the log line if the
 * log lacks it (`outcome: "repaired"`) and the rendezvous line. Reads never repair.
 *
 * A CLAIM IS THE ACT. Every reader folds the claims in, so what a claim settled holds
 * from then on, also while no line can be written (a log file that is closed or damaged).
 * Such lines are owed: the act answers what it did, says why in `owed`, and the next writer
 * that can adds them. Lines that are owed never keep another act from its claim. What no
 * reader takes from a claim (a park, a deferral, an expiry, a sweep, an eviction) is its
 * line, and the act is refused while a line can't be written or is owed: the lines of one
 * request keep their order, and a rewrite of the file never stands in for a line the
 * decision log lacks. An act needs room for the lock and its claim, both files: without it,
 * it fails and changes nothing.
 *
 * ONE REQUEST'S TROUBLE IS ITS OWN. A claim that is there and can't be read is not taken for
 * none: its request is not decided, put off or spent until it can be. It may be ended, unless the
 * claim that can't be read is the one that ends it: then every act on it names that claim.
 * A record whose lines can't be made is named once on stderr and its lines stay owed. The request
 * asked in its place holds the same, so its line is owed too, and an act that is a line of one of
 * the two is refused. Neither holds back another request.
 *
 * ENDING. An id that is to be ended stands for what was asked in its place as well: what ends
 * several requests follows each `supersededBy` to the last one, and claims all of them before
 * the first line.
 *
 * `persist` and the TTL sweep take the same lock, so a compaction can no longer drop
 * a line appended while it ran.
 *
 * SPENDING A GRANT. `consume` makes the checks a grant must pass just before the call
 * it covers runs (control-contract's `verifyDecision`: the scope, the revisions, where
 * the call lands, and whether its decider may still decide at its class), under the
 * lock, then creates `approvals.d/claims/consume/<appr>.json` exclusively: one caller
 * spends it, across processes and after a lock steal. A refusal leaves the grant
 * unspent and logs why; one that retires the grant (its revisions moved, or its
 * decider lost the right) supersedes it and parks the request asked in its place. After
 * its claim a spend looks once more: a grant that was ended meanwhile is not spent.
 */
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, readSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import {
  APPROVAL_ID_RE,
  CANONICAL_RUN_ID_RE,
  DECISION_CLASSES,
  DECISION_LOG_REASONS,
  type DecisionClass,
  type DecisionState,
  type IfUnanswered,
  LOCAL_ACTOR_RE,
  OPERATOR_SUPERSEDE_REASONS,
  RECEIPT_VIA,
  type ReceiptVia,
  type RunStarter,
  SYSTEM_ACTORS,
  type SupersedeReason,
  type VerifyReason,
  effectiveDecisionState,
  isId,
  verifyDecision,
} from "@crewhaus/control-contract";
import {
  type ClaimContent,
  type Ledger,
  type LedgerRecord,
  type LockedAppend,
  ensureDigestKey,
  publishClaim,
  readClaim,
  withLedgerLock,
  withdrawClaimLocked,
} from "@crewhaus/control-records";
import { RuntimeError } from "@crewhaus/errors";
import {
  type SafeFsFailure,
  appendContained,
  openForReadFd,
  writeFileSafe,
} from "@crewhaus/tool-safety/fs";
import { fencePath } from "../fence";
import type {
  ApprovalDecision,
  ApprovalPlace,
  ApprovalToPersist,
  ConsumeAnswer,
  ConsumeRequest,
  PendingApproval,
  SupersedeRunRequest,
} from "../index";
import {
  type ClaimsRead,
  type ConsumeClaim,
  type DecisionClaim,
  NO_CLAIMS,
  type ReadConsumeClaim,
  type ReadDecisionClaim,
  type ReadSupersedeClaim,
  type SupersedeClaim,
  applyConsumeClaim,
  applyDecisionClaim,
  applySupersedeClaim,
  approvalIsExpired,
  approvalsFilePath,
  askedByClaims,
  claimedChoices,
  foldApprovalRecords,
  foldWithClaims,
  isPendingApprovalShape,
  parseConsumeClaim,
  parseDecisionClaim,
  parseFallbackClaim,
  parseSupersedeClaim,
  readApprovalsFile,
  wasWithdrawn,
} from "./fold";
import { type Rebind, freshRequest } from "./fresh";
import {
  APPROVALS_DIGEST_KEY_FILE,
  APPROVALS_DIRNAME,
  type LogLineFields,
  approvalsLedger,
  decisionLogLine,
  logEventsSince,
  placesDigestOf,
  sealBinding,
  storedLocalActor,
} from "./log";

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/**
 * Who is deciding. `principal` is a `prn_` member id; `local` is the OS user as
 * `local:<user>@<host>`, which is stored only as a keyed digest; `display` is free
 * text for display (`decidedBy`), and carries no authority.
 */
export type ApprovalActor = {
  readonly principal?: string;
  readonly local?: string;
  readonly display?: string;
};

export type ApprovalOp = "decide" | "supersede" | "defer";

export type AuthorizeRequest = {
  readonly op: ApprovalOp;
  readonly record: PendingApproval;
  /** The lowest class that may do this: `operator` to decide or defer, `maintainer` to supersede. */
  readonly requiredClass: DecisionClass;
};

/**
 * The authorizer's answer. An allowed answer may name the principal the decision is
 * recorded as (`decidedByPrincipal`); it outranks the actor's own.
 */
export type AuthorizeAnswer =
  | { readonly ok: true; readonly principal?: string }
  | { readonly ok: false; readonly reason: string };

export type ApprovalAuthorizer = (
  request: AuthorizeRequest,
) => AuthorizeAnswer | Promise<AuthorizeAnswer>;

/** The reasons an operator can give to supersede a decision. */
export const SUPERSEDE_REASONS: readonly string[] = OPERATOR_SUPERSEDE_REASONS;
/** The reasons a deferral can give. */
export const DEFER_REASONS: readonly string[] = DECISION_LOG_REASONS.defer;

/** Single-owner mode: everyone who can reach the store may decide, as before 0.9.0. */
export const allowSingleOwner: ApprovalAuthorizer = () => ({ ok: true });

export type DecideRequest = {
  readonly choice: ApprovalDecision;
  readonly actor: ApprovalActor;
  /** The door the decision came through; the log says `legacy` when none is given. */
  readonly via?: ReceiptVia;
  /** Decide only when the request is in this state now; anything else answers `stale`. */
  readonly expect?: DecisionState;
  /** A standing allow (#383): recorded on a grant, ignored on a deny. */
  readonly always?: boolean;
};

export type DecideAnswer = {
  readonly outcome: "decided" | "already-decided" | "stale" | "expired" | "forbidden" | "not-found";
  /** The record as it now stands; `null` when there is none. */
  readonly record: PendingApproval | null;
  /** On `already-decided`: the record as the first decision left it. */
  readonly winner?: PendingApproval;
  readonly reason?: string;
  /** Why a line of this act is still to be written, when one is. The act holds. */
  readonly owed?: string;
};

export type SupersedeRequest = {
  readonly actor: ApprovalActor;
  readonly via?: ReceiptVia;
  /**
   * One of `OPERATOR_SUPERSEDE_REASONS`; or `decider-revoked`, from a system writer only
   * (an actor with no principal and no local user).
   */
  readonly reason: string;
};

export type SupersedeAnswer = {
  readonly outcome: "superseded" | "already-decided" | "stale" | "forbidden" | "not-found";
  readonly record: PendingApproval | null;
  /** The fresh pending request asked in its place. */
  readonly fresh?: PendingApproval;
  readonly winner?: PendingApproval;
  readonly reason?: string;
  /** Why a line of this act is still to be written, when one is. The act holds. */
  readonly owed?: string;
};

export type DeferRequest = {
  /** An ISO date and time with `Z` or an offset, later than now. */
  readonly until: string;
  /** One of the closed `defer` reasons. */
  readonly reason: string;
  readonly actor: ApprovalActor;
  readonly via?: ReceiptVia;
};

export type DeferAnswer = {
  readonly outcome: "deferred" | "already-decided" | "expired" | "forbidden" | "not-found";
  readonly record: PendingApproval | null;
  readonly winner?: PendingApproval;
  readonly reason?: string;
};

/** Who applies a fallback: a system actor, never a person. */
export type FallbackRequest = {
  /** One of control-contract's `SYSTEM_ACTORS` (`sys:scheduler`, `sys:runtime`). */
  readonly appliedBy: string;
};

export type FallbackAnswer = {
  /**
   * `applied`: this call applied the fallback (`applied` says which). `not-due`: the
   * request waits (no fallback, or its deadline has not passed). `already-decided`: a
   * person, or an earlier pass, settled it first; nothing changed. `expired`: its one
   * policy deferral had run out, and it ended now as expired.
   */
  readonly outcome: "applied" | "not-due" | "already-decided" | "expired" | "not-found";
  readonly applied?: IfUnanswered;
  readonly record: PendingApproval | null;
  /** Why a line of this act is still to be written, when one is. The act holds. */
  readonly owed?: string;
};

/** Which requests an act ended. */
export type EndsAnswer = {
  /** Every request this act ended: each one's claim is taken. */
  readonly superseded: string[];
  /** Why their lines are still to be written, when they are. The requests are ended. */
  readonly owed?: string;
};

/**
 * Some of the requests an act was to end are still open (`open`), because their claim can't be
 * made or read. Every other one was ended: `superseded` names them.
 */
export class RequestsNotEndedError extends RuntimeError {
  constructor(
    message: string,
    readonly open: readonly string[],
    readonly superseded: readonly string[],
    /** Why lines of the ended ones are still to be written, when they are. */
    readonly owed?: string,
  ) {
    super(message);
  }
}

/** The lifecycle steps a file-backed approvals store adds to `PendingApprovalStore`. */
export interface ApprovalDecisions {
  /**
   * Record a decision if, and only if, it is the first. Answers `already-decided`
   * (with the winner) to every later one, on every surface.
   */
  decide(
    id: string,
    request: DecideRequest,
    options: { readonly authorize: ApprovalAuthorizer },
  ): Promise<DecideAnswer>;
  /**
   * Replace a request that was not yet used: the old record is marked superseded
   * and a fresh pending request is parked in its place, carrying `supersedes`.
   */
  supersede(
    id: string,
    request: SupersedeRequest,
    options: { readonly authorize: ApprovalAuthorizer },
  ): Promise<SupersedeAnswer>;
  /** Mark a pending request as deferred until a time, with a reason code. */
  defer(
    id: string,
    request: DeferRequest,
    options: { readonly authorize: ApprovalAuthorizer },
  ): Promise<DeferAnswer>;
  /**
   * Spend a grant, once: the checks just before its call runs, under the lock,
   * then an exclusive consume claim. See the module docblock.
   */
  consume(id: string, request: ConsumeRequest): Promise<ConsumeAnswer>;
  /**
   * Apply the agreement's fallback to a request nobody decided by its deadline (the later
   * of `expiresAt` and `deferredUntil`), once: `deny` and `continue-independent` take the
   * decision claim a person's `decide` takes, as a deny recorded `resolvedBy: "policy"`
   * with `appliedBy` and no decider; `defer` puts it off once by the deadline's own length,
   * and at the moved deadline it expires; `pause-lane` takes an exclusive fallback claim and
   * leaves the request waiting, for the caller to pause the harness. A claim that exists
   * first wins: after a person's decision this changes nothing.
   */
  applyFallback(id: string, request: FallbackRequest): Promise<FallbackAnswer>;
  /**
   * Withdraw the requests the named runs wait on, because they were cancelled:
   * superseded `run-cancelled`, with nothing asked in their place. A request of these runs that
   * was asked again stands for the one asked in its place, whichever run that is bound to. One
   * that can't be ended keeps no other one open: it throws {@link RequestsNotEndedError} at the
   * end.
   */
  supersedeRun(runIds: readonly string[], request: SupersedeRunRequest): Promise<EndsAnswer>;
}

// ---------------------------------------------------------------------------
// Test seams
// ---------------------------------------------------------------------------

type Hook = () => void | Promise<void>;

type ApprovalSeams = {
  /** After a locked operation has folded and repaired, before it checks. */
  readonly afterFold?: Hook;
  /** After a claim is published, before the log line. May throw (a crash). */
  readonly afterClaim?: Hook;
  /** In the TTL sweep, after every log line and before the rewrite. May throw. */
  readonly beforeRewrite?: Hook;
};

let seams: ApprovalSeams = {};

/**
 * Test seam: hold an interleaving. Each call reads the seams once, when it starts,
 * so two concurrent writers can be held differently. Pass `undefined` to restore.
 */
export function _setApprovalSeamsForTest(next: ApprovalSeams | undefined): void {
  seams = next ?? {};
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MS_PER_DAY = 86_400_000;

/** Mint a fresh approval id in the `appr_<16 hex>` format the store validates. */
export function generateApprovalId(): string {
  return `appr_${randomBytes(8).toString("hex")}`;
}

function validateId(id: string): void {
  if (typeof id !== "string" || !APPROVAL_ID_RE.test(id)) {
    throw new RuntimeError(`session-store: invalid approvalId "${id}" — expected appr_<16 hex>`);
  }
}

function validateVia(via: unknown): void {
  if (via !== undefined && !(RECEIPT_VIA as readonly unknown[]).includes(via)) {
    throw new RuntimeError(
      `session-store: "${String(via)}" is not a surface (one of: ${RECEIPT_VIA.join(", ")})`,
    );
  }
}

function validateActor(actor: ApprovalActor): void {
  if (typeof actor !== "object" || actor === null) {
    throw new RuntimeError("session-store: a decision needs an actor");
  }
  if (actor.principal !== undefined && !isId("prn", actor.principal)) {
    throw new RuntimeError("session-store: an actor's principal must be a prn_ id");
  }
  if (actor.local !== undefined && !LOCAL_ACTOR_RE.test(actor.local)) {
    throw new RuntimeError("session-store: an actor's local identity must be local:<user>@<host>");
  }
  if (actor.display !== undefined && typeof actor.display !== "string") {
    throw new RuntimeError("session-store: an actor's display name must be text");
  }
}

/**
 * The class a decision on `record` needs. Only an absent class defaults to
 * `operator`; one that is present and not a class needs the owner.
 */
function classOf(record: PendingApproval): DecisionClass {
  const required: unknown = record.requiredClass;
  if (required === undefined) return "operator";
  return (DECISION_CLASSES as readonly unknown[]).includes(required)
    ? (required as DecisionClass)
    : "owner";
}

/** Decided, spent or superseded: nothing a later decision may change. */
function isSettled(record: PendingApproval): boolean {
  return (
    record.decision !== undefined ||
    record.consumedAt !== undefined ||
    record.supersededBy !== undefined
  );
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function refusal(op: string, what: string, failure: SafeFsFailure): RuntimeError {
  return new RuntimeError(
    `session-store: refusing to ${op} ${what} at ${failure.path}: ${failure.reason} (code ${failure.code})`,
  );
}

/** The record's last byte is `\n`; `undefined` when the file cannot say (the append will). */
function endsInNewline(abs: string): boolean | undefined {
  const opened = openForReadFd(dirname(abs), basename(abs), {
    maxBytes: "in-parts",
    followLeafSymlink: false,
  });
  if (!opened.ok) return undefined;
  try {
    if (opened.stats.size === 0) return true;
    const last = Buffer.alloc(1);
    if (readSync(opened.fd, last, 0, 1, opened.stats.size - 1) !== 1) return undefined;
    return last[0] === 0x0a;
  } catch {
    return undefined;
  } finally {
    closeSync(opened.fd);
  }
}

/** The ISO instant shapes `defer` accepts: a date and a time, with `Z` or an offset. */
const UNTIL_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})$/;
const OFFSETLESS_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

/**
 * `until` as an instant, or why it is refused. A time without an offset is refused
 * rather than read in the host's zone: the same text would name a different instant
 * on another machine.
 */
export function parseDeferUntil(until: unknown, nowMs: number): number | string {
  if (typeof until !== "string") return "until must be an ISO date and time";
  if (OFFSETLESS_RE.test(until)) {
    return `"${until}" has no UTC offset; add Z or ±HH:MM (for example ${until}Z)`;
  }
  const match = UNTIL_RE.exec(until);
  if (match === null) {
    return `"${until}" is not an ISO date and time with Z or an offset (for example 2026-12-01T09:00:00Z)`;
  }
  const [, date, time, offset] = match;
  const zone = offset === "Z" ? "Z" : `${offset?.slice(0, 3)}:${offset?.slice(-2)}`;
  const ms = Date.parse(`${date}T${time}${zone}`);
  if (Number.isNaN(ms)) return `"${until}" is not a real date and time`;
  if (ms <= nowMs) return `"${until}" is not later than now`;
  return ms;
}

// ---------------------------------------------------------------------------
// The locked touch
// ---------------------------------------------------------------------------

export type ApprovalWriterContext = {
  readonly rootDir: string;
  readonly ttlDays: number;
  readonly now: () => Date;
};

/** What a locked operation sees: the file, its fold, the claims, and the two appends. */
type Touch = {
  readonly ledger: Ledger;
  /** Ids in file order of their first line. */
  readonly order: readonly string[];
  /** The fold with every readable claim applied. Updated as repairs and writes land. */
  readonly records: Map<string, PendingApproval>;
  readonly claims: ClaimsRead;
  /** Which facts the file holds a line for. */
  readonly facts: Set<string>;
  /** The session root's digest key, created on first use. */
  key(): Promise<CryptoKey>;
  /** Append to the decision log, or throw. */
  log(record: PendingApproval, fields: LogLineFields): Promise<void>;
  /** Append to the rendezvous file, or throw. */
  rendezvous(record: PendingApproval): void;
  /** Whether the log holds this event of a request, from segment `fromSeg` on. */
  logged(event: LogLineFields["event"], id: string, fromSeg: number): boolean;
  /**
   * Write the lines of what a claim of request `id` has settled. Once one can't be written it is
   * owed, and so is every later one of this touch, so that none is written before one it follows.
   * Lines that can't be made from this request's record are the trouble of this request alone.
   */
  settle(id: string, write: () => Promise<void>): Promise<void>;
  /** Why the first line that is owed could not be written, once there is one. */
  owed: string | undefined;
  /** The requests whose lines can't be made from their records, and why. */
  readonly unmade: Map<string, string>;
  /** The records as the file alone says them. */
  filed(): ReadonlyMap<string, PendingApproval>;
};

/**
 * An act on a request that its records can't take now: they can't be opened or locked, a line it
 * needs can't be written, or a claim can't be made or read. It is not done, and nothing is wrong
 * with what was asked.
 *
 * First consumer: control-service, which answers such an act as `unavailable`.
 */
export class ApprovalsUnavailableError extends RuntimeError {}

/** A line, or the key its digests need, that can't be written or read now. */
class LineError extends ApprovalsUnavailableError {}

/** The claim of one request can't be made or read: the trouble of this request, and of no other. */
export class RequestClaimError extends ApprovalsUnavailableError {}

const decidedFact = (id: string, choice: string): string => `decided\0${id}\0${choice}`;
const supersededFact = (id: string, by: string): string => `superseded\0${id}\0${by}`;
const parkedFact = (id: string): string => `parked\0${id}`;
const consumedFact = (id: string): string => `consumed\0${id}`;
const loggedEvent = (event: unknown, id: unknown): string => `${event}\0${id}`;

function factsOf(objects: readonly unknown[]): Set<string> {
  const facts = new Set<string>();
  for (const value of objects) {
    if (!isPendingApprovalShape(value)) continue;
    facts.add(parkedFact(value.id));
    if (typeof value.decision === "string") facts.add(decidedFact(value.id, value.decision));
    if (typeof value.supersededBy === "string") {
      facts.add(supersededFact(value.id, value.supersededBy));
    }
    if (typeof value.consumedAt === "string") facts.add(consumedFact(value.id));
  }
  return facts;
}

function openTouch(rootDir: string, ledger: Ledger, lockedAppend: LockedAppend): Touch {
  const read = readApprovalsFile(rootDir);
  if (read.state === "unreadable") {
    // Every locked operation appends to it: refused the way an append is.
    throw new ApprovalsUnavailableError(
      `session-store: refusing to append to the approvals log at ${read.path}: ${read.reason} (code ${read.code})`,
    );
  }
  const objects = read.state === "read" ? read.objects : [];
  const folded = foldWithClaims(rootDir, objects);
  const { claims } = folded;
  const records = new Map(folded.records.map((r) => [r.id, r] as const));
  const facts = factsOf(objects);
  let keyed: Promise<CryptoKey> | undefined;
  const key = (): Promise<CryptoKey> => {
    keyed ??= ensureDigestKey(ledger.root, { file: APPROVALS_DIGEST_KEY_FILE }).then((answer) => {
      if (answer.state !== "present") {
        throw new LineError(
          `session-store: the approvals digest key cannot be read: ${answer.reason}`,
        );
      }
      return answer.hmac;
    });
    return keyed;
  };
  const abs = approvalsFilePath(rootDir);
  const notWritten = (what: string, failure: SafeFsFailure): LineError =>
    new LineError(refusal("append to", what, failure).message);
  /** What the log held when a repair first looked. */
  let scanned: { readonly fromSeg: number; readonly events: Set<string> } | undefined;
  const touch: Touch = {
    ledger,
    order: folded.records.map((r) => r.id),
    records,
    claims,
    facts,
    owed: undefined,
    unmade: new Map(),
    filed() {
      const lined = foldApprovalRecords(objects, { claimed: claimedChoices(claims) }).records;
      return new Map(lined.map((r) => [r.id, r] as const));
    },
    key,
    async log(record, fields) {
      const line = await decisionLogLine(await key(), record, fields);
      const written = lockedAppend(line);
      if (!written.ok) throw notWritten("the decision log", written);
    },
    logged(event, id, fromSeg) {
      if (scanned === undefined || fromSeg < scanned.fromSeg) {
        scanned = { fromSeg, events: logEventsSince(ledger, fromSeg, loggedEvent) };
      }
      return scanned.events.has(loggedEvent(event, id));
    },
    async settle(id, write) {
      if (touch.owed !== undefined || touch.unmade.has(id)) return;
      try {
        await write();
      } catch (err) {
        if (err instanceof LineError) touch.owed = err.message;
        else touch.unmade.set(id, messageOf(err));
      }
    },
    rendezvous(record) {
      const seal = endsInNewline(abs) === false ? "\n" : "";
      const written = appendContained(
        dirname(abs),
        basename(abs),
        `${seal}${JSON.stringify(record)}\n`,
        { mode: 0o600 },
      );
      if (!written.ok) throw notWritten("the approvals log", written);
      facts.add(parkedFact(record.id));
      if (record.decision !== undefined) facts.add(decidedFact(record.id, record.decision));
      if (record.supersededBy !== undefined) {
        facts.add(supersededFact(record.id, record.supersededBy));
      }
      if (record.consumedAt !== undefined) facts.add(consumedFact(record.id));
    },
  };
  return touch;
}

/**
 * Run `fn` under the session root's lock, on a fresh fold. Every path it can write is
 * checked against the tenant fence first, and the root is created as before.
 */
async function locked<T>(rootDir: string, fn: (touch: Touch) => Promise<T>): Promise<T> {
  const root = resolve(rootDir);
  fencePath(resolve(root, APPROVALS_DIRNAME));
  approvalsFilePath(root);
  const ledger = approvalsLedger(root);
  let entered = false;
  try {
    mkdirSync(root, { recursive: true });
    const answer = await withLedgerLock(ledger, async (lockedAppend) => {
      entered = true;
      const touch = openTouch(root, ledger, lockedAppend);
      try {
        return { value: await fn(touch) };
      } finally {
        sayOwed(root, touch.owed);
        sayUnmade(root, touch.unmade);
      }
    });
    if (!("value" in answer)) throw refusal("lock", "the approvals log", answer);
    return answer.value;
  } catch (err) {
    // Whatever stops it before the lock is held stops it before anything is read or claimed.
    throw entered ? err : new ApprovalsUnavailableError(messageOf(err), err);
  }
}

/** Why each session root's lines are owed, as it was last said. */
const saidOwed = new Map<string, string>();

/** Say once that lines are owed, and why: again for another reason, or once they had been written. */
function sayOwed(root: string, owed: string | undefined): void {
  if (owed === undefined) {
    saidOwed.delete(root);
    return;
  }
  if (saidOwed.get(root) === owed) return;
  saidOwed.set(root, owed);
  console.error(`session-store: a decided request holds, but its lines are still owed: ${owed}`);
}

/** The requests of each session root whose lines were said not to be makeable. */
const saidUnmade = new Set<string>();

/** Say once of each request that its lines can't be made from its record, and why. */
function sayUnmade(root: string, unmade: ReadonlyMap<string, string>): void {
  for (const [id, why] of unmade) {
    const said = `${root}\0${id}`;
    if (saidUnmade.has(said)) continue;
    saidUnmade.add(said);
    console.error(
      `session-store: the lines of the request ${JSON.stringify(id)} can't be made from its record: ${why}`,
    );
  }
}

/** The claims of one request, as a writer read them. */
type RequestClaims = {
  readonly decision?: ReadDecisionClaim | undefined;
  readonly consume?: ReadConsumeClaim | undefined;
  readonly supersede?: ReadSupersedeClaim | undefined;
};

/**
 * Complete a request whose claims are there and whose lines are not: every line the decision log
 * lacks, then one line in the file that holds all of it, so that the file never says what the log
 * lacks. A supersede claim's replacement is parked last.
 */
async function repairRequest(touch: Touch, id: string, by: RequestClaims): Promise<void> {
  const { decision, consume, supersede } = by;
  let record = touch.records.get(id);
  if (record === undefined) return;
  if (decision !== undefined) record = applyDecisionClaim(record, decision.claim);
  if (consume !== undefined) record = applyConsumeClaim(record, consume.claim);
  if (supersede !== undefined) record = applySupersedeClaim(record, supersede.claim);
  touch.records.set(id, record);

  const lacking: { readonly seg: number; readonly line: LogLineFields }[] = [];
  if (decision !== undefined && !touch.facts.has(decidedFact(id, decision.claim.choice))) {
    const { claim, content } = decision;
    const policy = claim.resolvedBy === "policy" ? claim.appliedBy : undefined;
    const decider = policy ?? claim.decidedByPrincipal;
    lacking.push({
      seg: content.seg,
      line: {
        event: "decide",
        at: claim.decidedAt,
        surface: claim.decidedVia ?? (policy !== undefined ? record.surface : "legacy"),
        ...(decider !== undefined ? { by: decider } : {}),
        choice: claim.choice,
        outcome: "repaired",
        ...(policy !== undefined ? { resolvedBy: "policy", appliedBy: policy } : {}),
      },
    });
  }
  // Only a grant is spent.
  if (consume !== undefined && record.consumedAt !== undefined) {
    if (!touch.facts.has(consumedFact(id))) {
      const at = consume.claim.consumedAt;
      const { surface } = record;
      lacking.push({
        seg: consume.content.seg,
        line: { event: "consume", at, surface, outcome: "repaired" },
      });
    }
  }
  if (supersede !== undefined) {
    const { claim, content } = supersede;
    if (!touch.facts.has(supersededFact(id, claim.supersededBy))) {
      const { reason, byPrincipal, via } = claim;
      lacking.push({
        seg: content.seg,
        line: {
          event: "supersede",
          at: content.at,
          surface: via ?? "legacy",
          ...(byPrincipal !== undefined ? { by: byPrincipal } : {}),
          reason,
          outcome: "repaired",
        },
      });
    }
  }
  if (lacking.length > 0) {
    const whole = record;
    await touch.settle(id, async () => {
      for (const { seg, line } of lacking) {
        if (!touch.logged(line.event, id, seg)) await touch.log(whole, line);
      }
      touch.rendezvous(whole);
    });
  }

  // A request withdrawn because its run was cancelled is replaced by nothing:
  // `supersededBy` names the run, not a request to park.
  if (supersede === undefined || wasWithdrawn(record)) return;
  const { supersededBy, parkedAt } = supersede.claim;
  if (touch.facts.has(parkedFact(supersededBy))) return;
  const asked = freshRequest(record, supersededBy, parkedAt);
  // Its own lines, though made of what it copies: when they can't be made, it is not parked.
  await touch.settle(supersededBy, async () => {
    const fresh = await sealed(touch, asked);
    if (!touch.logged("park", supersededBy, supersede.content.seg)) {
      await touch.log(fresh, { event: "park", at: parkedAt, surface: fresh.surface });
    }
    touch.rendezvous(fresh);
    touch.records.set(supersededBy, fresh);
  });
}

/**
 * Every repair the claims call for. Runs first in every locked operation, and keeps none from
 * going on: a line that can't be written now stays owed, with its claim applied to the fold.
 */
async function repairAll(touch: Touch): Promise<void> {
  const { decisions, consumes, supersedes } = touch.claims;
  for (const id of [...touch.order]) {
    await repairRequest(touch, id, {
      decision: decisions.get(id),
      consume: consumes.get(id),
      supersede: supersedes.get(id),
    });
  }
}

/**
 * Add the lines a session root's approvals still lack. It throws when the approvals can't be opened
 * or locked at all, and for no single request.
 *
 * First consumer: the control service's pass over what is due, before its first request.
 */
export async function writeOwedLines(rootDir: string): Promise<void> {
  await locked(rootDir, repairAll);
}

/** Refuse an act that is its line while a line is owed. */
function requireNoneOwed(touch: Touch): void {
  if (touch.owed !== undefined) throw new LineError(touch.owed);
}

/**
 * Refuse to write a line of request `id` while one it has to follow is missing: any that is owed,
 * or one of its own that can't be made from its record. So no request gets into the file without
 * its `park` line in the log and its seal.
 */
function requireLinesOf(touch: Touch, id: string): void {
  requireNoneOwed(touch);
  const why = touch.unmade.get(id);
  if (why !== undefined) {
    throw new ApprovalsUnavailableError(`session-store: the lines of ${id} can't be made: ${why}`);
  }
}

/** {@link repairAll} for an act that is its line: it is refused while a line is owed. */
async function repairFirst(touch: Touch): Promise<void> {
  await repairAll(touch);
  requireNoneOwed(touch);
}

/**
 * Nothing is decided, put off or spent on a request one of whose claims is there and can't be read:
 * what it settled is not known. It is the trouble of this request alone.
 */
function requireReadable(touch: Touch, id: string): void {
  const fault = touch.claims.faults.find((each) => each.id === id);
  if (fault === undefined) return;
  throw new RequestClaimError(`session-store: a claim of ${id} can't be read: ${fault.reason}`);
}

/** Publish a claim: whether this act made it, or another had. A throw when it can't be made. */
function claimed(touch: Touch, claim: string, content: LedgerRecord): boolean {
  const published = publishClaim(touch.ledger, claim, content, { recordsLater: true });
  if (!published.ok && published.code !== "exists") {
    throw new RequestClaimError(refusal("claim", claim.replace("/", " "), published).message);
  }
  return published.ok;
}

const claimUnread = (claim: string, failure: SafeFsFailure): RequestClaimError =>
  new RequestClaimError(refusal("read", `the claim ${claim}`, failure).message);

/** `owed`, for the answer of an act on these requests whose lines are still to be written. */
function owedBy(touch: Touch, ...ids: readonly string[]): { readonly owed?: string } {
  const unmade = ids.find((id) => touch.unmade.has(id));
  const owed = touch.owed ?? (unmade === undefined ? undefined : touch.unmade.get(unmade));
  return owed === undefined ? {} : { owed };
}

/**
 * End these requests, each by its supersede claim, and then write the lines. An id stands for what
 * was asked in its place as well, whoever superseded it and whenever, so each one is followed to
 * the last. Every one that can be ended is, before the first line: one that can't be claimed keeps
 * no other one open, and is named at the end ({@link RequestsNotEndedError}).
 */
async function endEach(
  touch: Touch,
  named: readonly string[],
  isOpen: (record: PendingApproval) => boolean,
  claimOf: () => SupersedeClaim,
): Promise<EndsAnswer> {
  const seam = seams;
  const mine: { readonly id: string; readonly claim: SupersedeClaim }[] = [];
  const theirs: { readonly id: string; readonly by: RequestClaims }[] = [];
  const open: string[] = [];
  let why = "";
  const ids = new Set(named);
  // A set takes what is added while it is walked, each once.
  for (const id of ids) {
    let record = touch.records.get(id);
    if (record === undefined) continue;
    if (isOpen(record)) {
      const name = `supersede/${id}`;
      const claim = claimOf();
      try {
        if (claimed(touch, name, claim)) {
          mine.push({ id, claim });
          touch.records.set(id, applySupersedeClaim(record, claim));
          continue;
        }
        const winner = winnerClaim(touch, name, parseSupersedeClaim);
        record = applySupersedeClaim(record, winner.claim);
        touch.records.set(id, record);
        theirs.push({ id, by: { supersede: winner } }, ...askedSince(touch, record, winner));
      } catch (err) {
        if (!(err instanceof RequestClaimError)) throw err;
        open.push(id);
        why ||= err.message;
        continue;
      }
    }
    if (record.supersededBy !== undefined && !wasWithdrawn(record)) ids.add(record.supersededBy);
  }
  if (mine.length > 0) await seam.afterClaim?.();
  for (const { id, by } of theirs) await repairRequest(touch, id, by);
  for (const { id, claim } of mine) {
    // A repair just before may have written the record it was asked with.
    const ended = applySupersedeClaim(touch.records.get(id) as PendingApproval, claim);
    touch.records.set(id, ended);
    await touch.settle(id, async () => {
      const { parkedAt: at, reason, via } = claim;
      await touch.log(ended, { event: "supersede", at, surface: via ?? "system", reason });
      touch.rendezvous(ended);
    });
  }
  const superseded = mine.map(({ id }) => id);
  const { owed } = owedBy(touch, ...superseded);
  if (open.length > 0) throw new RequestsNotEndedError(why, open, superseded, owed);
  return { superseded, ...(owed !== undefined ? { owed } : {}) };
}

/**
 * Take into the touch what a supersede claim made since the fold asks in the place of `record`,
 * and what was asked in the place of that; answers the claims whose lines each of them may lack.
 */
function askedSince(
  touch: Touch,
  record: PendingApproval,
  winner: ReadSupersedeClaim,
): { readonly id: string; readonly by: RequestClaims }[] {
  const held = new Set(touch.records.keys());
  const claims = { ...NO_CLAIMS, supersedes: new Map([[record.id, winner]]) };
  const asked = askedByClaims(touch.ledger.root, held, [record], claims);
  return asked.records.map((fresh) => {
    const { id } = fresh;
    touch.records.set(id, fresh);
    const read = asked.claims.find(
      (each) => each.decisions.has(id) || each.consumes.has(id) || each.supersedes.has(id),
    );
    const by = {
      decision: read?.decisions.get(id),
      consume: read?.consumes.get(id),
      supersede: read?.supersedes.get(id),
    };
    return { id, by };
  });
}

/** Complete what ended request `id` meanwhile: the request asked in its place, if there is one. */
async function endedBy(
  touch: Touch,
  id: string,
  winner: ReadSupersedeClaim,
): Promise<PendingApproval | undefined> {
  await repairRequest(touch, id, { supersede: winner });
  if (wasWithdrawn({ supersededReason: winner.claim.reason })) return undefined;
  return touch.records.get(winner.claim.supersededBy);
}

/** A claim another writer published first, read whole, or a throw: a winner must be known. */
function winnerClaim<T>(
  touch: Touch,
  claim: string,
  parse: (record: Readonly<Record<string, unknown>>) => T | string,
): { readonly content: ClaimContent; readonly claim: T } {
  const answer = readClaim(touch.ledger, claim);
  if (!answer.ok) throw claimUnread(claim, answer);
  const parsed = parse(answer.content.record);
  if (typeof parsed === "string") {
    throw new RequestClaimError(`session-store: the claim ${claim} is not readable: ${parsed}`);
  }
  return { content: answer.content, claim: parsed };
}

/** A claim that may have been published since the fold: `undefined` only when it is not there. */
function lateClaim<T>(
  touch: Touch,
  claim: string,
  parse: (record: Readonly<Record<string, unknown>>) => T | string,
): { readonly content: ClaimContent; readonly claim: T } | undefined {
  const answer = readClaim(touch.ledger, claim);
  if (!answer.ok && answer.code === "not-found") return undefined;
  return winnerClaim(touch, claim, parse);
}

async function storedActor(
  touch: Touch,
  actor: ApprovalActor,
  verdict: { readonly principal?: string },
): Promise<string | undefined> {
  const principal = verdict.principal ?? actor.principal;
  if (principal !== undefined) {
    if (!isId("prn", principal)) {
      throw new RuntimeError("session-store: an authorizer's principal must be a prn_ id");
    }
    return principal;
  }
  if (actor.local !== undefined) return storedLocalActor(await touch.key(), actor.local);
  return undefined;
}

// ---------------------------------------------------------------------------
// The writer
// ---------------------------------------------------------------------------

export type ApprovalWriter = ApprovalDecisions & {
  /**
   * Append a record under the lock: a park line for a new id, a consume line for a
   * spend, a newer line for a pending request. A record that carries a binding is
   * sealed first (`sealBinding`). An undecided line for a request already decided
   * or withdrawn writes nothing. One for a request that still waits keeps the request's
   * `sensitivity` and `deferredUntil` where it has none of its own, so a line built from an
   * earlier read takes neither away. A request that gains the mark adds no line to the
   * decision log: the lines written for it from then on carry it.
   */
  persist(approval: ApprovalToPersist): Promise<void>;
};

function validateConsume(request: ConsumeRequest): void {
  if (typeof request !== "object" || request === null) {
    throw new RuntimeError("session-store: a spend needs a request");
  }
  if (typeof request.runId !== "string" || request.runId === "") {
    throw new RuntimeError("session-store: a spend names the run spending it");
  }
  if (typeof request.resumeScope !== "string" || request.resumeScope === "") {
    throw new RuntimeError("session-store: a spend names the scope it is made in");
  }
  if (!Array.isArray(request.places)) {
    throw new RuntimeError("session-store: a spend says where its call lands");
  }
  if (typeof request.approvers !== "object" || request.approvers === null) {
    throw new RuntimeError("session-store: a spend says who may decide in this harness");
  }
}

/** The record as the file holds it: a binding sealed, or no binding at all. */
async function sealed(touch: Touch, approval: ApprovalToPersist): Promise<PendingApproval> {
  if (approval.binding === undefined) return approval as PendingApproval;
  return sealBinding(await touch.key(), approval);
}

export function createApprovalWriter(ctx: ApprovalWriterContext): ApprovalWriter {
  const { rootDir, ttlDays, now } = ctx;
  const cutoffMs = (): number => now().getTime() - ttlDays * MS_PER_DAY;
  const expiredAt = (record: PendingApproval, nowMs: number): boolean =>
    approvalIsExpired(record, cutoffMs()) ||
    effectiveDecisionState(record, null, nowMs).state === "expired";

  return {
    async persist(approval) {
      validateId(approval.id);
      const seam = seams;
      await locked(rootDir, async (touch) => {
        await repairFirst(touch);
        await seam.afterFold?.();
        const existing = touch.records.get(approval.id);
        requireReadable(touch, approval.id);
        // An undecided line adds nothing to a request already decided or withdrawn.
        if (
          existing !== undefined &&
          approval.decision === undefined &&
          (existing.decision !== undefined || existing.supersededBy !== undefined)
        ) {
          return;
        }
        requireLinesOf(touch, approval.id);
        const at = now().toISOString();
        const record = await sealed(
          touch,
          existing !== undefined && approval.decision === undefined
            ? {
                ...approval,
                ...(existing.sensitivity === "people" ? { sensitivity: "people" as const } : {}),
                ...(approval.deferredUntil === undefined && existing.deferredUntil !== undefined
                  ? { deferredUntil: existing.deferredUntil }
                  : {}),
              }
            : approval,
        );
        if (existing === undefined) {
          await touch.log(record, { event: "park", at, surface: record.surface });
        } else if (
          record.consumedAt !== undefined &&
          existing.decision === "grant" &&
          existing.consumedAt === undefined
        ) {
          await touch.log(existing, { event: "consume", at, surface: existing.surface });
        }
        touch.rendezvous(record);
      });
    },

    async decide(id, request, { authorize }) {
      validateId(id);
      if (request.choice !== "grant" && request.choice !== "deny") {
        throw new RuntimeError(`session-store: "${String(request.choice)}" is not grant or deny`);
      }
      validateVia(request.via);
      validateActor(request.actor);
      const seam = seams;
      return locked(rootDir, async (touch): Promise<DecideAnswer> => {
        await repairAll(touch);
        await seam.afterFold?.();
        const record = touch.records.get(id);
        if (record === undefined) return { outcome: "not-found", record: null };
        const verdict = await authorize({ op: "decide", record, requiredClass: classOf(record) });
        if (!verdict.ok) return { outcome: "forbidden", record, reason: verdict.reason };
        requireReadable(touch, id);
        const nowMs = now().getTime();
        const state = effectiveDecisionState(record, null, nowMs).state;
        if (request.expect !== undefined && state !== request.expect) {
          return { outcome: "stale", record, reason: `the request is ${state}` };
        }
        if (isSettled(record)) return { outcome: "already-decided", record, winner: record };
        if (expiredAt(record, nowMs)) return { outcome: "expired", record };

        const by = await storedActor(touch, request.actor, verdict);
        // The display name goes on the decided line only, never in the claim: a
        // claim outlives the TTL sweep, and free text must not (see DecisionClaim).
        const claim: DecisionClaim = {
          choice: request.choice,
          decidedAt: now().toISOString(),
          ...(by !== undefined ? { decidedByPrincipal: by } : {}),
          ...(request.via !== undefined ? { decidedVia: request.via } : {}),
          ...(request.always === true && request.choice === "grant" ? { always: true } : {}),
        };
        if (!claimed(touch, `decision/${id}`, claim)) {
          // A writer that stole the lock decided first: complete its lines, then say so.
          const winner = winnerClaim(touch, `decision/${id}`, parseDecisionClaim);
          await repairRequest(touch, id, { decision: winner });
          const decided = touch.records.get(id) ?? applyDecisionClaim(record, winner.claim);
          return { outcome: "already-decided", record: decided, winner: decided };
        }
        await seam.afterClaim?.();
        const decided: PendingApproval = {
          ...applyDecisionClaim(record, claim),
          ...(request.actor.display !== undefined ? { decidedBy: request.actor.display } : {}),
        };
        touch.records.set(id, decided);
        await touch.settle(id, async () => {
          await touch.log(decided, {
            event: "decide",
            at: claim.decidedAt,
            surface: request.via ?? "legacy",
            ...(by !== undefined ? { by } : {}),
            choice: request.choice,
          });
          touch.rendezvous(decided);
        });
        return { outcome: "decided", record: decided, ...owedBy(touch, id) };
      });
    },

    async supersede(id, request, { authorize }) {
      validateId(id);
      // `decider-revoked` is Home's own: recorded only by a system writer (no principal and
      // no local user), when whoever decided has since lost the right to.
      const systemReason =
        request.reason === "decider-revoked" &&
        request.actor?.principal === undefined &&
        request.actor?.local === undefined;
      if (
        !systemReason &&
        !(OPERATOR_SUPERSEDE_REASONS as readonly unknown[]).includes(request.reason)
      ) {
        throw new RuntimeError(
          `session-store: "${String(request.reason)}" is not a reason to supersede (one of: ${OPERATOR_SUPERSEDE_REASONS.join(", ")})`,
        );
      }
      validateVia(request.via);
      validateActor(request.actor);
      const reason = request.reason as SupersedeReason;
      const seam = seams;
      return locked(rootDir, async (touch): Promise<SupersedeAnswer> => {
        await repairAll(touch);
        await seam.afterFold?.();
        const record = touch.records.get(id);
        if (record === undefined) return { outcome: "not-found", record: null };
        const verdict = await authorize({ op: "supersede", record, requiredClass: "maintainer" });
        if (!verdict.ok) return { outcome: "forbidden", record, reason: verdict.reason };
        const nowMs = now().getTime();
        const state = effectiveDecisionState(record, null, nowMs).state;
        if (record.supersededBy !== undefined || record.consumedAt !== undefined) {
          return { outcome: "stale", record, reason: `the request is ${state}` };
        }
        if (expiredAt(record, nowMs)) {
          return { outcome: "stale", record, reason: "the request is expired" };
        }

        // Without the key the line lacks who: the request is ended all the same.
        const by = await storedActor(touch, request.actor, verdict).catch((err: unknown) => {
          if (err instanceof LineError) return undefined;
          throw err;
        });
        const surface = request.via ?? "legacy";
        const parkedAt = now().toISOString();
        const claim: SupersedeClaim = {
          supersededBy: generateApprovalId(),
          reason,
          parkedAt,
          ...(by !== undefined ? { byPrincipal: by } : {}),
          via: surface,
        };
        if (!claimed(touch, `supersede/${id}`, claim)) {
          const winner = winnerClaim(touch, `supersede/${id}`, parseSupersedeClaim);
          await repairRequest(touch, id, { supersede: winner });
          const settled = touch.records.get(id) ?? applySupersedeClaim(record, winner.claim);
          return { outcome: "already-decided", record: settled, winner: settled };
        }
        await seam.afterClaim?.();
        const superseded = applySupersedeClaim(record, claim);
        touch.records.set(id, superseded);
        // Asked from the claim on, whether or not its line can be written now.
        const asked = freshRequest(superseded, claim.supersededBy, parkedAt);
        let fresh = asked as PendingApproval;
        await touch.settle(id, async () => {
          fresh = await sealed(touch, asked);
          await touch.log(superseded, {
            event: "supersede",
            at: parkedAt,
            surface,
            ...(by !== undefined ? { by } : {}),
            reason,
          });
          touch.rendezvous(superseded);
          await touch.log(fresh, { event: "park", at: parkedAt, surface: fresh.surface });
          touch.rendezvous(fresh);
        });
        touch.records.set(fresh.id, fresh);
        return { outcome: "superseded", record: superseded, fresh, ...owedBy(touch, id) };
      });
    },

    async defer(id, request, { authorize }) {
      validateId(id);
      const until = parseDeferUntil(request.until, now().getTime());
      if (typeof until === "string") throw new RuntimeError(`session-store: ${until}`);
      // `policy-fallback` is the agreement's own reason: only `applyFallback` records it.
      const reasons: readonly string[] = DECISION_LOG_REASONS.defer.filter(
        (reason) => reason !== "policy-fallback",
      );
      if (!reasons.includes(request.reason)) {
        throw new RuntimeError(
          `session-store: "${String(request.reason)}" is not a reason to defer (one of: ${reasons.join(", ")})`,
        );
      }
      validateVia(request.via);
      validateActor(request.actor);
      const untilIso = new Date(until).toISOString();
      const seam = seams;
      return locked(rootDir, async (touch): Promise<DeferAnswer> => {
        await repairFirst(touch);
        await seam.afterFold?.();
        const record = touch.records.get(id);
        if (record === undefined) return { outcome: "not-found", record: null };
        const verdict = await authorize({ op: "defer", record, requiredClass: "operator" });
        if (!verdict.ok) return { outcome: "forbidden", record, reason: verdict.reason };
        requireReadable(touch, id);
        if (touch.claims.decisions.has(id) || isSettled(record)) {
          return { outcome: "already-decided", record, winner: record };
        }
        if (expiredAt(record, now().getTime())) return { outcome: "expired", record };
        requireLinesOf(touch, id);
        // No claim decides a deferral. One a lock stealer published since the fold wins.
        const late = lateClaim(touch, `decision/${id}`, parseDecisionClaim);
        if (late !== undefined) {
          const winner = applyDecisionClaim(record, late.claim);
          return { outcome: "already-decided", record: winner, winner };
        }
        const by = await storedActor(touch, request.actor, verdict);
        const deferred: PendingApproval = { ...record, deferredUntil: untilIso };
        await touch.log(deferred, {
          event: "defer",
          at: now().toISOString(),
          surface: request.via ?? "legacy",
          ...(by !== undefined ? { by } : {}),
          reason: request.reason,
          until: untilIso,
        });
        touch.rendezvous(deferred);
        touch.records.set(id, deferred);
        return { outcome: "deferred", record: deferred };
      });
    },

    async applyFallback(id, request) {
      validateId(id);
      if (!(SYSTEM_ACTORS as readonly string[]).includes(request.appliedBy)) {
        throw new RuntimeError(
          `session-store: a fallback is applied by a system actor, not "${String(request.appliedBy)}"`,
        );
      }
      const seam = seams;
      return locked(rootDir, async (touch): Promise<FallbackAnswer> => {
        await repairAll(touch);
        await seam.afterFold?.();
        const record = touch.records.get(id);
        if (record === undefined) return { outcome: "not-found", record: null };
        if (touch.claims.decisions.has(id) || isSettled(record) || record.expiredAt !== undefined) {
          return { outcome: "already-decided", record };
        }
        requireReadable(touch, id);
        const nowMs = now().getTime();
        const at = now().toISOString();
        const state = effectiveDecisionState(record, null, nowMs);
        if (state.state !== "pending" || state.overdue !== true || state.fallback === undefined) {
          return { outcome: "not-due", record };
        }
        const fallback = state.fallback;
        if (fallback === "deny" || fallback === "continue-independent") {
          const claim: DecisionClaim = {
            choice: "deny",
            decidedAt: at,
            resolvedBy: "policy",
            appliedBy: request.appliedBy,
          };
          if (!claimed(touch, `decision/${id}`, claim)) {
            const winner = winnerClaim(touch, `decision/${id}`, parseDecisionClaim);
            await repairRequest(touch, id, { decision: winner });
            return {
              outcome: "already-decided",
              record: touch.records.get(id) ?? applyDecisionClaim(record, winner.claim),
            };
          }
          await seam.afterClaim?.();
          const decided = applyDecisionClaim(record, claim);
          touch.records.set(id, decided);
          await touch.settle(id, async () => {
            await touch.log(decided, {
              event: "decide",
              at,
              surface: record.surface,
              by: request.appliedBy,
              choice: "deny",
              resolvedBy: "policy",
              appliedBy: request.appliedBy,
            });
            touch.rendezvous(decided);
          });
          return { outcome: "applied", applied: fallback, record: decided, ...owedBy(touch, id) };
        }
        if (fallback === "defer") {
          requireLinesOf(touch, id);
          // One policy deferral: past the moved deadline it expires, never a second fallback.
          // One that is there and can't be read may have run out: nobody decides past it unread.
          const prior = lateClaim(touch, `fallback/${id}`, parseFallbackClaim);
          if (prior !== undefined && prior.claim.until === undefined) {
            throw new RequestClaimError(`session-store: the claim fallback/${id} holds no time`);
          }
          const putOff = async (untilIso: string): Promise<FallbackAnswer> => {
            const deferred: PendingApproval = { ...record, deferredUntil: untilIso };
            await touch.log(deferred, {
              event: "defer",
              at,
              surface: record.surface,
              by: request.appliedBy,
              reason: "policy-fallback",
              until: untilIso,
              resolvedBy: "policy",
              appliedBy: request.appliedBy,
            });
            touch.rendezvous(deferred);
            touch.records.set(id, deferred);
            return { outcome: "applied", applied: "defer", record: deferred };
          };
          const until = prior?.claim.until;
          // Claimed, and its line is missing: the line is written, and the request waits on.
          if (until !== undefined && Date.parse(until) > nowMs) return putOff(until);
          if (until !== undefined) {
            const ended: PendingApproval = { ...record, expiredAt: at };
            await touch.log(record, {
              event: "expire",
              at,
              surface: record.surface,
              reason: "deadline",
              resolvedBy: "policy",
              appliedBy: request.appliedBy,
            });
            touch.rendezvous(ended);
            touch.records.set(id, ended);
            return { outcome: "expired", record: ended };
          }
          const created = Date.parse(record.createdAt);
          const due = Date.parse(record.expiresAt ?? "");
          const length = Number.isFinite(created) && Number.isFinite(due) ? due - created : 0;
          const deadline = Math.max(due, Date.parse(record.deferredUntil ?? "") || due);
          const untilIso = new Date(
            Math.max(deadline, nowMs) + Math.max(length, 60_000),
          ).toISOString();
          const { appliedBy } = request;
          const claim = { outcome: "defer", at, until: untilIso, appliedBy };
          if (!claimed(touch, `fallback/${id}`, claim)) {
            return { outcome: "already-decided", record };
          }
          return putOff(untilIso);
        }
        // pause-lane: the request waits; the caller pauses the harness, once.
        const { appliedBy } = request;
        if (!claimed(touch, `fallback/${id}`, { outcome: "pause-lane", at, appliedBy })) {
          return { outcome: "already-decided", record };
        }
        return { outcome: "applied", applied: "pause-lane", record };
      });
    },

    async consume(id, request) {
      validateId(id);
      validateConsume(request);
      const seam = seams;
      return locked(rootDir, async (touch): Promise<ConsumeAnswer> => {
        await repairAll(touch);
        await seam.afterFold?.();
        const record = touch.records.get(id);
        if (record === undefined) return { outcome: "not-found", record: null };
        requireReadable(touch, id);
        const nowMs = now().getTime();
        const at = now().toISOString();
        const surface = request.surface ?? record.surface;
        const refused = async (
          reason: VerifyReason,
          fresh?: PendingApproval,
        ): Promise<ConsumeAnswer> => {
          requireLinesOf(touch, id);
          await touch.log(record, { event: "refuse", at, surface, reason });
          return {
            outcome: "refused",
            reason,
            record: touch.records.get(id) ?? record,
            ...(fresh !== undefined ? { fresh } : {}),
          };
        };
        // Past the TTL, a grant is about to be swept: never spent.
        if (approvalIsExpired(record, cutoffMs())) return refused("expired");
        const key = await touch.key();
        const verdict = verifyDecision({
          decision: record,
          consumer: {
            runId: request.runId,
            resumeScope: request.resumeScope,
            ...(request.continues !== undefined ? { continues: request.continues } : {}),
            ...(request.starter !== undefined ? { starter: request.starter } : {}),
            ...(request.deploymentId !== undefined ? { deploymentId: request.deploymentId } : {}),
            ...(request.specHash !== undefined ? { specHash: request.specHash } : {}),
            ...(request.resourceRevision !== undefined
              ? { resourceRevision: request.resourceRevision }
              : {}),
            placesDigest: await placesDigestOf(key, request.places),
          },
          approvers: request.approvers,
          now: nowMs,
        });
        if (!verdict.ok) {
          const reason = verdict.supersedeReason;
          // A refusal that can change back (a scope, a place, a list that cannot be
          // read) leaves the grant as it is. One that cannot retires it, unless no
          // run waits on an answer, so nothing new reaches the inbox.
          if (reason === undefined || request.reask === false) return refused(verdict.reason);
          requireLinesOf(touch, id);
          const claim: SupersedeClaim = {
            supersededBy: generateApprovalId(),
            reason,
            parkedAt: at,
            via: surface,
          };
          if (!claimed(touch, `supersede/${id}`, claim)) {
            // Another writer retired it first: complete its lines, and hand back its request.
            const winner = winnerClaim(touch, `supersede/${id}`, parseSupersedeClaim);
            return refused(verdict.reason, await endedBy(touch, id, winner));
          }
          await seam.afterClaim?.();
          const superseded = applySupersedeClaim(record, claim);
          await touch.log(record, { event: "refuse", at, surface, reason: verdict.reason });
          await touch.log(superseded, { event: "supersede", at, surface, reason });
          touch.rendezvous(superseded);
          touch.records.set(id, superseded);
          const fresh = await sealed(
            touch,
            freshRequest(superseded, claim.supersededBy, at, {
              runId: request.runId,
              ...(request.starter !== undefined ? { starter: request.starter } : {}),
              ...(request.deploymentId !== undefined ? { deploymentId: request.deploymentId } : {}),
              ...(request.specHash !== undefined ? { specHash: request.specHash } : {}),
              ...(request.resourceRevision !== undefined
                ? { resourceRevision: request.resourceRevision }
                : {}),
              places: request.places,
            }),
          );
          await touch.log(fresh, { event: "park", at, surface: fresh.surface });
          touch.rendezvous(fresh);
          touch.records.set(fresh.id, fresh);
          return { outcome: "refused", reason: verdict.reason, record: superseded, fresh };
        }
        const claim: ConsumeClaim = { consumedAt: at, consumedByRun: request.runId };
        if (!claimed(touch, `consume/${id}`, claim)) {
          // A writer that stole the lock spent it first: complete its lines, then say so.
          const winner = winnerClaim(touch, `consume/${id}`, parseConsumeClaim);
          await repairRequest(touch, id, { consume: winner });
          return refused("consumed");
        }
        await seam.afterClaim?.();
        // Whoever ends a request claims it, and a spend looks for that after its own claim: ended
        // in between, the grant is not spent, and the claim that spent nothing is taken back.
        let ended: ReadSupersedeClaim | "unread" | undefined;
        try {
          ended = lateClaim(touch, `supersede/${id}`, parseSupersedeClaim);
        } catch (err) {
          if (!(err instanceof RequestClaimError)) throw err;
          ended = "unread";
        }
        if (ended !== undefined) {
          withdrawClaimLocked(touch.ledger, `consume/${id}`);
          return refused(
            "superseded",
            ended === "unread" ? undefined : await endedBy(touch, id, ended),
          );
        }
        const consumed = applyConsumeClaim(record, claim);
        touch.records.set(id, consumed);
        await touch.settle(id, async () => {
          await touch.log(consumed, { event: "consume", at, surface });
          touch.rendezvous(consumed);
        });
        return { outcome: "consumed", record: consumed, ...owedBy(touch, id) };
      });
    },

    async supersedeRun(runIds, request) {
      if (request?.reason !== "run-cancelled") {
        throw new RuntimeError(
          "session-store: a run's requests are withdrawn only when it is cancelled",
        );
      }
      validateVia(request.via);
      const named = (Array.isArray(runIds) ? runIds : []).filter(
        (id): id is string => typeof id === "string" && id !== "",
      );
      // A withdrawn request names the run whose cancel withdrew it, by its canonical id.
      const by = named.find((id) => CANONICAL_RUN_ID_RE.test(id));
      if (by === undefined) return { superseded: [] };
      // A root with no approvals has nothing to withdraw, and nothing is created there.
      if (readApprovalsFile(rootDir).state === "absent") return { superseded: [] };
      const runs = new Set(named);
      const seam = seams;
      return locked(rootDir, async (touch) => {
        await repairAll(touch);
        await seam.afterFold?.();
        const nowMs = now().getTime();
        const parkedAt = now().toISOString();
        const via = request.via ?? "system";
        const claim: SupersedeClaim = { supersededBy: by, reason: "run-cancelled", parkedAt, via };
        const open = (record: PendingApproval) => isWaitedOn(record, cutoffMs(), nowMs);
        // Those that have ended already are named too: one asked again stands for the next.
        const theirs = lockedOrder(touch).filter((id) =>
          runs.has(boundRunOf(touch.records.get(id) as PendingApproval)),
        );
        return endEach(touch, theirs, open, () => claim);
      });
    },
  };
}

/** The run a request is bound to: its binding's, or, unbound, the run that parked it. */
function boundRunOf(record: PendingApproval): string {
  const binding: unknown = record.binding;
  if (typeof binding === "object" && binding !== null) {
    const runId = (binding as { readonly runId?: unknown }).runId;
    if (typeof runId === "string") return runId;
  }
  return record.runId;
}

/** Pending, or granted and unspent, and not ended by its deadline or its age. */
function isWaitedOn(record: PendingApproval, cutoffMs: number, nowMs: number): boolean {
  return isOpen(record, nowMs) && !approvalIsExpired(record, cutoffMs);
}

/**
 * What these runs still wait on: the ids `supersedeRun` would withdraw. A read: it takes no lock
 * and writes nothing; a root with no approvals file has none.
 *
 * First consumer: the control service's cancel of a run that was cancelled before.
 */
export function openApprovalsOf(
  rootDir: string,
  runIds: readonly string[],
  nowMs: number,
  ttlDays: number,
): readonly string[] {
  const runs = new Set(runIds);
  const cutoffMs = nowMs - ttlDays * MS_PER_DAY;
  // Read whole: what was asked in the place of a request of theirs can be bound to another run.
  const records = new Map(foldedRecords(rootDir).map((record) => [record.id, record] as const));
  const ids = new Set<string>();
  for (const [id, record] of records) if (runs.has(boundRunOf(record))) ids.add(id);
  // A set takes what is added while it is walked, each once.
  for (const id of ids) {
    const record = records.get(id);
    if (record?.supersededBy !== undefined && !wasWithdrawn(record)) ids.add(record.supersededBy);
  }
  return [...ids].filter((id) => {
    const record = records.get(id);
    return record !== undefined && isWaitedOn(record, cutoffMs, nowMs);
  });
}

// ---------------------------------------------------------------------------
// The TTL sweep
// ---------------------------------------------------------------------------

/** A pending request or an unspent grant: what a TTL drop expires before it evicts. */
function expiresBeforeEviction(record: PendingApproval): boolean {
  if (record.supersededBy !== undefined || record.consumedAt !== undefined) return false;
  return record.decision === undefined || record.decision === "grant";
}

/**
 * The line of a request that a rewrite of the file ends or drops. When it can't be made from the
 * record, the request is named on stderr instead, and is ended or dropped all the same: a damaged
 * record is not kept for its damage.
 */
async function lastLine(
  touch: Touch,
  record: PendingApproval,
  event: "expire" | "evict",
  at: string,
  reason: string,
): Promise<void> {
  try {
    await touch.log(record, { event, at, surface: record.surface, reason });
  } catch (err) {
    if (err instanceof LineError) throw err;
    touch.unmade.set(record.id, messageOf(err));
  }
}

/**
 * The lines of a rewritten file. A request whose lines can't be made is written as the file alone
 * says it, so that what its claims settled is still seen to lack its lines. One the file holds no
 * line of is left out: the claim of the request it replaces says that it is there, and the next
 * writer parks it. Only when it is ended here is it written, since the file alone says that.
 */
function rewritten(touch: Touch, records: readonly PendingApproval[]): string[] {
  const filed = touch.unmade.size === 0 ? undefined : touch.filed();
  return records.flatMap((record) => {
    const { id, expiredAt } = record;
    if (!touch.unmade.has(id)) return [lineOf(record)];
    const lined = filed?.get(id);
    if (expiredAt === undefined) return lined === undefined ? [] : [lineOf(lined)];
    return [lineOf({ ...(lined ?? record), expiredAt })];
  });
}

/** A record as a line. What of it can't be written as JSON is left out. */
function lineOf(record: PendingApproval): string {
  try {
    return JSON.stringify(record);
  } catch {
    const kept = Object.entries(record).filter(([, value]) => {
      try {
        JSON.stringify(value);
        return true;
      } catch {
        return false;
      }
    });
    return JSON.stringify(Object.fromEntries(kept));
  }
}

/**
 * Drop records past the TTL, under the lock. A root with no approvals file, or one
 * that folds to no record, is left alone and nothing is created: the runtime sweeps
 * at every boot. Otherwise every dropped record gets its log lines first (`expire`
 * for a pending request or an unspent grant, then `evict` for each), and only then
 * is the file rewritten with the folded survivors, claims applied: never each id's
 * last line. A rewrite that fails is reported and leaves the log lines in place.
 */
export async function sweepApprovals(
  rootDir: string,
  cutoffMs: number,
  now: () => Date,
): Promise<{ evictedIds: string[]; live: PendingApproval[] }> {
  const first = readApprovalsFile(rootDir);
  if (first.state === "absent") return { evictedIds: [], live: [] };
  if (first.state === "unreadable") {
    throw new RuntimeError(
      `session-store: refusing to sweep the approvals log at ${first.path}: ${first.reason} (code ${first.code})`,
    );
  }
  if (foldApprovalRecords(first.objects).records.length === 0) {
    return { evictedIds: [], live: [] };
  }
  const seam = seams;
  return locked(rootDir, async (touch) => {
    await repairFirst(touch);
    await seam.afterFold?.();
    const live: PendingApproval[] = [];
    const evicted: PendingApproval[] = [];
    const gone = new Set<string | undefined>();
    // In this order a request comes after the one it replaces.
    for (const id of lockedOrder(touch)) {
      const record = touch.records.get(id);
      if (record === undefined) continue;
      // With no line of its own, a request is there only as long as the one it replaces.
      const unlined = touch.unmade.has(id) && !touch.facts.has(parkedFact(id));
      if (approvalIsExpired(record, cutoffMs) || (unlined && gone.has(record.supersedes?.id))) {
        evicted.push(record);
        gone.add(id);
      } else live.push(record);
    }
    const at = now().toISOString();
    for (const record of evicted) {
      if (expiresBeforeEviction(record)) {
        await lastLine(touch, record, "expire", at, "ttl");
      }
      await lastLine(touch, record, "evict", at, "ttl");
    }
    try {
      await seam.beforeRewrite?.();
      const body = rewritten(touch, live).join("\n");
      const abs = approvalsFilePath(rootDir);
      const written = writeFileSafe(
        dirname(abs),
        basename(abs),
        body.length > 0 ? `${body}\n` : "",
        {
          overwrite: true,
          mode: 0o600,
        },
      );
      if (!written.ok) throw refusal("write", "the approvals log", written);
    } catch (err) {
      // The log lines are written; the next sweep drops the records again.
      console.error("session-store: approvals compaction failed", err);
    }
    return { evictedIds: evicted.map((r) => r.id), live };
  });
}

// ---------------------------------------------------------------------------
// Expiring what is open, for a retired harness
// ---------------------------------------------------------------------------

/**
 * Expire every pending request and every unspent grant in a session root, under the lock:
 * for each one not already expired, an `expire` line with `reason` in the decision log,
 * then the file rewritten with `expiredAt` set on it and every record kept, so a backup
 * taken afterwards still holds them. What refuses a later decide or spend is the record's
 * `expiredAt`, which every reader's effective state honours; a log line alone refuses
 * nothing. A consumed grant, a deny and a superseded request are left as they are. A root
 * with no approvals file, or one that folds to no record, is left alone and nothing is
 * created.
 *
 * First consumer: the control service's retire.
 */
export async function expireOpenApprovals(
  rootDir: string,
  options: { readonly reason: "retired"; readonly now: () => Date },
): Promise<{ readonly expired: readonly string[] }> {
  const first = readApprovalsFile(rootDir);
  if (first.state === "absent") return { expired: [] };
  if (first.state === "unreadable") {
    throw new RuntimeError(
      `session-store: refusing to expire the approvals at ${first.path}: ${first.reason} (code ${first.code})`,
    );
  }
  if (foldApprovalRecords(first.objects).records.length === 0) return { expired: [] };
  const seam = seams;
  return locked(rootDir, async (touch) => {
    await repairFirst(touch);
    await seam.afterFold?.();
    const nowMs = options.now().getTime();
    const at = options.now().toISOString();
    const kept: PendingApproval[] = [];
    const expired: string[] = [];
    for (const id of lockedOrder(touch)) {
      const record = touch.records.get(id);
      if (record === undefined) continue;
      if (
        !expiresBeforeEviction(record) ||
        effectiveDecisionState(record, null, nowMs).state === "expired"
      ) {
        kept.push(record);
        continue;
      }
      await lastLine(touch, record, "expire", at, options.reason);
      const ended: PendingApproval = { ...record, expiredAt: at };
      touch.records.set(id, ended);
      kept.push(ended);
      expired.push(id);
    }
    if (expired.length === 0) return { expired };
    await seam.beforeRewrite?.();
    const abs = approvalsFilePath(rootDir);
    const written = writeFileSafe(
      dirname(abs),
      basename(abs),
      `${rewritten(touch, kept).join("\n")}\n`,
      { overwrite: true, mode: 0o600 },
    );
    if (!written.ok) throw refusal("write", "the approvals log", written);
    return { expired };
  });
}

// ---------------------------------------------------------------------------
// A person's erasure
// ---------------------------------------------------------------------------

/**
 * Whether a request is still open: pending, or granted and unspent, and not ended. A line whose id
 * is no approval's id is no request: nothing decides or spends it.
 */
function isOpen(record: PendingApproval, nowMs: number): boolean {
  if (!APPROVAL_ID_RE.test(record.id) || !expiresBeforeEviction(record)) return false;
  return effectiveDecisionState(record, null, nowMs).state !== "expired";
}

/**
 * The open requests (pending, or granted and unspent) of these conversations. A read: it
 * takes no lock and writes nothing; a root with no approvals file has none.
 *
 * First consumer: the person erasure's plan.
 */
export function openApprovalsIn(
  rootDir: string,
  sessionIds: readonly string[],
  nowMs: number,
): readonly string[] {
  const sessions = new Set(sessionIds);
  return foldedRecords(rootDir, (record) => sessions.has(record.sessionId))
    .filter((record) => isOpen(record, nowMs))
    .map((record) => record.id)
    .sort();
}

/** The records of a root as every reader folds them, or those `select` names. A read. */
function foldedRecords(
  rootDir: string,
  select?: (record: PendingApproval) => boolean,
): PendingApproval[] {
  const read = readApprovalsFile(rootDir);
  if (read.state === "absent") return [];
  if (read.state === "unreadable") {
    throw new RuntimeError(
      `session-store: refusing to read the approvals log at ${read.path}: ${read.reason} (code ${read.code})`,
    );
  }
  if (select === undefined) return foldWithClaims(rootDir, read.objects).records;
  return foldWithClaims(rootDir, read.objects, { select }).records.filter(select);
}

/**
 * Whether the approvals log of a root holds a request of these conversations, open or
 * answered. A read, like {@link openApprovalsIn}.
 *
 * First consumer: the person erasure, which leaves no place for another while it holds one.
 */
export function holdsApprovalsOf(rootDir: string, sessionIds: readonly string[]): boolean {
  const read = readApprovalsFile(rootDir);
  if (read.state === "absent") return false;
  if (read.state === "unreadable") {
    throw new RuntimeError(
      `session-store: refusing to read the approvals log at ${read.path}: ${read.reason} (code ${read.code})`,
    );
  }
  const sessions = new Set(sessionIds);
  const { records } = foldWithClaims(rootDir, read.objects, {
    select: (a) => sessions.has(a.sessionId),
  });
  return records.some((record) => sessions.has(record.sessionId));
}

/**
 * The records of a root, under the lock, in file order, repairs folded in: one can park a
 * fresh request that the file did not hold yet.
 */
function lockedOrder(touch: Touch): string[] {
  return [...new Set([...touch.order, ...touch.records.keys()])];
}

/**
 * Withdraw these open requests because of what happened to the profile they were about:
 * each one still pending, or granted and unspent, is superseded `people-erased` (the
 * person is being erased) or `people-grant-revoked` (the grant their conversation used
 * was revoked) with a content-free decision-log line, and nothing is asked in its place.
 * What was asked in the place of one of them meanwhile is withdrawn with it. Idempotent: a
 * request already ended, or gone, is left as it is. One that can't be ended
 * keeps no other one open: it throws {@link RequestsNotEndedError} at the end. Answers the
 * ids it withdrew.
 *
 * Consumers: the person erasure and a grant's revocation, through their supersede ports.
 */
export async function supersedeErasedApprovals(
  rootDir: string,
  ids: readonly string[],
  now: () => Date,
  reason: "people-erased" | "people-grant-revoked" = "people-erased",
): Promise<EndsAnswer> {
  if (readApprovalsFile(rootDir).state === "absent") return { superseded: [] };
  const wanted = new Set(ids);
  return locked(rootDir, async (touch) => {
    await repairAll(touch);
    const nowMs = now().getTime();
    const parkedAt = now().toISOString();
    const claimOf = (): SupersedeClaim => ({
      supersededBy: generateApprovalId(),
      reason,
      parkedAt,
      via: "system",
    });
    const named = lockedOrder(touch).filter((id) => wanted.has(id));
    return endEach(touch, named, (record) => isOpen(record, nowMs), claimOf);
  });
}

/**
 * Remove every request of these conversations from the approvals file, under the lock: a
 * request still open is superseded `people-erased` first, then each one gets a
 * content-free `evict` line with reason `erased`, and the file is rewritten with the rest.
 * What a request held (the tool's input among it) is then in no file. Idempotent: a
 * re-run finds nothing and writes nothing. Answers the ids it removed.
 *
 * First consumer: the person erasure (`@crewhaus/session-store/erasure`'s `purgeSessions`).
 */
export async function evictSessionApprovals(
  rootDir: string,
  sessionIds: readonly string[],
  now: () => Date,
): Promise<{ readonly evicted: readonly string[] }> {
  const first = readApprovalsFile(rootDir);
  if (first.state === "absent") return { evicted: [] };
  if (first.state === "unreadable") {
    throw new RuntimeError(
      `session-store: refusing to erase from the approvals log at ${first.path}: ${first.reason} (code ${first.code})`,
    );
  }
  const sessions = new Set(sessionIds);
  const holds = first.objects.some(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      sessions.has((value as Record<string, unknown>)["sessionId"] as string),
  );
  if (!holds) return { evicted: [] };
  const open = foldWithClaims(rootDir, first.objects, {
    select: (a) => sessions.has(a.sessionId),
  }).records.filter((r) => sessions.has(r.sessionId) && isOpen(r, now().getTime()));
  if (open.length > 0) {
    await supersedeErasedApprovals(
      rootDir,
      open.map((r) => r.id),
      now,
    );
  }
  return locked(rootDir, async (touch) => {
    await repairFirst(touch);
    const at = now().toISOString();
    const evicted: string[] = [];
    for (const id of lockedOrder(touch)) {
      const record = touch.records.get(id);
      if (record === undefined || !sessions.has(record.sessionId)) continue;
      await lastLine(touch, record, "evict", at, "erased");
      evicted.push(id);
    }
    // Every line of these conversations goes; every other line is kept as it was written.
    const abs = approvalsFilePath(rootDir);
    const read = readApprovalsFile(rootDir);
    if (read.state === "unreadable") {
      throw new RuntimeError(
        `session-store: refusing to erase from the approvals log at ${read.path}: ${read.reason} (code ${read.code})`,
      );
    }
    const lines = read.state === "read" ? read.lines : [];
    const kept = lines.filter((line) => {
      try {
        const value = JSON.parse(line) as Record<string, unknown> | null;
        return !(
          typeof value === "object" &&
          value !== null &&
          sessions.has(value["sessionId"] as string)
        );
      } catch {
        return true;
      }
    });
    if (kept.length === lines.length) return { evicted };
    const written = writeFileSafe(
      dirname(abs),
      basename(abs),
      kept.length > 0 ? `${kept.join("\n")}\n` : "",
      { overwrite: true, mode: 0o600 },
    );
    if (!written.ok) throw refusal("write", "the approvals log", written);
    return { evicted };
  });
}
