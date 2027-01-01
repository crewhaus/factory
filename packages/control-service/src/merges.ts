/**
 * Delegated merges (#517, #516, #514, module brief 333): the `merge` action a delegation
 * rule may cover, a person's merge and revert of a pull request this harness opened, and
 * the decision Home's outcome sync (`trackHarnessOutcomes`) raises for one.
 *
 * - **The decision.** {@link raiseMergeDecisions}, at the end of Home's outcome sync, raises
 *   one `merge` decision (`dec_`, ship class) for a pull request this harness opened, open
 *   and ready for review, whose published head passed the acceptance check, on a binding
 *   the active deployment's ceiling names. Its subject is the work item; its revision is a
 *   digest of `{base, baseSha, headSha}`. A new base or head asks again in its place; a
 *   merge or a close on the code host ends it. Without a merge ceiling nothing is raised.
 *   A pull request whose base or head branch is not the binding's and the item's is never
 *   decided on.
 * - **The gates**, each fail-closed and bound to that revision: `scope` (this harness's own
 *   pull request, within the ceiling's limits and the limits of the rule that covers it, with
 *   every file it adds, changes, renames or removes covered by the ceiling's `may_change` list
 *   (`mergeWaits` in `@crewhaus/ir`, over what git says at the exact commits it would merge and
 *   every name on the host's own list), `host` (the host says it is clean, with a successful
 *   check rollup, and with a `merge` or a `rebase`, which land the author's commits as they are,
 *   no commit tells the host to skip its checks), `acceptance` (the acceptance verdict for exactly the published commit),
 *   `held_out` (the same list, then the declared and held-out checks, run by Home on the merge
 *   result in a throwaway export) and `one_at_a_time` (no earlier merge into the same base still
 *   waits for its first check result). A change that waits for a person runs no check. The names
 *   of the files that wait go to a private note beside the item's check logs, and nowhere else.
 * - **The bindings.** Home acts only while the repository bindings are the active build's
 *   (`readActiveBindings`); without them nothing is raised, decided or merged, and a person's
 *   command says why and leaves their grant unspent.
 * - **The effect** goes through the publish engine's credential seam: the merge at exactly
 *   the head (the host's own `sha` check), with Home's own words on the commit it makes, one
 *   closed-template comment, and the tracker's
 *   record. A delegated merge runs under the rule's claim; a person's consumes the person's
 *   grant once. A reconciler looks the pull request up after a crash.
 * - **The watch** reads the base's checks on the merge commit the host names for the pull
 *   request the rule merged; a regression reverts the merge under the rule's rollback clause.
 *   The revert is a pull request, and it waits for its own checks across passes: it merges at
 *   the head it was opened at once the host says it is ready, and a person takes it when it
 *   fails, or when its checks have not passed after {@link CHECKS_SETTLE_MS}. One whose checks
 *   have passed is merged also later, when Home was off in between. A member keeps the merge
 *   until that last step is claimed, and not after.
 *
 * No agent tool merges: the person path is `work.merge` (`crewhaus work merge`).
 */
import { createHash } from "node:crypto";
import {
  type CommandReceipt,
  type DecisionClass,
  type DelegationLogLine,
  type DelegationSubject,
  type DelegationTerms,
  LIVE_RULE_STATES,
  type WorkNotMerged,
  canonicalJson,
  isId,
  memberMayDecide,
} from "@crewhaus/control-contract";
import {
  type ConsequenceLine,
  type GateId,
  type GateReason,
  type GateVerdict,
  RULE_PATHS_MAX,
  type RollbackPlan,
  type ScopeFieldCheck,
  type SignalReading,
  type Watch,
} from "@crewhaus/control-contract/delegation";
import {
  type ActionDecisionRow,
  type ApproverRead,
  type LedgerRecord,
  actionDecisionState,
  casAppend,
  casAppendForLineLocked,
  commitRefOf,
  createApproverReader,
  decisionsLedger,
  endedWatches,
  foldStanding,
  logComplete,
  moveRefusal,
  namedFromInside,
  openActionDecision,
  readActionDecisions,
  readDelegationLog,
  readDelegations,
  readHarnessIdentity,
  refusingGateOf,
  withLedgerLockOrRefusal,
} from "@crewhaus/control-records";
import { rollupConclusion } from "@crewhaus/deployment-controller/approval-gate";
import { loadEnvChain } from "@crewhaus/harness-supervisor";
import {
  BUILTIN_PROTECTED_PATHS,
  type MergeFile,
  type MergeList,
  type MergeWait,
  mayChangeProblem,
  mergeListNotes,
  mergeWaits,
  protectedPathProblem,
} from "@crewhaus/ir";
import {
  type FoldedAttempt,
  type WorkActor,
  checkSetDigest,
  heldOutKey,
  readAttempts,
  readOutcomes,
  readWorkspaces,
} from "@crewhaus/tool-work/work-items";
import {
  type CommitCheck,
  type EngineDeps,
  type MergeFilesNote,
  type MergeMethod,
  type PullInfo,
  type RepositoryBinding,
  type WorkspaceEngine,
  branchRules,
  branchTip,
  commitChecks,
  createWorkspaceEngine,
  getPull,
  mergeJudgeDigest,
  noActiveBindings,
  pullCommits,
  pullFiles,
  readActiveBindings,
  revertTitle,
  skipsChecks,
} from "@crewhaus/tool-work/workspace";
import { activeAgreement, decisionClassOf, higherClass, shipDecisionClass } from "./agreement";
import type { Commands } from "./commands";
import { receiptOf } from "./commands";
import {
  UNANSWERED_MS,
  activeCeiling,
  delegatedExecutor,
  delegatedRollbackExecutor,
  operatorHolds,
  pendingRollbackOf,
  readReceipt,
  reask,
  withShipPolicy,
} from "./delegations";
import type {
  DelegatedAction,
  DelegatedActionContext,
  DelegatedActionScope,
  Executor,
  ExecutorContext,
  GateContext,
  PendingRollback,
  Reconciler,
  RollbackState,
  Settlement,
} from "./executor";
import { homeLinkOf } from "./home-link";
import { commandsLedgerOf } from "./ledgers";
import { type Outcome, outcomeOf } from "./refusal";
import { isSpent, notSpent } from "./unwritten";

/** The actor Home's merge steps record. */
const MERGE_ACTOR: WorkActor = { by: "sys:executor", via: "system", role: "system" };

/** Who opens a merge decision: the outcome sync. */
export const MERGE_PROPOSER = "sys:outcomes";

/** How long a gate's verdict is fresh: at most ten minutes. */
const FRESH_MS = 10 * 60 * 1000;

/**
 * How long Home waits for a pull request's checks before a person takes over, for a rule's revert
 * and for a merge a person approved early: longer than a slow run of them takes, and short enough
 * that a person hears the same day. A rule's revert that is ready is merged whatever the time.
 */
export const CHECKS_SETTLE_MS = 2 * 60 * 60 * 1000;

/** A merge's watch when neither the rule nor the ceiling says: a day. */
const DEFAULT_WATCH_MS = 24 * 60 * 60 * 1000;

const MERGE_METHODS: readonly MergeMethod[] = ["merge", "squash", "rebase"];

/** The most protected paths of its own a rule adds. */
const RULE_PROTECTED_MAX = 32;

/**
 * Every reason a merge gate gives. Each has its words in the inbox and on the work page
 * (`scripts/merge-reason-words.test.ts` holds them to it).
 */
export const MERGE_GATE_REASONS = [
  "checks_failed",
  "checks_missing",
  "no_evidence",
  "not_listed",
  "over_limit",
  "protected_path",
  "review_required",
  "skips_checks",
  "stale",
  "test_or_setup",
  "unusual_file",
] as const satisfies readonly GateReason[];

type MergeGateReason = (typeof MERGE_GATE_REASONS)[number];

/** The ceiling's `merge` member, as the deployment record holds it. */
export type MergeCeiling = {
  readonly repositories: readonly string[];
  readonly method: MergeMethod;
  readonly maxFiles: number;
  readonly maxLines: number;
  /** The files a merge may change; a change to any other file waits for a person. */
  readonly mayChange: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly heldOutChecks: readonly (readonly string[])[];
  readonly watchMs: number;
};

const isPositive = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1;
const strings = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.every((s) => typeof s === "string") ? (v as string[]) : undefined;

/**
 * The ceiling's merge member, parsed; `undefined` when it allows no merge. A record without the
 * list of files a merge may change, or with an entry of either list that can't be read, allows
 * none.
 */
export function mergeCeilingOf(raw: unknown): MergeCeiling | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const m = raw as Record<string, unknown>;
  const repositories = strings(m["repositories"]);
  const mayChange = strings(m["mayChange"]);
  const protectedPaths = strings(m["protectedPaths"]);
  const heldOut = Array.isArray(m["heldOutChecks"])
    ? (m["heldOutChecks"] as unknown[]).map(strings)
    : undefined;
  const method = m["method"];
  if (
    repositories === undefined ||
    repositories.length === 0 ||
    mayChange === undefined ||
    mayChange.length === 0 ||
    mayChange.some((entry) => mayChangeProblem(entry) !== undefined) ||
    protectedPaths === undefined ||
    protectedPaths.some((entry) => protectedPathProblem(entry) !== undefined) ||
    heldOut === undefined ||
    heldOut.some((argv) => argv === undefined || argv.length === 0) ||
    !MERGE_METHODS.includes(method as MergeMethod) ||
    !isPositive(m["maxFiles"]) ||
    !isPositive(m["maxLines"]) ||
    !isPositive(m["watchMs"])
  ) {
    return undefined;
  }
  return {
    repositories,
    method: method as MergeMethod,
    maxFiles: m["maxFiles"] as number,
    maxLines: m["maxLines"] as number,
    mayChange,
    protectedPaths,
    heldOutChecks: heldOut as string[][],
    watchMs: m["watchMs"] as number,
  };
}

/** The active deployment's merge ceiling, or `undefined`. */
export function activeMergeCeiling(harnessDir: string): MergeCeiling | undefined {
  const read = activeCeiling(harnessDir);
  return read.state === "present" ? mergeCeilingOf(read.ceiling.raw["merge"]) : undefined;
}

/**
 * The revision a merge decision binds to: `sha256:` over `{base, baseSha, headSha}`, the
 * base branch's name among them, so a decision is never for another branch.
 */
export function mergeRevisionOf(base: string, baseSha: string, headSha: string): string {
  return `sha256:${createHash("sha256").update(canonicalJson({ base, baseSha, headSha }), "utf8").digest("hex")}`;
}

/** A duration such as `24h`, in milliseconds. */
function durationMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const m = /^(\d{1,9})(ms|s|m|h|d)$/.exec(value);
  if (m === null) return undefined;
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[
    m[2] as "ms" | "s" | "m" | "h" | "d"
  ];
  return Number.parseInt(m[1] as string, 10) * unit;
}

// ---------------------------------------------------------------------------
// What a merge is decided on
// ---------------------------------------------------------------------------

/** A pull request this harness opened, as the records hold it. */
export type MergeItem = {
  readonly wi: string;
  readonly harnessId: string;
  readonly binding: RepositoryBinding;
  /** The workspace branch the pull request was opened from. */
  readonly branch: string;
  readonly attempt: FoldedAttempt;
  readonly pr: number;
  /** The commit the publish pushed: the pull request's head as this harness made it. */
  readonly published: string;
};

/** What the code host is asked about: a pull request, on the branches it was opened between. */
export type HostItem = Pick<MergeItem, "wi" | "harnessId" | "binding" | "branch" | "pr">;

