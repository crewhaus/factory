/**
 * The knowledge reads: what each answers, for a reader of content and for one without; the
 * one answer for an item that is not there, not readable or personal; pages that start again
 * when the items changed; and that reading changes no file.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createContinuityStore } from "@crewhaus/continuity-store";
import { KNOWLEDGE_MODULE, mintId, mintRunId } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import {
  append,
  controlPaths,
  ensureDigestKey,
  harnessLedger,
  runsLedger,
} from "@crewhaus/control-records";
import { recordRunSensitivity } from "@crewhaus/control-service";
import { itemDigest } from "@crewhaus/knowledge-index";
import { createMemoryStore } from "@crewhaus/memory-store";
import { createWikiStore } from "@crewhaus/wiki-store";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { _resetKnowledgePassesForTest, knowledgePass } from "./knowledge-index-sweep";

type Schema = { safeParse(value: unknown): { success: boolean; error?: unknown } };
type Row = Record<string, unknown> & { id: string; title: string };

const SESSION = "sess_00000000000000b1";
const PERSONAL = ["CANARY", "personalread", "6120"].join("");
const NAMED = ["CANARY", "factwords", "6121"].join("");

let home: V1Home;
let h: { id: string; dir: string };
let nameOnly: string;
const ids: Record<"fact" | "old" | "personal" | "personalRaw" | "article", string> = {
  fact: "",
  old: "",
  personal: "",
  personalRaw: "",
  article: "facts-first",
};
let K: string;

const facts = (dir: string) =>
  createMemoryStore({ specName: "reads", rootDir: join(dir, ".crewhaus", "memories") });
const wiki = (dir: string) =>
  createWikiStore({ specName: "reads", rootDir: join(dir, ".crewhaus", "wiki") });

const pass = () =>
  knowledgePass({
    hangarRoot: home.t.hangarRoot,
    harnesses: [h],
    now: Date.now(),
    warn: (message) => {
      throw new Error(message);
    },
  });

/** One read, held to its operation's response schema. */
async function get(op: string, path: string, secret?: string) {
  const res = await home.call("GET", path, secret !== undefined ? { secret } : {});
  const row = KNOWLEDGE_MODULE.operations.find((each) => each.id === op);
  if (res.status === 200) {
    const schema = (SCHEMAS as unknown as Record<string, Schema>)[String(row?.response)] as Schema;
    const parsed = schema.safeParse(res.body);
    expect([path, parsed.success, parsed.error]).toEqual([path, true, undefined]);
  }
  return res;
}

beforeAll(async () => {
  _resetKnowledgePassesForTest();
  home = await v1Home();
  h = await home.harness("reads", {
    sessions: [{ id: SESSION, name: "opening hours", updatedAt: new Date().toISOString() }],
  });
  K = `/api/v1/harnesses/${h.id}/knowledge`;
  const store = facts(h.dir);
  const old = await store.remember(`The office opens at eight ${NAMED}`, ["hours"], {
    provenance: { sessionId: SESSION },
  });
  const { successor } = await store.supersede(old.id, `The office opens at nine ${NAMED}`, {
    reason: "checked the door",
  });
  const personal = await store.remember(`Sam likes ${PERSONAL}`, ["people"]);
  // As a person's mark does: the handle of personal data is made with the harness's own key.
  expect((await ensureDigestKey(h.dir)).state).toBe("present");
  await store.annotate(personal.id, { category: "person" });
  ids.fact = `facts~reads~-~${successor.id}`;
  ids.old = `facts~reads~-~${old.id}`;
  ids.personalRaw = `facts~reads~-~${personal.id}`;
  const article = { slug: ids.article, title: "Opening hours", tags: ["hours"] };
  await wiki(h.dir).write({ ...article, body: "We open at eight." } as never);
  await wiki(h.dir).write({ ...article, body: "We open at nine.", expectedVersion: 1 } as never);
  await createContinuityStore({
    specName: "reads",
    rootDir: join(h.dir, ".crewhaus", "state"),
  }).writeFocus("Answer the hours question");
  nameOnly = (await home.service("names", [h.id])).secret;
  await pass();
}, 120_000);
afterAll(() => home?.t.stop());

