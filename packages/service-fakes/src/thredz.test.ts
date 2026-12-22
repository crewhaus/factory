import { afterEach, describe, expect, test } from "bun:test";
import { MASKED } from "./record";
import { type FakeThredz, type FakeThredzOptions, fakeThredz, keyDigest } from "./thredz";

const fakes: FakeThredz[] = [];
afterEach(async () => {
  while (fakes.length > 0) await (fakes.pop() as FakeThredz).stop();
});

function start(opts: FakeThredzOptions = {}): FakeThredz {
  const fake = fakeThredz(opts);
  fakes.push(fake);
  return fake;
}

describe("fakeThredz", () => {
  test("baseUrl is the /api prefix a harness's thredz.base_url names", () => {
    const fake = start();
    expect(fake.baseUrl).toBe(`${fake.url}/api`);
  });

  test.each(["/wiki/stats", "/keys", "/listeners/usage"])(
    "the status probe's %s has a default reply",
    async (path) => {
      const fake = start();
      const res = await fetch(`${fake.baseUrl}${path}`);
      expect(res.status).not.toBe(404);
      expect(fake.calls().map((call) => `${call.method} ${call.path}`)).toEqual([`GET ${path}`]);
    },
  );

  test("anything unregistered is a 404 with the API's message, and is still recorded", async () => {
    const fake = start();
    const res = await fetch(`${fake.baseUrl}/nothing/here`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: "Not found" });
    expect(fake.calls()).toHaveLength(1);
  });

  test("a path outside the /api prefix is a 404 and is not recorded", async () => {
    const fake = start();
    expect((await fetch(`${fake.url}/wiki/stats`)).status).toBe(404);
    expect(fake.calls()).toHaveLength(0);
  });

  test("route() replaces a reply, with a value or a function of the call", async () => {
    const fake = start({ routes: { "GET /wiki/stats": { status: 200, body: { articles: 3 } } } });
    expect(await (await fetch(`${fake.baseUrl}/wiki/stats`)).json()).toEqual({ articles: 3 });
    fake.route("GET /wiki/stats", (call) => ({ status: 201, body: { search: call.search } }));
    const res = await fetch(`${fake.baseUrl}/wiki/stats?x=1`);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ search: "?x=1" });
  });

  test("calls() reduces the auth headers to present or absent", async () => {
    const fake = start();
    const planted = ["thz", "not", "real"].join("_");
    await fetch(`${fake.baseUrl}/wiki/stats`, {
      headers: { authorization: `Bearer ${planted}`, "x-api-key": planted },
    });
    await fetch(`${fake.baseUrl}/wiki/stats`);
    const [withKey, without] = fake.calls();
    expect(withKey?.authorization).toBe("present");
    expect(withKey?.apiKeyHeader).toBe("present");
    expect(without?.authorization).toBe("absent");
    expect(without?.apiKeyHeader).toBe("absent");
    expect(JSON.stringify(fake.calls())).not.toContain(planted);
  });

  test("a recorded body holds no credential, and idempotency travels in its header", async () => {
    const fake = start();
    const planted = ["not", "real"].join("-");
    await fetch(`${fake.baseUrl}/keys`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "ref-1" },
      body: JSON.stringify({ name: "n", token: planted }),
    });
    const [call] = fake.calls();
    expect(call?.idempotencyKey).toBe("ref-1");
    expect(call?.body).toEqual({ name: "n", token: MASKED });
  });
});