/** `<harness>/work/<wi>`'s parts, or `undefined`. */
function workRefParts(ref: string): { readonly harness: string; readonly wi: string } | undefined {
  const parts = ref.split("/");
  return parts.length === 3 && parts[1] === "work" && isId("wi", parts[2])
    ? { harness: parts[0] as string, wi: parts[2] as string }
    : undefined;
}

/** The active build's bindings; a file that can't be read is none. */
function bindingsOf(harnessDir: string) {
  try {
    return readActiveBindings(harnessDir);
  } catch {
    return undefined;
  }
}

/** The records {@link mergeItemOf} reads, each as it was when it was first asked for. */
export type MergeRecords = {
  readonly workspaces: () => ReturnType<typeof readWorkspaces>;
  readonly bindings: () => ReturnType<typeof bindingsOf>;
  readonly attempts: () => ReturnType<typeof readAttempts>;
};

/** One harness's {@link MergeRecords}, for a view that shows many merges: each is read once. */
export function mergeRecordsOf(harnessDir: string): MergeRecords {
  return {
    workspaces: once(() => readWorkspaces(harnessDir)),
    bindings: once(() => bindingsOf(harnessDir)),
    attempts: once(() => readAttempts(harnessDir)),
  };
}

function once<T>(read: () => T): () => T {
  let kept: { readonly value: T } | undefined;
  return () => {
    kept ??= { value: read() };
    return kept.value;
  };
}

/** A work item's branch and its repository binding, from its workspace record. */
function workspaceItemOf(
  harnessDir: string,
  ref: string,
  records: MergeRecords = mergeRecordsOf(harnessDir),
): Omit<HostItem, "pr"> | undefined {
  const parts = workRefParts(ref);
  if (parts === undefined) return undefined;
  const ws = records.workspaces().get(parts.wi);
  const binding = records.bindings()?.repositories.find((r) => r.name === ws?.binding);
  if (ws === undefined || binding === undefined) return undefined;
  return { wi: parts.wi, harnessId: parts.harness, binding, branch: ws.branch };
}

/**
 * The pull request a work item's newest publish attempt opened, when that attempt is done:
 * from this harness's own records, never from the host. They are read now, unless the caller
 * hands the ones it read ({@link mergeRecordsOf}).
 */
export function mergeItemOf(
  harnessDir: string,
  ref: string,
  records: MergeRecords = mergeRecordsOf(harnessDir),
): MergeItem | undefined {
  const item = workspaceItemOf(harnessDir, ref, records);
  if (item === undefined) return undefined;
  const attempt = records.attempts().get(item.wi)?.at(-1);
  if (attempt === undefined) return undefined;
  if (attempt.state !== "done" || attempt.pr === undefined) return undefined;
  const published = attempt.pushedSha ?? attempt.headSha;
  if (published === undefined) return undefined;
  return { ...item, attempt, pr: attempt.pr, published };
}

/**
 * What a command says when it finds no pull request to act on: why Home has no bindings to look
 * it up with, else that there is none.
 */
function noItem(harnessDir: string): Outcome {
  const why = noActiveBindings(harnessDir);
  return why === undefined
    ? outcomeOf("not_found")
    : { code: "unavailable", message: namedFromInside(harnessDir, why.message) };
}

/** Every check that runs on a change now: the binding's own, then the ceiling's. */
const checksNow = (item: MergeItem, ceiling: MergeCeiling): readonly (readonly string[])[] => [
  ...item.binding.checks,
  ...ceiling.heldOutChecks,
];

/**
 * Whether Home's checks passed on a revision of the item, from its own record. A recorded verdict
 * counts only for exactly the checks that would run now: when a deployment adds a check, a revision
 * already checked is checked again. `undefined` when there is none.
 */
function recordedPass(
  harnessDir: string,
  item: MergeItem,
  ceiling: MergeCeiling,
  revision: string,
): boolean | undefined {
  const checks = checksNow(item, ceiling);
  const checkSet = checkSetDigest(checks);
  for (const [key, { results }] of readWorkspaces(harnessDir).get(item.wi)?.heldOut ?? []) {
    const [baseSha = "", headSha = ""] = key.split(":");
    if (key !== heldOutKey(baseSha, headSha, checkSet)) continue;
    if (mergeRevisionOf(item.binding.base, baseSha, headSha) !== revision) continue;
    const isWhole =
      results.length === checks.length && checks.every((_, k) => results.some((r) => r.k === k));
    return isWhole ? results.every((r) => r.exit === 0) : undefined;
  }
  return undefined;
}

/**
 * The pull request a rule merged for a work item: the one its rollback plan names, whatever
 * the item published since. A plan that names none falls back to the item's newest one.
 */
function ruleMergedItemOf(harnessDir: string, ref: string, planned: unknown): HostItem | undefined {
  if (!isPositive(planned)) return mergeItemOf(harnessDir, ref);
  const item = workspaceItemOf(harnessDir, ref);
  return item === undefined ? undefined : { ...item, pr: planned };
}

/** What the host says now: the pull request and its base's tip. */
export type HostFacts = {
  readonly pull: PullInfo;
  readonly baseTip: string;
  readonly revision: string;
};

function isProblem(value: unknown): value is { readonly ok: false; readonly message: string } {
  return typeof value === "object" && value !== null && (value as { ok?: unknown }).ok === false;
}

/** A host read that found the pull request on another base or head branch than its item's. */
type Retargeted = { readonly ok: false; readonly message: string; readonly retargeted: true };

function isRetargeted(value: unknown): value is Retargeted {
  return isProblem(value) && (value as { retargeted?: unknown }).retargeted === true;
}

/** The ports a test replaces: the clock, the probe, and the engine's own deps. */
export type MergeDeps = {
  /** Home's root: its connection log decides whether a binding's connection still stands. */
  readonly hangarRoot?: string;
  /** Home's own configured address; without it nothing Home posts carries a link. */
  readonly homeUrl?: string;
  readonly now?: () => number;
  readonly engine?: Partial<EngineDeps>;
};

/**
 * The engine Home merges with: the active build's bindings, the harness's own environment
 * files, and checks that run where the active deployment's agreement says (the sandbox, or
 * this computer only under its confirmed line).
 */
export function homeMergeEngine(harnessDir: string, deps: MergeDeps = {}): WorkspaceEngine {
  const identity = readHarnessIdentity(harnessDir);
  const name = identity.state === "present" ? identity.identity.slug : undefined;
  return createWorkspaceEngine({
    harnessDir,
    bindings: () => readActiveBindings(harnessDir),
    env: loadEnvChain(harnessDir).vars,
    homeLink: homeLinkOf(harnessDir, deps.homeUrl),
    ...(deps.hangarRoot !== undefined ? { hangarRoot: deps.hangarRoot } : {}),
    localChecks: () => {
      const active = activeAgreement(harnessDir);
      return active.state === "present" && active.policy.localChecks === true;
    },
    ...(name !== undefined ? { name } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...deps.engine,
  });
}

/** The pull request and its base's tip, read now through the engine's credential. */
export async function hostFactsOf(
  engine: WorkspaceEngine,
  item: HostItem,
): Promise<HostFacts | { readonly ok: false; readonly message: string } | Retargeted> {
  try {
    const read = await engine.withHost(item.wi, "read", async (c, repo, binding) => {
      const pull = await getPull(c, repo, item.pr);
      if (!pull.ok) return { ok: false as const, message: pull.message };
      if (!("pull" in pull)) return { ok: false as const, message: "no pull request" };
      // The host merges into the pull request's current base: it is decided on only while
      // that is the binding's base, from the branch this item published.
      if (pull.pull.baseRef !== binding.base || pull.pull.headRef !== item.branch) {
        return {
          ok: false as const,
          message: "the pull request is on another branch",
          retargeted: true as const,
        };
      }
      const tip = await branchTip(c, repo, binding.base);
      if (!tip.ok) return { ok: false as const, message: tip.message };
      return {
        pull: pull.pull,
        baseTip: tip.sha,
        revision: mergeRevisionOf(binding.base, tip.sha, pull.pull.headSha),
      };
    });
    return read;
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}

/** What the host says of a pull request's merge: where it merged, that it did not, or nothing. */
type HostMerge =
  | { readonly state: "merged"; readonly mergeSha: string }
  /** Not merged, or on another base or head branch than its item's. */
  | { readonly state: "not-merged" }
  | { readonly state: "unsaid" };

/**
 * The commit the host merged a pull request at. An open pull request can carry a merge
 * commit too, so one counts only when the host says the pull request merged.
 */
async function hostMergeOf(engine: WorkspaceEngine, item: HostItem): Promise<HostMerge> {
  const facts = await hostFactsOf(engine, item);
  if (isRetargeted(facts)) return { state: "not-merged" };
  if (isProblem(facts)) return { state: "unsaid" };
  if (!facts.pull.merged) return { state: "not-merged" };
  const { mergeSha } = facts.pull;
  return mergeSha === undefined ? { state: "unsaid" } : { state: "merged", mergeSha };
}

/** A revert's pull request, as it was opened: its number, and the commit it is at. */
type OpenedRevert = { readonly pr: number; readonly headSha: string };

/**
 * What a revert's pull request reads as now, on the head it was opened at. It has failed, for
 * a person to finish, when it is another pull request than the revert of `mergeSha`, was
 * retargeted, moved or closed, when one of its checks failed, or when it conflicts. It is
 * ready only when the host calls it clean and every check on that head was read and passed.
 * Anything else waits: a check that runs, a host that has not said yet, a read that failed.
 */
async function revertStateOf(
  engine: WorkspaceEngine,
  item: HostItem,
  opened: OpenedRevert,
  mergeSha: string,
): Promise<RollbackState> {
  try {
    const read = await engine.withHost(item.wi, "read", async (c, repo, binding) => {
      const answer = await getPull(c, repo, opened.pr);
      if (!answer.ok || !("pull" in answer)) return "wait" as const;
      const { pull } = answer;
      if (
        // The branch `openRevert` makes for this merge, and no other.
        pull.headRef !== `${binding.branchPrefix}revert-${mergeSha.slice(0, 10)}` ||
        pull.baseRef !== binding.base ||
        pull.headSha !== opened.headSha
      ) {
        return "failed" as const;
      }
      if (pull.merged) return "done" as const;
      if (pull.state !== "open" || pull.mergeableState === "dirty") return "failed" as const;
      const on = await commitChecks(c, repo, opened.headSha);
      if (!on.ok) return "wait" as const;
      const rollup = rollupConclusion(on.checks);
      if (rollup === "failure") return "failed" as const;
      const isReady = pull.mergeableState === "clean" && rollup === "success";
      return isReady ? ("ready" as const) : ("wait" as const);
    });
    return isProblem(read) ? "wait" : read;
  } catch {
    return "wait";
  }
}

/** {@link revertStateOf} for a rule's rollback, of the merge commit the host names now. */
async function ruleRevertState(
  engine: WorkspaceEngine,
  item: HostItem,
  opened: OpenedRevert,
): Promise<RollbackState> {
  const merge = await hostMergeOf(engine, item);
  return merge.state === "merged" ? revertStateOf(engine, item, opened, merge.mergeSha) : "wait";
}

/** Every check on a commit, read now; `undefined` when the host could not say. */
async function checksOf(
  engine: WorkspaceEngine,
  wi: string,
  sha: string,
): Promise<readonly CommitCheck[] | undefined> {
  try {
    const read = await engine.withHost(wi, "read", (c, repo) => commitChecks(c, repo, sha));
    return isProblem(read) ? undefined : read.checks;
  } catch {
    return undefined;
  }
}

/**
 * Whether a commit this merge would land as its author wrote it tells the code host to skip its
 * checks, so that none would run on the base. A squash lands one commit in Home's words, and
 * nothing is asked. `undefined` when the host did not list every commit of the pull request at
 * this head.
 */
async function commitsSkip(
  engine: WorkspaceEngine,
  item: HostItem,
  facts: HostFacts,
  method: MergeMethod,
): Promise<boolean | undefined> {
  if (method === "squash") return false;
  try {
    const read = await engine.withHost(item.wi, "read", (c, repo) => pullCommits(c, repo, item.pr));
    if (!read.ok || !("commits" in read)) return undefined;
    const { commits, complete } = read;
    if (commits.some((commit) => skipsChecks(commit.message))) return true;
    const isWhole =
      complete &&
      commits.length === facts.pull.commits &&
      commits.some((commit) => commit.sha === facts.pull.headSha);
    return isWhole ? false : undefined;
  } catch {
    return undefined;
  }
}

/** The failing checks' names, from a rollup's own words. */
function failingNames(checks: readonly CommitCheck[]): string[] {
  const failed = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "ERROR"]);
  return checks
    .filter((c) => failed.has((c.conclusion ?? c.state ?? "").toUpperCase()))
    .map((c) => c.name ?? "")
    .filter((n) => n !== "");
}