async function items(query = "", secret?: string): Promise<Row[]> {
  const res = await get("knowledge.items.list", `${K}/items${query}`, secret);
  expect(res.status).toBe(200);
  return res.body["items"] as Row[];
}

describe("the list", () => {
  test("names everything a reader of content may see, and how the rest is counted", async () => {
    const res = await get("knowledge.items.list", `${K}/items`);
    const rows = res.body["items"] as Row[];
    expect(res.body["total"]).toBe(rows.length);
    expect(rows.map((row) => row.id)).toEqual(
      expect.arrayContaining([ids.fact, ids.old, `wiki~reads~-~${ids.article}`]),
    );
    expect((res.body["stores"] as Record<string, number>)["facts"]).toBe(3);
    expect(res.body["freshness"]).toMatchObject({ from: "index" });
    // Personal data is one row with a handle and no words.
    const personal = rows.find((row) => row["category"] === "person") as Row;
    expect(personal.title).toBe("Personal data");
    expect(personal.id).not.toBe(ids.personalRaw);
    expect(JSON.stringify(rows)).not.toContain(PERSONAL);
    ids.personal = personal.id;
  });

  test("without content, has no item whose name is its text, and no preview", async () => {
    const rows = await items("", nameOnly);
    const text = JSON.stringify(rows);
    expect([text.includes(NAMED), text.includes("preview"), text.includes("nine")]).toEqual([
      false,
      false,
      false,
    ]);
    expect(rows.map((row) => row.title)).toContain("Opening hours");
    expect((await items("?type=facts", nameOnly)).map((row) => row["category"])).toEqual([
      "person",
    ]);
  });

  test("filters, and says an empty answer is the filter's", async () => {
    expect((await items("?type=wiki")).map((row) => row.id)).toEqual([
      `wiki~reads~-~${ids.article}`,
    ]);
    expect((await items("?type=facts&status=superseded")).map((row) => row.id)).toEqual([ids.old]);
    const none = await get("knowledge.items.list", `${K}/items?tag=nothing-has-this`);
    expect(none.body["empty"]).toMatchObject({ reason: "filtered" });
    expect((await home.call("GET", `${K}/items?type=secrets`)).status).toBe(400);
  });

  test("pages to the end, and a page of other items starts again", async () => {
    const all = (await items()).map((row) => row.id);
    const first = await get("knowledge.items.list", `${K}/items?limit=2`);
    const next = String(first.body["next"]);
    const seen = (first.body["items"] as Row[]).map((row) => row.id);
    let cursor: string | undefined = next;
    while (cursor !== undefined) {
      const page = await get("knowledge.items.list", `${K}/items?limit=2&cursor=${cursor}`);
      seen.push(...(page.body["items"] as Row[]).map((row) => row.id));
      cursor = page.body["next"] as string | undefined;
    }
    expect(seen).toEqual(all);
    // The same place in another filter's list, or in another reader's, is no place.
    const other = await get("knowledge.items.list", `${K}/items?type=facts&cursor=${next}`);
    expect((other.body["items"] as Row[]).length).toBe(3);
    const reader = await get("knowledge.items.list", `${K}/items?cursor=${next}`, nameOnly);
    expect((reader.body["items"] as Row[]).length).toBe(reader.body["total"] as number);
  });

  test("offers only what this caller may do, and says what the rest needs", async () => {
    const offer = (rows: Row[], id: string, op: string) =>
      (rows.find((row) => row.id === id)?.["operations"] as Record<string, unknown>[]).find(
        (each) => each["op"] === op,
      );
    const owner = await items();
    expect(offer(owner, ids.fact, "correct")).toMatchObject({
      supported: true,
      needs: "h.memory.write",
    });
    const viewer = await home.member("Vi", "viewer");
    const theirs = await items("", viewer.secret);
    expect(offer(theirs, ids.fact, "correct")).toMatchObject({
      supported: false,
      needs: "h.memory.write",
      cliTwin: null,
    });
    expect(String(offer(theirs, ids.fact, "correct")?.["reason"])).toMatch(/access/);
  });
});

