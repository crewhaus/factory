import { afterEach, describe, expect, test } from "bun:test";
import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FakeGitHub, type FakeGitHubOptions, fakeGitHub } from "./github";

const fakes: FakeGitHub[] = [];
const dirs: string[] = [];
const receivers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(async () => {
  while (fakes.length > 0) await (fakes.pop() as FakeGitHub).stop();
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
  while (receivers.length > 0) await receivers.pop()?.stop(true);
});

function start(opts: FakeGitHubOptions = {}): FakeGitHub {
  const fake = fakeGitHub(opts);
  fakes.push(fake);
  return fake;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "fake-github-test-"));
  dirs.push(dir);
  return dir;
}

const api = (fake: FakeGitHub, method: string, path: string, body?: unknown) =>
  fetch(`${fake.url}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const authed = (fake: FakeGitHub, method: string, path: string, auth: string, body?: unknown) =>
  fetch(`${fake.url}${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: auth },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

/** An App JWT, as `@crewhaus/github-app` signs one, with claims a test may bend. */
function jwt(
  app: number,
  pem: string,
  claims: { iss?: string; exp?: number; iat?: number } = {},
): string {
  const seconds = Math.floor(Date.now() / 1000);
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const signed = `${part({ alg: "RS256", typ: "JWT" })}.${part({
    iat: claims.iat ?? seconds - 60,
    exp: claims.exp ?? seconds + 540,
    iss: claims.iss ?? String(app),
  })}`;
  const sig = createSign("RSA-SHA256").update(signed).sign(pem).toString("base64url");
  return `Bearer ${signed}.${sig}`;
}

/** Convert a manifest asking for `permissions`; answers the app's id and key. */
async function convert(
  fake: FakeGitHub,
  permissions: Record<string, "read" | "write">,
): Promise<{
  app: number;
  pem: string;
  webhookSecret: string;
  clientId: string;
  clientSecret: string;
}> {
  const code = fake.submitManifest({ name: "CrewHaus for acme", default_permissions: permissions });
  const res = await api(fake, "POST", `/app-manifests/${code}/conversions`);
  const b = (await res.json()) as Record<string, unknown>;
  return {
    app: b["id"] as number,
    pem: b["pem"] as string,
    webhookSecret: b["webhook_secret"] as string,
    clientId: b["client_id"] as string,
    clientSecret: b["client_secret"] as string,
  };
}

/**
 * The real git, with nothing from this machine's configuration. Async, always:
 * the fake serves from this process, so a sync spawn would block the very event
 * loop the child is waiting on.
 */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(
    ["git", "-c", "user.name=fake", "-c", "user.email=fake@example.invalid", ...args],
    {
      cwd,
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: cwd,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`git ${args[0]}: ${stderr}`);
  return stdout;
}

/** POSIX only: on Windows git's output needs no file. */
test.if(process.platform !== "win32")("a git that gave no answer is not a missing branch", () => {
  const fake = start({ repos: ["acme/widgets"] });
  fake.writeOnBranch("acme/widgets", "main", { "a.txt": "a" });
  const before = process.env["TMPDIR"];
  process.env["TMPDIR"] = join(tempDir(), "no-such-temp");
  try {
    expect(() => fake.branchSha("acme/widgets", "gone")).toThrow("git rev-parse gave no answer: ");
  } finally {
    if (before === undefined) Reflect.deleteProperty(process.env, "TMPDIR");
    else process.env["TMPDIR"] = before;
  }
  expect(fake.branchSha("acme/widgets", "gone")).toBeUndefined();
});

describe("a seeded repository, and what the host asks git", () => {
  const SEED = { "docs/a.md": "# A\n", "docs/latest.md": "-> a.md" };

  test("main holds the seed as one commit, a clone and a push work, and a second host starts no git", async () => {
    const fake = start({ repos: ["acme/widgets"], seed: { "acme/widgets": SEED } });
    const tip = fake.branchSha("acme/widgets", "main") as string;
    const work = tempDir();
    await git(work, "clone", "--quiet", fake.gitUrl("acme/widgets"), ".");
    expect((await git(work, "log", "--format=%H %s")).trim()).toBe(`${tip} First`);
    const listed = await git(work, "ls-tree", "-r", "--format=%(objectmode) %(path)", "HEAD");
    expect(listed.trim().split("\n")).toEqual(["100644 docs/a.md", "120000 docs/latest.md"]);
    expect(await git(work, "show", "HEAD:docs/a.md")).toBe("# A\n");
    await git(work, "commit", "--quiet", "--allow-empty", "-m", "Second");
    await git(work, "push", "--quiet", "origin", "HEAD:main");
    const pushed = (await git(work, "rev-parse", "HEAD")).trim();
    expect(fake.branchSha("acme/widgets", "main")).toBe(pushed);

    const other = start({ repos: ["acme/widgets"], seed: { "acme/widgets": SEED } });
    expect(other.branchSha("acme/widgets", "main")).toBe(tip);
    expect(other.gitStarts()).toBe(0);
    // Other files are another repository.
    const more = { "acme/widgets": { ...SEED, "b.md": "b\n" } };
    const third = start({ repos: ["acme/widgets"], seed: more });
    expect(third.branchSha("acme/widgets", "main")).not.toBe(tip);
  }, 20_000); // several real git children

  test("a pull request read again starts no git, and reads anew once a branch moved", async () => {
    const fake = start({ repos: ["acme/widgets"], seed: { "acme/widgets": SEED } });
    fake.writeOnBranch("acme/widgets", "b", { "b.txt": "b\n" }, "change", "main");
    await api(fake, "POST", "/repos/acme/widgets/pulls", { title: "T", head: "b", base: "main" });
    const read = async () => {
      const get = async (tail: string) =>
        (await (await api(fake, "GET", `/repos/acme/widgets/pulls/1${tail}`)).json()) as never;
      const pull: { head: { sha: string }; commits: number } = await get("");
      const files: { filename: string }[] = await get("/files");
      return [pull.head.sha, pull.commits, files.map((f) => f.filename)];
    };
    const first = await read();
    expect(first).toEqual([fake.branchSha("acme/widgets", "b"), 1, ["b.txt"]]);
    const before = fake.gitStarts();
    expect(before).toBeGreaterThan(0);
    expect(await read()).toEqual(first);
    expect(fake.gitStarts()).toBe(before);

    const moved = fake.writeOnBranch("acme/widgets", "b", { "c.txt": "c\n" }, "more");
    expect(await read()).toEqual([moved, 2, ["b.txt", "c.txt"]]);
    // The base moves too: the same two files, past another commit.
    fake.writeOnBranch("acme/widgets", "main", { "c.txt": "c\n" }, "other work");
    expect(await read()).toEqual([moved, 2, ["b.txt", "c.txt"]]);
    // A head a test names in another way than by a whole id is looked up each time.
    fake.setPullHead("acme/widgets", 1, "b");
    expect(await read()).toEqual(["b", 2, ["b.txt", "c.txt"]]);
    fake.writeOnBranch("acme/widgets", "b", { "d.txt": "d\n" }, "last");
    expect(await read()).toEqual(["b", 3, ["b.txt", "c.txt", "d.txt"]]);
  }, 20_000); // several real git children

  test("refs asked for again start the server's git alone: the pull request's ref is there", async () => {
    const fake = start({ repos: ["acme/widgets"], seed: { "acme/widgets": SEED } });
    const head = fake.writeOnBranch("acme/widgets", "b", { "b.txt": "b\n" }, "change", "main");
    await api(fake, "POST", "/repos/acme/widgets/pulls", { title: "T", head: "b", base: "main" });
    const refs = async () =>
      await (
        await fetch(`${fake.gitUrl("acme/widgets")}/info/refs?service=git-upload-pack`)
      ).text();
    expect(await refs()).toContain(`${head} refs/pull/1/head`);
    const before = fake.gitStarts();
    expect(await refs()).toContain(`${head} refs/pull/1/head`);
    expect(fake.gitStarts()).toBe(before + 1);
  }, 20_000); // several real git children

  test("a branch without a file of its own is git's to answer", () => {
    const fake = start({ repos: ["acme/widgets"], seed: { "acme/widgets": SEED } });
    const tip = fake.branchSha("acme/widgets", "main");
    for (const name of ["gone", "../heads/main", "heads/../main", ""]) {
      expect([name, fake.branchSha("acme/widgets", name)]).toEqual([name, undefined]);
    }
    expect(fake.gitStarts()).toBeGreaterThanOrEqual(4);
    expect(fake.branchSha("acme/widgets", "main")).toBe(tip);
  }, 20_000); // several real git children
});

describe("the REST subset", () => {
  test("a repository reads back, and one that was never made is a 404", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    const repo = (await (await api(fake, "GET", "/repos/acme/widgets")).json()) as Record<
      string,
      unknown
    >;
    expect(repo["full_name"]).toBe("acme/widgets");
    expect(repo["default_branch"]).toBe("main");
    expect(repo["clone_url"]).toBe(fake.gitUrl("acme/widgets"));
    const missing = await api(fake, "GET", "/repos/acme/nope");
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { message: string }).message).toBe("Not Found");
  });

  test("a pull is created, read, listed by head, and merged once", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    const created = await api(fake, "POST", "/repos/acme/widgets/pulls", {
      title: "T",
      head: "feature",
      base: "main",
    });
    expect(created.status).toBe(201);
    const pull = (await created.json()) as { number: number; state: string };
    expect(pull.state).toBe("open");

    const read = await api(fake, "GET", `/repos/acme/widgets/pulls/${pull.number}`);
    expect(((await read.json()) as { title: string }).title).toBe("T");

    const byHead = await api(fake, "GET", "/repos/acme/widgets/pulls?head=acme:feature");
    expect(((await byHead.json()) as unknown[]).length).toBe(1);
    const otherHead = await api(fake, "GET", "/repos/acme/widgets/pulls?head=acme:other");
    expect(((await otherHead.json()) as unknown[]).length).toBe(0);

    const merged = await api(fake, "PUT", `/repos/acme/widgets/pulls/${pull.number}/merge`, {});
    expect(merged.status).toBe(200);
    expect(((await merged.json()) as { merged: boolean }).merged).toBe(true);
    const again = await api(fake, "PUT", `/repos/acme/widgets/pulls/${pull.number}/merge`, {});
    expect(again.status).toBe(405);

    const open = await api(fake, "GET", "/repos/acme/widgets/pulls?head=acme:feature");
    expect(((await open.json()) as unknown[]).length).toBe(0);
    const all = await api(fake, "GET", "/repos/acme/widgets/pulls?head=acme:feature&state=all");
    expect(((await all.json()) as unknown[]).length).toBe(1);
  });

  test("issues and comments, sharing a number space with pulls", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    await api(fake, "POST", "/repos/acme/widgets/pulls", { title: "P", head: "h" });
    const issue = (await (
      await api(fake, "POST", "/repos/acme/widgets/issues", { title: "I" })
    ).json()) as { number: number };
    expect(issue.number).toBe(2);
    const comment = await api(fake, "POST", "/repos/acme/widgets/issues/2/comments", {
      body: "hello",
    });
    expect(comment.status).toBe(201);
    const list = await api(fake, "GET", "/repos/acme/widgets/issues/2/comments");
    expect(((await list.json()) as Array<{ body: string }>)[0]?.body).toBe("hello");
    const onPull = await api(fake, "POST", "/repos/acme/widgets/issues/1/comments", { body: "x" });
    expect(onPull.status).toBe(201);
    const none = await api(fake, "POST", "/repos/acme/widgets/issues/99/comments", { body: "x" });
    expect(none.status).toBe(404);
  });

  test("a check run is listed by its commit", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    const sha = "a".repeat(40);
    await api(fake, "POST", "/repos/acme/widgets/check-runs", {
      name: "ci",
      head_sha: sha,
      status: "completed",
      conclusion: "success",
    });
    const res = await api(fake, "GET", `/repos/acme/widgets/commits/${sha}/check-runs`);
    const parsed = (await res.json()) as {
      total_count: number;
      check_runs: Array<{ conclusion: string }>;
    };
    expect(parsed.total_count).toBe(1);
    expect(parsed.check_runs[0]?.conclusion).toBe("success");
  });

  test("an installation token is issued to its app, a different one each time", async () => {
    const fake = start();
    const { app, pem } = await convert(fake, { contents: "write", metadata: "read" });
    const installation = fake.install(app, { account: "acme", repos: ["acme/widgets"] });
    const ask = async () =>
      (await (
        await authed(
          fake,
          "POST",
          `/app/installations/${installation}/access_tokens`,
          jwt(app, pem),
          {},
        )
      ).json()) as { token: string; expires_at: string };
    const [a, b] = [await ask(), await ask()];
    expect(a.token).not.toBe(b.token);
    expect(a.expires_at).toBeTruthy();
  });

  test("writes() lists every mutating request and no read, with credentials masked", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    const planted = ["not", "real"].join("-");
    await api(fake, "GET", "/repos/acme/widgets");
    await fetch(`${fake.url}/repos/acme/widgets/issues`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `token ${planted}` },
      body: JSON.stringify({ title: "I", token: planted }),
    });
    const writes = fake.writes();
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(["POST /repos/acme/widgets/issues"]);
    expect(JSON.stringify(writes)).not.toContain(planted);
  });
});

