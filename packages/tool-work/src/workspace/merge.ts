/**
 * What the publish engine does for a merge: the held-out checks on the merge result, the
 * merge itself at an exact head, and a revert. Each runs through the engine's own seam (the
 * same managed clone, credential provider, settings guard and check runner as a publish),
 * handed in as a port so the engine's own steps stay where they are.
 *
 * - {@link MergeOps.mergeChange} merges the base and the head in the managed clone
 *   (`git merge-tree --write-tree`), makes that tree a commit with a fixed identity and
 *   date, and reads what it changes from git: every path added, changed or removed, with its
 *   modes and its counted lines. It needs no check runner and runs nothing of the project's.
 * - {@link MergeOps.runHeldOutChecks} makes the same merge result and reads the same change. A
 *   change the owner's list does not cover (`mergeWaits`, `@crewhaus/ir`) runs nothing, writes
 *   nothing and records nothing. For any other it runs the declared checks and then the
 *   held-out ones, each list in a throwaway export of exactly that commit of its own, never in
 *   the agent's worktree. The
 *   clone's own files are read again before each export and before the results are
 *   recorded: once its `info/attributes` says anything, its configuration holds a key that
 *   is not one git writes or does not say it is bare, or a part git needs is missing, no
 *   further check runs and nothing is recorded. The clone's objects are shared with the
 *   agent's worktree, so every git call turns replace refs, grafts and shallow lists off,
 *   and a clone that holds one is refused before any call. Each export is removed
 *   afterwards, and a check that changed its git link or left a git directory in it fails.
 *   One workspace line records the results for that `{baseSha, headSha}` and that exact
 *   check list; with no check to run, nothing is recorded and nothing passes.
 * - {@link MergeOps.noteMergeFiles} keeps the names of the files that wait beside the item's
 *   check logs, for a reader who may see content, with the digest of the lists and limits they
 *   were put to, and removes them when nothing waits.
 * - {@link MergeOps.mergePullRequest} asks the host to merge at exactly `headSha` (the
 *   host's own `sha` check), with Home's own commit title and message (`mergeCommitText`) for a
 *   merge and a squash, and comments once from a closed template.
 * - {@link MergeOps.openRevert} reverts the whole merged pull request: one commit on the
 *   base's tip as the host reports it, made from git objects alone, with no checkout. It
 *   goes on only when the clone holds the merge commit and that tip, each as the commit its
 *   name says. It compares the revert with the merge's inverse, pushes it under a lease to
 *   a branch of its own and opens its pull request, with a body that names the work item
 *   and who asked. A pull request whose commits on the base cannot be told apart is left to
 *   a person.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type MergeFile,
  type MergeList,
  type MergeWait,
  type MergeWaitReason,
  mergeWaits,
} from "@crewhaus/ir";
import {
  type CallCtx,
  type MergeMethod,
  type MergePullInput,
  type RepoName,
  branchTip,
  commentOnPull,
  createPull,
  findPullByHead,
  getPull,
  mergePull,
  pullsOfCommit,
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
import { DIFF_MAX_CHARS, type GitCall, type NetworkGit, SHA_RE, exactPatch } from "./git";
import { mergeComment, mergeCommitText, revertBody, revertTitle } from "./pr-body";
import {
  JUDGED_BY,
  appendWorkspace,
  mergeFilesNote,
  removeCheckFile,
  removeContainedDir,
  writeCheckFile,
} from "./records";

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
       * one; `waits`: the owner's list does not cover the change), or why the result failed
       * without a failing check.
       */
      readonly why?:
        | "no-sandbox"
        | "sandbox-failed"
        | "conflict"
        | "export-changed"
        | "no-checks"
        | "waits";
      /** Why the change waits for a person, when it does. */
      readonly reason?: MergeWaitReason;
    }
  | MergeRefusal;

/** What a merge would change, as git says it at the two commits. */
export type MergeChange =
  | {
      readonly ok: true;
      readonly state: "read";
      /** Every path; a rename is one removed and one added. */
      readonly files: readonly MergeFile[];
      /** The lines added and removed, over the files git can count. */
      readonly lines: number;
    }
  | { readonly ok: true; readonly state: "conflict" }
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

