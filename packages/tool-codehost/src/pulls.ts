/**
 * `@crewhaus/tool-codehost/pulls`: a GitHub repository's pull requests for a caller
 * outside the tools, over the same `apiRequest` every tool here uses (the token as a
 * header only, the byte cap, the origin allow-list, the SSRF check on every hop, the
 * redactor on the way back). The steward workspace engine publishes through it.
 *
 * - {@link findPullByHead}, {@link createPull}, {@link updatePull}, {@link getPull},
 *   {@link pullReview}, {@link listBaseCommits}, {@link mergePull}, {@link pullFiles},
 *   {@link pullCommits}, {@link commitChecks}, {@link pullsOfCommit}, {@link branchTip}, {@link branchRules} and {@link commentOnPull}
 *   each take a {@link CallCtx}, which {@link withPullsCall} builds for one API origin
 *   alone.
 * - A second create for one head answers `{exists: true}`: the 422 GitHub sends then is
 *   an answer, and the caller looks the pull request up.
 * - `getPull` sends an `If-None-Match` validator and answers `notModified` on a 304; a
 *   403 with no requests left, or a 429, answers `rateLimited` with the wait the host
 *   asked for.
 * - {@link mergePull} sends the caller's own commit title and message with a merge and a squash,
 *   and refuses a text that would make the host skip its checks ({@link skipsChecks}).
 *
 * `PrCreate`, `PrUpdate` and `PrGet` make their GitHub requests through
 * {@link postPull}, {@link patchPull} and {@link fetchPull}, so the tools and this module
 * send the same requests.
 */
import { type ApiResult, type CallCtx, apiRequest, normalizeBaseUrl } from "./api";

export type { CallCtx } from "./api";
import {
  CodehostPermissionError,
  buildCodehostConfig,
  canonicalizeOrigin,
  redactorFor,
  startDeadline,
} from "./net";
import { skipsChecks } from "./skip-words";

export { skipsChecks, withoutSkipWords } from "./skip-words";

/** A GitHub repository, `owner/name`. */
export type RepoName = { readonly owner: string; readonly name: string };

const OWNER_RE = /^[A-Za-z0-9-]{1,39}$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

/** `owner/name` as a repository, or `undefined` when it is not one. */
export function parseRepoName(text: string): RepoName | undefined {
  const [owner, name, ...rest] = text.split("/");
  if (rest.length > 0 || owner === undefined || name === undefined) return undefined;
  if (!OWNER_RE.test(owner) || !NAME_RE.test(name) || name === "." || name === "..") {
    return undefined;
  }
  return { owner, name };
}

function repoPathOf(repo: RepoName): string {
  if (parseRepoName(`${repo.owner}/${repo.name}`) === undefined) {
    throw new CodehostPermissionError("a repository is owner/name");
  }
  return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
}

/** The request `PrCreate` makes on GitHub: `POST <repo>/pulls`. */
export function postPull(
  c: CallCtx,
  repoPath: string,
  body: Readonly<Record<string, unknown>>,
): Promise<ApiResult> {
  return apiRequest(c, { method: "POST", path: `${repoPath}/pulls`, body });
}

/** The request `PrUpdate` makes on GitHub for its core fields: `PATCH <repo>/pulls/<n>`. */
export function patchPull(
  c: CallCtx,
  repoPath: string,
  number: number,
  body: Readonly<Record<string, unknown>>,
): Promise<ApiResult> {
  return apiRequest(c, { method: "PATCH", path: `${repoPath}/pulls/${number}`, body });
}

/** The request `PrGet` makes on GitHub: `GET <repo>/pulls/<n>`. */
export function fetchPull(
  c: CallCtx,
  repoPath: string,
  number: number,
  ifNoneMatch?: string,
): Promise<ApiResult> {
  return apiRequest(c, {
    method: "GET",
    path: `${repoPath}/pulls/${number}`,
    ...(ifNoneMatch !== undefined ? { ifNoneMatch } : {}),
  });
}

