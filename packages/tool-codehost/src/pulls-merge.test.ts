/**
 * `./pulls`' merge calls against a real server on 127.0.0.1: the merge sends the exact head
 * and the method, a moved head and a pull request the host will not merge are answers of
 * their own, the changed files are read page by page, every check on a commit is read in a
 * rollup's terms (every page of both lists, or a pending answer), and a branch's tip, its
 * rules and a comment each take one request.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { __setPrivateHostsAllowedForTest } from "./net";
import {
  COMMIT_CHECKS_PAGES_MAX,
  type CommitCheck,
  branchRules,
  branchTip,
  commentOnPull,
  commitChecks,
  mergePull,
  pullCommits,
  pullFiles,
  withPullsCall,
} from "./pulls";

const TOKEN = ["fake", "merge", "token"].join("-");
const REPO = { owner: "acme", name: "app" };
const HEAD = "a".repeat(40);
const MOVED = "b".repeat(40);
const MERGED = "c".repeat(40);

let server: ReturnType<typeof Bun.serve>;
const bodies: Record<string, unknown>[] = [];
const requests: string[] = [];
let mergeable = true;
let fileCount = 0;
let commitCount = 0;
let unreadCommit: number | undefined;

/**
 * What a commit's two check lists hold. `total` is the `total_count` sent (`null` sends
 * none; absent, the list's length); `state` is the combined status's own state.
 */
type CheckLists = {
  runs: Record<string, unknown>[];
  runsTotal?: number | null;
  statuses: Record<string, unknown>[];
  statusesTotal?: number | null;
  state?: string;
};
const firstChecks = (): CheckLists => ({
  runs: [
    { id: 1, status: "completed", conclusion: "skipped" },
    { id: 2, status: "queued", conclusion: null },
    { id: 3, status: "completed", conclusion: "success" },
  ],
  statuses: [{ id: 1, state: "failure" }],
  state: "failure",
});
let lists: CheckLists = firstChecks();
/** What changes on the host once the first page of a list was answered. */
let afterFirstPage: (() => void) | undefined;

/** One page of a list, as GitHub pages one: 30 rows unless `per_page` says more, at most 100. */
function pageOf(url: URL, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const perPage = Math.min(100, Number(url.searchParams.get("per_page") ?? "30"));
  const page = Number(url.searchParams.get("page") ?? "1");
  return rows.slice((page - 1) * perPage, page * perPage);
}

const totalOf = (rows: unknown[], total: number | null | undefined) =>
  total === null ? {} : { total_count: total ?? rows.length };

/** One page's answer. A change waits for the first page of a list that has a second one. */
function listed(url: URL, more: boolean, body: Record<string, unknown>): Response {
  const answer = Response.json(body);
  if (more && (url.searchParams.get("page") ?? "1") === "1") {
    const change = afterFirstPage;
    afterFirstPage = undefined;
    change?.();
  }
  return answer;
}

