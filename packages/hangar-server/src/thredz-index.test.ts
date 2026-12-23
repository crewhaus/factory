/**
 * The names Home holds of what harnesses keep in Thredz: which key and space each comes from,
 * how often and how much is asked, and what is said while Thredz does not answer.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FakeThredz, type FakeThredzOptions, fakeThredz, keyDigest } from "service-fakes";
import {
  IDENTITIES_MAX,
  type SessionContext,
  callThredz,
  resolveThredzIdentity,
  thredzIdentities,
} from "./thredz";
import { capabilitiesOf } from "./thredz-capabilities";
import {
  NAMES_EVERY_MS,
  NAMES_MAX,
  NAMES_RETRY_MS,
  type NamedHarness,
  PAGE_MAX_BYTES,
  TITLE_MAX,
  createThredzNames,
} from "./thredz-index";

/** Not credentials: words joined at runtime. */
const CREW = ["crew", "fixture", "value"].join("-");
const WRITER = ["writer", "fixture", "value"].join("-");
const READER = ["reader", "fixture", "value"].join("-");
const LABELS = {
  [keyDigest(CREW)]: "crew",
  [keyDigest(WRITER)]: "writer",
  [keyDigest(READER)]: "reader",
};

const roots: string[] = [];
const fakes: FakeThredz[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.stop(true);
  while (fakes.length > 0) await (fakes.pop() as FakeThredz).stop();
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

function start(opts: FakeThredzOptions = {}): FakeThredz {
  const fake = fakeThredz({ keyLabels: LABELS, ...opts });
  fakes.push(fake);
  return fake;
}

const KEYS = { CREW_VALUE: CREW, WRITER_VALUE: WRITER, READER_VALUE: READER };

function harness(
  id: string,
  spec: readonly string[],
  keys: Readonly<Record<string, string>> = KEYS,
): NamedHarness {
  const root = mkdtempSync(join(tmpdir(), "thredz-names-"));
  roots.push(root);
  const dir = join(root, id);
  mkdirSync(dir);
  writeFileSync(join(dir, "crewhaus.yaml"), `${spec.join("\n")}\n`);
  const lines = Object.entries(keys).map(([name, value]) => `${name}=${value}\n`);
  writeFileSync(join(dir, ".env"), lines.join(""));
  return { id, dir };
}

const contextOf = ({ dir }: { readonly dir: string }): SessionContext => {
  const whole = {
    // Home's own environment has a value for every name too. No identity may use one.
    env: { CREW_VALUE: READER, WRITER_VALUE: READER, READER_VALUE: READER, THREDZ_API_KEY: READER },
    contain: (segments: readonly string[]) => join(dir, ...segments),
  };
  return whole;
};

const SIMPLE = (fake: FakeThredz, ...more: string[]) => [
  "name: simple",
  "target: cli",
  "thredz:",
  "  api_key: $CREW_VALUE",
  `  base_url: ${fake.baseUrl}`,
  ...more,
];

const CREW_SPEC = (fake: FakeThredz) => [
  "name: desk",
  "target: crew",
  "thredz:",
  "  roles:",
  "    writer:",
  "      api_key: $WRITER_VALUE",
  "      space: drafts",
  "    reader:",
  "      api_key: $READER_VALUE",
  "  api_key: $CREW_VALUE",
  `  base_url: ${fake.baseUrl}`,
  "  space: shared-desk",
];

/** A clock a test moves. */
function clock(at = Date.parse("2026-08-03T00:00:00.000Z")) {
  const state = { at };
  const pass = (ms: number): void => {
    state.at += ms;
  };
  return { now: () => state.at, pass };
}

const listed = async (
  names: ReturnType<typeof createThredzNames>,
  at: NamedHarness,
): Promise<string[]> => {
  const rows = await names.of(at)?.list();
  return [
    ...(rows?.wiki ?? []).map((r) => `wiki ${r.role ?? "crew"} ${r.space ?? "-"} ${r.id}`),
    ...(rows?.records ?? []).map((r) => `record ${r.role ?? "crew"} ${r.id}`),
  ].sort();
};

describe("whose key, and which space", () => {
  test("each role and the crew ask with their own key, each for its own space", async () => {
    const fake = start({
      workspace: {
        articles: [
          { slug: "draft", space: "drafts" },
          { slug: "handbook", space: "shared-desk" },
        ],
      },
    });
    const at = harness("hrn_0000000000000001", CREW_SPEC(fake));
    const found = thredzIdentities(contextOf(at));
    expect(
      found.declared && found.identities.map(({ role, space }) => [role ?? "crew", space]),
    ).toEqual([
      ["crew", "shared-desk"],
      ["writer", "drafts"],
      ["reader", "shared-desk"],
    ]);
    const names = createThredzNames({ enabled: () => true, contextOf, now: clock().now });
    await names.refresh([at]);
    const asked = fake
      .calls()
      .filter((call) => call.path === "/wiki/articles")
      .map((call) => [call.keyLabel, new URLSearchParams(call.search).get("space")]);
    expect(asked.sort()).toEqual([
      ["crew", "shared-desk"],
      ["reader", "shared-desk"],
      ["writer", "drafts"],
    ]);
    expect(
      fake.calls().every((call) => call.search.includes("fields") || call.path === "/records"),
    ).toBe(true);
    expect(await listed(names, at)).toEqual([
      "wiki crew shared-desk handbook",
      "wiki reader shared-desk handbook",
      "wiki writer drafts draft",
    ]);
  });

  test("an item's own space is used in place of the key's, and none means none", () => {
    const fake = start();
    const ctx = contextOf(harness("hrn_0000000000000001", CREW_SPEC(fake)));
    expect(resolveThredzIdentity(ctx, { role: "writer" })).toMatchObject({ space: "drafts" });
    expect(resolveThredzIdentity(ctx, { role: "writer", space: "other" })).toMatchObject({
      session: { key: WRITER },
      space: "other",
    });
    expect(resolveThredzIdentity(ctx, { space: null })?.space).toBeUndefined();
    expect(resolveThredzIdentity(ctx, { role: "constructor" })).toBeUndefined();
  });

  test("a role that uses the crew's key lists nothing a second time", async () => {
    const fake = start({
      workspace: { articles: [{ slug: "one" }], records: [{ id: "rec1" }] },
    });
    const at = harness("hrn_0000000000000001", [
      "name: desk",
      "target: crew",
      "thredz:",
      "  api_key: $CREW_VALUE",
      `  base_url: ${fake.baseUrl}`,
      "  roles:",
      "    writer:",
      "      visibility: shared",
    ]);
    const names = createThredzNames({ enabled: () => true, contextOf, now: clock().now });
    await names.refresh([at]);
    expect(fake.calls().map((call) => call.path)).toEqual(["/wiki/articles", "/records"]);
    expect(await listed(names, at)).toEqual(["record crew rec1", "wiki crew - one"]);
  });

  test("a research harness uses no Thredz, whatever its block says", async () => {
    const fake = start({ workspace: { articles: [{ slug: "one" }] } });
    const spec = SIMPLE(fake).map((line) => (line === "target: cli" ? "target: research" : line));
    const at = harness("hrn_0000000000000001", spec);
    expect(thredzIdentities(contextOf(at))).toEqual({
      declared: false,
      note: "A research harness doesn't use its `thredz:` block.",
    });
    const names = createThredzNames({ enabled: () => true, contextOf, now: clock().now });
    await names.refresh([at]);
    expect(names.of(at)).toBeUndefined();
    expect(names.state(at)).toEqual({ state: "off" });
    expect(fake.calls()).toEqual([]);
  });
});

describe("which key may be used, and where it is sent", () => {
  const sessionsOf = (at: NamedHarness) => {
    const found = thredzIdentities(contextOf(at));
    return found.declared
      ? found.identities.map(({ role, session, note, keySource }) => ({
          who: role ?? "crew",
          usable: session !== null,
          note,
          keySource,
        }))
      : [];
  };

  test("only a value in the harness's own .env: a name Home alone has a value for asks nothing", async () => {
    const fake = start({ workspace: { articles: [{ slug: "one" }] } });
    const names = createThredzNames({ enabled: () => true, contextOf, now: clock().now });
    const at = harness("hrn_0000000000000001", SIMPLE(fake), { OTHER_VALUE: "x" });
    await names.refresh([at]);
    expect(fake.calls()).toEqual([]);
    expect(names.state(at)).toEqual({ state: "off" });
    expect(sessionsOf(at)).toEqual([
      {
        who: "crew",
        usable: false,
        keySource: null,
        note: expect.stringContaining("not in the harness's own .env"),
      },
    ]);
    // The same name, with a value of the harness's own.
    writeFileSync(join(at.dir, ".env.local"), `CREW_VALUE=${CREW}\n`);
    await names.refresh([at]);
    expect(fake.calls().map((call) => call.keyLabel)).toEqual(["crew", "crew"]);
    expect(names.state(at).state).toBe("live");
  });

  test("the default name is the harness's own too, and so is each role's", async () => {
    const fake = start();
    const usable = (spec: readonly string[], keys: Record<string, string>) =>
      sessionsOf(harness("hrn_0000000000000001", spec, keys)).map((each) => [
        each.who,
        each.usable,
      ]);
    const unnamed = SIMPLE(fake).filter((line) => line !== "  api_key: $CREW_VALUE");
    expect(usable(unnamed, {})).toEqual([["crew", false]]);
    expect(usable(unnamed, { THREDZ_API_KEY: CREW })).toEqual([["crew", true]]);
    expect(usable(CREW_SPEC(fake), { WRITER_VALUE: WRITER })).toEqual([
      ["crew", false],
      ["writer", true],
      ["reader", false],
    ]);
  });

  test("only over https, or to this computer", () => {
    const at = (url: string) =>
      sessionsOf(
        harness("hrn_0000000000000001", [
          "name: simple",
          "target: cli",
          "thredz:",
          "  api_key: $CREW_VALUE",
          `  base_url: ${url}`,
        ]),
      ).map(({ usable }) => usable);
    for (const [url, usable] of [
      ["https://thredz.example/api", true],
      ["http://127.0.0.1:4000/api", true],
      ["http://localhost:4000/api", true],
      ["http://[::1]:4000/api", true],
      ["http://thredz.example/api", false],
      ["http://localhost.thredz.example/api", false],
      ["http://127.0.0.1@thredz.example/api", false],
      ["ftp://thredz.example/api", false],
      ["thredz.example/api", false],
    ] as const) {
      expect([url, at(url)]).toEqual([url, [usable]]);
    }
  });

  test("a redirect is not followed", async () => {
    const elsewhere = start();
    const fake = start();
    fake.route("GET /wiki/articles", {
      status: 302,
      body: {},
      headers: { location: `${elsewhere.baseUrl}/wiki/articles` },
    });
    const at = harness("hrn_0000000000000001", SIMPLE(fake));
    const names = createThredzNames({ enabled: () => true, contextOf, now: clock().now });
    await names.refresh([at]);
    expect(fake.calls()).toHaveLength(1);
    expect(elsewhere.calls()).toEqual([]);
    expect(names.state(at)).toEqual({ state: "cached" });
  });
});

describe("how much is kept of an answer", () => {
  const reading = async (wiki: unknown, records: unknown[] = []) => {
    const fake = start();
    fake.route("GET /wiki/articles", { status: 200, body: wiki });
    fake.route("GET /records", { status: 200, body: { records } });
    const at = harness("hrn_0000000000000001", SIMPLE(fake));
    const names = createThredzNames({ enabled: () => true, contextOf, now: clock().now });
    await names.refresh([at]);
    return { fake, at, names };
  };

  /** A workspace that answers everything with this, and what it was asked with. */
  function answering(answer: () => Response): { baseUrl: string; asked: (string | null)[] } {
    const asked: (string | null)[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        asked.push(req.headers.get("accept-encoding"));
        return answer();
      },
    });
    servers.push(server);
    return { baseUrl: `http://127.0.0.1:${server.port}/api`, asked };
  }
  const from = (baseUrl: string) =>
    harness("hrn_0000000000000001", [
      "name: simple",
      "target: cli",
      "thredz:",
      "  api_key: $CREW_VALUE",
      `  base_url: ${baseUrl}`,
    ]);

  test("an answer is asked for as it is, and a compressed one is one that never came", async () => {
    const body = Bun.gzipSync(JSON.stringify({ articles: [{ slug: "one" }], records: [] }));
    const { baseUrl, asked } = answering(
      () => new Response(body, { headers: { "content-encoding": "gzip" } }),
    );
    const at = from(baseUrl);
    const names = createThredzNames({ enabled: () => true, contextOf, now: clock().now });
    await names.refresh([at]);
    expect(asked).toEqual(["identity"]);
    expect(names.state(at)).toEqual({ state: "cached" });
    await expect(names.of(at)?.list() as Promise<unknown>).rejects.toThrow("could not be reached");
  });

  test("nothing more of an answer is sent once it is refused", async () => {
    for (const coded of [true, false]) {
      let stopped = (): void => {};
      const ended = new Promise<void>((done) => {
        stopped = done;
      });
      const { baseUrl } = answering(
        () =>
          new Response(
            new ReadableStream({
              async pull(controller) {
                await Bun.sleep(1);
                controller.enqueue(new Uint8Array(256 * 1024));
              },
              cancel: () => stopped(),
            }),
            { headers: coded ? { "content-encoding": "gzip" } : {} },
          ),
      );
      const session = resolveThredzIdentity(contextOf(from(baseUrl)))?.session;
      if (session === null || session === undefined) throw new Error("no session");
      const answer = await callThredz(session, "GET", "/wiki/articles", { maxBytes: 1024 * 1024 });
      expect([coded, answer.ok, answer.status]).toEqual([coded, false, 0]);
      await ended;
    }
  }, 20_000); // two streams that never end

  test("an answer past the bound is one that never came", async () => {
    const { fake, at, names } = await reading({
      articles: [{ slug: "one", title: "x".repeat(PAGE_MAX_BYTES) }],
    });
    expect(names.state(at)).toEqual({ state: "cached" });
    await expect(names.of(at)?.list() as Promise<unknown>).rejects.toThrow("could not be reached");
    expect(fake.calls()).toHaveLength(1);
  });

  test("a name, a state and a tag are cut to a length, and a row no item can name is left out", async () => {
    const long = "y".repeat(5000);
    const { at, names } = await reading(
      {
        articles: [
          { slug: "one", title: long, status: long, tags: Array(100).fill(long), updatedAt: long },
          { slug: "s".repeat(5000), title: "Too long an id" },
          { slug: "two/../three", title: "Not an id" },
          { slug: "four", title: "Four", spaceSlug: "s".repeat(5000) },
        ],
      },
      [
        { id: "rec1", title: long },
        { id: "r".repeat(5000), title: "Too long an id" },
      ],
    );
    const rows = await names.of(at)?.list();
    expect(rows?.wiki?.map((row) => row.id)).toEqual(["one"]);
    expect(rows?.records?.map((row) => row.id)).toEqual(["rec1"]);
    // Counted, so whoever lists them is told.
    expect(rows?.unaddressable).toBe(4);
    expect(rows?.wiki?.[0]?.title).toBe("y".repeat(TITLE_MAX));
    expect(JSON.stringify(rows).length).toBeLessThan(4000);
  });

  test("a list that never ends is read in a bounded number of pages", async () => {
    const { fake } = await reading({ articles: [{ slug: "one" }], cursor: "again" });
    const pages = fake.calls().filter((call) => call.path === "/wiki/articles");
    expect(pages).toHaveLength(10);
  });

  test("its mark is the same until what is kept changes", async () => {
    const { at, names } = await reading({ articles: [{ slug: "one", title: "One" }] });
    const mark = names.of(at)?.mark;
    expect(names.of(at)?.mark).toBe(mark as string);
    const session = resolveThredzIdentity(contextOf(at))?.session;
    if (session === null || session === undefined) throw new Error("no session");
    names.wrote(session, { store: "wiki", id: "one" }, { slug: "one", title: "Two" });
    expect(names.of(at)?.mark).not.toBe(mark);
    names.wrote(session, { store: "wiki", id: "one" }, { slug: "one", title: "One" });
    expect(names.of(at)?.mark).toBe(mark as string);
  });
});