/**
 * The merge commit this harness's records name: a merge receipt's, else the tracker's. For
 * display only, on the Work card. A gate, a signal and an effect take it from the host
 * ({@link hostMergeOf}).
 */
function mergeShaOf(harnessDir: string, cmd: string, wi: string | undefined): string | undefined {
  const receipt = readReceipt(harnessDir, cmd);
  const effect = receipt?.effects?.find((e) => e.kind === "work.merge" && e.status === "done");
  if (effect?.observed !== undefined && /^[0-9a-f]{40,64}$/.test(effect.observed)) {
    return effect.observed;
  }
  return wi === undefined ? undefined : readOutcomes(harnessDir).get(wi)?.mergeSha;
}

// ---------------------------------------------------------------------------
// The live merge rules a change must fit
// ---------------------------------------------------------------------------

/** A rule's scope as a list of strings, a single string being a list of one. */
function listOf(value: unknown): readonly string[] | undefined {
  return typeof value === "string" ? [value] : strings(value);
}

/**
 * Whether one rule's own terms cover a merge item: its `repositories` name the item's
 * binding (a rule that names none covers every one the ceiling allows), and the published
 * change fits its `max_files` and `max_lines`. The files it changes, and the protected paths a
 * rule adds, are the scope gate's to check.
 */
export function ruleCovers(terms: DelegationTerms, item: MergeItem): boolean {
  const scope = terms.scope ?? {};
  const repos = listOf(scope["repositories"]);
  if (repos !== undefined && !repos.includes(item.binding.name)) return false;
  const files = scope["max_files"];
  if (isPositive(files) && (item.attempt.files ?? Number.POSITIVE_INFINITY) > files) return false;
  const lines = scope["max_lines"];
  if (isPositive(lines) && (item.attempt.lines ?? Number.POSITIVE_INFINITY) > lines) return false;
  return true;
}

/**
 * What a change is judged by: the ceiling's lists with the rule's own protected paths, and every
 * check that runs on it. A rule's own that can't be read cover everything.
 */
function mergeListOf(
  ceiling: MergeCeiling,
  item: MergeItem,
  terms: DelegationTerms | undefined,
): MergeList {
  const own = terms?.scope?.["protected_paths"];
  return {
    mayChange: ceiling.mayChange,
    protectedPaths: [
      ...ceiling.protectedPaths,
      ...(own === undefined ? [] : (listOf(own) ?? ["**"])),
    ],
    checks: item.binding.checks,
    heldOutChecks: ceiling.heldOutChecks,
  };
}

/** The terms of every live merge rule. */
function liveMergeTerms(harnessDir: string): DelegationTerms[] {
  const read = readDelegations(harnessDir);
  const rows = read.state === "present" ? read.rows : [];
  return rows
    .filter(
      (rule) =>
        rule.action === "merge" && (LIVE_RULE_STATES as readonly string[]).includes(rule.state),
    )
    .map((rule) => rule.terms);
}

/** What the page says about the ceiling's own lists, once for every repository it names. */
function ceilingLines(ceiling: MergeCeiling): ConsequenceLine[] {
  const { mayChange, protectedPaths } = ceiling;
  const own = protectedPaths.filter((entry) => !BUILTIN_PROTECTED_PATHS.includes(entry));
  const { setup, held, words } = mergeListNotes(ceiling);
  const line = (template: string, paths: readonly string[]): ConsequenceLine[] =>
    paths.length === 0 ? [] : [{ template, params: { paths } }];
  return [
    ...line("does.merge.files", mayChange),
    ...line("never.merge.paths", own),
    ...line("never.merge.held-out", held.slice(0, RULE_PATHS_MAX)),
    ...line("never.merge.words", words.slice(0, RULE_PATHS_MAX)),
    { template: "good.listed-code-runs" },
    ...line("good.names-setup", setup),
  ];
}

// ---------------------------------------------------------------------------
// The action
// ---------------------------------------------------------------------------