/** A pull request, as a caller decides on it. */
export type PullInfo = {
  readonly number: number;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly draft: boolean;
  readonly title?: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly mergeSha?: string;
  readonly mergedAt?: string;
  readonly url?: string;
  /**
   * GitHub's `mergeable_state` (`clean`, `blocked`, `behind`, `dirty`, `unstable`, …), as
   * it last computed it. Absent when the answer did not carry it.
   */
  readonly mergeableState?: string;
  /** The base SHA the pull request records: what it was compared against, never the tip. */
  readonly baseSha?: string;
  /** How many commits it holds. A read of one pull request carries it; a list does not. */
  readonly commits?: number;
};

/** A request the host refused, or one that could not be read. */
export type PullFailure = {
  readonly ok: false;
  readonly status: number;
  readonly message: string;
  /** The host asked the caller to wait: a 429, or a 403 with no requests left. */
  readonly rateLimited?: true;
  /** How long it asked to wait, when it said. */
  readonly retryAfterMs?: number;
};

type Rec = Readonly<Record<string, unknown>>;

function rec(value: unknown): Rec | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Rec)
    : undefined;
}

function str(r: Rec | undefined, key: string): string | undefined {
  const value = r?.[key];
  return typeof value === "string" ? value : undefined;
}

/** A pull request record, or `undefined` when the answer is not one. */
export function pullInfoOf(raw: unknown): PullInfo | undefined {
  const r = rec(raw);
  const number = r?.["number"];
  const head = rec(r?.["head"]);
  const base = rec(r?.["base"]);
  const state = str(r, "state");
  const title = str(r, "title");
  const headRef = str(head, "ref");
  const headSha = str(head, "sha");
  const baseRef = str(base, "ref");
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    (state !== "open" && state !== "closed") ||
    headRef === undefined ||
    headSha === undefined ||
    baseRef === undefined
  ) {
    return undefined;
  }
  const mergedAt = str(r, "merged_at");
  const mergeSha = str(r, "merge_commit_sha");
  const url = str(r, "html_url");
  const mergeableState = str(r, "mergeable_state");
  const baseSha = str(base, "sha");
  const commits = r?.["commits"];
  return {
    number,
    state,
    merged: r?.["merged"] === true || mergedAt !== undefined,
    draft: r?.["draft"] === true,
    ...(title !== undefined ? { title } : {}),
    headRef,
    headSha,
    baseRef,
    ...(mergeSha !== undefined ? { mergeSha } : {}),
    ...(mergedAt !== undefined ? { mergedAt } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(mergeableState !== undefined && /^[a-z_]{1,32}$/.test(mergeableState)
      ? { mergeableState }
      : {}),
    ...(baseSha !== undefined && SHA_TEXT_RE.test(baseSha) ? { baseSha } : {}),
    ...(typeof commits === "number" && Number.isSafeInteger(commits) && commits >= 0
      ? { commits }
      : {}),
  };
}

/** A full commit SHA, as a host spells one. */
const SHA_TEXT_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function failure(res: ApiResult, what: string): PullFailure {
  const remaining = res.headers["x-ratelimit-remaining"];
  const limited = res.status === 429 || (res.status === 403 && remaining === "0");
  const retryAfter = Number.parseInt(res.headers["retry-after"] ?? "", 10);
  return {
    ok: false,
    status: res.status,
    message: `${what}: the host answered ${res.status}`,
    ...(limited ? { rateLimited: true as const } : {}),
    ...(limited && Number.isFinite(retryAfter) && retryAfter >= 0
      ? { retryAfterMs: retryAfter * 1000 }
      : {}),
  };
}

/**
 * The pull request whose head is `branch` in `repo` itself (not a fork), open or closed:
 * `GET <repo>/pulls?head=<owner>:<branch>&state=all`. `pull` is absent when there is none.
 */
export async function findPullByHead(
  c: CallCtx,
  repo: RepoName,
  branch: string,
): Promise<{ readonly ok: true; readonly pull?: PullInfo } | PullFailure> {
  const res = await apiRequest(c, {
    method: "GET",
    path: `${repoPathOf(repo)}/pulls`,
    query: { head: `${repo.owner}:${branch}`, state: "all", per_page: 10 },
  });
  if (!res.ok) return failure(res, "listing pull requests");
  const list = Array.isArray(res.json) ? res.json : [];
  const pulls = list
    .map(pullInfoOf)
    .filter((p): p is PullInfo => p !== undefined && p.headRef === branch)
    .sort((a, b) => b.number - a.number);
  const open = pulls.find((p) => p.state === "open");
  const pull = open ?? pulls[0];
  return pull === undefined ? { ok: true } : { ok: true, pull };
}