beforeAll(() => {
  __setPrivateHostsAllowedForTest(false);
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}${url.search}`);
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) {
        return Response.json({ message: "Bad credentials" }, { status: 401 });
      }
      const base = "/repos/acme/app";
      if (req.method === "PUT" && url.pathname === `${base}/pulls/12/merge`) {
        const body = (await req.json()) as Record<string, unknown>;
        bodies.push(body);
        if (body["sha"] !== HEAD) return Response.json({ message: "moved" }, { status: 409 });
        if (!mergeable) return Response.json({ message: "review required" }, { status: 405 });
        return Response.json({ sha: MERGED, merged: true, message: "merged" });
      }
      if (req.method === "GET" && url.pathname === `${base}/pulls/12/files`) {
        const page = Number(url.searchParams.get("page") ?? "1");
        const start = (page - 1) * 100;
        const n = Math.max(0, Math.min(100, fileCount - start));
        return Response.json(
          Array.from({ length: n }, (_, i) => ({
            filename: `src/f${start + i}.ts`,
            additions: 2,
            deletions: 1,
          })),
        );
      }
      if (req.method === "GET" && url.pathname === `${base}/pulls/12/commits`) {
        const rows = Array.from({ length: commitCount }, (_, i) =>
          i === unreadCommit
            ? { sha: `c${i}` }
            : { sha: `c${i}`, commit: { message: `Commit ${i}` } },
        );
        return Response.json(pageOf(url, rows));
      }
      if (req.method === "GET" && url.pathname === `${base}/commits/${HEAD}/check-runs`) {
        return listed(url, lists.runs.length > 100, {
          ...totalOf(lists.runs, lists.runsTotal),
          check_runs: pageOf(url, lists.runs),
        });
      }
      if (req.method === "GET" && url.pathname === `${base}/commits/${HEAD}/status`) {
        return listed(url, lists.statuses.length > 100, {
          state: lists.state ?? "pending",
          ...totalOf(lists.statuses, lists.statusesTotal),
          statuses: pageOf(url, lists.statuses),
        });
      }
      if (req.method === "GET" && url.pathname === `${base}/branches/release%2F1`) {
        return Response.json({ name: "release/1", commit: { sha: MOVED } });
      }
      if (req.method === "GET" && url.pathname === `${base}/rules/branches/main`) {
        return Response.json([
          { type: "pull_request", parameters: { required_approving_review_count: 1 } },
          { type: "required_status_checks", parameters: {} },
          { type: "Not A Type", parameters: {} },
        ]);
      }
      if (req.method === "POST" && url.pathname === `${base}/issues/12/comments`) {
        bodies.push((await req.json()) as Record<string, unknown>);
        return Response.json({ id: 1 }, { status: 201 });
      }
      return Response.json({}, { status: 404 });
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => {
  bodies.length = 0;
  requests.length = 0;
  mergeable = true;
  fileCount = 0;
  commitCount = 0;
  unreadCommit = undefined;
  lists = firstChecks();
  afterFirstPage = undefined;
});

function call<T>(fn: Parameters<typeof withPullsCall<T>>[1]): Promise<T> {
  return withPullsCall(
    {
      apiBase: `http://127.0.0.1:${server.port}`,
      token: TOKEN,
      timeoutMs: 10_000,
      allowLoopback: true,
    },
    fn,
  );
}

describe("merging", () => {
  const SAID = { title: "Fix the dates (#12)", message: "Merged from Home." } as const;

  test("a merge sends the exact head, the method and the caller's text, and answers the merge commit", async () => {
    for (const method of ["squash", "merge"] as const) {
      bodies.length = 0;
      const answer = await call((c) => mergePull(c, REPO, 12, { sha: HEAD, method, ...SAID }));
      expect(answer).toEqual({ ok: true, merged: true, sha: MERGED });
      expect(bodies).toEqual([
        {
          sha: HEAD,
          merge_method: method,
          commit_title: SAID.title,
          commit_message: SAID.message,
        },
      ]);
    }
  });

  test("a rebase makes no commit of its own, and sends no text", async () => {
    const answer = await call((c) => mergePull(c, REPO, 12, { sha: HEAD, method: "rebase" }));
    expect(answer).toMatchObject({ ok: true, sha: MERGED });
    expect(bodies).toEqual([{ sha: HEAD, merge_method: "rebase" }]);
  });

  test("an empty text, and one that tells the host to skip its checks, are refused before any request", async () => {
    const word = `[${"skip ci"}]`;
    const trailer = `${["skip", "checks"].join("-")}: true`;
    for (const [said, why] of [
      [{ ...SAID, title: `Fix ${word}` }, "skip its checks"],
      [{ ...SAID, message: `Merged. ${word}` }, "skip its checks"],
      [{ ...SAID, message: `Merged.\n\n\n${trailer}` }, "skip its checks"],
      [{ ...SAID, message: " \n" }, "needs a title and a message"],
      [{ ...SAID, title: "" }, "needs a title and a message"],
    ] as const) {
      const answer = await call((c) =>
        mergePull(c, REPO, 12, { sha: HEAD, method: "squash", ...said }),
      );
      expect(answer).toEqual({ ok: false, status: 0, message: expect.stringContaining(why) });
    }
    expect(requests).toEqual([]);
  });

  test("a head that moved is a 409 the caller never retries with another SHA", async () => {
    const answer = await call((c) =>
      mergePull(c, REPO, 12, { sha: MOVED, method: "merge", ...SAID }),
    );
    expect(answer).toEqual({ ok: false, refused: "head-moved", status: 409 });
    expect(requests.filter((r) => r.startsWith("PUT"))).toHaveLength(1);
  });

  test("a pull request the host will not merge is not-mergeable", async () => {
    mergeable = false;
    const answer = await call((c) => mergePull(c, REPO, 12, { sha: HEAD, method: "rebase" }));
    expect(answer).toEqual({ ok: false, refused: "not-mergeable", status: 405 });
  });

  test("a head that is not a full SHA is refused before any request", async () => {
    const answer = await call((c) =>
      mergePull(c, REPO, 12, { sha: "main", method: "merge", ...SAID }),
    );
    expect(answer.ok).toBe(false);
    expect(requests).toEqual([]);
  });
});

