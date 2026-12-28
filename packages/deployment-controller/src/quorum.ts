/**
 * The protected-environment quorum as a decision people answer (#513, #517): a `dec_` of
 * kind `deploy-quorum`, opened when a promotion or an activation is blocked, and one vote
 * per person.
 *
 * - {@link openQuorumDecision} opens the decision for one version of one spec in one
 *   environment, once per version: asked again, it answers the one that is open.
 * - {@link recordQuorumVote} records one person's approve or deny. A vote is a claim named
 *   by the voter's digest, so a person votes once however often they ask. An approval also
 *   adds an entry to `.crewhaus/approvals/<spec>__<env>.json`, the file every release's
 *   gate reads, naming the version and the content it is for; a deny adds none. When the
 *   recorded approvals satisfy the environment's policy the decision is granted; a deny
 *   before that denies it.
 * - {@link settleQuorumDecision} closes it once a gated move went through.
 *
 * A vote is a person's: a service credential is refused, and on a harness with members
 * only a maintainer or the owner votes. Everything here happens under the harness's one
 * control lock, through its contained file primitives. Nothing here moves a pin.
 */
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import {
  DEPLOY_QUORUM_KIND,
  type DeployQuorumSubject,
  isStoredActor,
  memberMayDecide,
  mintId,
} from "@crewhaus/control-contract";
import {
  DEPLOY_QUORUM_TTL_MS,
  type DeployQuorumRow,
  type LedgerRecord,
  casAppendForLineLocked,
  casAppendLocked,
  createApproverReader,
  decisionsLedger,
  deployQuorumOf,
  deployQuorumState,
  foldStanding,
  ledgerAppendRefusal,
  lockProblem,
  namedFromInside,
  publishClaim,
  publishForLine,
  readClaim,
  readDeployQuorums,
  readRecordFile,
  withLedgerLock,
  writeOwedMoves,
} from "@crewhaus/control-records";
import { appendRefusal, ensureDirContained, writeFileSafe } from "@crewhaus/tool-safety/fs";
import {
  APPROVALS_RELDIR,
  type ApprovalDecision,
  approvalsFileName,
  decideApproval,
  loadEnvironmentsConfig,
  policyForEnv,
  readApprovals,
} from "./approval-gate";

/** An approvals file larger than this is not rewritten. */
export const APPROVALS_MAX_BYTES = 4 * 1024 * 1024;

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const iso = (ms: number): string => new Date(ms).toISOString();

const sameSubject = (a: DeployQuorumSubject, b: DeployQuorumSubject): boolean =>
  a.spec === b.spec &&
  a.environment === b.environment &&
  a.version === b.version &&
  a.specHash === b.specHash;

/** Run under the harness's control lock; a lock that cannot be had is an answer, never a throw. */
async function locked<T>(
  harnessDir: string,
  run: () => Promise<T>,
): Promise<T | { readonly lockFailed: string }> {
  try {
    const answer = await withLedgerLock(decisionsLedger(harnessDir), run);
    if (
      typeof answer === "object" &&
      answer !== null &&
      (answer as { ok?: unknown }).ok === false &&
      "code" in answer &&
      "path" in answer
    ) {
      return { lockFailed: (answer as { reason: string }).reason };
    }
    return answer as T;
  } catch (err) {
    return { lockFailed: lockProblem(decisionsLedger(harnessDir), err) };
  }
}

/** The newest quorum for this subject that has not run out, whatever it answered. */
function liveQuorumFor(
  harnessDir: string,
  subject: DeployQuorumSubject,
  now: number,
): { readonly row?: DeployQuorumRow } | { readonly unreadable: string } {
  const read = readDeployQuorums(harnessDir);
  if (read.state === "unreadable") return { unreadable: read.reason };
  if (read.state === "absent") return {};
  const rows = read.rows
    .filter((row) => sameSubject(row.subject, subject))
    .filter((row) => {
      const state = deployQuorumState(row, now);
      return state === "pending" || state === "granted" || state === "denied";
    })
    // A deny stands until its decision would have run out: asking again does not undo it.
    .filter((row) => Date.parse(row.expiresAt) > now)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return rows[0] === undefined ? {} : { row: rows[0] };
}