/** Open a pull request. A second one for the same head answers `{exists: true}`. */
export async function createPull(
  c: CallCtx,
  repo: RepoName,
  input: {
    readonly title: string;
    readonly head: string;
    readonly base: string;
    readonly body: string;
    readonly draft: boolean;
  },
): Promise<
  | { readonly ok: true; readonly pull: PullInfo }
  | { readonly ok: false; readonly exists: true }
  | PullFailure
> {
  const res = await postPull(c, repoPathOf(repo), {
    title: input.title,
    head: input.head,
    base: input.base,
    body: input.body,
    draft: input.draft,
  });
  if (res.status === 422 && /already exists/i.test(res.text)) return { ok: false, exists: true };
  if (!res.ok) return failure(res, "opening the pull request");
  const pull = pullInfoOf(res.json);
  return pull === undefined
    ? { ok: false, status: res.status, message: "the host's answer is not a pull request" }
    : { ok: true, pull };
}

/** Change a pull request's title, body, base or state. */
export async function updatePull(
  c: CallCtx,
  repo: RepoName,
  number: number,
  input: {
    readonly title?: string;
    readonly body?: string;
    readonly base?: string;
    readonly state?: "open" | "closed";
  },
): Promise<{ readonly ok: true; readonly pull: PullInfo } | PullFailure> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) if (value !== undefined) body[key] = value;
  const res = await patchPull(c, repoPathOf(repo), number, body);
  if (!res.ok) return failure(res, "updating the pull request");
  const pull = pullInfoOf(res.json);
  return pull === undefined
    ? { ok: false, status: res.status, message: "the host's answer is not a pull request" }
    : { ok: true, pull };
}

/** One pull request, or `notModified` when the validator still holds. */
export async function getPull(
  c: CallCtx,
  repo: RepoName,
  number: number,
  opts: { readonly etag?: string } = {},
): Promise<
  | { readonly ok: true; readonly notModified: true }
  | { readonly ok: true; readonly pull: PullInfo; readonly etag?: string }
  | PullFailure
> {
  const res = await fetchPull(c, repoPathOf(repo), number, opts.etag);
  if (res.status === 304) return { ok: true, notModified: true };
  if (!res.ok) return failure(res, "reading the pull request");
  const pull = pullInfoOf(res.json);
  if (pull === undefined) {
    return { ok: false, status: res.status, message: "the host's answer is not a pull request" };
  }
  const etag = res.headers["etag"];
  return { ok: true, pull, ...(etag !== undefined ? { etag } : {}) };
}

/**
 * Where a pull request's reviews stand: `changes-requested` when any reviewer's latest
 * review asks for changes, else `approved` when one approved, else nothing to say.
 */
export async function pullReview(
  c: CallCtx,
  repo: RepoName,
  number: number,
): Promise<
  { readonly ok: true; readonly review?: "approved" | "changes-requested" } | PullFailure
> {
  const res = await apiRequest(c, {
    method: "GET",
    path: `${repoPathOf(repo)}/pulls/${number}/reviews`,
    query: { per_page: 100 },
  });
  if (!res.ok) return failure(res, "reading the reviews");
  const latest = new Map<string, string>();
  for (const raw of Array.isArray(res.json) ? res.json : []) {
    const r = rec(raw);
    const who = str(rec(r?.["user"]), "login");
    const state = str(r, "state");
    if (who === undefined || (state !== "APPROVED" && state !== "CHANGES_REQUESTED")) continue;
    latest.set(who, state);
  }
  const states = [...latest.values()];
  if (states.includes("CHANGES_REQUESTED")) return { ok: true, review: "changes-requested" };
  if (states.includes("APPROVED")) return { ok: true, review: "approved" };
  return { ok: true };
}

/** One commit on a branch: its SHA and its message. */
export type CommitLine = { readonly sha: string; readonly message: string };

