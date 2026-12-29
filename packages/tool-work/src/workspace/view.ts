/**
 * Workspaces and publish attempts as a reader sees them. Reads only: the records are folded
 * without a lock, and the check logs and the acceptance check's reasons are read only for a
 * caller who may read content.
 */
import type {
  WorkPrView,
  WorkPublishView,
  WorkspaceCheckView,
  WorkspaceSummaryView,
  WorkspaceView,
} from "@crewhaus/control-contract";
import { effectiveRuleState } from "@crewhaus/control-contract/delegation";
import {
  actionDecisionState,
  claimedLog,
  readActionDecisions,
  readDelegationLog,
  readDelegations,
  readDeployments,
  ruleUses,
} from "@crewhaus/control-records";
import {
  type FoldedAttempt,
  type FoldedWorkspace,
  type OutcomeLine,
  readAttempts,
  readOutcomes,
  readWorkspaces,
} from "../work-items/index";
import type { BindingsFile, RepositoryBinding } from "./bindings";
import { checkName } from "./checks";
import { JUDGED_BY, mergeFilesNote, mergeJudgeDigest, readCheckFile } from "./records";

/** The most of one log or reasons file a view carries, its end kept. */
const VIEW_TEXT_MAX = 16 * 1024;

export function attemptView(a: FoldedAttempt): WorkPublishView {
  return {
    id: a.id,
    attempt: a.attempt,
    state: a.state,
    at: a.at,
    ...(a.branch !== undefined ? { branch: a.branch } : {}),
    ...(a.baseSha !== undefined ? { baseSha: a.baseSha } : {}),
    ...(a.headSha !== undefined ? { headSha: a.headSha } : {}),
    ...(a.pushedSha !== undefined ? { pushedSha: a.pushedSha } : {}),
    ...(a.pr !== undefined ? { pr: a.pr } : {}),
    ...(a.code !== undefined ? { code: a.code } : {}),
    ...(a.why !== undefined ? { why: a.why } : {}),
    ...(a.files !== undefined ? { files: a.files } : {}),
    ...(a.lines !== undefined ? { lines: a.lines } : {}),
    ...(a.verdict !== undefined ? { verdict: a.verdict } : {}),
    ...(a.rebased === true ? { rebased: true as const } : {}),
  };
}

/** A pull request's page on its code host: the binding's git origin, the repository, its number. */
function pullUrl(binding: RepositoryBinding | undefined, pr: number): string | undefined {
  if (binding === undefined) return undefined;
  const url = `${binding.server.git}/${binding.repo}/pull/${pr}`;
  return /^https?:\/\/[^/\s]+\/[A-Za-z0-9._/-]+\/pull\/\d+$/.test(url) ? url : undefined;
}

function outcomeView(o: OutcomeLine, binding: RepositoryBinding | undefined): WorkPrView {
  const url = pullUrl(binding, o.pr);
  return {
    pr: o.pr,
    state: o.state,
    at: o.at,
    ...(url !== undefined ? { url } : {}),
    ...(o.review !== undefined ? { review: o.review } : {}),
    ...(o.changed === true ? { changed: true as const } : {}),
    ...(o.reverted === true ? { reverted: true as const } : {}),
  };
}

/** The pull request an item has, and what the tracker last said of it. */
function pullOf(
  attempts: readonly FoldedAttempt[],
  outcome: OutcomeLine | undefined,
  binding: RepositoryBinding | undefined,
): WorkPrView | undefined {
  const opened = [...attempts].reverse().find((a) => a.state === "done" && a.pr !== undefined);
  if (outcome !== undefined && (opened === undefined || outcome.pr === opened.pr)) {
    return outcomeView(outcome, binding);
  }
  if (opened?.pr === undefined) return undefined;
  const url = pullUrl(binding, opened.pr);
  return { pr: opened.pr, state: "open", at: opened.at, ...(url !== undefined ? { url } : {}) };
}

function summaryOf(
  ws: FoldedWorkspace,
  attempts: readonly FoldedAttempt[],
  outcome: OutcomeLine | undefined,
  bindings: BindingsFile | undefined,
): WorkspaceSummaryView {
  const newest = attempts.at(-1);
  const binding = bindings?.repositories.find((r) => r.name === ws.binding);
  const pull = pullOf(attempts, outcome, binding);
  return {
    work: ws.id,
    binding: ws.binding,
    branch: ws.branch,
    state: ws.state,
    ...(ws.baseSha !== undefined ? { baseSha: ws.baseSha } : {}),
    ...(newest !== undefined ? { publish: newest.state } : {}),
    ...(pull !== undefined ? { pr: pull.pr, prState: pull.state, outcome: pull } : {}),
  };
}

/**
 * Every workspace of a harness, newest first. With the bindings the harness wrote, each pull
 * request carries its page on the code host.
 */
export function workspaceSummaries(
  harnessDir: string,
  opts: { readonly bindings?: BindingsFile } = {},
): readonly WorkspaceSummaryView[] {
  const attempts = readAttempts(harnessDir);
  const outcomes = readOutcomes(harnessDir);
  return [...readWorkspaces(harnessDir).values()]
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? -1 : 1))
    .map((ws) => summaryOf(ws, attempts.get(ws.id) ?? [], outcomes.get(ws.id), opts.bindings));
}