export type OpenQuorumAnswer =
  | { readonly ok: true; readonly row: DeployQuorumRow; readonly opened: boolean }
  | { readonly ok: false; readonly reason: string };

/**
 * Open the quorum's decision for one version, or answer the one that is there. A name or a
 * version that fits no command opens nothing: the gate still refuses, and says why.
 *
 * First consumers: the CLI's protected-environment gate and activation, when they refuse.
 */
export async function openQuorumDecision(
  harnessDir: string,
  subject: DeployQuorumSubject,
  opts: { readonly now: number },
): Promise<OpenQuorumAnswer> {
  const row: DeployQuorumRow = {
    id: mintId("dec", { now: opts.now }),
    kind: DEPLOY_QUORUM_KIND,
    createdAt: iso(opts.now),
    expiresAt: iso(opts.now + DEPLOY_QUORUM_TTL_MS),
    requiredClass: "maintainer",
    subject: {
      spec: subject.spec,
      environment: subject.environment,
      version: subject.version,
      specHash: subject.specHash,
    },
    state: "pending",
  };
  if (deployQuorumOf(row as unknown as LedgerRecord) === undefined) {
    return { ok: false, reason: "the spec, environment or version fits no decision" };
  }
  const answer = await locked<OpenQuorumAnswer>(harnessDir, async () => {
    const live = liveQuorumFor(harnessDir, row.subject, opts.now);
    if ("unreadable" in live) return { ok: false, reason: live.unreadable };
    if (live.row !== undefined) return { ok: true, row: live.row, opened: false };
    const cas = await casAppendLocked(
      decisionsLedger(harnessDir),
      row.id,
      null,
      row as unknown as LedgerRecord,
    );
    if (!cas.ok) return { ok: false, reason: cas.reason };
    if (!cas.applied) return { ok: false, reason: "the decision's id was taken" };
    return { ok: true, row, opened: true };
  });
  return "lockFailed" in answer ? { ok: false, reason: answer.lockFailed } : answer;
}

export type QuorumVote = {
  /** The voter, as a stored actor: a member's id, or a keyed digest of the local user. */
  readonly principal: string;
  /** The voter's name, as the approvals file shows it. */
  readonly display: string;
  readonly choice: "approve" | "deny";
  readonly service?: boolean;
  readonly now: number;
};

export type QuorumVoteAnswer =
  | {
      readonly outcome: "recorded";
      readonly row: DeployQuorumRow;
      readonly counted: readonly string[];
      readonly required: number;
    }
  | { readonly outcome: "already-voted"; readonly row: DeployQuorumRow }
  | { readonly outcome: "already-decided"; readonly row: DeployQuorumRow }
  | { readonly outcome: "expired"; readonly row: DeployQuorumRow }
  | { readonly outcome: "not-found" }
  | { readonly outcome: "forbidden"; readonly reason: string }
  | { readonly outcome: "unavailable"; readonly reason: string };

/** The claim a person's vote on a decision takes. A stored actor is digested: it may hold `:`. */
export function quorumVoteClaim(dec: string, principal: string): string {
  const digest = createHash("sha256").update(principal, "utf8").digest("hex").slice(0, 32);
  return `quorum-vote/${dec}.p${digest}`;
}

/**
 * Why this person may not vote, or `undefined` when they may: a stored actor, not a
 * service; on a harness with members, one whose class reaches maintainer now. A harness
 * with no list of members is a single owner's. Writes nothing.
 *
 * First consumers: {@link recordQuorumVote} and the inbox, before it asks for one.
 */
export function quorumVoterProblem(
  harnessDir: string,
  voter: { readonly principal: string; readonly service?: boolean },
  now: number,
): string | undefined {
  if (voter.service === true)
    return "a service credential never approves a deployment; a person does";
  if (!isStoredActor(voter.principal) || voter.principal.startsWith("sys:")) {
    return "only a person approves a deployment";
  }
  // Read now, never from a cache: a vote is rare, and a member may just have been removed.
  const read = createApproverReader()(harnessDir);
  if (read.state === "unreadable") {
    return `this harness's list of who may approve cannot be read (${read.reason}); rewrite it with \`crewhaus access sync\``;
  }
  if (read.state === "absent") return undefined;
  return memberMayDecide(read.projection, voter.principal, "maintainer", now)
    ? undefined
    : "approving a deployment needs a maintainer";
}