/** The rows of a list of commits that carry both; any other is left out. */
function commitLinesOf(json: unknown): CommitLine[] {
  const commits: CommitLine[] = [];
  for (const raw of Array.isArray(json) ? json : []) {
    const r = rec(raw);
    const sha = str(r, "sha");
    const message = str(rec(r?.["commit"]), "message");
    if (sha !== undefined && message !== undefined) commits.push({ sha, message });
  }
  return commits;
}

/** The newest commits on `sha` (a branch) since a time: `GET <repo>/commits?sha&since`. */
export async function listBaseCommits(
  c: CallCtx,
  repo: RepoName,
  opts: { readonly sha: string; readonly since?: string },
): Promise<{ readonly ok: true; readonly commits: readonly CommitLine[] } | PullFailure> {
  const res = await apiRequest(c, {
    method: "GET",
    path: `${repoPathOf(repo)}/commits`,
    query: {
      sha: opts.sha,
      ...(opts.since !== undefined ? { since: opts.since } : {}),
      per_page: 100,
    },
  });
  if (!res.ok) return failure(res, "listing commits");
  return { ok: true, commits: commitLinesOf(res.json) };
}

// ---------------------------------------------------------------------------
// Merging, and what a merge is decided on
// ---------------------------------------------------------------------------

/** How a pull request is merged. */
export type MergeMethod = "merge" | "squash" | "rebase";

/**
 * A merge at exactly `sha`. A `merge` and a `squash` make a commit of their own, so they carry
 * its title and message; a `rebase` lands the author's commits as they are and takes neither.
 */
export type MergePullInput =
  | {
      readonly sha: string;
      readonly method: "merge" | "squash";
      readonly title: string;
      readonly message: string;
    }
  | { readonly sha: string; readonly method: "rebase" };

/** Why a merge's own commit text is not sent, or `undefined`. */
function mergeTextProblem(input: MergePullInput): string | undefined {
  if (input.method === "rebase") return undefined;
  if (input.title.trim() === "" || input.message.trim() === "") {
    return "merging: the merge's commit needs a title and a message";
  }
  return skipsChecks(`${input.title}\n\n${input.message}`)
    ? "merging: the merge's commit text tells the host to skip its checks"
    : undefined;
}

/**
 * Merge a pull request at exactly `sha`: `PUT <repo>/pulls/<n>/merge` with `sha`,
 * `merge_method` and, for a merge or a squash, `commit_title` and `commit_message`. A text that
 * is empty, or would make the host skip its checks, is refused before any request. The host checks the head itself, so a head that moved answers
 * `head-moved` (409) and nothing is merged; a pull request the host will not merge (a
 * required review, a failing required check, a conflict) answers `not-mergeable` (405).
 */
export async function mergePull(
  c: CallCtx,
  repo: RepoName,
  number: number,
  input: MergePullInput,
): Promise<
  | { readonly ok: true; readonly merged: true; readonly sha: string }
  | {
      readonly ok: false;
      readonly refused: "head-moved" | "not-mergeable";
      readonly status: number;
    }
  | PullFailure
> {
  if (!SHA_TEXT_RE.test(input.sha)) {
    return { ok: false, status: 0, message: "merging: the head is not a full SHA" };
  }
  const problem = mergeTextProblem(input);
  if (problem !== undefined) return { ok: false, status: 0, message: problem };
  const res = await apiRequest(c, {
    method: "PUT",
    path: `${repoPathOf(repo)}/pulls/${number}/merge`,
    body: {
      sha: input.sha,
      merge_method: input.method,
      ...(input.method !== "rebase"
        ? { commit_title: input.title, commit_message: input.message }
        : {}),
    },
  });
  if (res.status === 409) return { ok: false, refused: "head-moved", status: 409 };
  if (res.status === 405) return { ok: false, refused: "not-mergeable", status: 405 };
  if (!res.ok) return failure(res, "merging the pull request");
  const body = rec(res.json);
  const sha = str(body, "sha");
  if (body?.["merged"] !== true || sha === undefined || !SHA_TEXT_RE.test(sha)) {
    return { ok: false, status: res.status, message: "merging: the host's answer is not a merge" };
  }
  return { ok: true, merged: true, sha };
}

/** One file a pull request changes: its path and its counts. */
export type PullFile = {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
};