describe("one item", () => {
  test("answers what it says, what it was before, where it came from", async () => {
    const got = await get("knowledge.items.get", `${K}/items/${ids.fact}`);
    expect(got.body["text"]).toBe(`The office opens at nine ${NAMED}`);
    const article = await get("knowledge.items.get", `${K}/items/wiki~reads~-~${ids.article}`);
    expect(article.body["body"]).toContain("We open at nine.");
    const past = await get(
      "knowledge.items.history",
      `${K}/items/wiki~reads~-~${ids.article}/history`,
    );
    expect((past.body["rows"] as Row[]).some((row) => row["body"] === "We open at eight.")).toBe(
      true,
    );
    const why = await get("knowledge.items.why", `${K}/items/${ids.old}/why`);
    expect(String(why.body["why"])).toContain(SESSION);
  });

  test("personal data by its handle has no text, for the owner too, and offers to be erased", async () => {
    const got = await get("knowledge.items.get", `${K}/items/${ids.personal}`);
    expect([got.status, "text" in got.body, "body" in got.body]).toEqual([200, false, false]);
    const item = got.body["item"] as Record<string, unknown>;
    expect(item["title"]).toBe("Personal data");
    expect(
      (item["operations"] as Record<string, unknown>[])
        .filter((each) => each["supported"] === true)
        .map((each) => each["op"]),
    ).toEqual(["erase"]);
    const past = await get("knowledge.items.history", `${K}/items/${ids.personal}/history`);
    expect(past.body["rows"]).toEqual([]);
    const all = JSON.stringify([got.body, past.body]);
    expect([all.includes(PERSONAL), all.includes(ids.personalRaw)]).toEqual([false, false]);
  });

  test("personal data by its own id answers as an id that names nothing", async () => {
    const nothing = "facts~reads~-~mem_00000000000000ff";
    const answers = async (path: (id: string) => string) => {
      const bodies = [];
      for (const id of [ids.personalRaw, nothing]) {
        const res = await home.call("GET", path(id));
        bodies.push([res.status, JSON.stringify(res.body)]);
      }
      return bodies;
    };
    for (const path of [
      (id: string) => `${K}/items/${id}`,
      (id: string) => `${K}/items/${id}/history`,
      (id: string) => `${K}/items/${id}/why`,
      (id: string) => `${K}/items/${id}/usage`,
      (id: string) => `/api/v1/refs/${h.id}/knowledge/${id}`,
    ]) {
      const [raw, none] = await answers(path);
      expect(raw?.[0]).toBe(404);
      expect(raw).toEqual(none as never);
    }
  });

  test("its ref answers its name to who may read it, and nothing to who may not", async () => {
    const refOf = (id: string) => `/api/v1/refs/${h.id}/knowledge/${id}`;
    const article = await home.call("GET", refOf(`wiki~reads~-~${ids.article}`), {
      secret: nameOnly,
    });
    expect(article.body).toMatchObject({ kind: "knowledge", rev: "2", summary: "Opening hours" });
    expect((await home.call("GET", refOf(ids.fact))).body).toMatchObject({ kind: "knowledge" });
    // A fact's name is its text, so a reader without content is told nothing of it.
    const fact = await home.call("GET", refOf(ids.fact), { secret: nameOnly });
    const none = await home.call("GET", refOf("facts~reads~-~mem_00000000000000ff"), {
      secret: nameOnly,
    });
    expect([fact.status, JSON.stringify(fact.body)]).toEqual([404, JSON.stringify(none.body)]);
  });

  test("needs the right to read content", async () => {
    for (const tail of ["", "/history", "/why"]) {
      const res = await home.call("GET", `${K}/items/wiki~reads~-~${ids.article}${tail}`, {
        secret: nameOnly,
      });
      expect([tail, res.status]).toEqual([tail, 403]);
    }
  });
});