describe("smart HTTP, through the real git", () => {
  test("a clone and a push round-trip, and the push is a recorded write", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    const work = tempDir();
    await git(work, "clone", "--quiet", fake.gitUrl("acme/widgets"), "one");
    const one = join(work, "one");
    await git(one, "checkout", "--quiet", "-b", "main");
    writeFileSync(join(one, "hello.txt"), "hello\n");
    await git(one, "add", "hello.txt");
    await git(one, "commit", "--quiet", "-m", "first");
    await git(one, "push", "--quiet", "origin", "main");

    await git(work, "clone", "--quiet", fake.gitUrl("acme/widgets"), "two");
    expect(existsSync(join(work, "two", "hello.txt"))).toBe(true);
    expect((await git(join(work, "two"), "log", "--format=%s")).trim()).toBe("first");
    expect(fake.writes().map((w) => w.path)).toEqual(["/acme/widgets.git/git-receive-pack"]);
  }, 20_000); // several real git children

  test("a gzip request body reaches the backend as the same request", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    const work = tempDir();
    await git(work, "clone", "--quiet", fake.gitUrl("acme/widgets"), "one");
    const one = join(work, "one");
    await git(one, "checkout", "--quiet", "-b", "main");
    writeFileSync(join(one, "f"), "x\n");
    await git(one, "add", "f");
    await git(one, "commit", "--quiet", "-m", "first");
    await git(one, "push", "--quiet", "origin", "main");
    const sha = (await git(one, "rev-parse", "HEAD")).trim();

    // A protocol v0 fetch request, as a client would frame it.
    const pkt = (line: string): string =>
      `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
    const request = `${pkt(`want ${sha} no-progress\n`)}0000${pkt("done\n")}`;
    const res = await fetch(`${fake.gitUrl("acme/widgets")}/git-upload-pack`, {
      method: "POST",
      headers: {
        "content-type": "application/x-git-upload-pack-request",
        "content-encoding": "gzip",
      },
      body: Bun.gzipSync(new TextEncoder().encode(request)),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-git-upload-pack-result");
    const bytes = Buffer.from(await res.arrayBuffer());
    // The pack is what a gzip body that was not decoded could never produce.
    expect(bytes.includes(Buffer.from("PACK"))).toBe(true);
    // An upload-pack POST reads; only the push above is a write.
    expect(fake.writes()).toHaveLength(1);
  }, 20_000); // several real git children

  test("a repository nobody made is a 404 to git too", async () => {
    const fake = start();
    const res = await fetch(`${fake.url}/acme/nope.git/info/refs?service=git-upload-pack`);
    expect(res.status).toBe(404);
  });
});

describe("webhooks", () => {
  test("a delivery carries its event, its id and a signature that recomputes", async () => {
    const fake = start();
    const received: Array<{ headers: Headers; body: string }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      development: false,
      fetch: async (req) => {
        received.push({ headers: req.headers, body: await req.text() });
        return new Response("ok");
      },
    });
    receivers.push(server);
    const result = await fake.deliverWebhook(`http://127.0.0.1:${server.port}/hook`, "push", {
      ref: "refs/heads/main",
    });
    expect(result.status).toBe(200);
    const first = received[0];
    expect(first?.headers.get("x-github-event")).toBe("push");
    expect(first?.headers.get("x-github-delivery")).toBe(result.delivery);
    const expected = createHmac("sha256", fake.webhookSecret)
      .update(first?.body ?? "")
      .digest("hex");
    expect(first?.headers.get("x-hub-signature-256")).toBe(`sha256=${expected}`);
  });

  test("a delivery refuses a receiver off this machine", async () => {
    const fake = start();
    await expect(fake.deliverWebhook("https://example.invalid/x", "push", {})).rejects.toThrow(
      "loopback",
    );
  });
});