/** The most files read from one pull request; past it the list is not complete. */
export const PULL_FILES_MAX = 3000;

/** The most pages read from one list of a commit's checks; past it the read is not complete. */
export const COMMIT_CHECKS_PAGES_MAX = 10;

/**
 * The files a pull request changes, page by page, at most {@link PULL_FILES_MAX}.
 * `complete: false` when there were more, so a caller that needs every path treats the
 * answer as unknown.
 */
export async function pullFiles(
  c: CallCtx,
  repo: RepoName,
  number: number,
): Promise<
  | { readonly ok: true; readonly files: readonly PullFile[]; readonly complete: boolean }
  | PullFailure
> {
  const files: PullFile[] = [];
  for (let page = 1; ; page += 1) {
    const res = await apiRequest(c, {
      method: "GET",
      path: `${repoPathOf(repo)}/pulls/${number}/files`,
      query: { per_page: 100, page },
    });
    if (!res.ok) return failure(res, "listing the changed files");
    const list = Array.isArray(res.json) ? res.json : [];
    for (const raw of list) {
      const r = rec(raw);
      const path = str(r, "filename");
      const additions = r?.["additions"];
      const deletions = r?.["deletions"];
      if (path === undefined) continue;
      files.push({
        path,
        additions: typeof additions === "number" && additions >= 0 ? additions : 0,
        deletions: typeof deletions === "number" && deletions >= 0 ? deletions : 0,
      });
      const previous = str(r, "previous_filename");
      if (previous !== undefined) files.push({ path: previous, additions: 0, deletions: 0 });
    }
    if (files.length >= PULL_FILES_MAX) return { ok: true, files, complete: false };
    if (list.length < 100) return { ok: true, files, complete: true };
  }
}

/** The most commits a host lists for one pull request; at that many the list is not complete. */
export const PULL_COMMITS_MAX = 250;

/**
 * The commits a pull request holds, oldest first, page by page. `complete: false` at
 * {@link PULL_COMMITS_MAX}, where the host stops listing them, and when a row can't be read.
 */
export async function pullCommits(
  c: CallCtx,
  repo: RepoName,
  number: number,
): Promise<
  | { readonly ok: true; readonly commits: readonly CommitLine[]; readonly complete: boolean }
  | PullFailure
> {
  const commits: CommitLine[] = [];
  let rows = 0;
  for (let page = 1; ; page += 1) {
    const res = await apiRequest(c, {
      method: "GET",
      path: `${repoPathOf(repo)}/pulls/${number}/commits`,
      query: { per_page: 100, page },
    });
    if (!res.ok) return failure(res, "listing the pull request's commits");
    if (!Array.isArray(res.json)) return { ok: true, commits, complete: false };
    rows += res.json.length;
    commits.push(...commitLinesOf(res.json));
    if (rows >= PULL_COMMITS_MAX) return { ok: true, commits, complete: false };
    if (res.json.length < 100) return { ok: true, commits, complete: commits.length === rows };
  }
}

/**
 * One check on a commit, as {@link commitChecks} reads it: the shape a rollup verdict
 * takes, with the check's name when it is plain words.
 */
export type CommitCheck = {
  readonly conclusion?: string;
  readonly state?: string;
  readonly name?: string;
};

/** A check's name as a caller may repeat it: plain words, bounded. */
const CHECK_NAME_RE = /^[A-Za-z0-9 ._:/()-]{1,60}$/;

const named = (name: string | undefined): { readonly name?: string } =>
  name !== undefined && CHECK_NAME_RE.test(name) ? { name } : {};

/**
 * Every check on a commit: its check runs (a finished one by its conclusion, uppercased;
 * a queued or running one as `PENDING`), its combined status's contexts (by state,
 * uppercased) and, when the commit has any status, the combined state itself, so a
 * failure there fails the rollup. Both lists are read page by page until as many different
 * rows were read, by their `id`, as `total_count` says there are: a row listed twice counts
 * once, and one with no `id` does not count. A read that does not reach it (a short page, a
 * missing or malformed `total_count`, or more than {@link COMMIT_CHECKS_PAGES_MAX} pages)
 * answers
 * `complete: false` and carries one more `PENDING` check, so a rollup of the list is
 * pending at best and never a success. A rollup reads them fail-closed.
 */