describe("what a conversation keeps of its own", () => {
  const PEOPLE = "sess_00000000000000b2";
  const WORDS = ["CANARY", "peoplewords", "6122"].join("");
  const SUMMARY = `sessions~-~-~${PEOPLE}`;
  const FOCUS = `focus~talks~s.${PEOPLE}~focus`;
  // Kept for the whole spec, and asked for in that conversation: its id names no conversation.
  const ASKED = "requirements~talks~-~REQ-001";
  let own: { id: string; dir: string };
  let base: string;
  let learned: string;
  const run = mintRunId();
  beforeAll(async () => {
    own = await home.harness("talks", {
      sessions: [
        { id: SESSION, name: "plain talk", updatedAt: new Date().toISOString() },
        { id: PEOPLE, name: `talk ${WORDS}`, updatedAt: new Date().toISOString() },
      ],
    });
    base = `/api/v1/harnesses/${own.id}/knowledge`;
    for (const id of [SESSION, PEOPLE]) {
      await createContinuityStore({
        specName: "talks",
        rootDir: join(own.dir, ".crewhaus", "state"),
        scope: { kind: "session", sessionId: id },
      }).writeFocus(`Focus ${id === PEOPLE ? WORDS : "plain"}`);
      const summaries = join(own.dir, ".crewhaus", "sessions-index");
      mkdirSync(summaries, { recursive: true });
      writeFileSync(
        join(summaries, `${id}.json`),
        JSON.stringify({
          schemaVersion: 1,
          sessionId: id,
          turnCount: 2,
          toolsUsed: [],
          ratings: { positive: 0, negative: 0 },
          outcome: id === PEOPLE ? `Granted ${WORDS}` : "Granted",
          keyFacts: [],
          hadError: false,
          summarizedAt: "2026-12-01T01:00:00.000Z",
        }),
      );
    }
    const shared = createContinuityStore({
      specName: "talks",
      rootDir: join(own.dir, ".crewhaus", "state"),
    });
    for (const [id, text] of [
      [PEOPLE, `Call ${WORDS} back`],
      [SESSION, "Send the invoice"],
    ] as const) {
      await shared.appendRequirement({ text, source: { sessionId: id, turn: 1 } });
    }
    const fact = await createMemoryStore({
      specName: "talks",
      rootDir: join(own.dir, ".crewhaus", "memories"),
    }).remember("Refunds over fifty need a manager", [], { provenance: { sessionId: PEOPLE } });
    learned = `facts~talks~-~${fact.id}`;
    append(runsLedger(own.dir), {
      id: run,
      state: "running",
      at: "2026-12-01T00:00:00.000Z",
      trigger: { kind: "api" },
      session: PEOPLE,
    });
    await knowledgePass({
      hangarRoot: home.t.hangarRoot,
      harnesses: [own],
      now: Date.now(),
      warn: () => {},
    });
  }, 60_000);

  const list = async (query = "limit=100") => {
    const res = await get("knowledge.items.list", `${base}/items?${query}`);
    return { ...res.body, rows: res.body["items"] as Row[] } as Record<string, unknown> & {
      rows: Row[];
    };
  };
  const search = async () =>
    (await home.call("POST", "/api/v1/search", { body: { q: WORDS } })).body;

  test("goes with it: marked as about a person, none of it is in any list, count, answer or search", async () => {
    const before = await list();
    const its = before.rows
      .filter((row) => row.id.includes(PEOPLE) || row.id === ASKED)
      .map((row) => row.id);
    expect(its.sort()).toEqual([FOCUS, ASKED, SUMMARY]);
    const paged = await list("limit=3");
    expect((await search())["total"]).toBeGreaterThan(0);
    for (const id of its) {
      expect([id, (await home.call("GET", `${base}/items/${id}`)).status]).toEqual([id, 200]);
    }

    expect(
      await recordRunSensitivity(own.dir, run, {
        peopleProjection: [`home/person/${mintId("psn")}`],
      }),
    ).toEqual({ ok: true });

    // No pass since: the index still lists them all.
    const after = await list();
    // A place in a longer list is none in this one: the list starts again.
    const next = await list(`limit=3&cursor=${String(paged["next"])}`);
    expect(next["total"]).toBe(after["total"] as number);
    expect(next.rows).toEqual(after.rows.slice(0, 3));
    expect(after.rows.map((row) => row.id)).toEqual(
      before.rows.map((row) => row.id).filter((id) => !its.includes(id)),
    );
    expect(after["total"]).toBe((before["total"] as number) - its.length);
    const count = (answer: Record<string, unknown>, store: string) =>
      (answer["stores"] as Record<string, number>)[store] ?? 0;
    for (const store of ["sessions", "focus", "requirements"]) {
      expect([store, count(after, store)]).toEqual([store, count(before, store) - 1]);
    }
    for (const id of its) {
      const nothing = id.replace(PEOPLE, "sess_00000000000000bf").replace("REQ-001", "REQ-099");
      for (const path of [
        (item: string) => `${base}/items/${item}`,
        (item: string) => `${base}/items/${item}/history`,
        (item: string) => `${base}/items/${item}/why`,
        (item: string) => `${base}/items/${item}/usage`,
        (item: string) => `/api/v1/refs/${own.id}/knowledge/${item}`,
      ]) {
        const [held, none] = [
          await home.call("GET", path(id)),
          await home.call("GET", path(nothing)),
        ];
        expect([path(id), held.status]).toEqual([path(id), 404]);
        expect(JSON.stringify(held.body)).toBe(JSON.stringify(none.body));
      }
    }
    expect(await search()).toMatchObject({ items: [], total: 0 });
    const summary = await get("knowledge.summary", base);
    expect((summary.body["stores"] as Record<string, number>)["sessions"]).toBe(1);
    // Its working memory can't be planned for either: a plan names its files.
    const plan = await home.call("POST", `${base}/working/plan`, {
      body: { scope: "focus", session: PEOPLE },
    });
    expect((plan.body["error"] as Record<string, unknown>)["reason"]).toBe("nothing_to_clear");
  });

  test("a fact learned in it goes by its own mark, and the other conversation stays", async () => {
    const { rows } = await list();
    expect(rows.map((row) => row.id)).toEqual(
      expect.arrayContaining([
        learned,
        `sessions~-~-~${SESSION}`,
        `focus~talks~s.${SESSION}~focus`,
        "requirements~talks~-~REQ-002",
      ]),
    );
    expect((await home.call("GET", `${base}/items/${learned}`)).status).toBe(200);
    // Search finds what was asked for in the other conversation too.
    const found = await home.call("POST", "/api/v1/search", { body: { q: "send the invoice" } });
    expect(JSON.stringify(found.body["items"])).toContain("requirements~talks~-~REQ-002");
  });
});