describe("what a publisher and a tracker need", () => {
  const TOKEN = ["fake", "gh", "token"].join("-");
  const authed = (fake: FakeGitHub, method: string, path: string, body?: unknown, extra = {}) =>
    fetch(`${fake.url}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, ...extra },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  /** A repository with `main` and a branch `b`, pushed through the real git with the token. */
  async function seeded(fake: FakeGitHub): Promise<string> {
    const work = tempDir();
    const remote = fake.gitUrl("acme/widgets");
    const header = `http.${new URL(remote).origin}/.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
    await git(work, "-c", header, "clone", "--quiet", remote, "one");
    const one = join(work, "one");
    await git(one, "checkout", "--quiet", "-b", "main");
    writeFileSync(join(one, "a.txt"), "a\n");
    await git(one, "add", "a.txt");
    await git(one, "commit", "--quiet", "-m", "base");
    await git(one, "-c", header, "push", "--quiet", "origin", "main");
    await git(one, "checkout", "--quiet", "-b", "b");
    writeFileSync(join(one, "b.txt"), "b\n");
    await git(one, "add", "b.txt");
    await git(one, "commit", "--quiet", "-m", "change");
    await git(one, "-c", header, "push", "--quiet", "origin", "b");
    return one;
  }

  test("with requireToken, REST and git without it are 401", async () => {
    const fake = start({ repos: ["acme/widgets"], requireToken: TOKEN });
    expect((await api(fake, "GET", "/repos/acme/widgets")).status).toBe(401);
    expect((await authed(fake, "GET", "/repos/acme/widgets")).status).toBe(200);
    const work = tempDir();
    await expect(git(work, "clone", "--quiet", fake.gitUrl("acme/widgets"), "x")).rejects.toThrow();
    await seeded(fake);
  }, 20_000); // several real git children

  test("a pull's head SHA comes from the repository; a second create for its head is a 422; a PATCH lands", async () => {
    const fake = start({ repos: ["acme/widgets"], requireToken: TOKEN });
    await seeded(fake);
    const made = await authed(fake, "POST", "/repos/acme/widgets/pulls", {
      title: "T",
      head: "b",
      base: "main",
    });
    expect(made.status).toBe(201);
    const pull = (await made.json()) as { number: number; head: { sha: string } };
    expect(pull.head.sha).toBe(fake.branchSha("acme/widgets", "b") as string);
    const again = await authed(fake, "POST", "/repos/acme/widgets/pulls", {
      title: "T",
      head: "b",
      base: "main",
    });
    expect(again.status).toBe(422);
    expect(await again.text()).toContain("A pull request already exists");
    const patched = await authed(fake, "PATCH", `/repos/acme/widgets/pulls/${pull.number}`, {
      title: "New",
    });
    expect(((await patched.json()) as { title: string }).title).toBe("New");
    expect(fake.writes().map((w) => w.method)).toContain("PATCH");
  }, 20_000); // several real git children

  test("a read carries an ETag and answers 304 while nothing changed", async () => {
    const fake = start({ repos: ["acme/widgets"], requireToken: TOKEN });
    await seeded(fake);
    await authed(fake, "POST", "/repos/acme/widgets/pulls", {
      title: "T",
      head: "b",
      base: "main",
    });
    const first = await authed(fake, "GET", "/repos/acme/widgets/pulls/1");
    const etag = first.headers.get("etag") ?? "";
    expect(etag).not.toBe("");
    const same = await authed(fake, "GET", "/repos/acme/widgets/pulls/1", undefined, {
      "if-none-match": etag,
    });
    expect(same.status).toBe(304);
    fake.closePull("acme/widgets", 1);
    const moved = await authed(fake, "GET", "/repos/acme/widgets/pulls/1", undefined, {
      "if-none-match": etag,
    });
    expect(moved.status).toBe(200);
  }, 20_000); // several real git children

  test("merge with changes, then a revert on the base, listed by the commits route", async () => {
    const fake = start({ repos: ["acme/widgets"], requireToken: TOKEN });
    await seeded(fake);
    await authed(fake, "POST", "/repos/acme/widgets/pulls", {
      title: "T",
      head: "b",
      base: "main",
    });
    const pushed = fake.branchSha("acme/widgets", "b");
    const merged = fake.mergePull("acme/widgets", 1, { changeFirst: true });
    expect(merged.headSha).not.toBe(pushed);
    const view = (await (await authed(fake, "GET", "/repos/acme/widgets/pulls/1")).json()) as {
      merged: boolean;
      merge_commit_sha: string;
      head: { sha: string };
    };
    expect(view).toMatchObject({ merged: true, merge_commit_sha: merged.mergeSha });
    fake.commitOnBranch(
      "acme/widgets",
      "main",
      `Revert\n\nThis reverts commit ${merged.mergeSha}.`,
    );
    const commits = (await (
      await authed(fake, "GET", "/repos/acme/widgets/commits?sha=main")
    ).json()) as Array<{ commit: { message: string } }>;
    expect(commits[0]?.commit.message).toContain(`This reverts commit ${merged.mergeSha}`);
  }, 20_000); // several real git children

  test("an interrupted create lands, and its answer fails", async () => {
    const fake = start({ repos: ["acme/widgets"], requireToken: TOKEN });
    await seeded(fake);
    fake.interruptNextCreate("error");
    const res = await authed(fake, "POST", "/repos/acme/widgets/pulls", {
      title: "T",
      head: "b",
      base: "main",
    });
    expect(res.status).toBe(201);
    await expect(res.json()).rejects.toThrow();
    const listed = (await (
      await authed(fake, "GET", "/repos/acme/widgets/pulls?head=acme:b&state=all")
    ).json()) as unknown[];
    expect(listed).toHaveLength(1);
  }, 20_000); // several real git children

  test("a review moves a pull request's validator, and a rate limit is a 429 that passes", async () => {
    const fake = start({ repos: ["acme/widgets"], requireToken: TOKEN });
    await seeded(fake);
    await authed(fake, "POST", "/repos/acme/widgets/pulls", {
      title: "T",
      head: "b",
      base: "main",
    });
    const path = "/repos/acme/widgets/pulls/1";
    const etag = (await authed(fake, "GET", path)).headers.get("etag");
    fake.setReviews("acme/widgets", 1, [{ login: "max", state: "APPROVED" }]);
    expect((await authed(fake, "GET", path)).headers.get("etag")).not.toBe(etag);
    fake.closePull("acme/widgets", 1);
    const closed = (await (await authed(fake, "GET", path)).json()) as { head: { sha?: string } };
    expect(closed.head.sha).toBe(fake.branchSha("acme/widgets", "b"));
    fake.rateLimitNext(1, 7);
    const limited = await authed(fake, "GET", path);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("7");
    expect((await authed(fake, "GET", path)).status).toBe(200);

    fake.refuseNext("/reviews", 503);
    expect((await authed(fake, "GET", path)).status).toBe(200);
    expect((await authed(fake, "GET", `${path}/reviews`)).status).toBe(503);
    expect((await authed(fake, "GET", `${path}/reviews`)).status).toBe(200);

    let acts = 0;
    fake.beforeNext("/reviews", async () => {
      acts += 1;
    });
    await authed(fake, "GET", path);
    expect(acts).toBe(0);
    for (let n = 0; n < 2; n += 1) await authed(fake, "GET", `${path}/reviews`);
    expect(acts).toBe(1);
  }, 20_000); // several real git children
});