describe("how much is asked, and how often", () => {
  test("a harness's env files are read once, and no more than its first keys are looked at", () => {
    const at = harness("hrn_0000000000000001", [
      "name: desk",
      "target: crew",
      "thredz:",
      "  api_key: $CREW_VALUE",
      "  base_url: http://127.0.0.1:9/api",
      "  roles:",
      ...Array.from({ length: 40 }, (_, n) => [`    r${n}:`, `      api_key: $ROLE_${n}`]).flat(),
    ]);
    const read: string[] = [];
    const whole = contextOf(at);
    const found = thredzIdentities({
      ...whole,
      contain: (segments) => {
        read.push(segments.join("/"));
        return whole.contain(segments);
      },
    });
    if (!found.declared) throw new Error(found.note);
    expect(found.identities.map(({ role }) => role ?? "crew")).toEqual([
      "crew",
      ...Array.from({ length: IDENTITIES_MAX - 1 }, (_, n) => `r${n}`),
    ]);
    expect(found.leftOut).toBe(41 - IDENTITIES_MAX);
    // The folder, the spec once, and the folder again once its env files are read for every key.
    expect(read).toEqual(["", "crewhaus.yaml", ""]);
  });

  test("a workspace that does not answer holds up no other, now or at the next reading", async () => {
    const fake = start({ workspace: { articles: [{ slug: "one" }] } });
    const time = clock();
    const slow = harness("hrn_0000000000000001", SIMPLE(fake));
    const quick = harness(
      "hrn_0000000000000002",
      SIMPLE(fake).map((line) => line.replace("$CREW_VALUE", "$WRITER_VALUE")),
    );
    const asked: string[] = [];
    const names = createThredzNames({
      enabled: () => true,
      contextOf,
      now: time.now,
      call: (session, method, path, opts) => {
        if (path === "/wiki/articles") asked.push(session.key === CREW ? "slow" : "quick");
        return session.key === CREW
          ? new Promise(() => {})
          : callThredz(session, method, path, opts);
      },
    });
    const read = async (times: number): Promise<void> => {
      void names.refresh([slow, quick]);
      const asOf = new Date(time.now()).toISOString();
      while (names.state(quick).asOf !== asOf) await Bun.sleep(1);
      expect(asked.filter((who) => who === "quick")).toHaveLength(times);
    };
    await read(1);
    time.pass(NAMES_EVERY_MS);
    await read(2);
    // The one under way is not asked a second time.
    expect(asked.filter((who) => who === "slow")).toHaveLength(1);
    expect(names.state(slow)).toEqual({ state: "cached" });
  });

  test(`one key is asked for at most ${NAMES_MAX} rows in a quarter of an hour, over every harness that uses it`, async () => {
    const fake = start({
      workspace: {
        articles: Array.from({ length: 230 }, (_, n) => ({ slug: `a-${n}` })),
        records: Array.from({ length: 180 }, (_, n) => ({ id: `rec${n}` })),
      },
    });
    const time = clock();
    const one = harness("hrn_0000000000000001", SIMPLE(fake));
    const two = harness("hrn_0000000000000002", SIMPLE(fake));
    const names = createThredzNames({ enabled: () => true, contextOf, now: time.now });
    await names.refresh([one, two]);
    const first = fake.calls().length;
    const rows = await names.of(one)?.list();
    expect((rows?.wiki?.length ?? 0) + (rows?.records?.length ?? 0)).toBe(NAMES_MAX);
    expect(rows?.records?.length).toBeGreaterThan(0);
    expect(await names.of(two)?.list()).toEqual(rows as never);
    time.pass(NAMES_EVERY_MS - 1);
    await names.refresh([one, two]);
    expect(fake.calls()).toHaveLength(first);
    time.pass(1);
    await names.refresh([one, two]);
    expect(fake.calls()).toHaveLength(first * 2);
  });

  test("asked to wait: the rows read before stay, said to be cached, and nothing is asked before then", async () => {
    const fake = start({ workspace: { articles: [{ slug: "one" }] } });
    const time = clock();
    const at = harness("hrn_0000000000000001", SIMPLE(fake));
    const names = createThredzNames({ enabled: () => true, contextOf, now: time.now });
    await names.refresh([at]);
    const read = names.state(at);
    expect(read).toEqual({ state: "live", asOf: new Date(time.now()).toISOString() });
    const mark = names.of(at)?.mark;
    fake.route("GET /wiki/articles", {
      status: 429,
      body: { message: "slow down" },
      headers: { "retry-after": "3600" },
    });
    time.pass(NAMES_EVERY_MS);
    await names.refresh([at]);
    const asked = fake.calls().length;
    expect(names.state(at)).toEqual({ ...read, state: "cached" });
    expect(await listed(names, at)).toEqual(["wiki crew - one"]);
    expect(names.of(at)?.mark).not.toBe(mark);
    time.pass(3_600_000 - 1);
    await names.refresh([at]);
    expect(fake.calls()).toHaveLength(asked);
    time.pass(1);
    await names.refresh([at]);
    expect(fake.calls()).toHaveLength(asked + 1);
  });

  test("a workspace that never answered is an error for whoever lists it, never an empty list", async () => {
    const fake = start({ workspace: { articles: [{ slug: "one" }] } });
    fake.route("GET /wiki/articles", { status: 503, body: {} });
    const time = clock();
    const at = harness("hrn_0000000000000001", SIMPLE(fake));
    const names = createThredzNames({ enabled: () => true, contextOf, now: time.now });
    await names.refresh([at]);
    expect(names.state(at)).toEqual({ state: "cached" });
    await expect(names.of(at)?.list() as Promise<unknown>).rejects.toThrow("could not be reached");
    time.pass(NAMES_RETRY_MS - 1);
    await names.refresh([at]);
    expect(fake.calls()).toHaveLength(1);
  });

  test("turned off: nothing is asked, and what was read is gone", async () => {
    const fake = start({ workspace: { articles: [{ slug: "one" }] } });
    let on = true;
    const at = harness("hrn_0000000000000001", SIMPLE(fake));
    const names = createThredzNames({ enabled: () => on, contextOf, now: clock().now });
    await names.refresh([at]);
    const asked = fake.calls().length;
    on = false;
    expect(names.of(at)).toBeUndefined();
    await names.refresh([at]);
    expect(names.state(at)).toEqual({ state: "off" });
    expect(fake.calls()).toHaveLength(asked);
    on = true;
    expect(names.of(at)).toBeUndefined();
  });

  test("two at once ask once, and a harness that left is forgotten", async () => {
    const fake = start({ workspace: { articles: [{ slug: "one" }] } });
    const at = harness("hrn_0000000000000001", SIMPLE(fake));
    const names = createThredzNames({ enabled: () => true, contextOf, now: clock().now });
    await Promise.all([names.refresh([at]), names.refresh([at])]);
    expect(fake.calls()).toHaveLength(2);
    await names.refresh([]);
    expect(names.of(at)).toBeUndefined();
  });

  test("no name is kept with a body, and Thredz's own public pages are not a harness's", async () => {
    const fake = start();
    const told = { slug: "one", title: "One", body: "the text of it", version: 2 };
    fake.route("GET /wiki/articles", {
      status: 200,
      body: { articles: [told, { slug: "help", title: "Help", visibility: "public" }] },
    });
    const at = harness("hrn_0000000000000001", SIMPLE(fake));
    const names = createThredzNames({ enabled: () => true, contextOf, now: clock().now });
    fake.route("GET /records", { status: 200, body: { records: [] } });
    await names.refresh([at]);
    expect(await names.of(at)?.list()).toEqual({
      wiki: [{ id: "one", title: "One", version: 2 }],
      records: [],
      unaddressable: 0,
    });
  });
});