/** The approvals file as it is, every entry kept whatever it holds; `[]` when there is none. */
function rawApprovals(
  harnessDir: string,
  rel: string,
): { readonly entries: readonly unknown[] } | { readonly reason: string } {
  const read = readRecordFile(harnessDir, rel, APPROVALS_MAX_BYTES);
  if (!read.ok) {
    return read.code === "not-found" ? { entries: [] } : { reason: read.reason };
  }
  if (read.truncated) return { reason: "the approvals file is too large to add to" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(read.bytes).toString("utf8"));
  } catch {
    return { reason: "the approvals file is not valid JSON" };
  }
  return Array.isArray(parsed)
    ? { entries: parsed }
    : { reason: "the approvals file is not a JSON array" };
}

/** Whether the approvals file already holds this person's approval of this version. */
function holdsApproval(
  entries: readonly unknown[],
  principal: string,
  subject: DeployQuorumSubject,
): boolean {
  return entries.some((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const e = entry as Record<string, unknown>;
    return (
      e["principal"] === principal &&
      e["specHash"] === subject.specHash &&
      e["version"] === subject.version
    );
  });
}

/** Add one approval to the file, whole, through a temp file and a rename; why it could not be. */
function addApproval(
  harnessDir: string,
  subject: DeployQuorumSubject,
  vote: QuorumVote,
): string | undefined {
  const rel = join(APPROVALS_RELDIR, approvalsFileName(subject.spec, subject.environment));
  const raw = rawApprovals(harnessDir, rel);
  if ("reason" in raw) return raw.reason;
  if (holdsApproval(raw.entries, vote.principal, subject)) return undefined;
  const entry = {
    approver: vote.display,
    ts: iso(vote.now),
    specHash: subject.specHash,
    // The version is always named, beside the content.
    version: subject.version,
    principal: vote.principal,
  };
  const dir = ensureDirContained(harnessDir, dirname(rel), { mode: 0o700 });
  if (!dir.ok) return dir.reason;
  const written = writeFileSafe(
    harnessDir,
    rel,
    `${JSON.stringify([...raw.entries, entry], null, 2)}\n`,
    { overwrite: true, mode: 0o600 },
  );
  return written.ok ? undefined : written.reason;
}

/**
 * Why an approval can't be added to the file every gate reads, or `undefined`. The file is read whole
 * and replaced, so its folder has to take a new one. Nothing is written.
 */
function gateRefusal(
  harnessDir: string,
  dec: string,
  subject: DeployQuorumSubject,
): string | undefined {
  const rel = join(APPROVALS_RELDIR, approvalsFileName(subject.spec, subject.environment));
  const raw = rawApprovals(harnessDir, rel);
  if ("reason" in raw) return raw.reason;
  const folder = appendRefusal(harnessDir, join(APPROVALS_RELDIR, `${dec}.new`));
  return folder && `${APPROVALS_RELDIR} takes no file (${folder.code})`;
}

/** The quorum's count now, from the file every gate reads. */
function countNow(harnessDir: string, subject: DeployQuorumSubject): ApprovalDecision {
  return decideApproval({
    specName: subject.spec,
    toEnv: subject.environment,
    toVersion: subject.version,
    specHash: subject.specHash,
    policy: policyForEnv(loadEnvironmentsConfig(harnessDir), subject.environment),
    approvals: readApprovals(harnessDir, subject.spec, subject.environment),
  });
}

/** A vote that is cast, and stands, while what follows from it can't be written yet. */
const cast = (why: string): QuorumVoteAnswer => ({
  outcome: "unavailable",
  reason: `the vote is cast and stands, but can't be counted yet: ${why}. Vote the same again to finish it.`,
});

/** A vote that made the decision, which stands and is read as made, while its line can't be written. */
const castAndMade = (why: string): QuorumVoteAnswer => ({
  outcome: "unavailable",
  reason: `the vote is cast and stands, and with it the decision, but its line can't be written yet: ${why}`,
});