export async function commitChecks(
  c: CallCtx,
  repo: RepoName,
  sha: string,
): Promise<
  | { readonly ok: true; readonly checks: readonly CommitCheck[]; readonly complete: boolean }
  | PullFailure
> {
  if (!SHA_TEXT_RE.test(sha)) {
    return { ok: false, status: 0, message: "reading checks: the commit is not a full SHA" };
  }
  const checks: CommitCheck[] = [];
  /** One list, every page of it: whether it reached its `total_count`, and its first page. */
  const readAll = async (
    path: string,
    key: string,
    what: string,
    each: (raw: unknown) => void,
    absentIsEmpty: boolean,
  ): Promise<{ readonly complete: boolean; readonly first?: Rec } | PullFailure> => {
    const ids = new Set<number>();
    let first: Rec | undefined;
    for (let page = 1; page <= COMMIT_CHECKS_PAGES_MAX; page += 1) {
      const res = await apiRequest(c, { method: "GET", path, query: { per_page: 100, page } });
      if (!res.ok) {
        if (absentIsEmpty && page === 1 && res.status === 404) return { complete: true };
        return failure(res, what);
      }
      const body = rec(res.json);
      if (page === 1) first = body;
      const raw = body?.["total_count"];
      const total =
        typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
      const list = body?.[key];
      const rows = Array.isArray(list) ? list : [];
      for (const row of rows) {
        each(row);
        const id = rec(row)?.["id"];
        if (typeof id === "number" && Number.isSafeInteger(id)) ids.add(id);
      }
      if (total === undefined) return { complete: false, ...(first ? { first } : {}) };
      if (ids.size >= total) return { complete: true, ...(first ? { first } : {}) };
      if (rows.length < 100) return { complete: false, ...(first ? { first } : {}) };
    }
    return { complete: false, ...(first ? { first } : {}) };
  };
  const base = `${repoPathOf(repo)}/commits/${sha}`;
  const runs = await readAll(
    `${base}/check-runs`,
    "check_runs",
    "reading the check runs",
    (raw) => {
      const r = rec(raw);
      const status = str(r, "status");
      const conclusion = str(r, "conclusion");
      const name = named(str(r, "name"));
      if (status === "completed" && conclusion !== undefined) {
        checks.push({ conclusion: conclusion.toUpperCase(), ...name });
      } else checks.push({ state: "PENDING", ...name });
    },
    false,
  );
  if ("ok" in runs) return runs;
  const statuses = await readAll(
    `${base}/status`,
    "statuses",
    "reading the statuses",
    (raw) => {
      const state = str(rec(raw), "state");
      checks.push({
        state: (state ?? "PENDING").toUpperCase(),
        ...named(str(rec(raw), "context")),
      });
    },
    true,
  );
  if ("ok" in statuses) return statuses;
  // The combined state holds for every context, read or not. A commit with no status at
  // all reads `pending` there, so it counts only when the commit has one.
  const count = statuses.first?.["total_count"];
  if (typeof count === "number" && count > 0) {
    checks.push({ state: (str(statuses.first, "state") ?? "PENDING").toUpperCase() });
  }
  const complete = runs.complete && statuses.complete;
  if (!complete) checks.push({ state: "PENDING" });
  return { ok: true, checks, complete };
}

/**
 * The pull requests that brought a commit to the default branch, by number:
 * `GET <repo>/commits/<sha>/pulls`. For a commit that is on another branch only, GitHub
 * lists the open ones that hold it.
 */
export async function pullsOfCommit(
  c: CallCtx,
  repo: RepoName,
  sha: string,
): Promise<{ readonly ok: true; readonly numbers: readonly number[] } | PullFailure> {
  if (!SHA_TEXT_RE.test(sha)) {
    return { ok: false, status: 0, message: "reading a commit: it is not a full SHA" };
  }
  const res = await apiRequest(c, {
    method: "GET",
    path: `${repoPathOf(repo)}/commits/${sha}/pulls`,
    query: { per_page: 100 },
  });
  if (!res.ok) return failure(res, "reading a commit's pull requests");
  const numbers: number[] = [];
  for (const raw of Array.isArray(res.json) ? res.json : []) {
    const number = rec(raw)?.["number"];
    if (typeof number === "number" && Number.isSafeInteger(number)) numbers.push(number);
  }
  return { ok: true, numbers };
}

