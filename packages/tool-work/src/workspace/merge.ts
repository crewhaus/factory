/**
 * What the publish engine does for a merge: the held-out checks on the merge result, the
 * merge itself at an exact head, and a revert. Each runs through the engine's own seam (the
 * same managed clone, credential provider, settings guard and check runner as a publish),
 * handed in as a port so the engine's own steps stay where they are.
 *
 * - {@link MergeOps.runHeldOutChecks} merges the base and the head in the managed clone
 *   (`git merge-tree --write-tree`), makes that tree a commit with a fixed identity and
 *   date, and runs the declared checks and then the held-out ones, each list in a
 *   throwaway export of exactly that commit of its own, never in the agent's worktree. A
 *   change that edits what decides how a check judges it (see `merge-judge.ts`) fails
 *   without anything run. The
 *   clone's objects are shared with the agent's worktree, so every git call turns replace
 *   refs and grafts off, and a clone that holds either is refused before any call. Each
 *   export is removed afterwards, and a check that changed its git link or left a git
 *   directory in it fails. One
 *   workspace line records the results for that `{baseSha, headSha}` and that exact check
 *   list; with no check to run, nothing is recorded and nothing passes.
 * - {@link MergeOps.mergePullRequest} asks the host to merge at exactly `headSha` (the
 *   host's own `sha` check), and comments once from a closed template.
 * - {@link MergeOps.openRevert} makes the revert of a merge commit from the base, checks
 *   that it is exactly the merge's inverse, pushes it under a lease to a branch of its own
 *   and opens its pull request, with a body that names the work item and the failing checks.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type CallCtx,
  type MergeMethod,
  type RepoName,
  branchTip,
  commentOnPull,
  createPull,
  findPullByHead,
  getPull,
  mergePull,
  withPullsCall,
} from "@crewhaus/tool-codehost/pulls";
import type { GitRun } from "@crewhaus/tool-git/run";
import { ensureDirContained } from "@crewhaus/tool-safety/fs";
import { RECORD_MAX_BYTES, readRegularText } from "@crewhaus/tool-safety/regular-file";
import {
  type FoldedWorkspace,
  type WorkspaceLine,
  checkSetDigest,
  readWorkspaces,
} from "../work-items/index";
import { type RepositoryBinding, assertHarnessCwd, bindingDirOf } from "./bindings";
import {
  type CheckRunner,
  type ChecksAnswer,
  NO_SANDBOX_REMEDY,
  checkName,
  runDeclaredChecks,
} from "./checks";
import { type GitCall, type NetworkGit, SHA_RE } from "./git";
import { judgeEdited } from "./merge-judge";
import { mergeComment, revertBody, revertTitle } from "./pr-body";
import { appendWorkspace, removeContainedDir, writeCheckFile } from "./records";

/** Who asks, as the records keep it. */
export type MergeActor = { readonly by: string; readonly via: string; readonly run?: string };

/** The code host, as the engine reached it: checked, with a token. */
export type MergeHost = NetworkGit & {
  readonly api: string;
  readonly apiLoopback: boolean;
  readonly url: string;
  readonly repo: RepoName;
  readonly repoName: string;
};

/** A step the engine refused, in its own words. */
export type MergeRefusal = { readonly ok: false; readonly code: string; readonly message: string };

/** What the engine lends the merge steps. */
export type MergePort = {
  readonly harnessDir: string;
  readonly stamp: () => string;
  readonly step: (call: GitCall) => Promise<GitRun & { readonly steered?: true }>;
  readonly sha: (call: Omit<GitCall, "args">, rev: string) => Promise<string | undefined>;
  readonly gitReady: () => Promise<MergeRefusal | undefined>;
  readonly bindingNamed: (name: string) => RepositoryBinding | undefined;
  readonly repoDirOf: (binding: RepositoryBinding) => string;
  readonly entryGuard: (
    repoDir: string,
    binding: RepositoryBinding,
  ) => Promise<MergeRefusal | undefined>;
  readonly hostFor: (
    binding: RepositoryBinding,
    signal: AbortSignal | undefined,
    purpose: "read" | "propose",
  ) => Promise<MergeHost | MergeRefusal>;
  readonly fetchBase: (
    binding: RepositoryBinding,
    repoDir: string,
    host: MergeHost,
    signal: AbortSignal | undefined,
  ) => Promise<string | MergeRefusal>;
  readonly runner: () => CheckRunner | undefined;
  readonly redact: (text: string) => string;
  /** Whether text that leaves for the code host holds a credential; a refusal when it does. */
  readonly leaves: (text: string, host: MergeHost) => Promise<MergeRefusal | undefined>;
  readonly homeLink?: (wi: string) => string | undefined;
  readonly apiTimeoutMs: number;
};