/** The quorum's decision as this vote makes it. */
const decided = (row: DeployQuorumRow, vote: QuorumVote): DeployQuorumRow => ({
  ...row,
  state: vote.choice === "approve" ? "granted" : "denied",
  decision: vote.choice === "approve" ? "grant" : "deny",
  decidedAt: iso(vote.now),
  decidedByPrincipal: vote.principal,
});

/** Whether this person's same vote is the one that made the decision. */
const decidedBy = (row: DeployQuorumRow, vote: QuorumVote): boolean =>
  row.state === decided(row, vote).state && row.decidedByPrincipal === vote.principal;

/** The decision another vote made first, as its record holds it. */
const winnerOf = (current: LedgerRecord | null, row: DeployQuorumRow): DeployQuorumRow =>
  (current === null ? undefined : deployQuorumOf(current)) ?? row;

/**
 * A person's no ends the decision, whoever approved: the decision's own move is what counts, so it
 * is made first, and the vote's claim, which keeps this person from voting again, follows it.
 */
async function deny(
  harnessDir: string,
  row: DeployQuorumRow,
  vote: QuorumVote,
  claim: string,
  count: ApprovalDecision,
): Promise<QuorumVoteAnswer> {
  const ledger = decisionsLedger(harnessDir);
  const next = decided(row, vote);
  const move = next as unknown as LedgerRecord;
  const cas = await casAppendForLineLocked(ledger, row.id, "pending", move);
  if (!cas.ok && cas.claimed !== true) return { outcome: "unavailable", reason: cas.reason };
  if (cas.ok && !cas.applied) {
    return { outcome: "already-decided", row: winnerOf(cas.current, row) };
  }
  publishClaim(ledger, claim, {
    id: row.id,
    principal: vote.principal,
    choice: vote.choice,
    at: iso(vote.now),
  });
  return cas.ok
    ? {
        outcome: "recorded",
        row: next,
        counted: count.countedApprovers,
        required: count.required,
      }
    : castAndMade(cas.reason);
}

/**
 * Record one person's vote on a quorum decision, once. The first vote of a person counts;
 * asking again answers `already-voted`. A vote whose recording was cut short is finished
 * by asking again. What the decision already is comes before anything else: a deny that stands
 * lets no later approval into the file every gate reads.
 *
 * First consumers: `crewhaus deploy approve` and the inbox.
 */