function tail(text: string): string {
  return text.length <= VIEW_TEXT_MAX ? text : `…${text.slice(text.length - VIEW_TEXT_MAX)}`;
}

/**
 * The note of the files that wait at a head, while it says what is in force: the item's merge
 * decision waits, and a rule that is on would put the change to the very lists and limits the note
 * was judged by. Otherwise it is as if it were not there.
 */
function filesNoteOf(
  harnessDir: string,
  wi: string,
  headSha: string,
  binding: RepositoryBinding | undefined,
): string | undefined {
  const written = readCheckFile(harnessDir, wi, mergeFilesNote(headSha));
  const at = written?.lastIndexOf(JUDGED_BY) ?? -1;
  if (written === undefined || at < 0 || binding === undefined) return undefined;
  const judgedBy = written.slice(at + JUDGED_BY.length).trimEnd();
  const now = Date.now();
  const decisions = readActionDecisions(harnessDir);
  const isWaiting =
    decisions.state === "present" &&
    decisions.rows.some(
      (row) =>
        row.kind === "merge" &&
        row.subject.ref.endsWith(`/work/${wi}`) &&
        actionDecisionState(row, now) === "pending",
    );
  const deployed = readDeployments(harnessDir);
  const active = deployed.state === "present" ? deployed.active : undefined;
  const ceiling = objectOf(objectOf(active?.["delegation"])?.["merge"]);
  const rules = readDelegations(harnessDir);
  if (!isWaiting || ceiling === undefined || rules.state !== "present") return undefined;
  const log = readDelegationLog(harnessDir);
  const uses = claimedLog(log.state === "present" ? log.lines : []);
  const isInForce = rules.rows.some(
    (rule) =>
      rule.action === "merge" &&
      effectiveRuleState(rule, now, ruleUses(uses, rule.id)).state === "active" &&
      mergeJudgeDigest({ ceiling, checks: binding.checks, scope: rule.terms.scope }) === judgedBy,
  );
  return isInForce ? written.slice(0, at) : undefined;
}

const objectOf = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;

/** One item's workspace, or `undefined` when it has none. */
export function workspaceView(
  harnessDir: string,
  wi: string,
  opts: { readonly content: boolean; readonly bindings?: BindingsFile },
): WorkspaceView | undefined {
  const ws = readWorkspaces(harnessDir).get(wi);
  if (ws === undefined) return undefined;
  const attempts = readAttempts(harnessDir).get(wi) ?? [];
  const outcome = readOutcomes(harnessDir).get(wi);
  const newest = attempts.at(-1);
  const headSha = newest?.headSha ?? ws.headSha;
  const recorded = headSha === undefined ? undefined : ws.results.get(headSha);
  const binding = opts.bindings?.repositories.find((r) => r.name === ws.binding);
  const declared = binding?.checks ?? [];
  const checks: WorkspaceCheckView[] | undefined = recorded?.map((r) => {
    const argv = declared[r.k];
    return {
      name: argv === undefined ? `check ${r.k + 1}` : checkName(argv),
      exit: r.exit,
      passed: r.exit === 0,
    };
  });
  const attemptNumber = newest?.attempt ?? 1;
  const logs: NonNullable<WorkspaceView["logs"]>[number][] | undefined = !opts.content
    ? undefined
    : (recorded ?? []).flatMap((r, i) => {
        const text =
          readCheckFile(harnessDir, wi, `${attemptNumber}-${r.k}.log`) ??
          readCheckFile(harnessDir, wi, `${attemptNumber + 1}-${r.k}.log`);
        return text === undefined
          ? []
          : [{ name: checks?.[i]?.name ?? `check ${r.k + 1}`, text: tail(text) }];
      });
  // What waits for a person at the newest published head, while its pull request is open.
  const isOver = (pullOf(attempts, outcome, binding)?.state ?? "open") !== "open";
  const published = newest?.pushedSha ?? newest?.headSha;
  if (logs !== undefined && !isOver && published !== undefined) {
    const text = filesNoteOf(harnessDir, wi, published, binding);
    if (text !== undefined) {
      logs.push({ name: "merge-files", title: "Files that wait for a person", text: tail(text) });
    }
  }
  const reasons =
    opts.content && newest?.reasons !== undefined
      ? readCheckFile(harnessDir, wi, newest.reasons)
      : undefined;
  return {
    ...summaryOf(ws, attempts, outcome, opts.bindings),
    ...(headSha !== undefined ? { headSha } : {}),
    ...(ws.wip !== undefined ? { wip: ws.wip } : {}),
    // The checks the repository declares, by name, whether or not they ran on this commit.
    ...(binding !== undefined ? { declared: binding.checks.map(checkName) } : {}),
    ...(checks !== undefined ? { checks } : {}),
    attempts: attempts.map(attemptView),
    ...(reasons !== undefined ? { reasons: tail(reasons) } : {}),
    ...(logs !== undefined && logs.length > 0 ? { logs } : {}),
    ...(opts.content ? {} : { hidden: ["content" as const] }),
  };
}