/** The merge action, its gates and its effects, over the ports a test replaces. */
export function createMergeAction(deps: MergeDeps = {}): {
  readonly action: DelegatedAction;
  readonly executors: Readonly<Record<string, Executor>>;
  readonly reconcilers: Readonly<Record<string, Reconciler>>;
} {
  const engineFor = (harnessDir: string, hangarRoot?: string, homeUrl?: string) =>
    homeMergeEngine(harnessDir, {
      ...(hangarRoot !== undefined ? { hangarRoot } : {}),
      ...(homeUrl !== undefined ? { homeUrl } : {}),
      ...deps,
    });

  const verdict = (
    gate: GateId,
    ctx: GateContext,
    outcome: GateVerdict["outcome"],
    more: { readonly reason?: MergeGateReason; readonly evidence?: readonly string[] } = {},
  ): GateVerdict => ({
    gate,
    outcome,
    boundTo: ctx.bindTo,
    evidence: more.evidence ?? [],
    at: new Date(ctx.now).toISOString(),
    freshUntil: new Date(ctx.now + FRESH_MS).toISOString(),
    ...(more.reason !== undefined ? { reason: more.reason } : {}),
  });

  /** The item and the host's facts for one gate, bound to the revision it evaluates. */
  const factsFor = async (
    subject: DelegationSubject,
    ctx: GateContext,
  ): Promise<
    | {
        readonly item: MergeItem;
        readonly facts: HostFacts;
        readonly engine: WorkspaceEngine;
        /** The item, and the commit its pull request is at. */
        readonly evidence: readonly string[];
      }
    | { readonly fail: "no_evidence" | "stale" }
  > => {
    const item = mergeItemOf(ctx.harnessDir, subject.ref);
    if (item === undefined) return { fail: "no_evidence" };
    const engine = engineFor(ctx.harnessDir, ctx.hangarRoot);
    const facts = await hostFactsOf(engine, item);
    if (isRetargeted(facts)) return { fail: "stale" };
    if (isProblem(facts)) return { fail: "no_evidence" };
    // The base or the head moved since this decision: its verdicts are for another revision.
    if (facts.revision !== ctx.bindTo) return { fail: "stale" };
    const commit = commitRefOf(item.harnessId, facts.pull.headSha);
    return { item, facts, engine, evidence: [`${item.harnessId}/work/${item.wi}`, commit] };
  };

  /** Every file a merge would change: git's own reading, and the names the host lists. */
  const changeOf = async (
    engine: WorkspaceEngine,
    item: MergeItem,
    facts: HostFacts,
  ): Promise<
    | {
        readonly conflict: boolean;
        readonly files: readonly MergeFile[];
        readonly count: number;
        readonly lines: number;
      }
    | undefined
  > => {
    try {
      const host = await engine.withHost(item.wi, "read", (c, repo) => pullFiles(c, repo, item.pr));
      if (!host.ok || !("files" in host) || !host.complete) return undefined;
      const change = await engine.mergeChange(item.wi, {
        baseSha: facts.baseTip,
        headSha: facts.pull.headSha,
      });
      if (!change.ok) return undefined;
      const conflict = change.state === "conflict";
      const read = change.state === "read" ? change.files : [];
      const known = new Set(read.map((f) => f.path));
      const listed = new Set(host.files.map((f) => f.path));
      const files = [
        ...read,
        ...[...listed].filter((path) => !known.has(path)).map((path) => ({ path })),
      ];
      // Nothing to judge is never a change the list covers.
      if (files.length === 0 || (!conflict && read.length === 0)) return undefined;
      return {
        conflict,
        files,
        count: Math.max(read.length, listed.size),
        lines: Math.max(
          change.state === "read" ? change.lines : 0,
          host.files.reduce((n, f) => n + f.additions + f.deletions, 0),
        ),
      };
    } catch {
      return undefined;
    }
  };

  /** What the scope gate says of one change, and the files that keep it waiting. */
  const scopeOf = async (
    item: MergeItem,
    facts: HostFacts,
    engine: WorkspaceEngine,
    ctx: GateContext,
  ): Promise<{
    readonly outcome: GateVerdict["outcome"];
    readonly reason?: MergeGateReason;
    readonly waiting?: MergeFilesNote;
  }> => {
    const ceiling = activeMergeCeiling(ctx.harnessDir);
    if (ceiling === undefined) return { outcome: "fail", reason: "no_evidence" };
    // The rule the pass charges, when it names one; else any live rule that covers it.
    const covering = (
      ctx.terms !== undefined ? [ctx.terms] : liveMergeTerms(ctx.harnessDir)
    ).filter((terms) => ruleCovers(terms, item));
    if (!ceiling.repositories.includes(item.binding.name) || covering.length === 0) {
      return { outcome: "fail", reason: "over_limit" };
    }
    const { attempt } = item;
    const { checks } = item.binding;
    if (
      (attempt.files ?? Number.POSITIVE_INFINITY) > ceiling.maxFiles ||
      (attempt.lines ?? Number.POSITIVE_INFINITY) > ceiling.maxLines
    ) {
      return { outcome: "fail", reason: "over_limit" };
    }
    const change = await changeOf(engine, item, facts);
    if (change === undefined) return { outcome: "unknown", reason: "no_evidence" };
    let waits: { readonly reason: MergeGateReason; readonly waiting: MergeFilesNote } | undefined;
    for (const terms of covering) {
      const { max_files: files, max_lines: lines } = terms.scope ?? {};
      const maxFiles = isPositive(files) ? Math.min(ceiling.maxFiles, files) : ceiling.maxFiles;
      const maxLines = isPositive(lines) ? Math.min(ceiling.maxLines, lines) : ceiling.maxLines;
      if (change.count > maxFiles || change.lines > maxLines) continue;
      const said = mergeWaits(change.files, mergeListOf(ceiling, item, terms));
      if (said === undefined) {
        return change.conflict ? { outcome: "fail", reason: "stale" } : { outcome: "pass" };
      }
      const judgedBy = mergeJudgeDigest({ ceiling, checks, scope: terms.scope });
      waits = { reason: said.reason, waiting: { files: said.files, judgedBy } };
    }
    return { outcome: "fail", ...(waits ?? { reason: "over_limit" }) };
  };

  const scopeGate = {
    async evaluate(subject: DelegationSubject, ctx: GateContext): Promise<GateVerdict> {
      const got = await factsFor(subject, ctx);
      if ("fail" in got) return verdict("scope", ctx, "fail", { reason: got.fail });
      const { item, facts, engine, evidence } = got;
      const { outcome, reason, waiting } = await scopeOf(item, facts, engine, ctx);
      // The files that keep this change waiting now, for a person to read, and no part of the
      // verdict. A verdict that is about no file leaves no names behind.
      try {
        engine.noteMergeFiles(item.wi, facts.pull.headSha, waiting);
      } catch {}
      return verdict("scope", ctx, outcome, {
        ...(reason !== undefined ? { reason } : {}),
        evidence,
      });
    },
  };

  const hostGate = {
    async evaluate(subject: DelegationSubject, ctx: GateContext): Promise<GateVerdict> {
      const got = await factsFor(subject, ctx);
      if ("fail" in got) return verdict("host", ctx, "fail", { reason: got.fail });
      const { item, facts, engine, evidence } = got;
      const state = facts.pull.mergeableState;
      if (facts.pull.state !== "open" || facts.pull.merged || facts.pull.draft) {
        return verdict("host", ctx, "fail", { reason: "stale", evidence });
      }
      if (state === undefined || state === "unknown") {
        return verdict("host", ctx, "pending", { evidence });
      }
      if (state === "blocked" || state === "draft") {
        return verdict("host", ctx, "fail", { reason: "review_required", evidence });
      }
      if (state !== "clean") {
        return verdict("host", ctx, "fail", {
          reason: state === "unstable" ? "checks_failed" : "stale",
          evidence,
        });
      }
      const checks = await checksOf(engine, item.wi, facts.pull.headSha);
      if (checks === undefined) return verdict("host", ctx, "unknown", { reason: "no_evidence" });
      switch (rollupConclusion(checks)) {
        case "success": {
          const ceiling = activeMergeCeiling(ctx.harnessDir);
          if (ceiling === undefined) return verdict("host", ctx, "fail", { reason: "no_evidence" });
          const skips = await commitsSkip(engine, item, facts, ceiling.method);
          if (skips === undefined) {
            return verdict("host", ctx, "unknown", { reason: "no_evidence", evidence });
          }
          return skips
            ? verdict("host", ctx, "fail", { reason: "skips_checks", evidence })
            : verdict("host", ctx, "pass", { evidence });
        }
        case "pending":
          return verdict("host", ctx, "pending", { evidence });
        case "failure":
          return verdict("host", ctx, "fail", { reason: "checks_failed", evidence });
        default:
          return verdict("host", ctx, "fail", { reason: "checks_missing", evidence });
      }
    },
  };

  const acceptanceGate = {
    async evaluate(subject: DelegationSubject, ctx: GateContext): Promise<GateVerdict> {
      const got = await factsFor(subject, ctx);
      if ("fail" in got) return verdict("acceptance", ctx, "fail", { reason: got.fail });
      const { item, facts, evidence } = got;
      const { attempt } = item;
      // The verdict is for the change this harness judged, published as exactly this head.
      const judged =
        attempt.verdict !== undefined &&
        attempt.verdict.acceptance === "pass" &&
        attempt.lineage === "pass" &&
        attempt.verdict.sha === attempt.headSha &&
        facts.pull.headSha === item.published;
      return judged
        ? verdict("acceptance", ctx, "pass", { evidence })
        : verdict("acceptance", ctx, "fail", { reason: "no_evidence", evidence });
    },
  };

  /** Whether the record says that one of Home's checks failed on the revision a gate is bound to. */
  const failedBefore = (subject: DelegationSubject, ctx: GateContext): boolean => {
    const item = mergeItemOf(ctx.harnessDir, subject.ref);
    const ceiling = activeMergeCeiling(ctx.harnessDir);
    if (item === undefined || ceiling === undefined) return false;
    return recordedPass(ctx.harnessDir, item, ceiling, ctx.bindTo) === false;
  };

  const heldOutGate = {
    async evaluate(subject: DelegationSubject, ctx: GateContext): Promise<GateVerdict> {
      const got = await factsFor(subject, ctx);
      if ("fail" in got) {
        // A check that failed on this revision stays failed while the host gives no answer.
        const isFailed = got.fail === "no_evidence" && failedBefore(subject, ctx);
        return verdict("held_out", ctx, "fail", { reason: isFailed ? "checks_failed" : got.fail });
      }
      const { item, facts, engine, evidence } = got;
      const ceiling = activeMergeCeiling(ctx.harnessDir);
      if (ceiling === undefined) return verdict("held_out", ctx, "fail", { reason: "no_evidence" });
      const checks = checksNow(item, ceiling);
      if (checks.length === 0) {
        return verdict("held_out", ctx, "not-run", { reason: "checks_missing", evidence });
      }
      const recorded = recordedPass(ctx.harnessDir, item, ceiling, ctx.bindTo);
      if (recorded !== undefined) {
        return recorded
          ? verdict("held_out", ctx, "pass", { evidence })
          : verdict("held_out", ctx, "fail", { reason: "checks_failed", evidence });
      }
      // Run once for this revision: its line is what the next pass reads. The change is put to
      // the same list first, so nothing runs on one that waits for a person.
      const { mayChange, protectedPaths } = mergeListOf(ceiling, item, ctx.terms);
      const ran = await engine.runHeldOutChecks(item.wi, {
        baseSha: facts.baseTip,
        headSha: facts.pull.headSha,
        extra: ceiling.heldOutChecks,
        mayChange,
        protectedPaths,
        actor: MERGE_ACTOR,
      });
      if (!ran.ok) return verdict("held_out", ctx, "unknown", { reason: "no_evidence", evidence });
      if (ran.outcome === "pass") return verdict("held_out", ctx, "pass", { evidence });
      if (ran.outcome === "not-run") {
        const reason: MergeGateReason =
          ran.why === "conflict"
            ? "stale"
            : ran.why === "no-checks"
              ? "checks_missing"
              : (ran.reason ?? "no_evidence");
        return verdict("held_out", ctx, "not-run", { reason, evidence });
      }
      return verdict("held_out", ctx, "fail", { reason: "checks_failed", evidence });
    },
  };

  /** The plans of merges the log holds, by decision, with the subject each is about. */
  const plansOf = (lines: readonly DelegationLogLine[]) => {
    const plans = new Map<
      string,
      {
        readonly binding: unknown;
        readonly base: unknown;
        /** The pull request the merge was planned for. */
        readonly pr: unknown;
        readonly ref?: string;
      }
    >();
    for (const line of lines) {
      if (line.event !== "planned" || line.decision === undefined || line.plan === undefined) {
        continue;
      }
      if (line.plan["kind"] !== "revert") continue;
      plans.set(line.decision, {
        binding: line.plan["binding"],
        base: line.plan["base"],
        pr: line.plan["pr"],
        ...(line.subject !== undefined ? { ref: line.subject.ref } : {}),
      });
    }
    return plans;
  };

  const oneAtATimeGate = {
    async evaluate(subject: DelegationSubject, ctx: GateContext): Promise<GateVerdict> {
      const got = await factsFor(subject, ctx);
      if ("fail" in got) return verdict("one_at_a_time", ctx, "fail", { reason: got.fail });
      const { item, engine } = got;
      const read = readDelegationLog(ctx.harnessDir);
      const lines = read.state === "present" ? read.lines : [];
      const closed = endedWatches(lines);
      const settled = new Set(
        lines
          .filter((l) => l.event === "refused" && l.cmd !== undefined)
          .map((l) => `${l.decision}:${l.cmd}`),
      );
      for (const [decision, plan] of plansOf(lines)) {
        if (plan.ref === subject.ref) continue;
        if (plan.binding !== item.binding.name || plan.base !== item.binding.base) continue;
        const decided = lines.filter((l) => l.decision === decision && l.event === "decided");
        const acted = lines.filter((l) => l.decision === decision && l.event === "acted").at(-1);
        // A claim still in flight: nothing else merges into that base until it ends.
        if (acted === undefined) {
          if (decided.some((l) => !settled.has(`${decision}:${l.cmd}`))) {
            return verdict("one_at_a_time", ctx, "pending");
          }
          continue;
        }
        if (acted.cmd === undefined || closed.has(acted.cmd)) continue;
        // Being rolled back: no rule merges anything else into that base until the rollback ends.
        if (pendingRollbackOf(lines, acted.cmd) !== undefined) {
          return verdict("one_at_a_time", ctx, "pending");
        }
        const earlier =
          acted.subject !== undefined
            ? ruleMergedItemOf(ctx.harnessDir, acted.subject.ref, plan.pr)
            : undefined;
        if (earlier === undefined) return verdict("one_at_a_time", ctx, "pending");
        const merge = await hostMergeOf(engine, earlier);
        if (merge.state !== "merged") return verdict("one_at_a_time", ctx, "pending");
        const checks = await checksOf(engine, item.wi, merge.mergeSha);
        const rollup = checks === undefined ? "pending" : rollupConclusion(checks);
        // Only a base whose checks passed on the earlier merge takes the next one.
        if (rollup !== "success") return verdict("one_at_a_time", ctx, "pending");
      }
      return verdict("one_at_a_time", ctx, "pass");
    },
  };

  const scopeFields = (ceiling: MergeCeiling): Record<string, ScopeFieldCheck> => ({
    repositories: (value) => {
      const list = typeof value === "string" ? [value] : strings(value);
      if (list === undefined || list.length === 0) return "Name one or more repositories.";
      const outside = list.filter((r) => !ceiling.repositories.includes(r));
      return outside.length === 0
        ? undefined
        : `The ceiling allows merging into ${ceiling.repositories.join(", ")} only.`;
    },
    max_files: (value) =>
      isPositive(value) && value <= ceiling.maxFiles
        ? undefined
        : `A rule allows at most ${ceiling.maxFiles} files here.`,
    max_lines: (value) =>
      isPositive(value) && value <= ceiling.maxLines
        ? undefined
        : `A rule allows at most ${ceiling.maxLines} changed lines here.`,
    protected_paths: (value) => {
      const list = typeof value === "string" ? [value] : strings(value);
      return list !== undefined &&
        list.length <= RULE_PROTECTED_MAX &&
        list.every((entry) => protectedPathProblem(entry) === undefined)
        ? undefined
        : `Protected paths are up to ${RULE_PROTECTED_MAX} files or folders, such as src/billing, added to the ones that always wait.`;
    },
    watch: (value) => {
      const ms = durationMs(value);
      return ms !== undefined && ms >= 3_600_000 && ms <= ceiling.watchMs
        ? undefined
        : "A rule watches from 1h to the ceiling's watch.";
    },
  });

  const action: DelegatedAction = {
    action: "merge",
    decisionKind: "merge",
    gates: {
      scope: scopeGate,
      host: hostGate,
      acceptance: acceptanceGate,
      held_out: heldOutGate,
      one_at_a_time: oneAtATimeGate,
    },
    requiredGates: ["scope", "host", "acceptance", "held_out", "one_at_a_time"],
    scopeOf(ceiling) {
      const merge = mergeCeilingOf(ceiling["merge"]);
      if (merge === undefined) return undefined;
      return {
        fields: scopeFields(merge),
        ceiling: ceiling["merge"] as Readonly<Record<string, unknown>>,
      };
    },
    // A rule holds a subject when its own repositories and size limits cover it: the pass
    // charges the rule that covers the pull request, and the scope gate checks that rule.
    inScope: (terms: DelegationTerms, _scope: DelegatedActionScope, subject, ctx) => {
      if (workRefParts(subject.ref) === undefined || ctx === undefined) return false;
      const item = mergeItemOf(ctx.harnessDir, subject.ref);
      return item !== undefined && ruleCovers(terms, item);
    },
    oneAtATime(log, subject) {
      const plans = plansOf(log);
      const mine = [...plans.entries()].reverse().find(([, p]) => p.ref === subject.ref)?.[1];
      const watched = new Set(log.filter((l) => l.event === "watch-started").map((l) => l.cmd));
      const ended = endedWatches(log);
      for (const line of log) {
        if (line.event !== "acted" || line.decision === undefined || line.cmd === undefined) {
          continue;
        }
        const plan = plans.get(line.decision);
        if (plan === undefined || plan.ref === subject.ref) continue;
        // Another merge claimed and not yet watched: in flight. Before this decision's own
        // plan exists, any other merge in flight counts.
        if (watched.has(line.cmd) || ended.has(line.cmd)) continue;
        if (mine === undefined) return false;
        if (plan.binding === mine.binding && plan.base === mine.base) return false;
      }
      return true;
    },
    async planRollback(subject, ctx): Promise<RollbackPlan | undefined> {
      const item = mergeItemOf(ctx.harnessDir, subject.ref);
      const ceiling = activeMergeCeiling(ctx.harnessDir);
      if (item === undefined || ceiling === undefined) return undefined;
      return {
        kind: "revert",
        binding: item.binding.name,
        pr: item.pr,
        base: item.binding.base,
        method: ceiling.method,
      };
    },
    async currentRevision(subject, ctx) {
      const item = mergeItemOf(ctx.harnessDir, subject.ref);
      if (item === undefined) return undefined;
      const facts = await hostFactsOf(engineFor(ctx.harnessDir, ctx.hangarRoot), item);
      return isProblem(facts) ? undefined : facts.revision;
    },
    async signals(watch: Watch, ctx): Promise<SignalReading> {
      const planned = watch.plan.kind === "revert" ? watch.plan.pr : undefined;
      const item = ruleMergedItemOf(ctx.harnessDir, watch.subject.ref, planned);
      if (item === undefined) return "unknown";
      const engine = engineFor(ctx.harnessDir, ctx.hangarRoot);
      const merge = await hostMergeOf(engine, item);
      if (merge.state !== "merged") return "unknown";
      const checks = await checksOf(engine, item.wi, merge.mergeSha);
      if (checks === undefined) return "unknown";
      const rollup = rollupConclusion(checks);
      // A success keeps watching for a later failure; no checks at all is never healthy.
      return rollup === "failure" ? "regression" : rollup === "success" ? "healthy" : "unknown";
    },
    async rollbackState(watch: Watch, pending: PendingRollback, ctx): Promise<RollbackState> {
      const planned = watch.plan.kind === "revert" ? watch.plan.pr : undefined;
      const item = ruleMergedItemOf(ctx.harnessDir, watch.subject.ref, planned);
      if (item === undefined) return "wait";
      return ruleRevertState(engineFor(ctx.harnessDir, ctx.hangarRoot), item, pending);
    },
    signalIds: ["base-checks"],
    watchMs(terms, _scope, ctx: DelegatedActionContext) {
      const ceiling = activeMergeCeiling(ctx.harnessDir);
      const most = ceiling?.watchMs ?? DEFAULT_WATCH_MS;
      const own = durationMs(terms.scope?.["watch"]) ?? DEFAULT_WATCH_MS;
      return Math.min(own, most);
    },
    async previewTerms(scope, ctx): Promise<readonly ConsequenceLine[]> {
      const ceiling = mergeCeilingOf(scope.ceiling);
      if (ceiling === undefined) return [];
      const lines = ceilingLines(ceiling);
      const bindings = bindingsOf(ctx.harnessDir);
      if (bindings === undefined) return lines;
      const engine = engineFor(ctx.harnessDir, ctx.hangarRoot);
      for (const name of ceiling.repositories) {
        const binding = bindings.repositories.find((r) => r.name === name);
        if (binding === undefined) continue;
        let said: ConsequenceLine[] | undefined;
        try {
          const read = await engine.withBinding(name, "read", async (c, repo) => {
            const out: ConsequenceLine[] = [];
            const rules = await branchRules(c, repo, binding.base);
            if (!rules.ok) return undefined;
            if (
              rules.rules.some((r) => r.type === "pull_request" && (r.requiredReviews ?? 0) > 0)
            ) {
              out.push({ template: "good.review-required", params: { binding: name } });
            }
            const tip = await branchTip(c, repo, binding.base);
            if (tip.ok) {
              const checks = await commitChecks(c, repo, tip.sha);
              if (checks.ok && checks.checks.length === 0) {
                out.push({ template: "good.no-base-checks", params: { binding: name } });
              }
            }
            return out;
          });
          said = isProblem(read) ? undefined : read;
        } catch {
          said = undefined;
        }
        lines.push(...(said ?? [{ template: "good.host-unreadable", params: { binding: name } }]));
      }
      return lines;
    },
    executeKind: "work.merge",
    rollbackKind: "work.revert",
  };

  // -------------------------------------------------------------------------
  // The effects
  // -------------------------------------------------------------------------

  /** Merge the pull request a decision is about, at exactly its head, after a re-read. */
  const runMerge = async (
    ctx: ExecutorContext,
    row: ActionDecisionRow,
    by: "rule" | "person",
  ): Promise<Settlement> => {
    const item = mergeItemOf(ctx.harnessDir, row.subject.ref);
    if (item === undefined) {
      const outcome = noItem(ctx.harnessDir);
      if (outcome.code === "not_found") return { state: "rejected", outcome };
      // The bindings went after the grant was spent: nothing merged, so it is asked again.
      await reaskSpent(ctx.harnessDir, row.id, ctx.now());
      return { state: "failed", outcome };
    }
    const engine = engineFor(ctx.harnessDir, ctx.hangarRoot, ctx.homeUrl);
    const facts = await hostFactsOf(engine, item);
    // On another branch, or the base or the head moved since the decision: nothing merges.
    if (isRetargeted(facts)) return { state: "rejected", outcome: outcomeOf("conflict") };
    if (isProblem(facts)) return { state: "rejected", outcome: outcomeOf("unavailable") };
    if (facts.revision !== row.subject.revision) {
      return { state: "rejected", outcome: outcomeOf("conflict") };
    }
    const method = activeMergeCeiling(ctx.harnessDir)?.method ?? "squash";
    // Asked again with the method this merge uses; a person may merge it all the same.
    if (by === "rule" && (await commitsSkip(engine, item, facts, method)) !== false) {
      await reaskSpent(ctx.harnessDir, row.id, ctx.now());
      return { state: "rejected", outcome: outcomeOf("precondition_failed") };
    }
    const answer = await engine.mergePullRequest(item.wi, {
      pr: item.pr,
      headSha: facts.pull.headSha,
      method,
      by,
      ...(facts.pull.title !== undefined ? { title: facts.pull.title } : {}),
    });
    const ref = `${item.harnessId}/work/${item.wi}`;
    switch (answer.state) {
      case "merged":
        return {
          state: "succeeded",
          effects: [
            { kind: "work.merge", ref, status: "done", observed: answer.mergeSha },
            ...(answer.commented
              ? []
              : [{ kind: "work.merge.comment", ref, status: "failed" as const }]),
          ],
        };
      case "head-moved":
        // The host refused the merge at this head: the grant is spent and nothing is tried
        // at another SHA. A new head gets a decision of its own.
        return { state: "rejected", outcome: outcomeOf("conflict") };
      case "not-mergeable":
        // The host would not merge it (a required review, a branch rule): nothing merged,
        // so the same revision is asked again, and a person or the rule can try once the
        // host allows it.
        await reaskSpent(ctx.harnessDir, row.id, ctx.now());
        return { state: "rejected", outcome: outcomeOf("precondition_failed") };
      case "unknown":
        return { state: "unknown", outcome: outcomeOf("unavailable") };
      default:
        await reaskSpent(ctx.harnessDir, row.id, ctx.now());
        return { state: "failed", outcome: outcomeOf("unavailable") };
    }
  };

  const delegatedMerge = delegatedExecutor(action, (ctx, row) => runMerge(ctx, row, "rule"));

  /**
   * Whether a merge may go on a person's grant, by the approver list as it is now: whoever
   * granted it may still decide it (else `revoked`), and so may whoever asks for the merge, unless
   * Home hands the grant over itself (else `not-theirs`). `unknown` while the list can't be read.
   */
  const standingOf = (ctx: ExecutorContext, row: ActionDecisionRow): "holds" | Standing => {
    const approvers: ApproverRead = (ctx.approvers ?? createApproverReader())(ctx.harnessDir);
    if (approvers.state === "unreadable") return "unknown";
    if (approvers.state !== "present") return "holds";
    const { projection } = approvers;
    const [needed, now] = [decisionClassOf(ctx.harnessDir, row), ctx.now()];
    const may = (who: string): boolean => memberMayDecide(projection, who, needed, now);
    if (!may(row.decidedByPrincipal as string)) return "revoked";
    return isHandOver(ctx.receipt) || may(ctx.receipt.actor) ? "holds" : "not-theirs";
  };

  /**
   * A person's merge: the decision the receipt names (or the item's newest one) is granted
   * by a person, unspent and still within its time; it is consumed once (the first consume
   * wins), then the merge runs. Whether that person may still decide it, and whoever asks for the
   * merge may too, is asked first, and again in one step with the spend, after the host has
   * answered. Home's own hand-over spends
   * nothing that may not go by itself then ({@link mayGoByItself}).
   */
  const personMerge: Executor = async (ctx) => {
    const { receipt, harnessDir } = ctx;
    const row = personGrantOf(harnessDir, receipt.target, ctx.now());
    if (row === undefined) return { state: "rejected", outcome: outcomeOf("not_found") };
    /**
     * Refused, with why on its effect. A grant that is known not to be its maker's any more goes to
     * somebody who may decide it.
     */
    const forbidden = async (standing: Standing): Promise<Settlement> => {
      if (standing === "revoked") {
        await reask(harnessDir, row, "decider-revoked", row.subject.revision, ctx.now());
      }
      const note = forbiddenWords(standing, decisionClassOf(harnessDir, row));
      const effect = { kind: "work.merge", ref: row.subject.ref, status: "failed", note } as const;
      return { state: "rejected", outcome: outcomeOf("forbidden"), effects: [effect] };
    };
    const standing = standingOf(ctx, row);
    if (standing !== "holds") return forbidden(standing);
    // The grant is spent only on a merge the host says it can make now: one it would refuse
    // (a review required, checks not done) leaves the grant for when it can.
    const item = mergeItemOf(harnessDir, row.subject.ref);
    if (item === undefined) {
      const outcome = noItem(harnessDir);
      if (outcome.code === "not_found") return { state: "rejected", outcome };
      // The effect says it was not carried out, so the unspent grant is handed on again.
      const { ref } = row.subject;
      const effect = { kind: "work.merge", ref, status: "failed", note: outcome.message } as const;
      return { state: "rejected", outcome, effects: [effect] };
    }
    const facts = await hostFactsOf(engineFor(harnessDir, ctx.hangarRoot), item);
    if (isRetargeted(facts)) return { state: "rejected", outcome: outcomeOf("conflict") };
    if (isProblem(facts)) return { state: "rejected", outcome: outcomeOf("unavailable") };
    if (facts.revision !== row.subject.revision) {
      return { state: "rejected", outcome: outcomeOf("conflict") };
    }
    if (facts.pull.mergeableState !== "clean") {
      return { state: "rejected", outcome: outcomeOf("precondition_failed") };
    }
    // The host took its time: what holds now is read again, under the lock the spend takes.
    const ledger = decisionsLedger(harnessDir);
    const spend = await withLedgerLockOrRefusal(ledger, async () => {
      const now = ctx.now();
      const still = standingOf(ctx, row);
      if (still !== "holds") return { stop: "forbidden", still } as const;
      if (!isPersonGrant(row, now)) return { stop: "over" } as const;
      if (isHandOver(receipt) && !mayGoByItself(harnessDir, row, now)) {
        return { stop: "held" } as const;
      }
      return casAppendForLineLocked(ledger, row.id, "granted", {
        ...row,
        state: "consumed",
        consumedAt: new Date(now).toISOString(),
      } as unknown as LedgerRecord);
    });
    if ("stop" in spend) {
      if (spend.stop === "forbidden") return forbidden(spend.still);
      const code = spend.stop === "over" ? "not_found" : "precondition_failed";
      return { state: "rejected", outcome: outcomeOf(code) };
    }
    if (!isSpent(spend)) return notSpent(spend, "work.merge", row.subject.ref);
    return runMerge(ctx, row, "person");
  };

  /**
   * Open the revert of a merge. What the host is told says whose revert it is: only a rule's
   * rollback names failing checks.
   */
  const openRevertOf = async (
    engine: WorkspaceEngine,
    item: HostItem,
    mergeSha: string,
    by: "rule" | "person",
  ): Promise<
    | { readonly opened: OpenedRevert; readonly settle?: undefined }
    | { readonly opened?: undefined; readonly settle: Settlement }
  > => {
    const failing =
      by === "rule" ? failingNames((await checksOf(engine, item.wi, mergeSha)) ?? []) : [];
    const opened = await engine.openRevert(item.wi, {
      pr: item.pr,
      mergeSha,
      by,
      failing,
      actor: MERGE_ACTOR,
    });
    if (opened.state === "opened") return { opened };
    if (opened.state === "unknown") {
      return { settle: { state: "unknown", outcome: outcomeOf("unavailable") } };
    }
    const ref = `${item.harnessId}/work/${item.wi}`;
    return {
      settle: {
        state: "failed",
        outcome: outcomeOf(opened.state === "conflict" ? "conflict" : "unavailable"),
        effects: [{ kind: "work.revert", ref, status: "failed" }],
      },
    };
  };

  /** The effect that names a revert's pull request, in one state. */
  const revertEffect = (
    item: HostItem,
    opened: OpenedRevert,
    status: "done" | "failed" | "unknown",
  ) =>
    ({
      kind: "work.revert",
      ref: `${item.harnessId}/work/${item.wi}`,
      observed: String(opened.pr),
      status,
    }) as const;

  /**
   * Merge a revert the host says is ready, at exactly the head it was opened at. A revert
   * restores a state that was accepted before, so it runs no held-out checks. When the host
   * does not make the merge, `look` reads the revert once more: somebody may have merged it
   * meanwhile, and a rule's that can't be read then waits for the next pass.
   */
  const mergeRevert = async (
    engine: WorkspaceEngine,
    item: HostItem,
    opened: OpenedRevert,
    by: "rule" | "person",
    look: () => Promise<RollbackState>,
  ): Promise<Settlement> => {
    const merged = await engine.mergePullRequest(item.wi, {
      pr: opened.pr,
      headSha: opened.headSha,
      method: "merge",
      by,
      title: revertTitle(item.pr),
    });
    if (merged.state === "merged") {
      return { state: "succeeded", effects: [revertEffect(item, opened, "done")] };
    }
    if (merged.state === "unknown") return { state: "unknown", outcome: outcomeOf("unavailable") };
    const now = await look();
    if (now === "done") {
      return { state: "succeeded", effects: [revertEffect(item, opened, "done")] };
    }
    if (now === "wait" && by === "rule") {
      return { state: "unknown", outcome: outcomeOf("unavailable") };
    }
    return {
      state: "failed",
      outcome: outcomeOf("precondition_failed"),
      effects: [revertEffect(item, opened, "failed")],
    };
  };

  const delegatedRevert = delegatedRollbackExecutor(async (ctx, acted, pending, claim) => {
    const log = readDelegationLog(ctx.harnessDir);
    const plan =
      acted.decision !== undefined && log.state === "present"
        ? plansOf(log.lines).get(acted.decision)
        : undefined;
    // The plan names the pull request: while it may be in a part of the log that can't be read,
    // no other one is taken for it.
    if (plan === undefined && !(log.state === "present" && logComplete(log.anomalies))) {
      return { state: "unknown", outcome: outcomeOf("unavailable") };
    }
    const item =
      acted.subject !== undefined
        ? ruleMergedItemOf(ctx.harnessDir, acted.subject.ref, plan?.pr)
        : undefined;
    if (item === undefined) {
      return {
        state: pending === undefined ? "failed" : "unknown",
        outcome: noItem(ctx.harnessDir),
      };
    }
    const engine = engineFor(ctx.harnessDir, ctx.hangarRoot, ctx.homeUrl);
    if (pending !== undefined) {
      // Under way: this one is merged once it is ready, and no other is opened.
      const look = () => ruleRevertState(engine, item, pending);
      if ((await look()) !== "ready") {
        return { state: "unknown", outcome: outcomeOf("unavailable") };
      }
      switch (await claim()) {
        case "over":
          // A member kept the merge while the host was asked: nothing is reverted.
          return { state: "rejected", outcome: outcomeOf("conflict") };
        case "unwritten":
          return { state: "unknown", outcome: outcomeOf("unavailable") };
        default:
          return mergeRevert(engine, item, pending, "rule", look);
      }
    }
    const merge = await hostMergeOf(engine, item);
    if (merge.state === "unsaid") return { state: "unknown", outcome: outcomeOf("unavailable") };
    if (merge.state === "not-merged") return { state: "failed", outcome: outcomeOf("conflict") };
    const { opened, settle } = await openRevertOf(engine, item, merge.mergeSha, "rule");
    if (opened === undefined) return settle;
    return {
      state: "unknown",
      outcome: outcomeOf("unavailable"),
      effects: [revertEffect(item, opened, "unknown")],
      started: {
        pr: opened.pr,
        headSha: opened.headSha,
        until: ctx.now() + CHECKS_SETTLE_MS,
      },
    };
  });

  /**
   * A person's revert of a merged pull request this harness opened: the target is its item.
   * A revert writes to the base as a merge does, so its actor holds the higher of the
   * agreement's ship class and maintainer, checked before anything is written, and again after
   * the host was asked, before each step that writes there.
   */
  const personRevert: Executor = async (ctx) => {
    const mayRevert = (): boolean => {
      const approvers: ApproverRead = (ctx.approvers ?? createApproverReader())(ctx.harnessDir);
      if (approvers.state !== "present") return approvers.state === "absent";
      const needed = higherClass(shipDecisionClass(ctx.harnessDir), "maintainer");
      return memberMayDecide(approvers.projection, ctx.receipt.actor, needed, ctx.now());
    };
    const forbidden = { state: "rejected", outcome: outcomeOf("forbidden") } as const;
    if (!mayRevert()) return forbidden;
    const item = mergeItemOf(ctx.harnessDir, ctx.receipt.target);
    if (item === undefined) return { state: "rejected", outcome: noItem(ctx.harnessDir) };
    // The commit reverted is the one the host says the pull request merged at.
    const engine = engineFor(ctx.harnessDir, ctx.hangarRoot, ctx.homeUrl);
    const merge = await hostMergeOf(engine, item);
    if (merge.state === "unsaid") return { state: "rejected", outcome: outcomeOf("unavailable") };
    if (merge.state === "not-merged") return { state: "rejected", outcome: outcomeOf("conflict") };
    if (!mayRevert()) return forbidden;
    const { opened, settle } = await openRevertOf(engine, item, merge.mergeSha, "person");
    if (opened === undefined) return settle;
    const look = () => revertStateOf(engine, item, opened, merge.mergeSha);
    // Merged now when its checks have passed; else it stays open, and asked again it is the
    // same pull request that merges.
    switch (await look()) {
      case "done":
        return { state: "succeeded", effects: [revertEffect(item, opened, "done")] };
      case "ready":
        if (!mayRevert()) return { ...forbidden, effects: [revertEffect(item, opened, "failed")] };
        return mergeRevert(engine, item, opened, "person", look);
      default:
        return {
          state: "failed",
          outcome: outcomeOf("precondition_failed"),
          effects: [revertEffect(item, opened, "failed")],
        };
    }
  };

  const executors: Record<string, Executor> = {
    "work.merge": (ctx) =>
      ctx.receipt.authority?.kind === "delegation" ? delegatedMerge(ctx) : personMerge(ctx),
    "work.revert": (ctx) =>
      ctx.receipt.authority?.kind === "delegation" ? delegatedRevert(ctx) : personRevert(ctx),
  };

  /**
   * After a crash: the pull request merged at the head this harness published is done; one
   * still open is not done; anything the host does not say is unknown. Nothing is merged.
   */
  const reconcileMerge: Reconciler = async (receipt, { harnessDir, hangarRoot }) => {
    if (harnessDir === undefined) return "unknown";
    const row = decisionOfTarget(harnessDir, receipt.target);
    const ref = row?.subject.ref ?? receipt.target;
    const item = mergeItemOf(harnessDir, ref);
    if (item === undefined) return "unknown";
    const facts = await hostFactsOf(engineFor(harnessDir, hangarRoot), item);
    if (isProblem(facts)) return "unknown";
    if (facts.pull.merged && facts.pull.mergeSha !== undefined) {
      return facts.pull.headSha === item.published ? "done" : "unknown";
    }
    return facts.pull.state === "open" ? "not-done" : "unknown";
  };

  /**
   * A rule's rollback is what the log says became of the watch it is for. A person's revert is
   * done when its pull request merged; anything else is not known.
   */
  const reconcileRevert: Reconciler = async (receipt, { harnessDir }) => {
    if (harnessDir === undefined) return "unknown";
    const [, kind, cmd] = receipt.target.split("/");
    if (kind === "cmd" && cmd !== undefined) {
      const log = readDelegationLog(harnessDir);
      const lines = log.state === "present" ? log.lines : [];
      if (!endedWatches(lines).has(cmd)) return "unknown";
      return lines.some((l) => l.cmd === cmd && l.event === "rolled-back") ? "done" : "not-done";
    }
    const done = receipt.effects?.find((e) => e.kind === "work.revert" && e.status === "done");
    return done !== undefined ? "done" : "unknown";
  };

  return {
    action,
    executors,
    reconcilers: { "work.merge": reconcileMerge, "work.revert": reconcileRevert },
  };
}