export async function recordQuorumVote(
  harnessDir: string,
  dec: string,
  vote: QuorumVote,
): Promise<QuorumVoteAnswer> {
  const problem = quorumVoterProblem(harnessDir, vote, vote.now);
  if (problem !== undefined) return { outcome: "forbidden", reason: problem };
  const standing = foldStanding(decisionsLedger(harnessDir));
  const unwritten = standing.ok && standing.owed.includes(dec);
  if (unwritten) await writeOwedMoves(decisionsLedger(harnessDir));
  const answer = await locked<QuorumVoteAnswer>(harnessDir, async () => {
    const ledger = decisionsLedger(harnessDir);
    const read = readDeployQuorums(harnessDir);
    if (read.state === "unreadable") return { outcome: "unavailable", reason: read.reason };
    const row = read.state === "present" ? read.rows.find((r) => r.id === dec) : undefined;
    if (row === undefined) return { outcome: "not-found" };
    const unread = read.state === "present" ? read.unread?.get(dec) : undefined;
    if (unread !== undefined) return { outcome: "unavailable", reason: unread };
    if (unwritten && decidedBy(row, vote)) {
      // This person's own vote decided it, and only its line was missing.
      const closed = ledgerAppendRefusal(ledger);
      if (closed !== undefined) return castAndMade(closed.reason);
      try {
        const { countedApprovers, required } = countNow(harnessDir, row.subject);
        return { outcome: "recorded", row, counted: countedApprovers, required };
      } catch (err) {
        return cast(namedFromInside(harnessDir, reasonOf(err)));
      }
    }
    const state = deployQuorumState(row, vote.now);
    if (state === "expired") return { outcome: "expired", row };
    if (state !== "pending") return { outcome: "already-decided", row };
    // What the vote will count against is read before anything is written.
    let before: ApprovalDecision;
    try {
      before = countNow(harnessDir, row.subject);
    } catch (err) {
      return { outcome: "unavailable", reason: namedFromInside(harnessDir, reasonOf(err)) };
    }
    const claim = quorumVoteClaim(dec, vote.principal);
    const voted = readClaim(ledger, claim);
    if (!voted.ok && voted.code !== "not-found") {
      return { outcome: "unavailable", reason: voted.reason };
    }
    if (voted.ok && voted.content.record["choice"] !== vote.choice) {
      return { outcome: "already-voted", row };
    }
    if (vote.choice === "deny") return deny(harnessDir, row, vote, claim, before);
    if (!voted.ok) {
      const closed = gateRefusal(harnessDir, dec, row.subject);
      if (closed !== undefined) return { outcome: "unavailable", reason: closed };
    }
    const published = publishForLine(ledger, claim, {
      id: dec,
      principal: vote.principal,
      choice: vote.choice,
      at: iso(vote.now),
    });
    if (!published.ok) {
      if (published.code !== "exists") return { outcome: "unavailable", reason: published.reason };
      // The same person asking the same again finishes a recording that was cut short.
      const rel = join(
        APPROVALS_RELDIR,
        approvalsFileName(row.subject.spec, row.subject.environment),
      );
      const raw = rawApprovals(harnessDir, rel);
      if ("reason" in raw) return { outcome: "unavailable", reason: raw.reason };
      // Counted already, unless the decision it made was not made: that is finished below.
      if (holdsApproval(raw.entries, vote.principal, row.subject) && !before.satisfied) {
        return { outcome: "already-voted", row };
      }
    }
    const failed = addApproval(harnessDir, row.subject, vote);
    if (failed !== undefined) return cast(failed);
    let count: ApprovalDecision;
    try {
      count = countNow(harnessDir, row.subject);
    } catch (err) {
      return cast(namedFromInside(harnessDir, reasonOf(err)));
    }
    if (!count.satisfied) {
      return {
        outcome: "recorded",
        row,
        counted: count.countedApprovers,
        required: count.required,
      };
    }
    const next = decided(row, vote);
    const cas = await casAppendLocked(ledger, dec, "pending", next as unknown as LedgerRecord);
    if (!cas.ok) return (cas.claimed === true ? castAndMade : cast)(cas.reason);
    if (!cas.applied) return { outcome: "already-decided", row: winnerOf(cas.current, row) };
    return {
      outcome: "recorded",
      row: next,
      counted: count.countedApprovers,
      required: count.required,
    };
  });
  return "lockFailed" in answer ? { outcome: "unavailable", reason: answer.lockFailed } : answer;
}

/**
 * Close a subject's decision once its gated move went through: a granted one is consumed,
 * and one still waiting (the gate was satisfied another way) is superseded. Answers whether
 * anything was written; a decision that cannot be written stays as it was.
 *
 * First consumers: the CLI's protected-environment gate and activation, when they pass.
 */
export async function settleQuorumDecision(
  harnessDir: string,
  subject: DeployQuorumSubject,
  opts: { readonly now: number },
): Promise<boolean> {
  // Nothing was ever asked here: no lock is taken and nothing is created.
  if (readDeployQuorums(harnessDir).state !== "present") return false;
  const answer = await locked<boolean>(harnessDir, async () => {
    const live = liveQuorumFor(harnessDir, subject, opts.now);
    if ("unreadable" in live || live.row === undefined) return false;
    const { row } = live;
    if (row.state !== "granted" && row.state !== "pending") return false;
    const next: DeployQuorumRow =
      row.state === "granted"
        ? { ...row, state: "consumed", consumedAt: iso(opts.now) }
        : { ...row, state: "superseded", supersededAt: iso(opts.now) };
    const cas = await casAppendLocked(
      decisionsLedger(harnessDir),
      row.id,
      row.state,
      next as unknown as LedgerRecord,
    );
    // One that is claimed is settled, whatever happens to its line.
    return cas.ok ? cas.applied : cas.claimed === true;
  });
  return answer === true;
}