describe("a fake with a workspace", () => {
  const ask = async (
    fake: FakeThredz,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await fetch(`${fake.baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  test("lists in pages, by space, and leaves the trash out", async () => {
    const fake = start({
      workspace: {
        articles: [
          { slug: "a", space: "desk" },
          { slug: "b", space: "desk" },
          { slug: "c", space: "drafts" },
        ],
        records: [{ id: "r1" }, { id: "r2" }, { id: "r3" }],
      },
    });
    const slugs = async (query: string) => {
      const { body } = await ask(fake, "GET", `/wiki/articles${query}`);
      const rows = body["articles"] as { slug: string; versions?: unknown }[];
      expect(rows.some((row) => row.versions !== undefined)).toBe(false);
      return { slugs: rows.map((row) => row.slug), cursor: body["cursor"] };
    };
    expect(await slugs("?limit=2")).toEqual({ slugs: ["a", "b"], cursor: "2" });
    expect(await slugs("?limit=2&cursor=2")).toEqual({ slugs: ["c"], cursor: null });
    expect((await slugs("?space=desk")).slugs).toEqual(["a", "b"]);
    await ask(fake, "DELETE", "/wiki/articles/a?space=desk");
    expect((await slugs("")).slugs).toEqual(["b", "c"]);
    const page = await ask(fake, "GET", "/records?limit=2&page=2");
    expect((page.body["records"] as unknown[]).length).toBe(1);
  });

  test("an update needs the version there, and keeps each version with its message", async () => {
    const fake = start({ workspace: { articles: [{ slug: "a", body: "one" }] } });
    const stale = await ask(fake, "PATCH", "/wiki/articles/a", { body: "two", version: 9 });
    expect([stale.status, stale.body["code"]]).toEqual([409, "stale_article_version"]);
    const done = await ask(fake, "PATCH", "/wiki/articles/a", {
      body: "two",
      version: 1,
      editMessage: "why",
    });
    expect([done.status, done.body["version"]]).toEqual([200, 2]);
    expect(fake.article("a")?.versions.map(({ body, editMessage }) => [body, editMessage])).toEqual(
      [
        ["one", null],
        ["two", "why"],
      ],
    );
    expect((await ask(fake, "GET", "/wiki/articles/a/versions/1")).body["body"]).toBe("one");
  });

  test("one name in two spaces needs its space, and a taken one can't be added again", async () => {
    const fake = start({
      workspace: {
        articles: [
          { slug: "a", space: "desk" },
          { slug: "a", space: "drafts" },
        ],
      },
    });
    const codes = [
      await ask(fake, "GET", "/wiki/articles/a"),
      await ask(fake, "POST", "/wiki/articles?space=desk", { slug: "a", body: "x" }),
      await ask(fake, "POST", "/wiki/articles?space=nowhere", { slug: "b", body: "x" }),
    ].map(({ status, body }) => [status, body["code"]]);
    expect(codes).toEqual([
      [409, "ambiguous_article_slug"],
      [409, "slug_conflict"],
      [404, "wiki_space_not_found"],
    ]);
    expect((await ask(fake, "GET", "/wiki/articles/a?space=desk")).status).toBe(200);
  });

  test("trashed is gone until it is restored", async () => {
    const fake = start({ workspace: { articles: [{ slug: "a" }] } });
    expect((await ask(fake, "POST", "/wiki/articles/a/restore")).status).toBe(400);
    expect((await ask(fake, "DELETE", "/wiki/articles/a")).status).toBe(200);
    expect((await ask(fake, "GET", "/wiki/articles/a")).status).toBe(404);
    expect((await ask(fake, "POST", "/wiki/articles/a/restore")).status).toBe(200);
    expect((await ask(fake, "GET", "/wiki/articles/a")).status).toBe(200);
  });

  test("a record takes the fields it is sent, with a new time", async () => {
    const fake = start({ workspace: { records: [{ id: "r1", title: "One" }] } });
    const before = fake.record("r1");
    await ask(fake, "PUT", "/records/r1", { customFields: { stage: "won" } });
    expect(fake.record("r1")).toMatchObject({ title: "One", customFields: { stage: "won" } });
    expect(fake.record("r1")?.["updatedAt"]).not.toBe(before?.["updatedAt"]);
  });

  test("a lost answer: the write landed, its caller is told nothing of it, and only once", async () => {
    const fake = start({ workspace: { articles: [{ slug: "a" }] } });
    fake.loseNextAnswer();
    expect((await ask(fake, "GET", "/wiki/articles/a")).status).toBe(200);
    expect((await ask(fake, "PATCH", "/wiki/articles/a", { body: "x", version: 1 })).status).toBe(
      504,
    );
    expect(fake.article("a")?.version).toBe(2);
    expect((await ask(fake, "PATCH", "/wiki/articles/a", { body: "y", version: 2 })).status).toBe(
      200,
    );
  });

  test("a call names its key by the label its digest was given, and a reply can carry headers", async () => {
    const value = ["not", "a", "real", "one"].join("-");
    const fake = start({
      keyLabels: { [keyDigest(value)]: "crew" },
      routes: { "GET /busy": { status: 429, body: {}, headers: { "retry-after": "9" } } },
    });
    const res = await fetch(`${fake.baseUrl}/busy`, { headers: { "x-api-key": value } });
    expect(res.headers.get("retry-after")).toBe("9");
    await fetch(`${fake.baseUrl}/busy`);
    expect(fake.calls().map((call) => call.keyLabel)).toEqual(["crew", null]);
    expect(JSON.stringify(fake.calls())).not.toContain(value);
  });

  test("a route in place of the workspace's answer can be taken away again", async () => {
    const fake = start({ workspace: { articles: [{ slug: "a" }] } });
    fake.route("GET /wiki/articles/a", { status: 503, body: {} });
    expect((await ask(fake, "GET", "/wiki/articles/a")).status).toBe(503);
    fake.route("GET /wiki/articles/a", undefined);
    expect((await ask(fake, "GET", "/wiki/articles/a")).status).toBe(200);
  });
});