/**
 * Ask again, at the same revision, for a merge decision whose grant was spent on a merge the
 * code host did not make: the producer then finds a pending decision for that revision.
 */
async function reaskSpent(harnessDir: string, id: string, now: number): Promise<void> {
  try {
    const read = readActionDecisions(harnessDir);
    const row = read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
    if (row === undefined || row.state !== "consumed") return;
    await reask(harnessDir, row, "re-asked", row.subject.revision, now);
  } catch {
    // The decision stays spent; the next base or head asks again.
  }
}

/** Why a person's grant carries no merge now: see `standingOf`. */
type Standing = "revoked" | "not-theirs" | "unknown";

/** Why a merge on a person's grant is refused, in words for whoever asked for it. */
function forbiddenWords(standing: Standing, needed: DecisionClass): string {
  const isOwners = needed === "owner";
  switch (standing) {
    case "revoked":
      return `whoever approved this may not decide it any more. It needs a new decision: ${isOwners ? "the owner" : "a maintainer or the owner"} of this harness can merge it again`;
    case "not-theirs":
      return `${isOwners ? "only the owner" : "a maintainer or the owner"} of this harness may merge this`;
    default:
      return "who may decide this can't be read now. Try again in a moment";
  }
}

/** The decision a receipt's target names, `<h>/decision/<dec>`. */
function decisionOfTarget(harnessDir: string, target: string): ActionDecisionRow | undefined {
  const parts = target.split("/");
  if (parts.length !== 3 || parts[1] !== "decision" || !isId("dec", parts[2])) return undefined;
  const read = readActionDecisions(harnessDir);
  return read.state === "present" ? read.rows.find((r) => r.id === parts[2]) : undefined;
}