export type HeldOutResult = {
  readonly k: number;
  readonly check: string;
  readonly exit: number;
  /** The log's file name in the item's check logs. */
  readonly log: string;
};

export type HeldOutAnswer =
  | {
      readonly ok: true;
      readonly outcome: "pass" | "fail" | "not-run";
      readonly mergeTree?: string;
      readonly results: readonly HeldOutResult[];
      /** `sha256:` over the exact check list (declared, then held-out) these results are for. */
      readonly checkSet?: string;
      /**
       * Why the checks did not run (`no-checks`: neither the binding nor the ceiling names
       * one), or why the result failed without a failing check.
       */
      readonly why?:
        | "no-sandbox"
        | "sandbox-failed"
        | "conflict"
        | "export-changed"
        | "no-checks"
        /** The change edits a file that decides how a check judges it: no check ran. */
        | "judge-changed";
    }
  | MergeRefusal;

export type MergeAnswer =
  | { readonly state: "merged"; readonly mergeSha: string; readonly commented: boolean }
  /** The head moved at the host: nothing merged, and nothing is asked again at another SHA. */
  | { readonly state: "head-moved" }
  /** The host will not merge it: a required review, a failing required check, a conflict. */
  | { readonly state: "not-mergeable" }
  | { readonly state: "unknown"; readonly message: string }
  | { readonly state: "refused"; readonly refusal: MergeRefusal };

export type RevertAnswer =
  | {
      readonly state: "opened";
      readonly pr: number;
      readonly headSha: string;
      readonly branch: string;
    }
  | { readonly state: "conflict"; readonly message: string }
  | { readonly state: "unknown"; readonly message: string }
  | { readonly state: "refused"; readonly refusal: MergeRefusal };

export type MergeOps = {
  runHeldOutChecks(
    wi: string,
    input: {
      readonly baseSha: string;
      readonly headSha: string;
      /** The held-out checks, after the binding's declared ones. */
      readonly extra: readonly (readonly string[])[];
      readonly actor: MergeActor;
      readonly signal?: AbortSignal;
    },
  ): Promise<HeldOutAnswer>;
  mergePullRequest(
    wi: string,
    input: {
      readonly pr: number;
      readonly headSha: string;
      readonly method: MergeMethod;
      /** Whose merge it is, for the comment: a rule's, or a person's. */
      readonly by: "rule" | "person";
      readonly signal?: AbortSignal;
    },
  ): Promise<MergeAnswer>;
  openRevert(
    wi: string,
    input: {
      readonly pr: number;
      readonly mergeSha: string;
      readonly failing: readonly string[];
      readonly actor: MergeActor;
      readonly signal?: AbortSignal;
    },
  ): Promise<RevertAnswer>;
  /**
   * Run `fn` against the code host of the item's binding, with the engine's own credential
   * for `purpose`. A read-scoped connection never proposes.
   */
  withHost<T>(
    wi: string,
    purpose: "read" | "propose",
    fn: (c: CallCtx, repo: RepoName, binding: RepositoryBinding) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | MergeRefusal>;
  /** The same, for a binding the running build declares, with no work item. */
  withBinding<T>(
    binding: string,
    purpose: "read" | "propose",
    fn: (c: CallCtx, repo: RepoName, binding: RepositoryBinding) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | MergeRefusal>;
};

/** The most entries a held-out export is walked for a git directory a check left. */
const EXPORT_WALK_MAX = 50_000;

/** A merge result's commit: the same tree and parents make the same commit. */
const HELD_OUT_DATE = "@0 +0000";

function isRefusal(value: unknown): value is MergeRefusal {
  return typeof value === "object" && value !== null && (value as { ok?: unknown }).ok === false;
}

/**
 * Whether a directory holds a `.git` anywhere below its top: a check that left one there
 * could steer a later git call made in it. `undefined` when the walk could not finish.
 */
function nestedGit(root: string): boolean | undefined {
  const stack = [root];
  let seen = 0;
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return undefined;
    }
    for (const name of names) {
      seen += 1;
      if (seen > EXPORT_WALK_MAX) return undefined;
      const path = join(dir, name);
      if (name === ".git" && dir !== root) return true;
      try {
        const st = lstatSync(path);
        if (st.isDirectory() && !(dir === root && name === ".git")) stack.push(path);
      } catch {
        return undefined;
      }
    }
  }
  return false;
}