describe("what a merge is decided on", () => {
  test("the changed files, page by page; a full last page asks for the next", async () => {
    fileCount = 150;
    const answer = await call((c) => pullFiles(c, REPO, 12));
    if (!answer.ok) throw new Error(answer.message);
    expect(answer.files).toHaveLength(150);
    expect(answer.complete).toBe(true);
    expect(answer.files[149]).toEqual({ path: "src/f149.ts", additions: 2, deletions: 1 });
    expect(requests.filter((r) => r.includes("/files"))).toHaveLength(2);
  });

  test("the pull request's commits, page by page; at the most a host lists they are not complete", async () => {
    commitCount = 101;
    const all = await call((c) => pullCommits(c, REPO, 12));
    if (!all.ok) throw new Error(all.message);
    expect(all.complete).toBe(true);
    expect(all.commits).toHaveLength(101);
    expect(all.commits[100]).toEqual({ sha: "c100", message: "Commit 100" });
    expect(requests.filter((r) => r.includes("/pulls/12/commits"))).toHaveLength(2);
    commitCount = 249;
    expect(await call((c) => pullCommits(c, REPO, 12))).toMatchObject({ ok: true, complete: true });
    commitCount = 250;
    expect(await call((c) => pullCommits(c, REPO, 12))).toMatchObject({
      ok: true,
      complete: false,
    });
  });

  test("a commit that can't be read leaves the list incomplete", async () => {
    commitCount = 3;
    unreadCommit = 1;
    const answer = await call((c) => pullCommits(c, REPO, 12));
    expect(answer).toMatchObject({ ok: true, complete: false });
    expect(answer.ok && answer.commits.map((c) => c.sha)).toEqual(["c0", "c2"]);
  });

  test("a skipped run reads SKIPPED, a queued one PENDING, a status by its state", async () => {
    const answer = await call((c) => commitChecks(c, REPO, HEAD));
    expect(answer).toEqual({
      ok: true,
      checks: [
        { conclusion: "SKIPPED" },
        { state: "PENDING" },
        { conclusion: "SUCCESS" },
        { state: "FAILURE" },
        // The combined status's own state.
        { state: "FAILURE" },
      ],
      complete: true,
    });
  });

  test("a branch's tip, its rules (by closed type) and one comment", async () => {
    expect(await call((c) => branchTip(c, REPO, "release/1"))).toEqual({ ok: true, sha: MOVED });
    expect(await call((c) => branchRules(c, REPO, "main"))).toEqual({
      ok: true,
      rules: [{ type: "pull_request", requiredReviews: 1 }, { type: "required_status_checks" }],
    });
    expect(await call((c) => commentOnPull(c, REPO, 12, "Merged."))).toEqual({ ok: true });
    expect(bodies).toEqual([{ body: "Merged." }]);
  });
});