describe("a merge through the API, as a delegated merge makes it", () => {
  /** A repository whose `main` holds a.txt and whose branch `b` adds b.txt; pull #1 from it. */
  async function opened(fake: FakeGitHub): Promise<{ readonly head: string }> {
    fake.writeOnBranch("acme/widgets", "main", { "a.txt": "a\n" }, "base");
    const head = fake.writeOnBranch("acme/widgets", "b", { "b.txt": "b\n" }, "change", "main");
    const created = await api(fake, "POST", "/repos/acme/widgets/pulls", {
      title: "Add b",
      head: "b",
      base: "main",
    });
    expect(created.status).toBe(201);
    return { head };
  }

  test("a pull request's files are listed by their names as written, in UTF-8", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    fake.writeOnBranch("acme/widgets", "main", { "a.txt": "a\n" }, "base");
    fake.writeOnBranch(
      "acme/widgets",
      "b",
      { "crewhauſ.yaml": "x\n", "tab\tname.txt": "t\n" },
      "change",
      "main",
    );
    const created = await api(fake, "POST", "/repos/acme/widgets/pulls", {
      title: "Add names",
      head: "b",
      base: "main",
    });
    expect(created.status).toBe(201);
    const files = await api(fake, "GET", "/repos/acme/widgets/pulls/1/files");
    expect(await files.json()).toEqual([
      { filename: "crewhauſ.yaml", additions: 1, deletions: 0 },
      { filename: "tab\tname.txt", additions: 1, deletions: 0 },
    ]);
  }, 20_000); // several real git children

  test("a squash writes one real commit on the base, with the head's tree, and records it", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    const { head } = await opened(fake);
    const files = await api(fake, "GET", "/repos/acme/widgets/pulls/1/files");
    expect(await files.json()).toEqual([{ filename: "b.txt", additions: 1, deletions: 0 }]);
    const read = await api(fake, "GET", "/repos/acme/widgets/pulls/1");
    expect(((await read.json()) as { mergeable_state: string }).mergeable_state).toBe("clean");
    const merged = await api(fake, "PUT", "/repos/acme/widgets/pulls/1/merge", {
      sha: head,
      merge_method: "squash",
    });
    expect(merged.status).toBe(200);
    const { sha } = (await merged.json()) as { sha: string };
    expect(fake.branchSha("acme/widgets", "main")).toBe(sha);
    expect(fake.pullOf("acme/widgets", 1)).toMatchObject({
      merged: true,
      state: "closed",
      merge_commit_sha: sha,
    });
    const tip = await api(fake, "GET", "/repos/acme/widgets/branches/main");
    expect(((await tip.json()) as { commit: { sha: string } }).commit.sha).toBe(sha);
  });

  test("a pull request's head is a ref git serves, at its branch while open and as merged after", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    const { head } = await opened(fake);
    const work = tempDir();
    const at = async () =>
      (await git(work, "ls-remote", fake.gitUrl("acme/widgets"), "refs/pull/1/head")).split(
        /\s/,
      )[0];
    expect(await at()).toBe(head);
    const later = fake.writeOnBranch("acme/widgets", "b", { "c.txt": "c\n" }, "more");
    expect(await at()).toBe(later);
    await git(work, "init", "--quiet", ".");
    await git(work, "fetch", "--quiet", fake.gitUrl("acme/widgets"), "refs/pull/1/head");
    expect((await git(work, "rev-parse", "FETCH_HEAD")).trim()).toBe(later);
    fake.mergePull("acme/widgets", 1);
    fake.writeOnBranch("acme/widgets", "b", { "d.txt": "d\n" }, "after the merge");
    expect(await at()).toBe(later);
  }, 20_000); // several real git children

  test("one pull request says how many commits it holds, open and merged; a list does not", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    await opened(fake);
    const commits = async () =>
      ((await (await api(fake, "GET", "/repos/acme/widgets/pulls/1")).json()) as Pull).commits;
    type Pull = { commits?: number };
    expect(await commits()).toBe(1);
    const head = fake.writeOnBranch("acme/widgets", "b", { "c.txt": "c\n" }, "more");
    expect(await commits()).toBe(2);
    const merged = await api(fake, "PUT", "/repos/acme/widgets/pulls/1/merge", {
      sha: head,
      merge_method: "squash",
    });
    expect(merged.status).toBe(200);
    expect(await commits()).toBe(2);
    const list = await api(fake, "GET", "/repos/acme/widgets/pulls?state=all");
    expect(((await list.json()) as Pull[]).map((pull) => "commits" in pull)).toEqual([false]);
    (fake.pullOf("acme/widgets", 1) as Pull).commits = 9;
    expect(await commits()).toBe(9);
  }, 20_000); // several real git children

  test("a rebase puts each commit on the base by itself, and records the last", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    await opened(fake);
    const head = fake.writeOnBranch("acme/widgets", "b", { "c.txt": "c\n" }, "more");
    const base = fake.writeOnBranch("acme/widgets", "main", { "z.txt": "z\n" }, "other work");
    const merged = await api(fake, "PUT", "/repos/acme/widgets/pulls/1/merge", {
      sha: head,
      merge_method: "rebase",
    });
    expect(merged.status).toBe(200);
    const { sha } = (await merged.json()) as { sha: string };
    expect(fake.branchSha("acme/widgets", "main")).toBe(sha);
    expect(fake.pullOf("acme/widgets", 1)).toMatchObject({ merge_commit_sha: sha });
    const work = tempDir();
    await git(work, "init", "--quiet", ".");
    await git(work, "fetch", "--quiet", fake.gitUrl("acme/widgets"), "main");
    const log = await git(work, "log", "--format=%s|%cn", `${base}..FETCH_HEAD`);
    expect(log.trim().split("\n")).toEqual(["more|GitHub", "change|GitHub"]);
    // Each keeps who wrote it and when.
    const [own, base1] = ["refs/heads/b:own", "refs/heads/main:main"];
    const url = fake.gitUrl("acme/widgets");
    await git(work, "fetch", "--quiet", "--no-write-fetch-head", url, own, base1);
    const wrote = (range: string) => git(work, "log", "--format=%an|%ae|%at|%B", range);
    expect(await wrote(`${base}..main`)).toBe(await wrote(`${base}~1..own`));
    // The host names the pull request for each commit it brought, and for no other.
    for (const [commit, numbers] of [
      [sha, [1]],
      [(await git(work, "rev-parse", "main~1")).trim(), [1]],
      [base, []],
    ] as const) {
      const pulls = await api(fake, "GET", `/repos/acme/widgets/commits/${commit}/pulls`);
      expect(((await pulls.json()) as { number: number }[]).map((p) => p.number)).toEqual([
        ...numbers,
      ]);
    }
    expect((await git(work, "rev-parse", "FETCH_HEAD~2")).trim()).toBe(base);
    const names = await git(work, "ls-tree", "--name-only", "FETCH_HEAD");
    expect(names.trim().split("\n")).toEqual(["a.txt", "b.txt", "c.txt", "z.txt"]);
  }, 20_000); // several real git children

  test("a head that moved is a 409, and a pull request that is not clean is a 405", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    const { head } = await opened(fake);
    const before = fake.branchSha("acme/widgets", "main");
    const moved = await api(fake, "PUT", "/repos/acme/widgets/pulls/1/merge", {
      sha: "f".repeat(40),
      merge_method: "merge",
    });
    expect(moved.status).toBe(409);
    fake.setMergeableState("acme/widgets", 1, "blocked");
    const blocked = await api(fake, "PUT", "/repos/acme/widgets/pulls/1/merge", { sha: head });
    expect(blocked.status).toBe(405);
    expect(fake.branchSha("acme/widgets", "main")).toBe(before);
  });

  test("a merge commit lands on the base; statuses, check runs, rules and comments read back", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    const { head } = await opened(fake);
    const merged = await api(fake, "PUT", "/repos/acme/widgets/pulls/1/merge", {
      sha: head,
      merge_method: "merge",
    });
    const { sha } = (await merged.json()) as { sha: string };
    expect(fake.branchSha("acme/widgets", "main")).toBe(sha);
    fake.addCheckRun("acme/widgets", sha, { status: "completed", conclusion: "failure" });
    fake.setCommitStatus("acme/widgets", sha, "success");
    fake.setBranchRules("acme/widgets", "main", [{ type: "pull_request" }]);
    const runs = await api(fake, "GET", `/repos/acme/widgets/commits/${sha}/check-runs`);
    expect(((await runs.json()) as { total_count: number }).total_count).toBe(1);
    const status = await api(fake, "GET", `/repos/acme/widgets/commits/${sha}/status`);
    expect(((await status.json()) as { statuses: unknown[] }).statuses).toHaveLength(1);
    const rules = await api(fake, "GET", "/repos/acme/widgets/rules/branches/main");
    expect(await rules.json()).toEqual([{ type: "pull_request" }]);
    const comment = await api(fake, "POST", "/repos/acme/widgets/issues/1/comments", {
      body: "Merged.",
    });
    expect(comment.status).toBe(201);
    expect(fake.commentsOn("acme/widgets", 1)).toEqual(["Merged."]);
  });

  test("check runs and statuses page as GitHub pages them, with the full total_count", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    const sha = fake.writeOnBranch("acme/widgets", "main", { "a.txt": "a\n" }, "base");
    for (let i = 0; i < 101; i += 1) {
      fake.addCheckRun("acme/widgets", sha, { status: "completed", conclusion: "success" });
      fake.setCommitStatus("acme/widgets", sha, "success", `ctx ${i}`);
    }
    type Page = { total_count: number; check_runs?: unknown[]; statuses?: unknown[] };
    const read = async (path: string): Promise<Page> =>
      (await (await api(fake, "GET", `/repos/acme/widgets/commits/${sha}/${path}`)).json()) as Page;
    const runsDefault = await read("check-runs");
    expect(runsDefault.total_count).toBe(101);
    expect(runsDefault.check_runs).toHaveLength(30);
    expect((await read("check-runs?per_page=100&page=2")).check_runs).toHaveLength(1);
    expect((await read("check-runs?per_page=500")).check_runs).toHaveLength(100);
    const statusDefault = await read("status");
    expect(statusDefault.total_count).toBe(101);
    expect(statusDefault.statuses).toHaveLength(30);
    expect((await read("status?per_page=100&page=2")).statuses).toHaveLength(1);
  });

  test("the combined state is failure on any failure or error, pending on none or any pending", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    const sha = fake.writeOnBranch("acme/widgets", "main", { "a.txt": "a\n" }, "base");
    const state = async () => {
      const res = await api(fake, "GET", `/repos/acme/widgets/commits/${sha}/status`);
      return ((await res.json()) as { state: string; total_count: number }).state;
    };
    expect(await state()).toBe("pending");
    fake.setCommitStatus("acme/widgets", sha, "success", "a");
    expect(await state()).toBe("success");
    fake.setCommitStatus("acme/widgets", sha, "pending", "b");
    expect(await state()).toBe("pending");
    fake.setCommitStatus("acme/widgets", sha, "error", "c");
    expect(await state()).toBe("failure");
  });

  test("a pull request's head can be set apart from its branch, and a branch moved anywhere", async () => {
    const fake = start({ repos: ["acme/widgets"] });
    const { head } = await opened(fake);
    const base = fake.branchSha("acme/widgets", "main") as string;
    expect((fake.pullOf("acme/widgets", 1)?.["head"] as { sha: string }).sha).toBe(head);
    fake.setPullHead("acme/widgets", 1, base);
    expect((fake.pullOf("acme/widgets", 1)?.["head"] as { sha: string }).sha).toBe(base);
    expect(fake.branchSha("acme/widgets", "b")).toBe(head);
    const later = fake.writeOnBranch("acme/widgets", "main", { "c.txt": "c\n" }, "later");
    fake.moveBranch("acme/widgets", "main", base);
    expect(fake.branchSha("acme/widgets", "main")).toBe(base);
    fake.moveBranch("acme/widgets", "main", later);
    expect(fake.branchSha("acme/widgets", "main")).toBe(later);
  });
});