describe("which runs used an item", () => {
  test("a run about a person is left out and said to be, never counted", async () => {
    const own = await home.harness("usage", {});
    const store = createMemoryStore({
      specName: "usage",
      rootDir: join(own.dir, ".crewhaus", "memories"),
    });
    const { id } = await store.remember("The office opens at nine", []);
    const record = { store: "fact", backend: "local", spec: "usage", localId: id } as const;
    const made = await ensureDigestKey(own.dir);
    if (made.state !== "present") throw new Error(made.reason);
    const digest = await itemDigest(made.hmac, record);
    const [plain, people] = [mintRunId(), mintRunId()];
    const at = "2026-12-01T00:00:00.000Z";
    for (const run of [plain, people]) {
      append(runsLedger(own.dir), { id: run, state: "running", at, trigger: { kind: "api" } });
      append(harnessLedger(own.dir, { dir: controlPaths(own.dir).knowledgeUsageDir }), {
        v: 1,
        run,
        at,
        session: SESSION,
        item: digest,
        store: "fact",
        backend: "local",
        via: "recall",
        status: "included",
      });
    }
    const path = `/api/v1/harnesses/${own.id}/knowledge/items/facts~usage~-~${id}/usage`;
    const before = await get("knowledge.items.usage", path);
    expect(before.body).toMatchObject({ recorded: true });
    expect((before.body["runs"] as string[]).slice().sort()).toEqual([plain, people].sort());
    expect(before.body["hidden"]).toBeUndefined();
    await recordRunSensitivity(own.dir, people, {
      peopleProjection: [`home/person/${mintId("psn")}`],
    });
    const after = await get("knowledge.items.usage", path);
    expect(after.body["runs"]).toEqual([plain]);
    expect(after.body["hidden"]).toEqual(["people"]);
    expect(JSON.stringify(after.body)).not.toContain(people);
  });

  describe("each use, the runs at an earlier version, and the decisions made in them", () => {
    let own: { id: string; dir: string };
    let base: string;
    let path: string;
    const [plain, people] = [mintRunId(), mintRunId()];
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();
    const digest = async () => {
      const key = await ensureDigestKey(own.dir);
      if (key.state !== "present") throw new Error(key.reason);
      return itemDigest(key.hmac, {
        store: "wiki",
        backend: "local",
        spec: "named",
        localId: "hours",
      });
    };
    const line = async (run: string, minute: number, version: number, status = "included") =>
      append(harnessLedger(own.dir, { dir: controlPaths(own.dir).knowledgeUsageDir }), {
        v: 1,
        run,
        at: at(minute),
        session: SESSION,
        item: await digest(),
        store: "wiki",
        backend: "local",
        version,
        via: "tool",
        tool: "WikiGet",
        status,
      });
    const decided = (rows: readonly (readonly [string, string])[]) => {
      const dir = join(own.dir, ".crewhaus", "sessions", "approvals.d", "decisions");
      mkdirSync(dir, { recursive: true });
      const lines = rows.map(([decision, run], n) =>
        JSON.stringify({
          v: 1,
          at: at(n),
          event: "decide",
          decision,
          sessionId: SESSION,
          runId: run,
          tool: "SendMoney",
          inputDigest: "a".repeat(64),
          placesDigest: "b".repeat(64),
          surface: "single-turn",
        }),
      );
      writeFileSync(join(dir, "000001.jsonl"), `${lines.join("\n")}\n`);
    };
    const usage = async () => (await get("knowledge.items.usage", path)).body;

    beforeAll(async () => {
      own = await home.harness("named", {});
      base = `/api/v1/harnesses/${own.id}/knowledge`;
      path = `${base}/items/wiki~named~-~hours/usage`;
      const articles = createWikiStore({
        specName: "named",
        rootDir: join(own.dir, ".crewhaus", "wiki"),
      });
      const article = { slug: "hours", title: "Hours" };
      await articles.write({ ...article, body: "We open at eight." });
      await articles.write({ ...article, body: "We open at nine.", expectedVersion: 1 });
      for (const run of [plain, people]) {
        const row = { id: run, state: "running", at: at(0), trigger: { kind: "api" } };
        append(runsLedger(own.dir), row);
      }
      await line(plain, 1, 1);
      await line(people, 2, 1);
      await line(plain, 3, 2, "redacted");
      decided([
        ["appr_00000000000000a1", plain],
        ["appr_00000000000000a2", people],
      ]);
    });

    test("newest first, with how it got there; a decision by its id and never by its tool", async () => {
      expect(await usage()).toEqual({
        item: "wiki~named~-~hours",
        recorded: true,
        runs: [plain, people],
        lastUsedAt: at(3),
        uses: [
          { run: plain, at: at(3), via: "tool", status: "redacted", version: 2 },
          { run: people, at: at(2), via: "tool", status: "included", version: 1 },
          { run: plain, at: at(1), via: "tool", status: "included", version: 1 },
        ],
        older: [plain, people].sort(),
        decisions: [
          { decision: "appr_00000000000000a2", run: people, at: at(1) },
          { decision: "appr_00000000000000a1", run: plain, at: at(0) },
        ],
      });
    });

    test("a list by use: its words, its own page, and nothing new in a list without one", async () => {
      const listed = async (query: string) =>
        await get("knowledge.items.list", `${base}/items${query}`);
      const older = await listed("?used=older");
      expect((older.body["items"] as Row[]).map((row) => [row.id, row["usage"]])).toEqual([
        ["wiki~named~-~hours", { runs: 2, lastUsedAt: at(3), recorded: true, older: 2 }],
      ]);
      const all = (await listed("")).body["items"] as Row[];
      expect(all.map((row) => row["usage"])).toEqual([
        { runs: 2, lastUsedAt: at(3), recorded: true },
      ]);
      expect((await home.call("GET", `${base}/items?used=least`)).status).toBe(400);
      // The article is new, so the list of what nothing used lately holds none: the word hid it.
      const idle = await listed("?used=idle");
      expect(idle.body).toMatchObject({ items: [], total: 0, empty: { reason: "filtered" } });
      // Nothing recorded is its own answer, not a filter that hides everything.
      const none = await get("knowledge.items.list", `${K}/items?used=most`);
      expect(none.body).toMatchObject({
        items: [],
        total: 0,
        empty: { reason: "unsupported", remedy: "Which runs used what isn't recorded here yet." },
      });
    });

    test("a place in one list by use is a place in no other list", async () => {
      const articles = createWikiStore({
        specName: "named",
        rootDir: join(own.dir, ".crewhaus", "wiki"),
      });
      await articles.write({ slug: "address", title: "Address", body: "In Leeds." });
      const key = await ensureDigestKey(own.dir);
      if (key.state !== "present") throw new Error(key.reason);
      const record = {
        store: "wiki",
        backend: "local",
        spec: "named",
        localId: "address",
      } as const;
      append(harnessLedger(own.dir, { dir: controlPaths(own.dir).knowledgeUsageDir }), {
        v: 1,
        run: plain,
        at: at(1),
        session: SESSION,
        item: await itemDigest(key.hmac, record),
        store: "wiki",
        backend: "local",
        version: 1,
        via: "recall",
        status: "included",
      });
      const first = await get("knowledge.items.list", `${base}/items?used=most&limit=1`);
      const ids = (body: Record<string, unknown>) => (body["items"] as Row[]).map((row) => row.id);
      expect([first.body["total"], ids(first.body)]).toEqual([2, ["wiki~named~-~hours"]]);
      const cursor = String(first.body["next"]);
      const second = await get(
        "knowledge.items.list",
        `${base}/items?used=most&limit=1&cursor=${cursor}`,
      );
      expect(ids(second.body)).toEqual(["wiki~named~-~address"]);
      // Taken to the plain list, which holds as many rows: it starts again.
      const plainList = await get("knowledge.items.list", `${base}/items?limit=1&cursor=${cursor}`);
      expect(plainList.body["next"]).toBeDefined();
      const whole = await get("knowledge.items.list", `${base}/items?limit=1`);
      expect(ids(plainList.body)).toEqual(ids(whole.body));
    });

    test("a run about a person is in none of them", async () => {
      await recordRunSensitivity(own.dir, people, {
        peopleProjection: [`home/person/${mintId("psn")}`],
      });
      const body = await usage();
      expect(JSON.stringify(body)).not.toContain(people);
      expect(body).toMatchObject({ runs: [plain], older: [plain], hidden: ["people"] });
      expect((body["uses"] as unknown[]).length).toBe(2);
      expect(body["decisions"]).toEqual([
        { decision: "appr_00000000000000a1", run: plain, at: at(0) },
      ]);
    });

    test("cut at its most, and says so", async () => {
      for (let n = 0; n < 98; n++) await line(plain, 10 + n, 2);
      const full = await usage();
      expect([(full["uses"] as unknown[]).length, full["truncated"]]).toEqual([100, undefined]);
      await line(plain, 200, 2);
      const cut = await usage();
      expect([(cut["uses"] as unknown[]).length, cut["truncated"]]).toEqual([100, true]);
      expect((cut["uses"] as Row[])[0]).toMatchObject({ at: at(200) });
    });

    test("so are the decisions", async () => {
      decided(Array.from({ length: 51 }, (_, n) => [`appr_${String(n).padStart(16, "0")}`, plain]));
      const body = await usage();
      const named = body["decisions"] as { decision: string }[];
      expect([named.length, named[0]?.decision, body["truncated"]]).toEqual([
        50,
        "appr_0000000000000050",
        true,
      ]);
    });
  });

  test("nothing recorded is said, and is not a use of none", async () => {
    const res = await get("knowledge.items.usage", `${K}/items/${ids.fact}/usage`);
    expect(Object.keys(res.body).sort()).toEqual(["item", "note", "recorded", "runs"]);
    expect(res.body).toMatchObject({ recorded: false, runs: [] });
    expect(String(res.body["note"])).toContain("isn't recorded");
  });
});