export function createMergeOps(port: MergePort): MergeOps {
  const { harnessDir } = port;

  function workspaceOf(wi: string):
    | {
        readonly ws: FoldedWorkspace;
        readonly binding: RepositoryBinding;
        readonly repoDir: string;
      }
    | MergeRefusal {
    const ws = readWorkspaces(harnessDir).get(wi);
    if (ws === undefined) {
      return { ok: false, code: "nothing_to_publish", message: "This item has no workspace." };
    }
    const binding = port.bindingNamed(ws.binding);
    if (binding === undefined) {
      return {
        ok: false,
        code: "unsupported_host",
        message: `This item's repository, ${ws.binding}, is not one the running build declares.`,
      };
    }
    return { ws, binding, repoDir: port.repoDirOf(binding) };
  }

  /** The commit is in the clone, as a commit. */
  const present = async (repoDir: string, sha: string): Promise<boolean> =>
    (await port.sha({ repoDir }, sha)) === sha;

  async function withHost<T>(
    wi: string,
    purpose: "read" | "propose",
    fn: (c: CallCtx, repo: RepoName, binding: RepositoryBinding) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | MergeRefusal> {
    assertHarnessCwd(harnessDir);
    const found = workspaceOf(wi);
    if (isRefusal(found)) return found;
    return hostCall(found.binding, found.repoDir, purpose, fn, signal);
  }

  async function withBinding<T>(
    name: string,
    purpose: "read" | "propose",
    fn: (c: CallCtx, repo: RepoName, binding: RepositoryBinding) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | MergeRefusal> {
    assertHarnessCwd(harnessDir);
    const binding = port.bindingNamed(name);
    if (binding === undefined) {
      return { ok: false, code: "unsupported_host", message: `No repository is called ${name}.` };
    }
    return hostCall(binding, port.repoDirOf(binding), purpose, fn, signal);
  }

  async function hostCall<T>(
    binding: RepositoryBinding,
    repoDir: string,
    purpose: "read" | "propose",
    fn: (c: CallCtx, repo: RepoName, binding: RepositoryBinding) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T | MergeRefusal> {
    const found = { binding, repoDir };
    const guarded = await port.entryGuard(found.repoDir, found.binding);
    if (guarded !== undefined) return guarded;
    const host = await port.hostFor(found.binding, signal, purpose);
    if (isRefusal(host)) return host;
    return withPullsCall(
      {
        apiBase: host.api,
        token: host.token,
        timeoutMs: port.apiTimeoutMs,
        allowLoopback: host.apiLoopback,
        ...(signal !== undefined ? { signal } : {}),
      },
      (c) => fn(c, host.repo, found.binding),
    );
  }

  async function runHeldOutChecks(
    wi: string,
    input: Parameters<MergeOps["runHeldOutChecks"]>[1],
  ): Promise<HeldOutAnswer> {
    assertHarnessCwd(harnessDir);
    const { baseSha, headSha, signal } = input;
    if (!SHA_RE.test(baseSha) || !SHA_RE.test(headSha)) {
      return {
        ok: false,
        code: "nothing_to_publish",
        message: "A merge is checked at two full SHAs.",
      };
    }
    const unready = await port.gitReady();
    if (unready !== undefined) return unready;
    const found = workspaceOf(wi);
    if (isRefusal(found)) return found;
    const { ws, binding, repoDir } = found;
    const guarded = await port.entryGuard(repoDir, binding);
    if (guarded !== undefined) return guarded;
    const checks = [...binding.checks, ...input.extra].map((argv) => [...argv]);
    const checkSet = checkSetDigest(checks);
    // Nothing to run is never a result: no line is written, and nothing passes on it.
    if (checks.length === 0) {
      return { ok: true, outcome: "not-run", results: [], checkSet, why: "no-checks" };
    }
    const runner = port.runner();
    if (runner === undefined)
      return { ok: true, outcome: "not-run", results: [], checkSet, why: "no-sandbox" };
    // Both commits are this clone's, fetched and verified, before anything is merged.
    if (!(await present(repoDir, baseSha)) || !(await present(repoDir, headSha))) {
      const host = await port.hostFor(binding, signal, "read");
      if (isRefusal(host)) return host;
      const fetched = await port.fetchBase(binding, repoDir, host, signal);
      if (isRefusal(fetched)) return fetched;
      const head = await port.step({
        repoDir,
        network: host,
        args: [
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          host.url,
          `+refs/heads/${ws.branch}:refs/crewhaus/held-out/${ws.branch}`,
        ],
        ...(signal !== undefined ? { signal } : {}),
      });
      if (head.steered === true) {
        return {
          ok: false,
          code: "unsupported_host",
          message: "The managed clone's settings changed while it was fetched.",
        };
      }
    }
    if (!(await present(repoDir, baseSha)) || !(await present(repoDir, headSha))) {
      return {
        ok: false,
        code: "unsupported_host",
        message: "The base or the head of this pull request is not on the code host any more.",
      };
    }
    const merged = await port.step({
      repoDir,
      args: ["merge-tree", "--write-tree", "--no-messages", baseSha, headSha],
    });
    const tree = merged.stdout.split("\n")[0]?.trim() ?? "";
    if (merged.code === 1) {
      return { ok: true, outcome: "fail", results: [], checkSet, why: "conflict" };
    }
    if (merged.code !== 0 || !SHA_RE.test(tree)) {
      return {
        ok: false,
        code: "unsupported_host",
        message: "The merge result could not be made.",
      };
    }
    const made = await port.step({
      repoDir,
      args: ["commit-tree", tree, "-p", baseSha, "-p", headSha, "-F", "-"],
      stdin: "Held-out checks\n",
      date: HELD_OUT_DATE,
      identity: "crewhaus",
    });
    const commit = made.stdout.trim();
    if (made.code !== 0 || !SHA_RE.test(commit)) {
      return {
        ok: false,
        code: "unsupported_host",
        message: "The merge result could not be made.",
      };
    }
    // A change that edits what decides how a check judges it is never judged by that check:
    // every check fails without running, and the merge waits for a person.
    const judged = await judgeEdited({
      step: port.step,
      repoDir,
      baseSha,
      commit,
      declared: binding.checks,
      heldOut: input.extra,
    });
    if ("unreadable" in judged) {
      return {
        ok: false,
        code: "unsupported_host",
        message: "The merge result could not be compared with its base.",
      };
    }
    const edited = judged.edited;
    const head10 = headSha.slice(0, 10);
    const results: HeldOutResult[] = [];
    if (edited !== undefined) {
      const shown = edited.replace(/\p{Cc}/gu, "?");
      for (const [k, argv] of checks.entries()) {
        const log = `held-out-${head10}-${k}.log`;
        const check = checkName(argv);
        writeCheckFile(
          harnessDir,
          wi,
          log,
          port.redact(
            `$ ${check}\nNot run: this change edits ${shown}, which decides how this check judges it.\n[exit 1]\n`,
          ),
        );
        results.push({ k, check, exit: 1, log });
      }
      await recordResults(wi, ws, input.actor, { baseSha, headSha, tree, checkSet }, results);
      return {
        ok: true,
        outcome: "fail",
        mergeTree: tree,
        results,
        checkSet,
        why: "judge-changed",
      };
    }
    const parent = ensureDirContained(harnessDir, join(bindingDirOf(binding.name), "held-out"), {
      mode: 0o700,
    });
    if (!parent.ok) return { ok: false, code: "unsupported_host", message: parent.reason };
    /**
     * Run one list of checks in a throwaway export of the merge commit of its own, removed
     * afterwards; `changed` when a check changed the export's git link or left a git
     * directory below it.
     */
    const inExport = async (
      list: readonly (readonly string[])[],
    ): Promise<{ readonly answer: ChecksAnswer; readonly changed: boolean } | MergeRefusal> => {
      const name = `${headSha.slice(0, 12)}-${randomBytes(4).toString("hex")}`;
      const exportDir = join(parent.real, name);
      const exportRel = join(bindingDirOf(binding.name), "held-out", name);
      try {
        const added = await port.step({
          repoDir,
          args: ["worktree", "add", "--quiet", "--detach", exportDir, commit],
          ...(signal !== undefined ? { signal } : {}),
        });
        if (added.code !== 0) {
          return {
            ok: false,
            code: "unsupported_host",
            message: "The merge result could not be checked out.",
          };
        }
        const link = readLink(exportDir);
        const answer = await runDeclaredChecks({
          binding: { ...binding, checks: list.map((argv) => [...argv]) },
          worktree: exportDir,
          runner,
          ...(signal !== undefined ? { signal } : {}),
        });
        // The export's git link is as `worktree add` wrote it, and no check left a git
        // directory below it: otherwise its results count for nothing.
        const changed =
          readLink(exportDir) !== link || link === undefined || nestedGit(exportDir) !== false;
        return { answer, changed };
      } finally {
        await port.step({ repoDir, args: ["worktree", "remove", "--force", exportDir] });
        removeContainedDir(harnessDir, exportRel);
        await port.step({ repoDir, args: ["worktree", "prune"] });
      }
    };
    let why: "sandbox-failed" | "export-changed" | undefined;
    // The declared checks, then the held-out ones, each list in a fresh export: nothing a
    // declared check writes is there when a held-out check runs. `k` stays the index into
    // the whole list.
    const lists = [
      { offset: 0, list: binding.checks },
      { offset: binding.checks.length, list: input.extra },
    ];
    for (const { offset, list } of lists) {
      if (list.length === 0) continue;
      const ran = await inExport(list);
      if (isRefusal(ran)) return ran;
      if (ran.changed) why = "export-changed";
      if (!ran.answer.ran) {
        if (ran.answer.reason === NO_SANDBOX_REMEDY) {
          return { ok: true, outcome: "not-run", results: [], checkSet, why: "no-sandbox" };
        }
        why = "sandbox-failed";
        break;
      }
      for (const r of ran.answer.results) {
        const k = r.k + offset;
        const log = `held-out-${head10}-${k}.log`;
        const output = port.redact(r.output);
        writeCheckFile(
          harnessDir,
          wi,
          log,
          `$ ${r.name}\n${output}${output.endsWith("\n") ? "" : "\n"}[exit ${r.exit}${r.timedOut ? ", timed out" : ""}]\n`,
        );
        results.push({ k, check: r.name, exit: r.exit, log });
      }
    }
    if (why === "sandbox-failed") return { ok: true, outcome: "not-run", results, checkSet, why };
    await recordResults(
      wi,
      ws,
      input.actor,
      { baseSha, headSha, tree, checkSet },
      results.map((r) => (why === "export-changed" ? { ...r, exit: 1 } : r)),
    );
    const passed =
      why === undefined && results.length === checks.length && results.every((r) => r.exit === 0);
    return {
      ok: true,
      outcome: passed ? "pass" : "fail",
      mergeTree: tree,
      results,
      checkSet,
      ...(why !== undefined ? { why } : {}),
    };
  }

  /** One workspace line: these results, for this base, head, merge tree and check list. */
  async function recordResults(
    wi: string,
    ws: FoldedWorkspace,
    actor: MergeActor,
    at: {
      readonly baseSha: string;
      readonly headSha: string;
      readonly tree: string;
      readonly checkSet: string;
    },
    results: readonly HeldOutResult[],
  ): Promise<void> {
    const fields: Pick<
      WorkspaceLine,
      "state" | "event" | "baseSha" | "headSha" | "mergeTree" | "checkSet" | "results"
    > = {
      state: ws.state,
      event: "checked",
      baseSha: at.baseSha,
      headSha: at.headSha,
      mergeTree: at.tree,
      checkSet: at.checkSet,
      results: results.map((r) => ({ k: r.k, exit: r.exit })),
    };
    await appendWorkspace(harnessDir, {
      v: 1,
      at: port.stamp(),
      id: wi,
      by: actor.by,
      via: actor.via,
      ...(actor.run !== undefined ? { run: actor.run } : {}),
      binding: ws.binding,
      branch: ws.branch,
      ...fields,
    });
  }

  async function mergePullRequest(
    wi: string,
    input: Parameters<MergeOps["mergePullRequest"]>[1],
  ): Promise<MergeAnswer> {
    assertHarnessCwd(harnessDir);
    if (!SHA_RE.test(input.headSha)) {
      return {
        state: "refused",
        refusal: {
          ok: false,
          code: "nothing_to_publish",
          message: "A merge names a full head SHA.",
        },
      };
    }
    const found = workspaceOf(wi);
    if (isRefusal(found)) return { state: "refused", refusal: found };
    const guarded = await port.entryGuard(found.repoDir, found.binding);
    if (guarded !== undefined) return { state: "refused", refusal: guarded };
    // A connection bound for reading never merges: a merge is a proposal's credential.
    const host = await port.hostFor(found.binding, input.signal, "propose");
    if (isRefusal(host)) return { state: "refused", refusal: host };
    const call = {
      apiBase: host.api,
      token: host.token,
      timeoutMs: port.apiTimeoutMs,
      allowLoopback: host.apiLoopback,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    };
    let answer: Awaited<ReturnType<typeof mergePull>>;
    try {
      answer = await withPullsCall(call, (c) =>
        mergePull(c, host.repo, input.pr, { sha: input.headSha, method: input.method }),
      );
    } catch {
      return { state: "unknown", message: "The code host's answer to the merge was lost." };
    }
    if (!answer.ok) {
      if ("refused" in answer) {
        return answer.refused === "head-moved"
          ? { state: "head-moved" }
          : { state: "not-mergeable" };
      }
      if (answer.status === 401 || answer.status === 403) {
        return {
          state: "refused",
          refusal: {
            ok: false,
            code: "credential_unavailable",
            message: "The code host refused the credential for merging.",
          },
        };
      }
      return { state: "unknown", message: answer.message };
    }
    const comment = mergeComment({
      by: input.by,
      ...(port.homeLink?.(wi) !== undefined ? { homeLink: port.homeLink?.(wi) as string } : {}),
    });
    let commented = false;
    if ((await port.leaves(comment, host)) === undefined) {
      try {
        const done = await withPullsCall(call, (c) =>
          commentOnPull(c, host.repo, input.pr, comment),
        );
        commented = done.ok;
      } catch {
        commented = false;
      }
    }
    return { state: "merged", mergeSha: answer.sha, commented };
  }

  async function openRevert(
    wi: string,
    input: Parameters<MergeOps["openRevert"]>[1],
  ): Promise<RevertAnswer> {
    assertHarnessCwd(harnessDir);
    const { mergeSha, signal } = input;
    const refused = (refusal: MergeRefusal): RevertAnswer => ({ state: "refused", refusal });
    if (!SHA_RE.test(mergeSha)) {
      return refused({
        ok: false,
        code: "nothing_to_publish",
        message: "A revert names a full merge SHA.",
      });
    }
    const unready = await port.gitReady();
    if (unready !== undefined) return refused(unready);
    const found = workspaceOf(wi);
    if (isRefusal(found)) return refused(found);
    const { binding, repoDir } = found;
    const guarded = await port.entryGuard(repoDir, binding);
    if (guarded !== undefined) return refused(guarded);
    const host = await port.hostFor(binding, signal, "propose");
    if (isRefusal(host)) return refused(host);
    const tip = await port.fetchBase(binding, repoDir, host, signal);
    if (isRefusal(tip)) return refused(tip);
    const call = {
      apiBase: host.api,
      token: host.token,
      timeoutMs: port.apiTimeoutMs,
      allowLoopback: host.apiLoopback,
      ...(signal !== undefined ? { signal } : {}),
    };
    // The commit reverted is the one the host says this item's own pull request merged at,
    // into the binding's base, and it is on the base's tip.
    let read: Awaited<ReturnType<typeof getPull>>;
    try {
      read = await withPullsCall(call, (c) => getPull(c, host.repo, input.pr));
    } catch {
      return { state: "unknown", message: "The pull request could not be read." };
    }
    if (!read.ok || !("pull" in read)) {
      return { state: "unknown", message: "The pull request could not be read." };
    }
    const merged = read.pull;
    if (merged.baseRef !== binding.base || merged.headRef !== found.ws.branch) {
      return refused({
        ok: false,
        code: "unsupported_host",
        message: "The pull request is not this item's on the base.",
      });
    }
    if (!merged.merged || merged.mergeSha !== mergeSha) {
      return refused({
        ok: false,
        code: "unsupported_host",
        message: "The pull request did not merge at this commit.",
      });
    }
    // The base's tip is the one the host reports: every step below uses that commit.
    let hostTip: Awaited<ReturnType<typeof branchTip>>;
    try {
      hostTip = await withPullsCall(call, (c) => branchTip(c, host.repo, binding.base));
    } catch {
      return { state: "unknown", message: "The base could not be read." };
    }
    if (!hostTip.ok || hostTip.sha !== tip) {
      return { state: "unknown", message: "The base could not be read." };
    }
    const onBase = await port.step({
      repoDir,
      args: ["merge-base", "--is-ancestor", mergeSha, tip],
    });
    if (onBase.code !== 0) {
      return refused({
        ok: false,
        code: "unsupported_host",
        message: "The merge commit is not on the base.",
      });
    }
    const branch = `${binding.branchPrefix}revert-${mergeSha.slice(0, 10)}`;
    const parents = (
      await port.step({ repoDir, args: ["rev-list", "--parents", "-n", "1", mergeSha] })
    ).stdout
      .trim()
      .split(/\s+/)
      .slice(1);
    const first = parents[0];
    if (first === undefined || !SHA_RE.test(first)) {
      return refused({
        ok: false,
        code: "unsupported_host",
        message: "The merge commit has no parent to revert to.",
      });
    }
    // The revert, made on a throwaway checkout of the base tip.
    const parent = ensureDirContained(harnessDir, join(bindingDirOf(binding.name), "held-out"), {
      mode: 0o700,
    });
    if (!parent.ok) return refused({ ok: false, code: "unsupported_host", message: parent.reason });
    const name = `revert-${mergeSha.slice(0, 10)}-${randomBytes(4).toString("hex")}`;
    const dir = join(parent.real, name);
    const rel = join(bindingDirOf(binding.name), "held-out", name);
    let revertSha: string | undefined;
    try {
      const added = await port.step({
        repoDir,
        args: ["worktree", "add", "--quiet", "--detach", dir, tip],
      });
      if (added.code !== 0) {
        return refused({
          ok: false,
          code: "unsupported_host",
          message: "The base could not be checked out.",
        });
      }
      const at = { repoDir, worktree: dir };
      const reverted = await port.step({
        ...at,
        args: ["revert", "--no-edit", ...(parents.length > 1 ? ["-m", "1"] : []), mergeSha],
        identity: "crewhaus",
      });
      if (reverted.code !== 0) {
        await port.step({ ...at, args: ["revert", "--abort"] });
        return { state: "conflict", message: "The revert conflicts with the base." };
      }
      revertSha = await port.sha(at, "HEAD");
    } finally {
      await port.step({ repoDir, args: ["worktree", "remove", "--force", dir] });
      removeContainedDir(harnessDir, rel);
      await port.step({ repoDir, args: ["worktree", "prune"] });
    }
    if (revertSha === undefined) {
      return refused({
        ok: false,
        code: "unsupported_host",
        message: "The revert could not be read.",
      });
    }
    // The revert is exactly the merge's inverse, by its patch: nothing else rides along.
    const patchOf = async (from: string, to: string): Promise<string | undefined> => {
      const diff = await port.step({
        repoDir,
        args: ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", from, to],
      });
      if (diff.code !== 0) return undefined;
      if (diff.stdout === "") return "";
      const id = await port.step({ repoDir, args: ["patch-id", "--stable"], stdin: diff.stdout });
      return id.code === 0 ? (id.stdout.trim().split(/\s+/)[0] ?? undefined) : undefined;
    };
    const inverse = await patchOf(mergeSha, first);
    const made = await patchOf(`${revertSha}^`, revertSha);
    if (inverse === undefined || made === undefined || inverse !== made || made === "") {
      return { state: "conflict", message: "The revert is not exactly the merge's inverse." };
    }
    const values = [host.token];
    const body = revertBody({
      wi,
      pr: input.pr,
      mergeSha,
      failing: input.failing,
      ...(port.homeLink?.(wi) !== undefined ? { homeLink: port.homeLink?.(wi) as string } : {}),
    });
    const leaving = await port.leaves(body, host);
    if (leaving !== undefined || values.some((v) => v !== "" && body.includes(v))) {
      return refused(
        leaving ?? {
          ok: false,
          code: "egress_blocked",
          message: "The revert's text holds a credential.",
        },
      );
    }
    // The branch is this revert's own: a branch that holds something else is left alone.
    const remote = await port.step({
      repoDir,
      network: host,
      args: ["ls-remote", "--heads", host.url, `refs/heads/${branch}`],
      ...(signal !== undefined ? { signal } : {}),
    });
    if (remote.code !== 0) {
      return { state: "unknown", message: "The code host could not be read before the push." };
    }
    const remoteSha = remote.stdout.trim().split(/\s+/)[0] ?? "";
    const treeOf = async (sha: string): Promise<string | undefined> => {
      const tree = await port.step({
        repoDir,
        args: ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`],
      });
      const out = tree.stdout.trim();
      return tree.code === 0 && SHA_RE.test(out) ? out : undefined;
    };
    /**
     * The branch already holds exactly this revert: one commit whose only parent is the
     * base's tip and whose tree is the revert's.
     */
    const holdsThisRevert = async (sha: string, ours: string): Promise<boolean> => {
      if (!SHA_RE.test(sha) || !(await present(repoDir, sha))) return false;
      const line = (
        await port.step({ repoDir, args: ["rev-list", "--parents", "-n", "1", sha] })
      ).stdout
        .trim()
        .split(/\s+/);
      if (line.length !== 2 || line[0] !== sha || line[1] !== tip) return false;
      const theirs = await treeOf(sha);
      return theirs !== undefined && theirs === (await treeOf(ours));
    };
    if (
      remoteSha !== "" &&
      remoteSha !== revertSha &&
      !(await holdsThisRevert(remoteSha, revertSha))
    ) {
      return { state: "conflict", message: `${branch} already holds another change.` };
    }
    if (remoteSha === "") {
      const pushed = await port.step({
        repoDir,
        network: host,
        args: [
          "push",
          "--quiet",
          "--no-verify",
          `--force-with-lease=refs/heads/${branch}:`,
          host.url,
          `${revertSha}:refs/heads/${branch}`,
        ],
        ...(signal !== undefined ? { signal } : {}),
      });
      if (pushed.code !== 0)
        return { state: "unknown", message: "The revert's push did not finish." };
    }
    // The only head a revert is opened at: the revert made here, or the branch's own copy
    // of exactly it.
    const verified = remoteSha !== "" ? remoteSha : revertSha;
    const moved: RevertAnswer = {
      state: "conflict",
      message: `${branch}'s pull request is at another commit.`,
    };
    try {
      return await withPullsCall(call, async (c): Promise<RevertAnswer> => {
        const existing = await findPullByHead(c, host.repo, branch);
        // A pull request found by its head is this revert's only when it targets the base.
        if (existing.ok && existing.pull?.state === "open") {
          if (existing.pull.baseRef !== binding.base) {
            return {
              state: "conflict",
              message: `${branch} already has a pull request elsewhere.`,
            };
          }
          if (existing.pull.headSha !== verified) return moved;
          return { state: "opened", pr: existing.pull.number, headSha: verified, branch };
        }
        const made2 = await createPull(c, host.repo, {
          title: revertTitle(input.pr),
          head: branch,
          base: binding.base,
          body,
          draft: false,
        });
        if (made2.ok) {
          if (made2.pull.headSha !== verified) return moved;
          return { state: "opened", pr: made2.pull.number, headSha: verified, branch };
        }
        return { state: "unknown", message: "The revert's pull request could not be opened." };
      });
    } catch {
      return { state: "unknown", message: "The code host's answer to the revert was lost." };
    }
  }

  return { runHeldOutChecks, mergePullRequest, openRevert, withHost, withBinding };
}

/** A worktree's `.git` link, as text; `undefined` when it is not a plain file. */
function readLink(dir: string): string | undefined {
  try {
    return readRegularText(join(dir, ".git"), RECORD_MAX_BYTES, { followLinks: false });
  } catch {
    return undefined;
  }
}