/** The SHA a branch points at now: `GET <repo>/branches/<branch>`. */
export async function branchTip(
  c: CallCtx,
  repo: RepoName,
  branch: string,
): Promise<{ readonly ok: true; readonly sha: string } | PullFailure> {
  const res = await apiRequest(c, {
    method: "GET",
    path: `${repoPathOf(repo)}/branches/${encodeURIComponent(branch)}`,
  });
  if (!res.ok) return failure(res, "reading the branch");
  const sha = str(rec(rec(res.json)?.["commit"]), "sha");
  return sha !== undefined && SHA_TEXT_RE.test(sha)
    ? { ok: true, sha }
    : { ok: false, status: res.status, message: "reading the branch: no commit in the answer" };
}

/** One rule a branch is under, as a merge decides on it. */
export type BranchRule = {
  readonly type: string;
  /** For `pull_request`: how many approving reviews a merge needs. */
  readonly requiredReviews?: number;
};

/**
 * The rules that apply to a branch: `GET <repo>/rules/branches/<branch>`, readable with
 * read access (never an administration endpoint).
 */
export async function branchRules(
  c: CallCtx,
  repo: RepoName,
  branch: string,
): Promise<{ readonly ok: true; readonly rules: readonly BranchRule[] } | PullFailure> {
  const res = await apiRequest(c, {
    method: "GET",
    path: `${repoPathOf(repo)}/rules/branches/${encodeURIComponent(branch)}`,
    query: { per_page: 100 },
  });
  if (!res.ok) return failure(res, "reading the branch's rules");
  const rules: BranchRule[] = [];
  for (const raw of Array.isArray(res.json) ? res.json : []) {
    const r = rec(raw);
    const type = str(r, "type");
    if (type === undefined || !/^[a-z_]{1,64}$/.test(type)) continue;
    const reviews = rec(r?.["parameters"])?.["required_approving_review_count"];
    rules.push({
      type,
      ...(typeof reviews === "number" && Number.isSafeInteger(reviews) && reviews >= 0
        ? { requiredReviews: reviews }
        : {}),
    });
  }
  return { ok: true, rules };
}

/** Add one comment to a pull request: `POST <repo>/issues/<n>/comments`. */
export async function commentOnPull(
  c: CallCtx,
  repo: RepoName,
  number: number,
  body: string,
): Promise<{ readonly ok: true } | PullFailure> {
  const res = await apiRequest(c, {
    method: "POST",
    path: `${repoPathOf(repo)}/issues/${number}/comments`,
    body: { body },
  });
  return res.ok ? { ok: true } : failure(res, "commenting on the pull request");
}

/** What {@link withPullsCall} needs: one API origin, its token and how long the call may take. */
export type PullsCallOptions = {
  /** The API root, such as `https://api.github.com`. Its origin is the only one allowed. */
  readonly apiBase: string;
  readonly token: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** The binding declared its host private: admit a loopback host, and only that. */
  readonly allowLoopback?: boolean;
  readonly maxBytes?: number;
};

/**
 * Run `fn` with a call context for one GitHub API origin: the allow-list holds that origin
 * alone, the token goes to it alone, and the deadline is cancelled when `fn` ends.
 */
export async function withPullsCall<T>(
  opts: PullsCallOptions,
  fn: (c: CallCtx) => Promise<T>,
): Promise<T> {
  const baseUrl = normalizeBaseUrl(opts.apiBase);
  const origin = canonicalizeOrigin(baseUrl);
  const deadline = startDeadline(opts.timeoutMs, opts.signal);
  const c: CallCtx = {
    cfg: buildCodehostConfig({ allowedOrigins: [origin], host: "github" }),
    host: "github",
    baseUrl,
    token: opts.token,
    tokenOrigin: origin,
    deadline,
    maxBytes: opts.maxBytes ?? 1024 * 1024,
    redact: redactorFor(opts.token),
    ...(opts.allowLoopback === true ? { allowLoopback: true as const } : {}),
  };
  try {
    return await fn(c);
  } finally {
    deadline.cancel();
  }
}