describe("the summary", () => {
  test("counts each store and says where each kind is kept", async () => {
    const res = await get("knowledge.summary", K);
    expect(res.body).toMatchObject({ harness: h.id, stores: { facts: 3, wiki: 1 }, thredz: "off" });
    expect(res.body["backends"]).toEqual([
      expect.objectContaining({ tier: "facts", backend: "local" }),
      expect.objectContaining({ tier: "wiki", backend: "local" }),
      expect.objectContaining({ tier: "goals", backend: "local" }),
    ]);
  });

  test("says when a run kept what belongs in Thredz here instead", async () => {
    const own = await home.harness("fell-back", { specExtra: "thredz: true\n" });
    const summary = async () =>
      (await get("knowledge.summary", `/api/v1/harnesses/${own.id}/knowledge`)).body[
        "backends"
      ] as Record<string, unknown>[];
    expect(
      (await summary()).map((row) => [row["tier"], row["backend"], row["fellBackAt"]]),
    ).toEqual([
      ["facts", "local", undefined],
      ["wiki", "thredz", undefined],
      ["goals", "thredz", undefined],
    ]);
    const path = join(own.dir, controlPaths(own.dir).knowledgeBackendsFile);
    mkdirSync(join(path, ".."), { recursive: true });
    const line = (at: string, tier: string) =>
      JSON.stringify({
        v: 1,
        at,
        pid: 1,
        spec: "fell-back",
        tier,
        declared: "thredz",
        effective: "local",
      });
    writeFileSync(
      path,
      `${line("2026-11-02T00:00:00.000Z", "wiki")}\n${line("2026-11-01T00:00:00.000Z", "wiki")}\nnot a line\n`,
    );
    const wikiRow = (await summary()).find((row) => row["tier"] === "wiki");
    expect(wikiRow).toMatchObject({ backend: "thredz", fellBackAt: "2026-11-02T00:00:00.000Z" });
    rmSync(join(own.dir, "crewhaus.yaml"));
    expect((await summary()).map((row) => row["backend"])).toEqual(["local", "unknown", "unknown"]);
  });
});