describe("the GitHub App endpoints", () => {
  test("a manifest code converts once, into a 2048-bit PKCS#1 key and secrets", async () => {
    const fake = start();
    const code = fake.submitManifest({ name: "CrewHaus for acme" });
    const first = await api(fake, "POST", `/app-manifests/${code}/conversions`);
    expect(first.status).toBe(201);
    const b = (await first.json()) as Record<string, string>;
    // Built from parts: no key-shaped literal is committed.
    expect(b["pem"]).toContain(["-----BEGIN RSA", "PRIVATE KEY-----"].join(" "));
    expect(typeof b["webhook_secret"]).toBe("string");
    expect(typeof b["client_secret"]).toBe("string");
    expect((await api(fake, "POST", `/app-manifests/${code}/conversions`)).status).toBe(404);
  });

  test("App endpoints take only a JWT the app's own key signed, for it, ending within 10 minutes", async () => {
    const fake = start();
    const { app, pem } = await convert(fake, { metadata: "read" });
    fake.install(app, { account: "acme", repos: ["acme/widgets"] });
    const other = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }).privateKey;
    const list = (auth: string) => authed(fake, "GET", "/app/installations", auth);
    expect((await list(jwt(app, pem))).status).toBe(200);
    expect((await list(jwt(app, other))).status).toBe(401);
    expect(
      (await list(jwt(app, pem, { exp: Math.floor(Date.now() / 1000) + 11 * 60 }))).status,
    ).toBe(401);
    expect((await list(jwt(app, pem, { iss: String(app + 1) }))).status).toBe(401);
  }, 20_000);

  test("the app itself is read with its own JWT, its homepage as the manifest or its owner gave it", async () => {
    const fake = start();
    const { app, pem } = await convert(fake, { metadata: "read" });
    const read = (auth: string) => authed(fake, "GET", "/app", auth);
    expect((await read("Bearer nothing")).status).toBe(401);
    fake.setHomepage(app, "https://home.example.test");
    const answer = await read(jwt(app, pem));
    expect(await answer.json()).toMatchObject({
      id: app,
      external_url: "https://home.example.test",
    });
  });

  test("a token is narrowed to the installation's repositories and permissions, else 422", async () => {
    const fake = start();
    const { app, pem } = await convert(fake, { metadata: "read", contents: "read" });
    const id = fake.install(app, { account: "acme", repos: ["acme/widgets"] });
    const mint = (body: unknown) =>
      authed(fake, "POST", `/app/installations/${id}/access_tokens`, jwt(app, pem), body);
    const widgets = fake.repoId("acme/widgets");
    const ok = await mint({ repository_ids: [widgets], permissions: { contents: "read" } });
    expect(ok.status).toBe(201);
    expect(await ok.json()).toMatchObject({
      permissions: { contents: "read" },
      repository_selection: "selected",
    });
    expect((await mint({ permissions: { contents: "write" } })).status).toBe(422);
    expect((await mint({ repository_ids: [fake.repoId("acme/other")] })).status).toBe(422);
    const token = fake.issuedTokens()[0]?.token as string;
    const repos = await authed(fake, "GET", "/installation/repositories", `Bearer ${token}`);
    expect(await repos.json()).toMatchObject({
      repositories: [{ id: widgets, full_name: "acme/widgets" }],
    });
    expect((await authed(fake, "DELETE", "/installation/token", `Bearer ${token}`)).status).toBe(
      204,
    );
    expect(fake.revokedTokens()).toEqual([token]);
    expect(
      (await authed(fake, "GET", "/installation/repositories", `Bearer ${token}`)).status,
    ).toBe(401);
  });

  test("a token expires by the fake's clock", async () => {
    let now = Date.parse("2026-12-09T12:00:00.000Z");
    const fake = start({ now: () => now });
    const { app, pem } = await convert(fake, { metadata: "read" });
    const id = fake.install(app, { account: "acme", repos: ["acme/widgets"] });
    const seconds = Math.floor(now / 1000);
    const res = await authed(
      fake,
      "POST",
      `/app/installations/${id}/access_tokens`,
      jwt(app, pem, { iat: seconds - 60, exp: seconds + 540 }),
      {},
    );
    const { expires_at } = (await res.json()) as { expires_at: string };
    expect(expires_at).toBe("2026-12-09T13:00:00.000Z");
    now += 61 * 60 * 1000;
    const token = fake.issuedTokens()[0]?.token as string;
    expect(
      (await authed(fake, "GET", "/installation/repositories", `Bearer ${token}`)).status,
    ).toBe(401);
  });

  test("a person signs in once; the user token is revoked with the client secret", async () => {
    const fake = start();
    const { clientId, clientSecret } = await convert(fake, { metadata: "read" });
    const code = fake.authorizeUser(clientId, { id: 42, login: "octo" });
    const exchange = async () =>
      (await (
        await api(fake, "POST", "/login/oauth/access_token", {
          client_id: clientId,
          client_secret: clientSecret,
          code,
        })
      ).json()) as { access_token?: string };
    const { access_token } = await exchange();
    expect(typeof access_token).toBe("string");
    expect((await exchange()).access_token).toBeUndefined();
    const me = await authed(fake, "GET", "/user", `Bearer ${access_token}`);
    expect(await me.json()).toEqual({ id: 42, login: "octo" });
    const basic = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    const wrong = `Basic ${Buffer.from(`${clientId}:nope`).toString("base64")}`;
    const path = `/applications/${clientId}/token`;
    expect((await authed(fake, "DELETE", path, wrong, { access_token })).status).toBe(401);
    expect((await authed(fake, "DELETE", path, basic, { access_token })).status).toBe(204);
    expect(fake.revokedUserTokens()).toEqual([access_token]);
  });

  test("a webhook is signed with the secret it is given", async () => {
    const fake = start();
    const secret = ["hook", "secret", "from", "parts"].join("-");
    let seen = "";
    const receiver = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        seen = req.headers.get("x-hub-signature-256") ?? "";
        await req.text();
        return new Response("ok");
      },
    });
    try {
      await fake.deliverWebhook(
        `http://127.0.0.1:${receiver.port}/hooks`,
        "ping",
        { a: 1 },
        secret,
      );
      const want = createHmac("sha256", secret)
        .update(JSON.stringify({ a: 1 }))
        .digest("hex");
      expect(seen).toBe(`sha256=${want}`);
    } finally {
      receiver.stop(true);
    }
  });
});