describe("what a write changes here", () => {
  test("an article is replaced, added or taken out by its space, and others stay", async () => {
    const fake = start({
      workspace: {
        articles: [
          { slug: "one", space: "a" },
          { slug: "one", space: "b" },
        ],
      },
    });
    const at = harness("hrn_0000000000000001", SIMPLE(fake));
    const names = createThredzNames({ enabled: () => true, contextOf, now: clock().now });
    const session = resolveThredzIdentity(contextOf(at))?.session;
    if (session === null || session === undefined) throw new Error("no session");
    const what = { store: "wiki", space: "a", id: "one" } as const;
    expect(names.wrote(session, what, undefined)).toBe(false);
    await names.refresh([at]);
    const mark = names.of(at)?.mark;
    expect(
      names.wrote(session, what, { slug: "one", title: "New", spaceSlug: "a", version: 2 }),
    ).toBe(true);
    expect(names.of(at)?.mark).not.toBe(mark);
    const rows = (await names.of(at)?.list())?.wiki ?? [];
    expect(rows.map((row) => [row.space, row.title, row.version]).sort()).toEqual([
      ["a", "New", 2],
      ["b", "one", 1],
    ]);
    names.wrote(session, what, undefined);
    expect(await listed(names, at)).toEqual(["wiki crew b one"]);
  });
});