/**
 * The person's grant a merge receipt acts on: the decision its target names, or, for a
 * target that names the work item, that item's newest merge decision. It is a `merge`, a
 * person granted it (no rule did), and it is unspent and within its time.
 */
function personGrantOf(
  harnessDir: string,
  target: string,
  now: number,
): ActionDecisionRow | undefined {
  let row = decisionOfTarget(harnessDir, target);
  if (row === undefined && workRefParts(target) !== undefined) {
    const read = readActionDecisions(harnessDir);
    row =
      read.state === "present"
        ? read.rows.filter((r) => r.kind === "merge" && r.subject.ref === target).at(-1)
        : undefined;
  }
  return row !== undefined && isPersonGrant(row, now) ? row : undefined;
}

/** Whether a decision is a merge a person granted, unspent and within its time. */
function isPersonGrant(row: ActionDecisionRow, now: number): boolean {
  if (row.kind !== "merge") return false;
  if (row.decision !== "grant" || row.decidedByPrincipal === undefined) return false;
  if (row.resolvedBy !== undefined || row.delegation !== undefined) return false;
  if (row.consumedAt !== undefined || row.supersededBy !== undefined) return false;
  return actionDecisionState(row, now) === "granted";
}

/** Until when Home carries out a person's grant by itself, once the host allows it (epoch ms). */
const goesUntil = (row: ActionDecisionRow): number =>
  Date.parse(row.decidedAt ?? "") + CHECKS_SETTLE_MS;

