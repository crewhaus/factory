/** `./issues` against a real server on 127.0.0.1, reached through `CallCtx.allowLoopback`. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { getIssue } from "./issues";
import { __setPrivateHostsAllowedForTest } from "./net";
import { withPullsCall } from "./pulls";

const TOKEN = ["fake", "issues", "token"].join("-");
const REPO = { owner: "acme", name: "widgets" };
const requests: { path: string; auth: string | null }[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  __setPrivateHostsAllowedForTest(false);
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push({ path: url.pathname, auth: req.headers.get("authorization") });
      if (url.pathname === "/repos/acme/widgets/issues/7") {
        return Response.json({
          number: 7,
          state: "open",
          title: "Dates parse wrong",
          body: "Steps to reproduce.",
          html_url: "https://github.com/acme/widgets/issues/7",
          created_at: "2026-11-01T00:00:00Z",
        });
      }
      if (url.pathname === "/repos/acme/widgets/issues/8") {
        return Response.json({
          number: 8,
          state: "open",
          title: "A pull request",
          pull_request: { url: "x" },
        });
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  });
});
afterAll(() => server.stop(true));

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

describe("getIssue", () => {
  test("reads one issue, the token as a header", async () => {
    const answer = await call((c) => getIssue(c, REPO, 7));
    expect(answer).toEqual({
      ok: true,
      issue: {
        number: 7,
        title: "Dates parse wrong",
        body: "Steps to reproduce.",
        state: "open",
        htmlUrl: "https://github.com/acme/widgets/issues/7",
        createdAt: "2026-11-01T00:00:00Z",
        isPull: false,
      },
    });
    const seen = requests.at(-1);
    expect(seen?.path).toBe("/repos/acme/widgets/issues/7");
    expect(seen?.auth).toContain(TOKEN);
  });

  test("a pull request's number, a missing issue and a bad number are refused", async () => {
    expect(await call((c) => getIssue(c, REPO, 8))).toMatchObject({
      ok: false,
      message: "#8 is a pull request, not an issue",
    });
    expect(await call((c) => getIssue(c, REPO, 9))).toMatchObject({ ok: false, status: 404 });
    const before = requests.length;
    expect(await call((c) => getIssue(c, REPO, 0))).toMatchObject({ ok: false });
    expect(requests.length).toBe(before);
  });
});
