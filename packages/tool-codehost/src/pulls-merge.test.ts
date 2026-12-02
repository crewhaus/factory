/**
 * `./pulls`' merge calls against a real server on 127.0.0.1: the merge sends the exact head
 * and the method, a moved head and a pull request the host will not merge are answers of
 * their own, the changed files are read page by page, every check on a commit is read in a
 * rollup's terms, and a branch's tip, its rules and a comment each take one request.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { __setPrivateHostsAllowedForTest } from "./net";
import {
  branchRules,
  branchTip,
  commentOnPull,
  commitChecks,
  mergePull,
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
      if (req.method === "GET" && url.pathname === `${base}/commits/${HEAD}/check-runs`) {
        return Response.json({
          total_count: 3,
          check_runs: [
            { status: "completed", conclusion: "skipped" },
            { status: "queued", conclusion: null },
            { status: "completed", conclusion: "success" },
          ],
        });
      }
      if (req.method === "GET" && url.pathname === `${base}/commits/${HEAD}/status`) {
        return Response.json({ state: "failure", statuses: [{ state: "failure" }] });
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
  test("a merge sends the exact head and the method, and answers the merge commit", async () => {
    const answer = await call((c) => mergePull(c, REPO, 12, { sha: HEAD, method: "squash" }));
    expect(answer).toEqual({ ok: true, merged: true, sha: MERGED });
    expect(bodies).toEqual([{ sha: HEAD, merge_method: "squash" }]);
  });

  test("a head that moved is a 409 the caller never retries with another SHA", async () => {
    const answer = await call((c) => mergePull(c, REPO, 12, { sha: MOVED, method: "merge" }));
    expect(answer).toEqual({ ok: false, refused: "head-moved", status: 409 });
    expect(requests.filter((r) => r.startsWith("PUT"))).toHaveLength(1);
  });

  test("a pull request the host will not merge is not-mergeable", async () => {
    mergeable = false;
    const answer = await call((c) => mergePull(c, REPO, 12, { sha: HEAD, method: "rebase" }));
    expect(answer).toEqual({ ok: false, refused: "not-mergeable", status: 405 });
  });

  test("a head that is not a full SHA is refused before any request", async () => {
    const answer = await call((c) => mergePull(c, REPO, 12, { sha: "main", method: "merge" }));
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

  test("a skipped run reads SKIPPED, a queued one PENDING, a status by its state", async () => {
    const answer = await call((c) => commitChecks(c, REPO, HEAD));
    expect(answer).toEqual({
      ok: true,
      checks: [
        { conclusion: "SKIPPED" },
        { state: "PENDING" },
        { conclusion: "SUCCESS" },
        { state: "FAILURE" },
      ],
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