/**
 * Whether Home may carry out a person's grant by itself now: soon after it was given, and while
 * the operator does not hold the harness back. What a person starts by hand asks neither.
 */
const mayGoByItself = (harnessDir: string, row: ActionDecisionRow, now: number): boolean =>
  now < goesUntil(row) && !operatorHolds(harnessDir);

/**
 * Until when Home merges by itself what a person approved with this decision, while the approval
 * is unspent and within its time; a time that is past says that only a person merges it now.
 * `undefined` for any other decision.
 *
 * First consumers: `crewhaus work merge`, and Home's answer to a merge.
 */
export function mergesUntilOf(harnessDir: string, id: string, now: number): string | undefined {
  const read = readActionDecisions(harnessDir);
  const row = read.state === "present" ? read.rows.find((r) => r.id === id) : undefined;
  return row === undefined ? undefined : untilOf(row, now);
}

function untilOf(row: ActionDecisionRow, now: number): string | undefined {
  const until = goesUntil(row);
  return isPersonGrant(row, now) && Number.isFinite(until)
    ? new Date(until).toISOString()
    : undefined;
}

// ---------------------------------------------------------------------------
// The producer
// ---------------------------------------------------------------------------

export type RaiseAnswer = {
  readonly raised: number;
  readonly superseded: number;
  /** Merges a person granted that were handed to the executor. */
  readonly submitted: number;
};

/** The class a merge decision opens at: the agreement's ship class, maintainer by default. */
function mergeRequiredClass(harnessDir: string): DecisionClass {
  return shipDecisionClass(harnessDir);
}

/**
 * Supersede a merge decision the code host already settled: one that waits, or that a person
 * granted and nothing carried out. A grant that is spent meanwhile stays spent.
 */
async function settleOnHost(
  harnessDir: string,
  row: ActionDecisionRow,
  reason: "merged-elsewhere" | "closed",
  now: number,
): Promise<boolean> {
  const cas = await casAppend(decisionsLedger(harnessDir), row.id, row.state, {
    ...row,
    state: "superseded",
    supersededAt: new Date(now).toISOString(),
    supersededReason: reason,
  } as unknown as LedgerRecord);
  return isSpent(cas);
}

/**
 * The receipts of the commands that merged, or tried to, on one decision's grant, each as its newest
 * move leaves it.
 */
function mergeReceiptsOf(harnessDir: string): (target: string) => readonly CommandReceipt[] {
  let byTarget: Map<string, CommandReceipt[]> | undefined;
  return (target) => {
    if (byTarget === undefined) {
      byTarget = new Map();
      const fold = foldStanding(commandsLedgerOf(harnessDir));
      for (const { record } of fold.ok ? fold.objects.values() : []) {
        if (record["kind"] !== "work.merge") continue;
        const receipt = receiptOf(record);
        if (receipt === undefined) continue;
        const same = byTarget.get(receipt.target);
        if (same === undefined) byTarget.set(receipt.target, [receipt]);
        else same.push(receipt);
      }
    }
    return byTarget.get(target) ?? [];
  };
}

/** Whether a merge ended without spending its grant, since that could not be written down. */
const keptGrant = (receipt: CommandReceipt): boolean =>
  receipt.outcome?.code === "unavailable" &&
  receipt.effects?.some((e) => e.kind === "work.merge" && e.status === "failed") === true;

/** Whether a command did not say in time how it ended: it may have ended without a record of that. */
const saidNothing = (receipt: CommandReceipt, now: number): boolean =>
  (receipt.state === "accepted" || receipt.state === "running") &&
  now - Date.parse(receipt.startedAt ?? receipt.acceptedAt) >= UNANSWERED_MS;

/** Whether recovery ended a command that was stopped, after it looked: no merge was made. */
const foundUndone = (receipt: CommandReceipt): boolean =>
  receipt.state === "failed" &&
  (receipt.outcome === undefined || receipt.outcome.code === "interrupted");

/** Whether a command is Home's own hand-over of a person's grant, under no rule. */
const isHandOver = (receipt: CommandReceipt): boolean =>
  receipt.actor === "sys:executor" && receipt.authority === undefined;

/**
 * Whether Home hands an unspent grant over again once its pull request is clean: the newest try
 * met a host that would not make the merge yet or did not answer, or, when it was Home's own, a list
 * of who may decide that could not be read. A try that was refused to whoever pressed Merge says
 * nothing about the grant, so the one before it counts.
 */
const waitsForHost = (tries: readonly CommandReceipt[]): boolean => {
  const last = tries.filter((r) => isHandOver(r) || r.outcome?.code !== "forbidden").at(-1);
  return (
    last?.state === "failed" &&
    ["precondition_failed", "unavailable", "forbidden"].includes(last.outcome?.code ?? "")
  );
};

/** Whether a hand-over came to nothing, asked while its grant is unspent: it goes again. */
const goesAgain = (receipt: CommandReceipt, now: number): boolean =>
  keptGrant(receipt) ||
  saidNothing(receipt, now) ||
  foundUndone(receipt) ||
  receipt.outcome?.code === "interrupted";

/**
 * Whether a spent grant made no merge, asked while the code host shows its pull request open and
 * unmerged: every command on it ended or said nothing in time, none may have merged, and one was
 * turned down by the code host, was stopped, or said nothing.
 */
const madeNoMerge = (receipts: readonly CommandReceipt[], now: number): boolean =>
  receipts.every((r) => r.state === "failed" || r.state === "rejected" || saidNothing(r, now)) &&
  receipts.some(
    (r) =>
      saidNothing(r, now) ||
      foundUndone(r) ||
      (!keptGrant(r) &&
        (r.outcome?.code === "precondition_failed" || r.outcome?.code === "unavailable")),
  );

/**
 * Raise one merge decision per pull request this harness opened that may be merged, and
 * keep each one current: called at the end of Home's outcome sync. Only while the active
 * deployment's ceiling has a `merge` member naming the binding. A decision a person granted
 * from anywhere is handed to the executor (`submit`), as `sys:executor` with no rule's
 * authority; the executor checks and consumes the grant. While the host would not merge it yet,
 * the grant is kept, and it is handed over again once the host calls the pull request clean at
 * the revision that was granted, for {@link CHECKS_SETTLE_MS} after it was given; from then on a
 * person merges it. While the operator holds the harness back, none is handed over, and each goes
 * on once the harness is open again.
 */
