/**
 * `@crewhaus/tool-codehost/issues`: one GitHub issue for a caller outside the tools, over
 * the same `apiRequest` every tool here uses (the token as a header only, the byte cap, the
 * origin allow-list, the SSRF check on every hop, the redactor on the way back), through a
 * call context {@link withPullsCall} builds for one API origin alone.
 *
 * `IssueGet` makes its GitHub request through {@link fetchIssue}, so the tool and this
 * module send the same request. A number that names a pull request is refused: an issue's
 * reader is asked for an issue.
 */
import { type ApiResult, type CallCtx, apiRequest } from "./api";
import { CodehostPermissionError } from "./net";
import { type PullFailure, type RepoName, parseRepoName } from "./pulls";

/** One issue, as a caller outside the tools reads it. */
export type IssueInfo = {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly htmlUrl?: string;
  readonly state: "open" | "closed";
  readonly createdAt?: string;
  readonly updatedAt?: string;
  /** Always false: a pull request's number is refused. */
  readonly isPull: false;
};

/** The request `IssueGet` makes on GitHub: `GET <repo>/issues/<n>`. */
export function fetchIssue(c: CallCtx, repoPath: string, number: number): Promise<ApiResult> {
  return apiRequest(c, { method: "GET", path: `${repoPath}/issues/${number}` });
}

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

function repoPathOf(repo: RepoName): string {
  if (parseRepoName(`${repo.owner}/${repo.name}`) === undefined) {
    throw new CodehostPermissionError("a repository is owner/name");
  }
  return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
}

/** One issue of `repo`. A pull request's number, or an answer that is not an issue, is refused. */
export async function getIssue(
  c: CallCtx,
  repo: RepoName,
  number: number,
): Promise<{ readonly ok: true; readonly issue: IssueInfo } | PullFailure> {
  if (!Number.isSafeInteger(number) || number < 1) {
    return { ok: false, status: 0, message: "an issue is named by its number" };
  }
  const res = await fetchIssue(c, repoPathOf(repo), number);
  if (!res.ok) {
    const remaining = res.headers["x-ratelimit-remaining"];
    const limited = res.status === 429 || (res.status === 403 && remaining === "0");
    return {
      ok: false,
      status: res.status,
      message: `reading the issue: the host answered ${res.status}`,
      ...(limited ? { rateLimited: true as const } : {}),
    };
  }
  const r = rec(res.json);
  const got = r?.["number"];
  const title = str(r, "title");
  const state = str(r, "state");
  if (
    r === undefined ||
    got !== number ||
    title === undefined ||
    (state !== "open" && state !== "closed")
  ) {
    return { ok: false, status: res.status, message: "the host's answer is not an issue" };
  }
  if (r["pull_request"] !== undefined && r["pull_request"] !== null) {
    return { ok: false, status: res.status, message: `#${number} is a pull request, not an issue` };
  }
  const htmlUrl = str(r, "html_url");
  const createdAt = str(r, "created_at");
  const updatedAt = str(r, "updated_at");
  return {
    ok: true,
    issue: {
      number,
      title,
      body: str(r, "body") ?? "",
      state,
      ...(htmlUrl !== undefined ? { htmlUrl } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      isPull: false,
    },
  };
}