describe("what a key can do", () => {
  const of = (probe: Parameters<typeof capabilitiesOf>[0]) =>
    Object.fromEntries(capabilitiesOf(probe).map((each) => [each.object, each]));
  const whole = { reachable: true, accepted: true, wiki: true, admin: true };

  test("every false has a reason, for every kind of key", () => {
    for (const probe of [
      undefined,
      whole,
      { ...whole, reachable: false },
      { ...whole, accepted: false },
      { ...whole, wiki: false },
      { ...whole, admin: false },
    ]) {
      for (const { object, read, write, reason } of capabilitiesOf(probe)) {
        if (!read || !write) expect([object, reason]).toEqual([object, expect.any(String)]);
      }
    }
  });

  test("a key without the wiki reads no article, and one that is not an admin's no credential", () => {
    expect(of(whole)["article"]).toMatchObject({ read: true, write: true });
    expect(of({ ...whole, wiki: false })["article"]).toEqual({
      object: "article",
      read: false,
      write: false,
      reason: "This key can't reach the wiki.",
    });
    expect(of({ ...whole, admin: false })["credential"]).toMatchObject({ read: false });
    expect(of({ ...whole, accepted: false })["record"]).toMatchObject({
      read: false,
      reason: "Thredz did not accept this key.",
    });
  });
});