export async function raiseMergeDecisions(
  harnessDir: string,
  deps: MergeDeps & {
    readonly harnessId?: string;
    readonly submit?: Commands["submit"];
  } = {},
): Promise<RaiseAnswer> {
  const counts = { raised: 0, superseded: 0, submitted: 0 };
  const ceiling = activeMergeCeiling(harnessDir);
  if (ceiling === undefined) return counts;
  const now = (deps.now ?? Date.now)();
  const identity = readHarnessIdentity(harnessDir);
  const harnessId =
    deps.harnessId ?? (identity.state === "present" ? identity.identity.id : undefined);
  if (harnessId === undefined) return counts;
  const decisions = readActionDecisions(harnessDir);
  if (decisions.state === "unreadable") return counts;
  const rowsOf = new Map<string, ActionDecisionRow[]>();
  for (const row of decisions.state === "present" ? decisions.rows : []) {
    if (row.kind !== "merge") continue;
    const same = rowsOf.get(row.subject.ref);
    if (same === undefined) rowsOf.set(row.subject.ref, [row]);
    else same.push(row);
  }
  const engine = homeMergeEngine(harnessDir, deps);
  const outcomes = readOutcomes(harnessDir);
  // The items share one read of the records, and it is made again after anything that waited.
  let receiptsOf = mergeReceiptsOf(harnessDir);
  let records = mergeRecordsOf(harnessDir);
  const waited = <T>(answer: Promise<T>): Promise<T> =>
    answer.finally(() => {
      receiptsOf = mergeReceiptsOf(harnessDir);
      records = mergeRecordsOf(harnessDir);
    });
  /**
   * Whether a person's grant may be handed over: it still stands, as it was read for all of them
   * and as it is now, and Home may carry it out by itself.
   */
  const stands = (row: ActionDecisionRow, target: string): boolean =>
    isPersonGrant(row, now) &&
    personGrantOf(harnessDir, target, now) !== undefined &&
    mayGoByItself(harnessDir, row, now);
  const handed = new Set<string>();
  /**
   * Hand a person's grant to the executor, once in a pass. Each hand-over has the next number as
   * its key, whatever became of the ones before, so two passes at once make one.
   */
  const handOver = async (row: ActionDecisionRow, target: string): Promise<void> => {
    if (deps.submit === undefined || handed.has(row.id)) return;
    handed.add(row.id);
    const made = receiptsOf(target).filter(isHandOver).length;
    const answer = await waited(
      deps.submit({
        kind: "work.merge",
        actor: "sys:executor",
        target,
        ledger: { harness: harnessDir },
        via: "system",
        idempotency: made === 0 ? `merge-${row.id}` : `merge-${row.id}-${made + 1}`,
      }),
    );
    if (answer.ok && !answer.replayed) counts.submitted += 1;
  };
  for (const wi of [...records.attempts().keys()]) {
    const ref = `${harnessId}/work/${wi}`;
    const item = mergeItemOf(harnessDir, ref, records);
    const mine = rowsOf.get(ref) ?? [];
    const pending = mine.filter((r) => actionDecisionState(r, now) === "pending");
    /** End what still waits for a pull request that is over: a question, or a person's yes. */
    const settle = async (reason: "merged-elsewhere" | "closed"): Promise<void> => {
      for (const row of mine) {
        if (!pending.includes(row) && !isPersonGrant(row, now)) continue;
        if (await waited(settleOnHost(harnessDir, row, reason, now))) counts.superseded += 1;
      }
    };
    if (item === undefined || !ceiling.repositories.includes(item.binding.name)) continue;
    // A person's grant goes to the executor once. It waits here until it can be spent, and one
    // that could not be spent after all goes again, also when its command could not say so: the
    // spend is what one of them wins.
    if (deps.submit !== undefined) {
      for (const row of mine) {
        const target = `${harnessId}/decision/${row.id}`;
        if (!stands(row, target)) continue;
        const tries = receiptsOf(target);
        const last = [tries.filter(isHandOver).at(-1), tries.at(-1)];
        const goes =
          last[0] === undefined || last.some((r) => r !== undefined && goesAgain(r, now));
        if (!goes) continue;
        if ((await moveRefusal(decisionsLedger(harnessDir), row.id)) !== undefined) break;
        await handOver(row, target);
      }
    }
    const outcome = outcomes.get(wi);
    if (outcome?.pr === item.pr && outcome.state !== "open") {
      await settle(outcome.state === "closed" ? "closed" : "merged-elsewhere");
      continue;
    }
    const { attempt } = item;
    if (
      attempt.verdict?.acceptance !== "pass" ||
      attempt.lineage !== "pass" ||
      attempt.verdict.sha !== attempt.headSha
    ) {
      continue;
    }
    const facts = await waited(hostFactsOf(engine, item));
    if (isProblem(facts)) continue;
    const { pull } = facts;
    if (pull.merged || pull.state !== "open") {
      await settle(pull.merged ? "merged-elsewhere" : "closed");
      continue;
    }
    // Ready for review, at the head this harness published and judged.
    if (pull.draft || pull.headSha !== item.published) continue;
    // A grant the host would not merge at first: it goes again now that the pull request is clean.
    if (deps.submit !== undefined && pull.mergeableState === "clean") {
      for (const row of mine) {
        const target = `${harnessId}/decision/${row.id}`;
        if (row.subject.revision !== facts.revision || !stands(row, target)) continue;
        if (!waitsForHost(receiptsOf(target))) continue;
        if ((await moveRefusal(decisionsLedger(harnessDir), row.id)) !== undefined) break;
        await handOver(row, target);
      }
    }
    const current = pending.find((r) => r.subject.revision === facts.revision);
    if (current !== undefined) continue;
    const stale = pending.at(-1);
    if (stale !== undefined) {
      // A new base or head: asked again in its place.
      const asked = await waited(reask(harnessDir, stale, "revision-changed", facts.revision, now));
      if (asked !== undefined) {
        counts.superseded += 1;
        counts.raised += 1;
      }
      continue;
    }
    // Spent on a merge the code host did not make, and not asked again yet: asked again now.
    const last = mine.filter((r) => r.subject.revision === facts.revision).at(-1);
    const tried = last?.state === "consumed" ? receiptsOf(`${harnessId}/decision/${last.id}`) : [];
    if (last !== undefined && madeNoMerge(tried, now)) {
      const asked = await waited(reask(harnessDir, last, "re-asked", facts.revision, now));
      if (asked !== undefined) counts.raised += 1;
      continue;
    }
    // In flight or already decided for this revision: nothing new. A grant past its time is over.
    if (
      mine.some(
        (r) =>
          r.subject.revision === facts.revision &&
          ["granted", "consumed", "denied"].includes(actionDecisionState(r, now)),
      )
    ) {
      continue;
    }
    // After a person's no, only a new head asks again.
    const denied = mine.filter((r) => r.state === "denied").at(-1);
    if (denied !== undefined && (denied.decidedAt ?? "") >= attempt.at) continue;
    const opened = await waited(
      openActionDecision(harnessDir, {
        kind: "merge",
        subject: { ref, revision: facts.revision },
        requiredClass: mergeRequiredClass(harnessDir),
        proposedBy: MERGE_PROPOSER,
        now,
        ...withShipPolicy(harnessDir),
      }),
    );
    if (opened.ok) counts.raised += 1;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// The work item's merge, as a reader sees it
// ---------------------------------------------------------------------------

/** What became of a work item's merge, from the harness's own records. */
export type WorkMergeFacts = {
  readonly state: "ready" | "merged" | "reverted" | "revert-failed";
  readonly by?: "rule" | "person";
  readonly method?: string;
  readonly mergeSha?: string;
  readonly watch?: "open" | "kept" | "rolling-back" | "rolled-back" | "rollback-failed";
  readonly watchUntil?: string;
  readonly revertPr?: number;
  /** Why a rule did not merge it yet. */
  readonly notMerged?: WorkNotMerged;
  readonly decision?: string;
  /** A person approved it: until when Home merges it by itself, once the code host allows it. */
  readonly mergesUntil?: string;
  /** The branch the pull request merges into. */
  readonly base?: string;
};

/**
 * A work item's merge as the Work card shows it: ready (a merge decision waits, for a person or
 * for the code host), merged (by a rule or a person, with the watch's state), reverted, or a
 * revert that could not merge. A merge names a revert only when that merged, or while a rule's
 * waits for its checks.
 * `undefined` when the item has no merge to speak of. Reads records only.
 */
export function mergeViewOf(
  harnessDir: string,
  harnessId: string,
  wi: string,
  now: number,
): WorkMergeFacts | undefined {
  const ref = `${harnessId}/work/${wi}`;
  const item = mergeItemOf(harnessDir, ref);
  const facts = mergeFactsOf(harnessDir, harnessId, wi, now, item);
  if (facts === undefined) return undefined;
  const base = item?.binding.base;
  return base !== undefined && REF_TEXT_RE.test(base) ? { ...facts, base } : facts;
}

/** A branch name as a reader may be shown it. */
const REF_TEXT_RE = /^[A-Za-z0-9._/-]{1,200}$/;

function mergeFactsOf(
  harnessDir: string,
  harnessId: string,
  wi: string,
  now: number,
  item: MergeItem | undefined,
): WorkMergeFacts | undefined {
  const ref = `${harnessId}/work/${wi}`;
  const read = readActionDecisions(harnessDir);
  const rows =
    read.state === "present"
      ? read.rows.filter((r) => r.kind === "merge" && r.subject.ref === ref)
      : [];
  const log = readDelegationLog(harnessDir, { maxLines: 2000 });
  const lines = log.state === "present" ? log.lines : [];
  const mine = lines.filter((l) => l.subject?.ref === ref);
  const acted = mine.filter((l) => l.event === "acted").at(-1);
  const outcome = readOutcomes(harnessDir).get(wi);
  const ceiling = activeMergeCeiling(harnessDir);
  const method = ceiling?.method;
  if (acted?.cmd !== undefined) {
    const cmd = acted.cmd;
    const closed = lines.find(
      (l) =>
        l.cmd === cmd &&
        (l.event === "kept" || l.event === "rolled-back" || l.event === "rollback-failed"),
    );
    const started = lines.find((l) => l.event === "watch-started" && l.cmd === cmd);
    const until = started?.watch?.["until"];
    const rollback = lines.find(
      (l) =>
        l.cmd !== cmd &&
        (l.event === "rolled-back" || l.event === "rollback-failed") &&
        l.decision === acted.decision,
    );
    const ended = closed?.event ?? rollback?.event;
    const mergeSha = mergeShaOf(harnessDir, cmd, wi);
    const opened = pendingRollbackOf(lines, cmd)?.pr;
    const rolling = opened !== undefined && !endedWatches(lines).has(cmd);
    const isReverted = ended === "rolled-back" || ended === "rollback-failed";
    const revert =
      rolling || isReverted
        ? (opened ?? revertPrOf(harnessDir, harnessId, wi))
        : revertPrOf(harnessDir, harnessId, wi, "done");
    return {
      state:
        ended === "rolled-back"
          ? "reverted"
          : ended === "rollback-failed"
            ? "revert-failed"
            : "merged",
      by: "rule",
      ...(method !== undefined ? { method } : {}),
      ...(mergeSha !== undefined ? { mergeSha } : {}),
      watch:
        ended === "kept"
          ? "kept"
          : ended === "rolled-back"
            ? "rolled-back"
            : ended === "rollback-failed"
              ? "rollback-failed"
              : rolling
                ? "rolling-back"
                : "open",
      ...(typeof until === "string" && ended === undefined && !rolling
        ? { watchUntil: until }
        : {}),
      ...(revert !== undefined ? { revertPr: revert } : {}),
      ...(acted.decision !== undefined ? { decision: acted.decision } : {}),
    };
  }
  const consumed = rows.find((r) => r.state === "consumed" && r.decidedByPrincipal !== undefined);
  // A person's merge this Home made: its receipt says so before the tracker's next look.
  const byPerson =
    consumed === undefined ? undefined : mergedByReceipt(harnessDir, harnessId, consumed.id);
  if (
    byPerson !== undefined &&
    outcome?.state !== "reverted" &&
    !(outcome?.state === "merged" && outcome.mergeSha !== byPerson)
  ) {
    const revert = revertPrOf(harnessDir, harnessId, wi, "done");
    return {
      state: "merged",
      by: "person",
      ...(method !== undefined ? { method } : {}),
      mergeSha: byPerson,
      ...(revert !== undefined ? { revertPr: revert } : {}),
    };
  }
  if (outcome?.state === "merged" || outcome?.state === "reverted") {
    const isReverted = outcome.state === "reverted";
    const revert = revertPrOf(harnessDir, harnessId, wi, isReverted ? undefined : "done");
    return {
      state: isReverted ? "reverted" : "merged",
      ...(consumed !== undefined ? { by: "person" as const } : {}),
      ...(outcome.mergeSha !== undefined ? { mergeSha: outcome.mergeSha } : {}),
      ...(revert !== undefined ? { revertPr: revert } : {}),
    };
  }
  // Closed on the code host without a merge: there is nothing to be ready for.
  if (outcome?.state === "closed" && (item === undefined || outcome.pr === item.pr)) {
    return undefined;
  }
  const pending = rows.filter((r) => actionDecisionState(r, now) === "pending").at(-1);
  if (pending === undefined) {
    // Granted by a person, and waiting for the code host: ready, with nothing left to decide.
    const granted = rows.filter((r) => isPersonGrant(r, now)).at(-1);
    if (granted === undefined) return undefined;
    const mergesUntil = untilOf(granted, now);
    return {
      state: "ready",
      decision: granted.id,
      ...(mergesUntil !== undefined ? { mergesUntil } : {}),
    };
  }
  const passed =
    item !== undefined &&
    ceiling !== undefined &&
    recordedPass(harnessDir, item, ceiling, pending.subject.revision) === true;
  const notMerged = refusingGateOf(lines, pending, item?.published, passed);
  return {
    state: "ready",
    decision: pending.id,
    ...(notMerged !== undefined ? { notMerged } : {}),
  };
}

/** The merge commit a person's merge receipt for this decision observed, when it succeeded. */
function mergedByReceipt(
  harnessDir: string,
  harnessId: string,
  decision: string,
): string | undefined {
  const fold = foldStanding(commandsLedgerOf(harnessDir));
  if (!fold.ok) return undefined;
  for (const { record } of fold.objects.values()) {
    if (record["kind"] !== "work.merge" || record["state"] !== "succeeded") continue;
    if (record["target"] !== `${harnessId}/decision/${decision}`) continue;
    const effects = Array.isArray(record["effects"]) ? record["effects"] : [];
    for (const e of effects as { kind?: unknown; status?: unknown; observed?: unknown }[]) {
      if (e.kind === "work.merge" && e.status === "done" && typeof e.observed === "string") {
        return e.observed;
      }
    }
  }
  return undefined;
}

/**
 * The revert pull request a revert of this item opened, from its receipt's effect; with
 * `status`, only one whose effect says so.
 */
function revertPrOf(
  harnessDir: string,
  harnessId: string,
  wi: string,
  status?: "done",
): number | undefined {
  const ref = `${harnessId}/work/${wi}`;
  let found: number | undefined;
  const fold = foldStanding(commandsLedgerOf(harnessDir));
  if (!fold.ok) return undefined;
  for (const { record } of fold.objects.values()) {
    if (record["kind"] !== "work.revert") continue;
    const effects = Array.isArray(record["effects"]) ? record["effects"] : [];
    for (const e of effects as {
      kind?: unknown;
      ref?: unknown;
      status?: unknown;
      observed?: unknown;
    }[]) {
      if (e.kind !== "work.revert" || e.ref !== ref) continue;
      if (status !== undefined && e.status !== status) continue;
      const pr = Number(e.observed);
      if (Number.isSafeInteger(pr) && pr > 0) found = pr;
    }
  }
  return found;
}