test("a harness whose folder is missing lists nothing, and says why", async () => {
  const gone = await home.harness("gone", {});
  rmSync(gone.dir, { recursive: true, force: true });
  const res = await get("knowledge.items.list", `/api/v1/harnesses/${gone.id}/knowledge/items`);
  expect(res.body).toMatchObject({ items: [], total: 0, empty: { reason: "unreachable" } });
});

describe("reading", () => {
  const under = (root: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile()) {
          const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
          out[path] = `${digest} ${lstatSync(path).mtimeMs}`;
        }
      }
    };
    walk(root);
    return out;
  };

  test("changes no file, and with a fresh index opens no store", async () => {
    await pass();
    const before = under(h.dir);
    const index = under(join(home.t.hangarRoot, "cache", "index"));
    for (const path of [
      K,
      `${K}/items`,
      `${K}/items?type=facts&limit=1`,
      ...["most", "idle", "older"].map((used) => `${K}/items?used=${used}`),
      ...["", "/history", "/why", "/usage"].flatMap((tail) => [
        `${K}/items/${ids.fact}${tail}`,
        `${K}/items/wiki~reads~-~${ids.article}${tail}`,
      ]),
    ]) {
      const res = await home.call("GET", path);
      expect([path, res.status, res.body["error"]]).toEqual([path, 200, undefined]);
    }
    const asked = await home.call("POST", "/api/v1/search", { body: { q: "office" } });
    expect(asked.status).toBe(200);
    expect(under(h.dir)).toEqual(before);
    expect(under(join(home.t.hangarRoot, "cache", "index"))).toEqual(index);

    if (process.platform === "win32" || process.getuid?.() === 0) return; // file modes
    // Stores no one can open now: the index still answers both, whole.
    const closed = [
      join(h.dir, ".crewhaus", "memories", "reads.jsonl"),
      join(h.dir, ".crewhaus", "wiki", "reads", "articles", `${ids.article}.md`),
    ];
    for (const path of closed) chmodSync(path, 0o000);
    try {
      const rows = await items();
      expect(rows.map((row) => row.id)).toContain(ids.fact);
      expect((await get("knowledge.items.list", `${K}/items`)).body["freshness"]).toMatchObject({
        from: "index",
      });
    } finally {
      for (const path of closed) chmodSync(path, 0o600);
    }
  });
});