/** The files that wait, and the {@link mergeJudgeDigest} of what they were put to. */
export type MergeFilesNote = {
  readonly files: MergeWait["files"];
  readonly judgedBy: string;
};

export type MergeOps = {
  mergeChange(
    wi: string,
    input: {
      readonly baseSha: string;
      readonly headSha: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<MergeChange>;
  /** Write the names of the files that wait at this head, and by what; with none, remove the note. */
  noteMergeFiles(wi: string, headSha: string, note: MergeFilesNote | undefined): void;
  runHeldOutChecks(
    wi: string,
    input: {
      readonly baseSha: string;
      readonly headSha: string;
      /** The held-out checks, after the binding's declared ones. */
      readonly extra: readonly (readonly string[])[];
      /** The files the owner lets a merge change, and the ones that wait although they do. */
      readonly mayChange: MergeList["mayChange"];
      readonly protectedPaths: MergeList["protectedPaths"];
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
      /** The pull request's title, for the commit a merge or a squash makes. */
      readonly title?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<MergeAnswer>;
  openRevert(
    wi: string,
    input: {
      readonly pr: number;
      readonly mergeSha: string;
      /** Whose revert it is, for the pull request's text: a rule's rollback, or a person's. */
      readonly by: "rule" | "person";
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

/** One path of `git diff-tree --raw`: its modes on both sides, and what became of it. */
const RAW_RE = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ [AMDT]$/;
/** One path of `--numstat`: its lines, or two dashes when git can't count them; then its name. */
const COUNT_RE = /^(?:(\d+)\t(\d+)|-\t-)\t([\s\S]+)$/;

/**
 * What `git diff-tree -r -z --raw --numstat` printed: a record and a path for every file, then a
 * count for every file, each ended by a NUL. `undefined` unless it reads to its end, with one
 * count for each record, in order, under the same name.
 */
export function readChange(
  text: string,
): { readonly files: readonly MergeFile[]; readonly lines: number } | undefined {
  if (text === "") return { files: [], lines: 0 };
  const said = text.split("\0");
  if (said.pop() !== "") return undefined;
  const raw: { readonly path: string; readonly before: string; readonly after: string }[] = [];
  let at = 0;
  for (; said[at]?.startsWith(":") === true; at += 2) {
    const modes = RAW_RE.exec(said[at] as string);
    const path = said[at + 1];
    if (modes === null || path === undefined) return undefined;
    raw.push({ path, before: modes[1] as string, after: modes[2] as string });
  }
  const counts = said.slice(at);
  if (counts.length !== raw.length) return undefined;
  let lines = 0;
  const files: MergeFile[] = [];
  for (const [i, file] of raw.entries()) {
    const count = COUNT_RE.exec(counts[i] as string);
    if (count === null || count[3] !== file.path) return undefined;
    const uncounted = count[1] === undefined;
    if (!uncounted) lines += Number(count[1]) + Number(count[2]);
    files.push(uncounted ? { ...file, uncounted } : file);
  }
  return Number.isSafeInteger(lines) ? { files, lines } : undefined;
}

/** What a waiting file's line in the private note says of it. */
function noteLine({ reason, cause }: MergeWait["files"][number]): string {
  switch (reason) {
    case "not_listed":
      return "not on the list";
    case "protected_path":
      return "always waits for a person";
    case "unusual_file":
      return "a symbolic link (a file that only points to another file), a submodule, or a file that isn't plain text or has an unusual name";
    case "test_or_setup":
      break;
  }
  switch (cause) {
    case "test":
      return "a test";
    case "check":
      return "a held-out check names it";
    case "own-check":
      return "a check names this file. To include it, write its whole path on the list, with no *";
    default:
      return "a * leaves this name out. To include it, write that folder or file name in full on the list";
  }
}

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

  /** The clone holds the commit, and what it holds hashes to that name: git checks it here. */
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

  /** The item's workspace, once the two SHAs are whole and its clone's own files are git's. */
  async function mergeableOf(
    wi: string,
    { baseSha, headSha }: Parameters<MergeOps["mergeChange"]>[1],
  ): Promise<ReturnType<typeof workspaceOf>> {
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
    return (await port.entryGuard(found.repoDir, found.binding)) ?? found;
  }

  /**
   * The merge result of a base and a head: one commit in the managed clone. Both commits are the
   * clone's, fetched and verified, before anything is merged.
   */
  async function mergeResultOf(
    { ws, binding, repoDir }: Exclude<ReturnType<typeof workspaceOf>, MergeRefusal>,
    { baseSha, headSha, signal }: Parameters<MergeOps["mergeChange"]>[1],
  ): Promise<
    | { readonly state: "made"; readonly tree: string; readonly commit: string }
    | { readonly state: "conflict" }
    | MergeRefusal
  > {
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
    if (merged.code === 1) return { state: "conflict" };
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
    return { state: "made", tree, commit };
  }

  /** What the merge result changes in its base, or a refusal when git did not say all of it. */
  async function changeOf(
    repoDir: string,
    baseSha: string,
    commit: string,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly files: readonly MergeFile[]; readonly lines: number } | MergeRefusal> {
    const said = await port.step({
      repoDir,
      args: [
        "diff-tree",
        "-r",
        "-z",
        "--raw",
        "--numstat",
        "--no-renames",
        "--no-abbrev",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=none",
        baseSha,
        commit,
      ],
      maxOutputChars: DIFF_MAX_CHARS,
      ...(signal !== undefined ? { signal } : {}),
    });
    const isWhole = said.code === 0 && !said.timedOut && !said.truncated;
    return (
      (isWhole ? readChange(said.stdout) : undefined) ?? {
        ok: false,
        code: "unsupported_host",
        message: "The merge result could not be compared with its base.",
      }
    );
  }

  async function mergeChange(
    wi: string,
    input: Parameters<MergeOps["mergeChange"]>[1],
  ): Promise<MergeChange> {
    assertHarnessCwd(harnessDir);
    const found = await mergeableOf(wi, input);
    if (isRefusal(found)) return found;
    const made = await mergeResultOf(found, input);
    if (isRefusal(made)) return made;
    if (made.state === "conflict") return { ok: true, state: "conflict" };
    const change = await changeOf(found.repoDir, input.baseSha, made.commit, input.signal);
    return isRefusal(change) ? change : { ok: true, state: "read", ...change };
  }

  function noteMergeFiles(wi: string, headSha: string, note: MergeFilesNote | undefined): void {
    if (!SHA_RE.test(headSha)) return;
    const name = mergeFilesNote(headSha);
    if (note === undefined || note.files.length === 0) {
      removeCheckFile(harnessDir, wi, name);
      return;
    }
    const lines = note.files.map(
      (file) => `${file.path.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?")}: ${noteLine(file)}`,
    );
    const text = `These files wait for a person:\n${lines.join("\n")}\n`;
    // Last, where a note that is cut to its size keeps it.
    writeCheckFile(harnessDir, wi, name, `${port.redact(text)}${JUDGED_BY}${note.judgedBy}\n`);
  }

  async function runHeldOutChecks(
    wi: string,
    input: Parameters<MergeOps["runHeldOutChecks"]>[1],
  ): Promise<HeldOutAnswer> {
    assertHarnessCwd(harnessDir);
    const { baseSha, headSha, signal } = input;
    const found = await mergeableOf(wi, input);
    if (isRefusal(found)) return found;
    const { ws, binding, repoDir } = found;
    const checks = [...binding.checks, ...input.extra].map((argv) => [...argv]);
    const checkSet = checkSetDigest(checks);
    const notRun = { ok: true, outcome: "not-run", results: [], checkSet } as const;
    // Nothing to run is never a result: no line is written, and nothing passes on it.
    if (checks.length === 0) return { ...notRun, why: "no-checks" };
    const made = await mergeResultOf(found, input);
    if (isRefusal(made)) return made;
    if (made.state === "conflict") return { ...notRun, why: "conflict" };
    const { tree, commit } = made;
    const change = await changeOf(repoDir, baseSha, commit, signal);
    if (isRefusal(change)) return change;
    // A change that waits for a person is told before anything of it is checked out or run.
    const waits = mergeWaits(change.files, {
      mayChange: input.mayChange,
      protectedPaths: input.protectedPaths,
      checks: binding.checks,
      heldOutChecks: input.extra,
    });
    if (waits !== undefined) return { ...notRun, why: "waits", reason: waits.reason };
    const runner = port.runner();
    if (runner === undefined) return { ...notRun, why: "no-sandbox" };
    const head10 = headSha.slice(0, 10);
    const results: HeldOutResult[] = [];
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
      // The clone's own files are read before each export.
      const still = await port.entryGuard(repoDir, binding);
      if (still !== undefined) return still;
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
          return { ...notRun, why: "no-sandbox" };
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
    if (why === "sandbox-failed") return { ...notRun, results, why };
    // Results count only when the clone's keys, attributes and parts read as they did at first.
    const after = await port.entryGuard(repoDir, binding);
    if (after !== undefined) return after;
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

  /**
   * What the host is asked to merge, and the text of the commit it makes: with the pull
   * request's title while that may leave, else without it.
   */
  async function mergeInputOf(
    wi: string,
    input: Parameters<MergeOps["mergePullRequest"]>[1],
    host: Parameters<typeof port.leaves>[1],
  ): Promise<MergePullInput | MergeRefusal> {
    const { method, headSha: sha } = input;
    if (method === "rebase") return { sha, method };
    const base = { method, pr: input.pr, by: input.by, wi };
    let said = mergeCommitText({
      ...base,
      ...(input.title !== undefined ? { title: input.title } : {}),
    });
    const stays = () => port.leaves(`${said.title}\n\n${said.message}`, host);
    if ((await stays()) !== undefined) {
      said = mergeCommitText(base);
      const refusal = await stays();
      if (refusal !== undefined) return refusal;
    }
    return { sha, method, ...said };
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
    const merge = await mergeInputOf(wi, input, host);
    if (isRefusal(merge)) return { state: "refused", refusal: merge };
    let answer: Awaited<ReturnType<typeof mergePull>>;
    try {
      answer = await withPullsCall(call, (c) => mergePull(c, host.repo, input.pr, merge));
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
    // The base's tip is the commit the host reports, read before the base is fetched, so what
    // lands meanwhile sits on top of it. Every step below uses that commit by its SHA.
    let hostTip: Awaited<ReturnType<typeof branchTip>>;
    try {
      hostTip = await withPullsCall(call, (c) => branchTip(c, host.repo, binding.base));
    } catch {
      return { state: "unknown", message: "The base could not be read." };
    }
    if (!hostTip.ok) return { state: "unknown", message: "The base could not be read." };
    const tip = hostTip.sha;
    const fetched = await port.fetchBase(binding, repoDir, host, signal);
    if (isRefusal(fetched)) return refused(fetched);
    if (!(await present(repoDir, tip))) {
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
    // Its parents say what is reverted, so they are read from that very commit.
    if (!(await present(repoDir, mergeSha))) {
      return { state: "unknown", message: "The merge commit could not be read." };
    }
    const branch = `${binding.branchPrefix}revert-${mergeSha.slice(0, 10)}`;
    const parents = (
      await port.step({ repoDir, args: ["rev-list", "--parents", "-n", "1", mergeSha] })
    ).stdout
      .trim()
      .split(/\s+/)
      .slice(1);
    const parent = parents[0];
    if (parent === undefined || !SHA_RE.test(parent)) {
      return refused({
        ok: false,
        code: "unsupported_host",
        message: "The merge commit has no parent to revert to.",
      });
    }
    /**
     * One change, as {@link exactPatch} reads it: `undefined` when it is empty, is too long
     * to read whole, or git could not say. Only two changes that were read are ever equal.
     */
    const patchOf = async (from: string, to: string): Promise<string | undefined> => {
      const diff = await port.step({
        repoDir,
        args: [
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          "--full-index",
          from,
          to,
        ],
        maxOutputChars: DIFF_MAX_CHARS,
      });
      return diff.code !== 0 || diff.truncated || diff.stdout === ""
        ? undefined
        : exactPatch(diff.stdout);
    };
    const treeOf = async (sha: string): Promise<string | undefined> => {
      const tree = await port.step({
        repoDir,
        args: ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`],
      });
      const out = tree.stdout.trim();
      return tree.code === 0 && SHA_RE.test(out) ? out : undefined;
    };

    /** A commit in the clone that holds `of`'s tree, on `on` when one is named; on no branch. */
    const holding = async (of: string, on?: string): Promise<string | undefined> => {
      const made = await port.step({
        repoDir,
        args: ["commit-tree", `${of}^{tree}`, ...(on !== undefined ? ["-p", on] : []), "-F", "-"],
        stdin: "Undo\n",
        identity: "crewhaus",
      });
      const out = made.stdout.trim();
      return made.code === 0 && SHA_RE.test(out) ? out : undefined;
    };
    /**
     * The tree of `merge` with everything between `from` and `head` taken out again:
     * `undefined` when that conflicts or git could not say.
     */
    const treeWithout = async (
      merge: string,
      from: string,
      head: string,
    ): Promise<string | undefined> => {
      const whole = await holding(head);
      const taken = whole === undefined ? undefined : await holding(merge, whole);
      const undone = whole === undefined ? undefined : await holding(from, whole);
      if (taken === undefined || undone === undefined) return undefined;
      const done = await port.step({
        repoDir,
        args: ["merge-tree", "--write-tree", "--no-messages", taken, undone],
      });
      const tree = done.stdout.split("\n")[0]?.trim() ?? "";
      return done.code === 0 && SHA_RE.test(tree) ? tree : undefined;
    };
    /**
     * Who wrote each commit after `from` up to `to`, when, and with what message: what a
     * rebase keeps. `undefined` when it was not read whole or there is none.
     */
    const authorship = async (from: string, to: string): Promise<string | undefined> => {
      const log = await port.step({
        repoDir,
        args: ["log", "-z", "--no-color", "--format=%an%n%ae%n%at%n%B", `${from}..${to}`],
      });
      if (log.code !== 0 || log.truncated || log.stdout === "") return undefined;
      return log.stdout
        .split("\0")
        .map((commit) => commit.trimEnd())
        .join("\0");
    };

    /**
     * The commit the base goes back to, for a merge commit with one parent and a pull
     * request that did not hold exactly one commit. Everything the pull request holds is
     * taken out of the merge commit, and what is left is compared, as a whole tree, with
     * the base one commit back (it was squashed) and as many commits back as the host
     * counts (it was rebased). Commits that were rebased are the pull request's own: they
     * keep its authors, dates and messages, and the host says the oldest came with it. Any
     * doubt is a conflict.
     */
    const firstOfSeveral = async (): Promise<string | RevertAnswer> => {
      const several: RevertAnswer = {
        state: "conflict",
        message:
          "The pull request merged as several commits. A person reverts it on the code host.",
      };
      const unread: RevertAnswer = {
        state: "unknown",
        message: "The pull request could not be read.",
      };
      const head = merged.headSha;
      if (!SHA_RE.test(head)) return unread;
      if (!(await present(repoDir, head))) {
        // By value: with no destination in the refspec, no ref of the clone is written.
        const got = await port.step({
          repoDir,
          network: host,
          args: [
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            "--no-recurse-submodules",
            host.url,
            `refs/pull/${input.pr}/head`,
          ],
          ...(signal !== undefined ? { signal } : {}),
        });
        if (got.steered === true) {
          return refused({
            ok: false,
            code: "unsupported_host",
            message: "The managed clone's settings changed while it was fetched.",
          });
        }
        if (!(await present(repoDir, head))) return unread;
      }
      // The branch itself was put on the base: its commits are not told from the base's own.
      const within = await port.step({
        repoDir,
        args: ["merge-base", "--is-ancestor", head, mergeSha],
      });
      if (within.code !== 1) return several;
      const met = await port.step({ repoDir, args: ["merge-base", parent, head] });
      const from = met.stdout.split("\n")[0]?.trim() ?? "";
      if (met.code !== 0 || !SHA_RE.test(from)) return several;
      const without = await treeWithout(mergeSha, from, head);
      if (without === undefined) return several;
      if (without === (await treeOf(parent))) return parent;
      const { commits } = merged;
      if (commits === undefined || commits < 2) return several;
      const start = await port.sha({ repoDir }, `${mergeSha}~${commits}`);
      const oldest = await port.sha({ repoDir }, `${mergeSha}~${commits - 1}`);
      if (start === undefined || oldest === undefined) return several;
      if (without !== (await treeOf(start))) return several;
      const own = await authorship(from, head);
      if (own === undefined || own !== (await authorship(start, mergeSha))) return several;
      let cameWith: Awaited<ReturnType<typeof pullsOfCommit>>;
      try {
        cameWith = await withPullsCall(call, (c) => pullsOfCommit(c, host.repo, oldest));
      } catch {
        return unread;
      }
      if (!cameWith.ok) return unread;
      return cameWith.numbers.includes(input.pr) ? start : several;
    };

    let first = parent;
    if (parents.length > 1) {
      if (parents.length !== 2 || parents[1] !== merged.headSha) {
        return {
          state: "conflict",
          message:
            "The merge commit is not the pull request's own. A person reverts it on the code host.",
        };
      }
    } else if (merged.commits !== 1) {
      const found = await firstOfSeveral();
      if (typeof found !== "string") return found;
      first = found;
    }
    // The revert, made from git objects alone: a commit that puts the first tree back on the
    // merge, merged with the base's tip, and the result as one commit on that tip.
    const unmade = refused({
      ok: false,
      code: "unsupported_host",
      message: "The revert could not be made.",
    });
    const undoSha = await holding(first, mergeSha);
    if (undoSha === undefined) return unmade;
    const result = await port.step({
      repoDir,
      args: ["merge-tree", "--write-tree", "--no-messages", tip, undoSha],
    });
    const tree = result.stdout.split("\n")[0]?.trim() ?? "";
    // A conflict still names the tree git wrote; an exit 1 with none is git failing.
    if (!SHA_RE.test(tree) || (result.code !== 0 && result.code !== 1)) return unmade;
    if (result.code === 1) {
      return { state: "conflict", message: "The revert conflicts with the base." };
    }
    const committed = await port.step({
      repoDir,
      args: ["commit-tree", tree, "-p", tip, "-F", "-"],
      stdin: `${revertTitle(input.pr)}\n\nThis reverts commit ${mergeSha}.\n`,
      identity: "crewhaus",
    });
    const revertSha = committed.stdout.trim();
    if (committed.code !== 0 || !SHA_RE.test(revertSha)) return unmade;
    // Before it is pushed, the revert is compared with the merge's inverse, by its patch.
    const inverse = await patchOf(mergeSha, first);
    if (inverse === undefined || inverse !== (await patchOf(tip, revertSha))) {
      return { state: "conflict", message: "The revert is not exactly the merge's inverse." };
    }
    const values = [host.token];
    const body = revertBody({
      wi,
      pr: input.pr,
      mergeSha,
      by: input.by,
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
    /** A commit's tree, parent and message: all of it but who made it and when. */
    const saidBy = async (sha: string): Promise<string | undefined> => {
      const read = await port.step({ repoDir, args: ["cat-file", "commit", sha] });
      if (read.code !== 0 || read.truncated) return undefined;
      const end = read.stdout.indexOf("\n\n");
      if (end === -1) return undefined;
      const headers = read.stdout.slice(0, end).split("\n");
      return [
        ...headers.filter((line) => !/^(?:author|committer) /.test(line)),
        read.stdout.slice(end),
      ].join("\n");
    };
    /**
     * The branch already holds exactly this revert: one commit whose only parent is the
     * base's tip, whose tree is the revert's and whose message is the one written here.
     */
    const holdsThisRevert = async (sha: string, ours: string): Promise<boolean> => {
      if (!SHA_RE.test(sha) || !(await present(repoDir, sha))) return false;
      const line = (
        await port.step({ repoDir, args: ["rev-list", "--parents", "-n", "1", sha] })
      ).stdout
        .trim()
        .split(/\s+/);
      if (line.length !== 2 || line[0] !== sha || line[1] !== tip) return false;
      const theirs = await saidBy(sha);
      return theirs !== undefined && theirs === (await saidBy(ours));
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

  return {
    mergeChange,
    noteMergeFiles,
    runHeldOutChecks,
    mergePullRequest,
    openRevert,
    withHost,
    withBinding,
  };
}

/** A worktree's `.git` link, as text; `undefined` when it is not a plain file. */
function readLink(dir: string): string | undefined {
  try {
    return readRegularText(join(dir, ".git"), RECORD_MAX_BYTES, { followLinks: false });
  } catch {
    return undefined;
  }
}