describe("every check on a commit is read before it counts", () => {
  let nextId = 0;
  const row = (more: Record<string, unknown>): Record<string, unknown> => {
    nextId += 1;
    return { id: nextId, ...more };
  };
  const success = (name: string) => row({ status: "completed", conclusion: "success", name });
  const reads = (list: "check-runs" | "status") =>
    requests.filter((r) => r.startsWith(`GET /repos/acme/app/commits/${HEAD}/${list}?`));
  /** Whether a fail-closed rollup of the list could read it as a success. */
  const allPassed = (checks: readonly CommitCheck[]) =>
    checks.length > 0 && checks.every((c) => (c.conclusion ?? c.state) === "SUCCESS");
  const failing = (checks: readonly CommitCheck[]) =>
    checks.filter((c) => (c.conclusion ?? c.state) === "FAILURE");

  test("the 101st check run is read: its failure is in the answer", async () => {
    lists = {
      runs: [
        ...Array.from({ length: 100 }, (_, i) => success(`run ${i + 1}`)),
        row({ status: "completed", conclusion: "failure", name: "run 101" }),
      ],
      statuses: [],
    };
    const answer = await call((c) => commitChecks(c, REPO, HEAD));
    if (!answer.ok) throw new Error(answer.message);
    expect(answer.complete).toBe(true);
    expect(answer.checks).toHaveLength(101);
    expect(failing(answer.checks)).toEqual([{ conclusion: "FAILURE", name: "run 101" }]);
    const asked = reads("check-runs").map((r) => new URL(r.slice(4), "http://x").searchParams);
    expect(asked.map((q) => [q.get("per_page"), q.get("page")])).toEqual([
      ["100", "1"],
      ["100", "2"],
    ]);
  });

  test("the 31st status is read: its failure is in the answer", async () => {
    lists = {
      runs: [],
      statuses: [
        ...Array.from({ length: 30 }, (_, i) => row({ state: "success", context: `ctx ${i + 1}` })),
        row({ state: "failure", context: "ctx 31" }),
      ],
      // The combined state says nothing here, so only the context itself can fail it.
      state: "success",
    };
    const answer = await call((c) => commitChecks(c, REPO, HEAD));
    if (!answer.ok) throw new Error(answer.message);
    expect(answer.complete).toBe(true);
    expect(failing(answer.checks)).toEqual([{ state: "FAILURE", name: "ctx 31" }]);
    expect(reads("status")).toHaveLength(1);
    expect(reads("status")[0]).toContain("per_page=100");
  });

  test("a failing combined state fails the answer, whatever its contexts read", async () => {
    lists = { runs: [success("build")], statuses: [row({ state: "success" })], state: "failure" };
    const answer = await call((c) => commitChecks(c, REPO, HEAD));
    if (!answer.ok) throw new Error(answer.message);
    expect(answer.complete).toBe(true);
    expect(failing(answer.checks)).toEqual([{ state: "FAILURE" }]);
  });

  test("a list that ends before its total_count is pending, never a success", async () => {
    lists = {
      runs: [success("a"), success("b"), success("c")],
      runsTotal: 5,
      statuses: [],
    };
    const answer = await call((c) => commitChecks(c, REPO, HEAD));
    if (!answer.ok) throw new Error(answer.message);
    expect(answer.complete).toBe(false);
    expect(answer.checks.at(-1)).toEqual({ state: "PENDING" });
    expect(allPassed(answer.checks)).toBe(false);
    expect(reads("check-runs")).toHaveLength(1);
  });

  test("a list with no total_count is pending, never a success", async () => {
    lists = { runs: [success("a")], runsTotal: null, statuses: [] };
    const runs = await call((c) => commitChecks(c, REPO, HEAD));
    if (!runs.ok) throw new Error(runs.message);
    expect(runs.complete).toBe(false);
    expect(allPassed(runs.checks)).toBe(false);

    lists = { runs: [success("a")], statuses: [row({ state: "success" })], statusesTotal: null };
    const statuses = await call((c) => commitChecks(c, REPO, HEAD));
    if (!statuses.ok) throw new Error(statuses.message);
    expect(statuses.complete).toBe(false);
    expect(allPassed(statuses.checks)).toBe(false);
  });

  test("a list that changes while its pages are read is pending, never a success", async () => {
    const passed = (list: "runs" | "statuses", n: number) =>
      list === "runs" ? success(`run ${n}`) : row({ state: "success", context: `ctx ${n}` });
    const failed = (list: "runs" | "statuses") =>
      list === "runs"
        ? row({ status: "completed", conclusion: "failure", name: "last" })
        : row({ state: "failure", context: "last" });
    const waiting = (list: "runs" | "statuses") =>
      list === "runs"
        ? row({ status: "queued", conclusion: null, name: "last" })
        : row({ state: "pending", context: "last" });
    for (const list of ["runs", "statuses"] as const) {
      const other = list === "runs" ? { statuses: [] } : { runs: [success("build")] };
      // Newest first, as the host lists them. One more, failing, is added at the front.
      const rows = Array.from({ length: 101 }, (_, i) => passed(list, 101 - i));
      lists = { runs: [], statuses: [], state: "success", ...other, [list]: rows };
      afterFirstPage = () => {
        rows.unshift(failed(list));
      };
      const added = await call((c) => commitChecks(c, REPO, HEAD));
      if (!added.ok) throw new Error(added.message);
      expect([list, afterFirstPage, added.complete]).toEqual([list, undefined, false]);
      expect(allPassed(added.checks)).toBe(false);
      // The last one failed and runs again: it is pending at the front, and the count is the same.
      const again = [...Array.from({ length: 100 }, (_, i) => passed(list, i)), failed(list)];
      lists = { runs: [], statuses: [], state: "success", ...other, [list]: again };
      afterFirstPage = () => {
        again.pop();
        again.unshift(waiting(list));
      };
      const rerun = await call((c) => commitChecks(c, REPO, HEAD));
      if (!rerun.ok) throw new Error(rerun.message);
      expect(again).toHaveLength(101);
      expect([list, afterFirstPage, rerun.complete]).toEqual([list, undefined, false]);
      expect(allPassed(rerun.checks)).toBe(false);
    }
  });

  test("a row with no id does not count, and a failing one still fails the answer", async () => {
    lists = {
      runs: [success("a"), { status: "completed", conclusion: "failure", name: "b" }],
      statuses: [],
    };
    const answer = await call((c) => commitChecks(c, REPO, HEAD));
    if (!answer.ok) throw new Error(answer.message);
    expect(answer.complete).toBe(false);
    expect(failing(answer.checks)).toEqual([{ conclusion: "FAILURE", name: "b" }]);
  });

  test("a commit with check runs and no status at all is a success", async () => {
    lists = { runs: [success("build")], statuses: [], state: "pending" };
    const answer = await call((c) => commitChecks(c, REPO, HEAD));
    expect(answer).toEqual({
      ok: true,
      checks: [{ conclusion: "SUCCESS", name: "build" }],
      complete: true,
    });
  });

  test("a list longer than the page cap is read up to the cap, and is pending", async () => {
    const pages = COMMIT_CHECKS_PAGES_MAX + 1;
    lists = {
      runs: Array.from({ length: pages * 100 }, (_, i) => success(`run ${i + 1}`)),
      statuses: [],
    };
    const answer = await call((c) => commitChecks(c, REPO, HEAD));
    if (!answer.ok) throw new Error(answer.message);
    expect(answer.complete).toBe(false);
    expect(allPassed(answer.checks)).toBe(false);
    expect(reads("check-runs")).toHaveLength(COMMIT_CHECKS_PAGES_MAX);
  });
});
