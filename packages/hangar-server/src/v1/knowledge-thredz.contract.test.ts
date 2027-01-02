/**
 * A person's changes to what a harness keeps in Thredz: the key and the space each goes
 * with, the version it replaces, what a lost answer leaves on the receipt and how it is
 * settled later, and an article kept here that is sent there.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { appendTouchedRow, controlPaths } from "@crewhaus/control-records";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { createWikiStore } from "@crewhaus/wiki-store";
import { type FakeThredz, type FakeThredzCall, fakeThredz, keyDigest } from "service-fakes";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { IDENTITIES_MAX } from "../thredz";
import { _resetKnowledgePassesForTest, knowledgePass } from "./knowledge-index-sweep";
import { PROBES_AT_ONCE, PROBE_MAX_BYTES } from "./knowledge-thredz";

/** A mark as Home leaves it for a value under a credential's name. */
const REDACTED = ["[redac", "ted]"].join("");

type Schema = { safeParse(value: unknown): { success: boolean; error?: unknown } };
type Answer = { status: number; body: Record<string, unknown>; headers: Headers };
type Harness = { id: string; dir: string };
type Effect = { kind: string; status: string; note?: string; observed?: string };
type Receipt = {
  id: string;
  kind: string;
  target: string;
  state: string;
  effects?: Effect[];
};

/** Not credentials: words joined at runtime. */
const CREW = ["crew", "fixture", "value"].join("-");
const WRITER = ["writer", "fixture", "value"].join("-");
/** In Home's own environment, and in no harness's .env until a test puts it there. */
const HOME_ONLY = ["home", "only", "value"].join("-");
const RECORD = "665f1c2e9b1d4a0012abcde0";
const SESSION = "sess_00000000000000d1";

let home: V1Home;
let fake: FakeThredz;
let shift = 0;
const open: FakeThredz[] = [];

beforeAll(async () => {
  _resetKnowledgePassesForTest();
  home = await v1Home({
    now: () => Date.now() + shift,
    env: { HOME_ONLY_VALUE: HOME_ONLY, THREDZ_API_KEY: HOME_ONLY },
  });
}, 120_000);
afterAll(async () => {
  await home?.t.stop();
  for (const each of open) await each.stop();
});

const K = (h: Harness): string => `/api/v1/harnesses/${h.id}/knowledge`;
const item = (h: Harness, id: string, verb: string): string => `${K(h)}/items/${id}/${verb}`;
const errorOf = (res: Answer) => res.body["error"] as Record<string, unknown>;
const receiptOf = (res: Answer) => res.body["receipt"] as Receipt;

function workspace(input: Parameters<typeof fakeThredz>[0] = {}): FakeThredz {
  fake = fakeThredz({
    keyLabels: { [keyDigest(CREW)]: "crew", [keyDigest(WRITER)]: "writer" },
    ...input,
  });
  open.push(fake);
  return fake;
}

async function harness(name: string, ...more: readonly string[]): Promise<Harness> {
  return await home.harness(name, {
    sessions: [{ id: SESSION, name: "hours" }],
    specExtra: ["thredz:", "  api_key: $CREW_VALUE", `  base_url: ${fake.baseUrl}`, ...more].join(
      "\n",
    ),
    envLines: [`CREW_VALUE=${CREW}`, `WRITER_VALUE=${WRITER}`],
  });
}

async function send(path: string, body: unknown, opts: { secret?: string } = {}): Promise<Answer> {
  const res = await home.call("POST", path, { body, ...opts });
  if (res.status < 300) {
    const schema = (SCHEMAS as unknown as Record<string, Schema>)["knowledgeChanged"] as Schema;
    const parsed = schema.safeParse(res.body);
    expect([path, parsed.success, parsed.error]).toEqual([path, true, undefined]);
  }
  // Whatever it answers, it holds no key.
  expect(JSON.stringify(res.body)).not.toContain(CREW);
  expect(JSON.stringify(res.body)).not.toContain(WRITER);
  return res;
}

/** The calls that can change something, as `method path?query by label`. */
const writes = (from = 0): string[] =>
  fake
    .calls()
    .slice(from)
    .filter((call: FakeThredzCall) => call.method !== "GET")
    .map((call) => `${call.method} ${call.path}${call.search} by ${call.keyLabel}`);

/** The receipt's state in the harness's own ledger now. */
function stateOf(h: Harness, id: string): string | undefined {
  const dir = join(h.dir, ".crewhaus", "run", "control", "commands");
  let state: string | undefined;
  for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
    if (!name.endsWith(".jsonl")) continue;
    for (const line of readFileSync(join(dir, name), "utf8").split("\n")) {
      if (line === "") continue;
      const row = JSON.parse(line) as Receipt;
      if (row.id === id) state = row.state;
    }
  }
  return state;
}

/** Let time pass, then run Home's tick: what is unknown is looked for. */
async function later(ms: number): Promise<void> {
  shift += ms;
  await home.t.server.scheduler.tick();
}

/** Wait for what Home does beside its tick. One that never comes is the test's own deadline. */
async function until(so: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await so())) await Bun.sleep(5);
}

const wikiOf = (h: Harness, name: string) =>
  createWikiStore({ specName: name, rootDir: join(h.dir, ".crewhaus", "wiki") });

describe("an article kept in Thredz", () => {
  const A = "wiki~-~c.desk~hours";
  let h: Harness;
  beforeAll(async () => {
    workspace({
      workspace: {
        articles: [
          { slug: "hours", space: "desk", title: "Hours", body: "Open at eight.", version: 3 },
          { slug: "hours", space: "drafts", title: "Draft hours", body: "Not yet.", version: 1 },
          { slug: "loose", title: "Loose", body: "In no space." },
        ],
        records: [],
      },
    });
    h = await harness(
      "there-w",
      "  space: desk",
      "  roles:",
      "    writer:",
      "      api_key: $WRITER_VALUE",
      "      space: drafts",
    );
  }, 60_000);

  test("a new version goes with the item's own key and space, and its message names the command", async () => {
    const from = fake.calls().length;
    const res = await send(item(h, A, "revise"), {
      body: "Open at nine.",
      tags: ["hours"],
      expectVersion: 3,
    });
    expect(res.status).toBe(200);
    const receipt = receiptOf(res);
    expect([receipt.state, res.body["item"], res.body["version"]]).toEqual(["succeeded", A, 4]);
    expect(receipt.target).toBe(`${h.id}/knowledge/${A}`);
    expect(receipt.effects?.map(({ kind }) => kind)).toEqual(["thredz", "index"]);
    expect(writes(from)).toEqual(["PATCH /wiki/articles/hours?space=desk by crew"]);
    const article = fake.article("hours", "desk");
    expect(article).toMatchObject({ title: "Hours", body: "Open at nine.", tags: ["hours"] });
    expect(article?.versions.at(-1)?.editMessage).toContain(receipt.id);
    expect(fake.article("hours", "drafts")?.version).toBe(1);

    const other = await send(item(h, "wiki~-~r.writer.drafts~hours", "revise"), {
      title: "Draft",
      body: "Soon.",
      expectVersion: 1,
    });
    expect(other.status).toBe(200);
    expect(writes(from)[1]).toBe("PATCH /wiki/articles/hours?space=drafts by writer");
  });

  test("a version that moved answers 412 with the one there, and nothing is sent", async () => {
    const from = fake.calls().length;
    const now = fake.article("hours", "desk")?.version as number;
    for (const [verb, body] of [
      ["revise", { body: "x" }],
      ["archive", { archived: true }],
      ["rollback", { toVersion: 1 }],
      ["signals", { verified: true }],
    ] as const) {
      const res = await send(item(h, A, verb), { ...body, expectVersion: now - 1 });
      expect([verb, res.status, errorOf(res)["current"]]).toEqual([verb, 412, { version: now }]);
    }
    expect(writes(from)).toEqual([]);
  });

  test("one that moves between the look and the write is refused too, and the receipt says so", async () => {
    const now = fake.article("hours", "desk")?.version as number;
    fake.route("PATCH /wiki/articles/hours", {
      status: 409,
      body: { code: "stale_article_version" },
    });
    try {
      const res = await send(item(h, A, "revise"), { body: "x", expectVersion: now });
      expect([res.status, errorOf(res)["reason"]]).toEqual([412, "stale_version"]);
    } finally {
      fake.route("PATCH /wiki/articles/hours", undefined);
    }
  });

  test("a masked view is refused, and so is an empty text", async () => {
    const from = fake.calls().length;
    const now = fake.article("hours", "desk")?.version as number;
    for (const body of [
      { body: "Open at ***." },
      { body: `Open at ${REDACTED}.` },
      { body: "x", title: "***" },
      { body: "  " },
    ]) {
      const res = await send(item(h, A, "revise"), { ...body, expectVersion: now });
      expect(res.status).toBe(400);
    }
    expect(writes(from)).toEqual([]);
  });

  test("an earlier version comes back as a new one, and archiving and checking are kept", async () => {
    const now = fake.article("hours", "desk")?.version as number;
    const back = await send(item(h, A, "rollback"), { toVersion: 2, expectVersion: now });
    expect([back.status, back.body["version"]]).toEqual([200, now + 1]);
    expect(fake.article("hours", "desk")?.body).toBe("Open at eight. (v2)");
    const none = await send(item(h, A, "rollback"), { toVersion: 99, expectVersion: now + 1 });
    expect([none.status, errorOf(none)["reason"]]).toEqual([409, "version_unknown"]);
    const put = await send(item(h, A, "archive"), { archived: true, expectVersion: now + 1 });
    expect([put.status, put.body["version"]]).toEqual([200, now + 2]);
    expect(fake.article("hours", "desk")?.status).toBe("archived");
    const checked = await send(item(h, A, "signals"), {
      verified: true,
      confidence: 0.5,
      expectVersion: now + 2,
    });
    expect([checked.status, checked.body["version"]]).toEqual([200, now + 2]);
    expect(fake.article("hours", "desk")).toMatchObject({ verified: true, confidenceScore: 0.5 });
  });

  test("the trash is Thredz's own: in, and back out", async () => {
    const from = fake.calls().length;
    const out = await send(item(h, A, "untrash"), {});
    expect([out.status, errorOf(out)["reason"]]).toEqual([409, "not_in_trash"]);
    expect((await send(item(h, A, "trash"), {})).status).toBe(200);
    expect(fake.article("hours", "desk")?.deletedAt).not.toBeNull();
    expect((await send(item(h, A, "trash"), {})).status).toBe(404);
    expect((await send(item(h, A, "untrash"), {})).status).toBe(200);
    expect(fake.article("hours", "desk")?.deletedAt).toBeNull();
    expect(writes(from)).toEqual([
      "DELETE /wiki/articles/hours?space=desk by crew",
      "POST /wiki/articles/hours/restore?space=desk by crew",
    ]);
  });

  test("an id that names no key or no article here answers 404, and another space's article is not one in none", async () => {
    const from = fake.calls().length;
    for (const id of [
      "wiki~-~r.nobody~hours",
      "wiki~-~c.desk~nothing",
      // Found by Thredz without a space, and it is not the one the id names.
      "wiki~-~c.desk~loose",
    ]) {
      const res = await send(item(h, id, "revise"), { body: "x", expectVersion: 1 });
      expect([id, res.status, errorOf(res)["reason"]]).toEqual([id, 404, "item_unknown"]);
    }
    const loose = await send(item(h, "wiki~-~c~loose", "revise"), { body: "y", expectVersion: 1 });
    expect(loose.status).toBe(200);
    const wrong = await send(item(h, A, "revise-fields"), {
      fields: { a: 1 },
      expectUpdatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect([wrong.status, errorOf(wrong)["reason"]]).toEqual([400, "wrong_kind"]);
    expect(writes(from)).toHaveLength(1);
  });

  test("Thredz's refusals are told in Home's own words", async () => {
    const now = fake.article("hours", "desk")?.version as number;
    const words = "the request said something private";
    for (const [status, body, expected] of [
      [401, {}, [409, "no_thredz_access"]],
      [403, { code: "wiki_permission_required" }, [409, "thredz_key_too_narrow"]],
      [402, { code: "quota_exceeded" }, [409, "thredz_plan_limit"]],
      [422, {}, [400, "not_saved"]],
      [429, {}, [503, "thredz_busy"]],
    ] as const) {
      fake.route("PATCH /wiki/articles/hours", {
        status,
        body: { ...body, message: words },
        headers: { "retry-after": "7" },
      });
      const res = await send(item(h, A, "revise"), { body: "x", expectVersion: now });
      expect([res.status, errorOf(res)["reason"]]).toEqual([...expected]);
      expect(JSON.stringify(res.body)).not.toContain(words);
      if (status === 429) expect(res.headers.get("retry-after")).toBe("7");
    }
    fake.route("PATCH /wiki/articles/hours", undefined);
  });

  test("whoever may not write memory changes nothing there", async () => {
    await home.sync();
    const viewer = await home.member("viewer-there", "viewer", { scope: `harness:${h.id}` });
    const from = fake.calls().length;
    const res = await send(item(h, A, "trash"), {}, { secret: viewer.secret });
    expect(res.status).toBe(403);
    expect(fake.calls()).toHaveLength(from);
  });
});

describe("an answer that never came", () => {
  const A = "wiki~-~c~hours";
  let h: Harness;
  beforeAll(async () => {
    workspace({
      workspace: {
        articles: [{ slug: "hours", body: "Open at eight." }],
        records: [{ id: RECORD, title: "Acme", customFields: { stage: "open", size: 3 } }],
      },
    });
    h = await harness("lost-w");
  }, 60_000);

  const lose = async (path: string, body: unknown): Promise<Receipt> => {
    fake.loseNextAnswer();
    const res = await send(path, body);
    const receipt = receiptOf(res);
    expect([path, res.status, receipt.state]).toEqual([path, 202, "unknown"]);
    expect(receipt.effects?.at(-1)).toMatchObject({ kind: "index", status: "unknown" });
    return receipt;
  };

  test("each change that landed is found there later, and its receipt succeeds", async () => {
    const at = (): number => fake.article("hours")?.version as number;
    for (const [verb, body] of [
      ["revise", () => ({ body: "Open at nine.", expectVersion: at() })],
      ["rollback", () => ({ toVersion: 1, expectVersion: at() })],
      ["archive", () => ({ archived: true, expectVersion: at() })],
      ["signals", () => ({ verified: true, expectVersion: at() })],
      ["signals", () => ({ verified: true, confidence: 0.25, expectVersion: at() })],
      ["trash", () => ({})],
      ["untrash", () => ({})],
    ] as const) {
      const receipt = await lose(item(h, A, verb), body());
      await later(10_000);
      expect([verb, stateOf(h, receipt.id)]).toEqual([verb, "succeeded"]);
    }
  }, 60_000);

  test("a record's fields are found by a digest of each: the receipt holds no name and no value", async () => {
    const updatedAt = String(fake.record(RECORD)?.["updatedAt"]);
    const receipt = await lose(item(h, `records~-~c~${RECORD}`, "revise-fields"), {
      fields: { stage: "won-by-a-mile", title: "Acme Ltd" },
      expectUpdatedAt: updatedAt,
    });
    const digests = receipt.effects?.filter(({ kind }) => kind === "field") ?? [];
    expect(digests.map(({ observed }) => /^[0-9a-f]{64}$/.test(observed ?? ""))).toEqual([
      true,
      true,
    ]);
    expect(JSON.stringify(receipt)).not.toContain("won-by-a-mile");
    expect(JSON.stringify(receipt)).not.toContain("stage");
    await later(10_000);
    expect(stateOf(h, receipt.id)).toBe("succeeded");
  }, 60_000);

  test("one that never landed fails, but not while it can still be on its way", async () => {
    fake.route("PATCH /wiki/articles/hours", { status: 504, body: {} });
    const res = await send(item(h, A, "revise"), {
      body: "Never.",
      expectVersion: fake.article("hours")?.version,
    });
    fake.route("PATCH /wiki/articles/hours", undefined);
    const { id } = receiptOf(res);
    await later(10_000);
    expect(stateOf(h, id)).toBe("unknown");
    await later(120_000);
    expect(stateOf(h, id)).toBe("failed");
    expect(fake.article("hours")?.body).not.toBe("Never.");
  }, 60_000);

  test("while Thredz can't be reached it stays unknown, and is asked about less and less often", async () => {
    const receipt = await lose(item(h, A, "revise"), {
      body: "Landed unseen.",
      expectVersion: fake.article("hours")?.version,
    });
    const asked = () => fake.calls().filter((call) => call.path.endsWith("/versions")).length;
    fake.route("GET /wiki/articles/hours/versions", { status: 503, body: {} });
    const before = asked();
    for (let n = 0; n < 12; n += 1) await later(10_000);
    expect(stateOf(h, receipt.id)).toBe("unknown");
    expect(asked() - before).toBeGreaterThan(1);
    expect(asked() - before).toBeLessThan(5);
    fake.route("GET /wiki/articles/hours/versions", undefined);
    await later(600_000);
    expect(stateOf(h, receipt.id)).toBe("succeeded");
  }, 60_000);
});

describe("a record", () => {
  const R = `records~-~c~${RECORD}`;
  const NAMED = RECORD.replace(/.$/, (last) => (last === "a" ? "b" : "a"));
  let h: Harness;
  beforeAll(async () => {
    workspace({
      workspace: {
        records: [
          {
            id: RECORD,
            title: "Acme",
            status: "open",
            customFields: { stage: "open", owner: "sam", hidden: "a *** b", api_key: "plain" },
          },
          {
            id: NAMED,
            title: "Acme",
            status: "open",
            customFields: { at: `on ${WRITER}`, ship: "«Fram»" },
          },
        ],
      },
    });
    h = await harness("record-w");
  }, 60_000);
  const stamp = (): string => String(fake.record(RECORD)?.["updatedAt"]);

  test("only the fields that are named change, and the rest go back as they were", async () => {
    const res = await send(item(h, R, "revise-fields"), {
      fields: { stage: "won", status: "done" },
      expectUpdatedAt: stamp(),
    });
    expect(res.status).toBe(200);
    expect(fake.record(RECORD)).toMatchObject({
      title: "Acme",
      status: "done",
      customFields: { stage: "won", owner: "sam", hidden: "a *** b", api_key: "plain" },
    });
    expect(res.body["stamp"]).toBe(stamp());
  });

  test("a record that moved, a hidden part and a field that is Home's own are refused", async () => {
    const from = fake.calls().length;
    const old = await send(item(h, R, "revise-fields"), {
      fields: { stage: "lost" },
      expectUpdatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect([old.status, errorOf(old)["current"]]).toEqual([412, { updatedAt: stamp() }]);
    for (const fields of [
      { stage: "***" },
      { hidden: "*** ***" },
      { stage: REDACTED },
      // Hidden for its name alone: what Home shows of it, and a word.
      { api_key: `${REDACTED} now` },
      { status: "deleted" },
      { hangarRestoreStatus: "x" },
      { title: null },
      { title: " " },
    ]) {
      const res = await send(item(h, R, "revise-fields"), { fields, expectUpdatedAt: stamp() });
      expect([JSON.stringify(fields), res.status]).toEqual([JSON.stringify(fields), 400]);
    }
    expect(writes(from)).toEqual([]);
  });

  test("a setting's value comes back as its name in no field; a word a field quotes may", async () => {
    const from = fake.calls().length;
    const path = item(h, `records~-~c~${NAMED}`, "revise-fields");
    const set = (fields: Record<string, unknown>) =>
      send(path, { fields, expectUpdatedAt: String(fake.record(NAMED)?.["updatedAt"]) });
    for (const fields of [{ at: "on «WRITER_VALUE»" }, { title: "«WRITER_VALUE»" }]) {
      const res = await set(fields);
      expect([res.status, errorOf(res)["reason"]]).toEqual([400, "masked_text"]);
    }
    expect(writes(from)).toEqual([]);
    // In its own field once more, and in another one.
    expect((await set({ ship: "«Fram», the «Fram»", title: "«Fram»" })).status).toBe(200);
  });
});

describe("after a run could not reach Thredz", () => {
  const SINCE = "2026-11-02T00:00:00.000Z";
  let h: Harness;
  const id = (slug: string): string => `wiki~fell-w~-~${slug}`;
  const at = (iso: string) => new Date(iso);
  beforeAll(async () => {
    workspace({ workspace: { articles: [{ slug: "taken", space: "desk", version: 5 }] } });
    h = await harness("fell-w", "  space: desk");
    const rootDir = join(h.dir, ".crewhaus", "wiki");
    const write = async (when: string, slug: string, body = "Text."): Promise<void> => {
      await createWikiStore({ specName: "fell-w", rootDir, now: () => at(when) }).write({
        slug,
        title: slug,
        body,
        tags: ["kept"],
      });
    };
    await write("2026-11-01T00:00:00.000Z", "before");
    await write("2026-11-03T00:00:00.000Z", "after", "Written while it was away.");
    await write("2026-11-03T00:00:00.000Z", "taken");
    const path = join(h.dir, controlPaths(h.dir).knowledgeBackendsFile);
    mkdirSync(dirname(path), { recursive: true });
    const line = (tier: string, when: string) =>
      JSON.stringify({
        v: 1,
        at: when,
        pid: 1,
        spec: "fell-w",
        tier,
        declared: "thredz",
        effective: "local",
      });
    writeFileSync(
      path,
      `${line("goals", "2026-10-01T00:00:00.000Z")}\n${line("wiki", SINCE)}\n${line("wiki", "2026-11-09T00:00:00.000Z")}\n`,
    );
  }, 60_000);

  test("the summary names what was written here since, and offers to send it", async () => {
    const res = await home.call("GET", `${K(h)}`);
    const saved = res.body["savedHere"] as {
      since: string;
      items: { id: string; operations: { op: string; supported: boolean; reason?: string }[] }[];
    };
    expect(saved.since).toBe(SINCE);
    expect(saved.items.map((each) => each.id).sort()).toEqual([id("after"), id("taken")]);
    const offers = Object.fromEntries(
      (saved.items[0]?.operations ?? []).map((each) => [each.op, each.supported]),
    );
    expect(offers["save-to-thredz"]).toBe(true);
    expect(offers["revise"]).toBe(false);
  });

  test("sending one adds it there with the spec's own key and space, and the copy here stays", async () => {
    const from = fake.calls().length;
    const res = await send(item(h, id("after"), "save-to-thredz"), { expectVersion: 1 });
    expect([res.status, res.body["item"], res.body["version"]]).toEqual([
      200,
      "wiki~-~c.desk~after",
      1,
    ]);
    expect(writes(from)).toEqual(["POST /wiki/articles?space=desk by crew"]);
    expect(fake.article("after", "desk")).toMatchObject({
      title: "after",
      body: "Written while it was away.",
      tags: ["kept"],
    });
    expect((await wikiOf(h, "fell-w").get("after"))?.version).toBe(1);
  });

  test("one that is there already is replaced only at the version the person names", async () => {
    const from = fake.calls().length;
    for (const body of [{ expectVersion: 1 }, { expectVersion: 1, expectThredzVersion: 4 }]) {
      const res = await send(item(h, id("taken"), "save-to-thredz"), body);
      expect([res.status, errorOf(res)["current"]]).toEqual([412, { thredzVersion: 5 }]);
    }
    const gone = await send(item(h, id("before"), "save-to-thredz"), {
      expectVersion: 1,
      expectThredzVersion: 2,
    });
    expect([gone.status, errorOf(gone)["current"]]).toEqual([412, { thredzVersion: null }]);
    expect(writes(from)).toEqual([]);
    const res = await send(item(h, id("taken"), "save-to-thredz"), {
      expectVersion: 1,
      expectThredzVersion: 5,
    });
    expect([res.status, res.body["version"]]).toEqual([200, 6]);
  });

  test("a personal article, one that holds a key, and a harness that keeps its wiki here are refused", async () => {
    const from = fake.calls().length;
    const planted = ["sk", "ant", "api03", "x".repeat(40)].join("-");
    await wikiOf(h, "fell-w").write({ slug: "leaky", title: "Leaky", body: `Use ${planted}.` });
    const leaky = await send(item(h, id("leaky"), "save-to-thredz"), { expectVersion: 1 });
    expect([leaky.status, errorOf(leaky)["reason"]]).toEqual([409, "holds_a_secret"]);

    await wikiOf(h, "fell-w").write({
      slug: "about-sam",
      title: "About Sam",
      body: "Likes tea.",
      createdBy: { sessionId: SESSION },
    });
    const marked = await appendTouchedRow(
      h.dir,
      {
        at: "2026-11-03T00:00:00.000Z",
        session: SESSION,
        grant: mintId("pgr"),
        rev: 1,
        slot: "person",
        purpose: "support",
        domains: ["work"],
        claims: 1,
      },
      { sessionRoot: join(h.dir, ".crewhaus", "sessions") },
    );
    expect(marked).toBe(true);
    const list = await home.call("GET", `${K(h)}/items?type=wiki`);
    const personal = (list.body["items"] as { id: string; category?: string }[]).find(
      (each) => each.category === "person",
    );
    expect(personal).toBeDefined();
    const sent = await send(item(h, personal?.id as string, "save-to-thredz"), {
      expectVersion: 1,
    });
    expect([sent.status, errorOf(sent)["reason"]]).toEqual([409, "personal"]);

    const local = await home.harness("here-w");
    await wikiOf(local, "here-w").write({ slug: "page", title: "Page", body: "Text." });
    const here = await send(item(local, "wiki~here-w~-~page", "save-to-thredz"), {
      expectVersion: 1,
    });
    expect([here.status, errorOf(here)["reason"]]).toEqual([409, "not_kept_in_thredz"]);
    expect(writes(from)).toEqual([]);
  });

  test("a lost answer is looked for at the article that was sent", async () => {
    fake.loseNextAnswer();
    const res = await send(item(h, id("before"), "save-to-thredz"), { expectVersion: 1 });
    expect([res.status, receiptOf(res).state]).toEqual([202, "unknown"]);
    await later(10_000);
    expect(stateOf(h, receiptOf(res).id)).toBe("succeeded");
  }, 60_000);
});

describe("a key a harness does not hold itself", () => {
  test("is never used, whatever the spec names: not on a tick, not for a person's change", async () => {
    workspace({ workspace: { articles: [{ slug: "hours", space: "desk" }] } });
    const spec = (name: string, key: readonly string[]) =>
      home.harness(name, {
        specExtra: ["thredz:", ...key, `  base_url: ${fake.baseUrl}`, "  space: desk"].join("\n"),
        envLines: [`OTHER_VALUE=${CREW}`],
      });
    const own = await spec("home-key", ["  api_key: $HOME_ONLY_VALUE"]);
    const unnamed = await spec("default-key", []);
    await later(20 * 60_000);
    for (const h of [own, unnamed]) {
      const status = await home.call("GET", `${K(h)}/thredz`);
      const [crew] = status.body["identities"] as Record<string, unknown>[];
      expect(crew).toMatchObject({
        identity: "crew",
        reachable: false,
        note: expect.stringContaining("not in the harness's own .env"),
      });
      expect(status.body["index"]).toEqual({ enabled: true, state: "off" });
      expect(JSON.stringify(status.body)).not.toContain(HOME_ONLY);
      const res = await send(item(h, "wiki~-~c.desk~hours", "revise"), {
        body: "Open at nine.",
        expectVersion: 1,
      });
      expect([res.status, errorOf(res)["reason"]]).toEqual([409, "no_thredz_access"]);
    }
    expect(fake.calls()).toEqual([]);

    // The same value, once it is the harness's own.
    writeFileSync(join(own.dir, ".env"), `HOME_ONLY_VALUE=${HOME_ONLY}\n`);
    await later(60_000);
    await until(() => fake.calls().length > 0);
    expect(fake.calls()[0]).toMatchObject({ method: "GET", path: "/wiki/articles" });
  }, 60_000);
});

describe("a change Home has no key for", () => {
  test("says what is in the way: the name, the file or the address", async () => {
    workspace({ workspace: { articles: [{ slug: "hours" }] } });
    const spec = (name: string, base: string, envLines: string[]) =>
      home.harness(name, {
        specExtra: ["thredz:", "  api_key: $CREW_VALUE", `  base_url: ${base}`].join("\n"),
        envLines,
      });
    const held = [`CREW_VALUE=${CREW}`];
    const none = await spec("says-none", fake.baseUrl, []);
    const unread = await spec("says-unread", fake.baseUrl, held);
    mkdirSync(join(unread.dir, ".env.local"));
    const http = await spec("says-http", "http://192.0.2.7:4000/api", held);
    for (const [h, says] of [
      [none, "CREW_VALUE is not set in this harness's own .env file"],
      [unread, "This harness's .env.local can't be read"],
      [http, "Nothing was sent, because the spec's `thredz.base_url` is not an https address"],
    ] as const) {
      const body = { body: "Open at nine.", expectVersion: 1 };
      const res = await send(item(h, "wiki~-~c~hours", "revise"), body);
      expect([res.status, errorOf(res)]).toMatchObject([409, { reason: "no_thredz_access" }]);
      expect(String(errorOf(res)["message"])).toContain(says);
      expect(String(errorOf(res)["message"])).not.toContain("search");
      // An article kept here that is to be sent there says the same.
      const name = h === none ? "says-none" : h === unread ? "says-unread" : "says-http";
      await wikiOf(h, name).write({ slug: "page", title: "Page", body: "Text." });
      const sent = await send(item(h, `wiki~${name}~-~page`, "save-to-thredz"), {
        expectVersion: 1,
      });
      expect([sent.status, errorOf(sent)]).toMatchObject([409, { reason: "no_thredz_access" }]);
      expect(errorOf(sent)["message"]).toBe(errorOf(res)["message"]);
    }
    expect(fake.calls()).toEqual([]);
  }, 60_000);
});

describe("an address that answers with a redirect", () => {
  const SAYS =
    "The address answered with a redirect, and Home follows none — put the final address in the spec's `thredz.base_url`.";

  test("a change says to put the final address in the spec, and is not one to try again", async () => {
    workspace({
      workspace: {
        articles: [{ slug: "hours", version: 1 }],
        records: [{ id: RECORD, title: "A record" }],
      },
    });
    const h = await harness("moved-t");
    await wikiOf(h, "moved-t").write({ slug: "page", title: "Page", body: "Text." });
    const location = `${fake.baseUrl}/elsewhere`;
    const moved = { status: 308, body: {}, headers: { location } };
    const revise = [
      "wiki~-~c~hours",
      "revise",
      { body: "Open at nine.", expectVersion: 1 },
    ] as const;
    for (const [route, id, verb, body] of [
      ["GET /wiki/articles/hours", ...revise],
      ["PATCH /wiki/articles/hours", ...revise],
      ["GET /wiki/articles/page", "wiki~moved-t~-~page", "save-to-thredz", { expectVersion: 1 }],
      ["POST /wiki/articles", "wiki~moved-t~-~page", "save-to-thredz", { expectVersion: 1 }],
      [
        `GET /records/${RECORD}`,
        `records~-~c~${RECORD}`,
        "revise-fields",
        { fields: { title: "B" }, expectUpdatedAt: "2026-11-01T00:00:00.000Z" },
      ],
    ] as const) {
      fake.route(route, moved);
      const res = await send(item(h, id, verb), body);
      expect([route, res.status, errorOf(res)]).toMatchObject([
        route,
        409,
        { reason: "thredz_redirected", retryable: false, message: SAYS },
      ]);
      fake.route(route, undefined);
    }
    expect(fake.calls().filter((call) => call.path.includes("elsewhere"))).toEqual([]);
  }, 60_000);

  test("the status says it for each kind of object, and blames no key", async () => {
    workspace();
    const h = await harness("moved-s");
    const moved = { status: 302, body: {}, headers: { location: `${fake.baseUrl}/elsewhere` } };
    const crew = async () => {
      const { body } = await home.call("GET", `${K(h)}/thredz`);
      const [first] = body["identities"] as {
        note?: string;
        objects: { object: string; read: boolean; write: boolean; reason?: string }[];
      }[];
      return first;
    };
    fake.route("GET /keys", moved);
    const some = await crew();
    expect(some?.note).toBeUndefined();
    expect(some?.objects.filter((each) => each.reason === SAYS)).toEqual([
      { object: "credential", read: false, write: false, reason: SAYS },
    ]);
    fake.route("GET /wiki/stats", moved);
    const none = await crew();
    expect(none?.note).toBe(SAYS);
    for (const each of none?.objects ?? []) {
      expect(each).toEqual({ object: each.object, read: false, write: false, reason: SAYS });
    }
    expect(none?.objects.length).toBeGreaterThan(0);
  }, 60_000);
});

describe("a role with settings of its own", () => {
  const SETTING = "`thredz.roles.writer.base_url`";

  test("what is wrong with its address, or its key, names the role's setting and not the crew's", async () => {
    workspace({ workspace: { articles: [{ slug: "hours", version: 1 }] } });
    const location = `${fake.baseUrl}/elsewhere`;
    fake.route("GET /wiki/articles/hours", { status: 308, body: {}, headers: { location } });
    const withRole = (name: string, ...role: string[]) =>
      harness(name, "  roles:", "    writer:", ...role.map((line) => `      ${line}`));
    const HELD = "api_key: $WRITER_VALUE";
    for (const [name, role, says] of [
      [
        "role-moved",
        [HELD, `base_url: ${fake.baseUrl}`],
        `put the final address in the spec's ${SETTING}.`,
      ],
      [
        "role-http",
        [HELD, "base_url: http://192.0.2.7:4000/api"],
        `because the spec's ${SETTING} is not an https address`,
      ],
      ["role-crews", [HELD], "put the final address in the spec's `thredz.base_url`."],
      [
        "role-inline",
        ["api_key: written-out"],
        "the spec's `thredz.roles.writer.api_key` is a literal value",
      ],
    ] as const) {
      const h = await withRole(name, ...role);
      const res = await send(item(h, "wiki~-~r.writer~hours", "revise"), {
        body: "Open at nine.",
        expectVersion: 1,
      });
      const message = String(errorOf(res)["message"]);
      expect([name, res.status, message]).toEqual([name, 409, expect.stringContaining(says)]);
    }
    expect(fake.calls().filter((call) => call.path.includes("elsewhere"))).toEqual([]);
  }, 60_000);

  test("the status names each identity's own setting, also when they share one key and address", async () => {
    workspace();
    const location = `${fake.baseUrl}/elsewhere`;
    for (const route of ["GET /wiki/stats", "GET /keys"]) {
      fake.route(route, { status: 302, body: {}, headers: { location } });
    }
    const h = await harness(
      "role-shared",
      "  roles:",
      "    writer:",
      `      base_url: ${fake.baseUrl}`,
      "    reader:",
      "      space: desk",
    );
    const { body } = await home.call("GET", `${K(h)}/thredz`);
    const identities = body["identities"] as {
      identity: string;
      note?: string;
      objects: { reason?: string }[];
    }[];
    const CREWS = "`thredz.base_url`";
    expect(identities.map(({ identity }) => identity)).toEqual([
      "crew",
      "role:writer",
      "role:reader",
    ]);
    for (const [i, setting] of [CREWS, SETTING, CREWS].entries()) {
      const says = `The address answered with a redirect, and Home follows none — put the final address in the spec's ${setting}.`;
      expect(identities[i]?.note).toBe(says);
      expect([...new Set(identities[i]?.objects.map(({ reason }) => reason))]).toEqual([says]);
    }
    // One key at one address is asked about once.
    expect(fake.calls()).toHaveLength(2);
  }, 60_000);
});

describe("a harness with many keys", () => {
  test("its first keys are asked about, a few at a time, and the rest are counted", async () => {
    let now = 0;
    let most = 0;
    let asked = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async () => {
        asked += 1;
        now += 1;
        most = Math.max(most, now);
        await Bun.sleep(5);
        now -= 1;
        // More than any count of articles needs.
        return Response.json({ articles: 1, more: "x".repeat(PROBE_MAX_BYTES) });
      },
    });
    try {
      const roles = Array.from({ length: 40 }, (_, n) => n);
      const h = await home.harness("many-keys", {
        specExtra: [
          "thredz:",
          "  api_key: $KEY_CREW",
          `  base_url: http://127.0.0.1:${server.port}/api`,
          "  roles:",
          ...roles.flatMap((n) => [`    r${n}:`, `      api_key: $KEY_${n}`]),
        ].join("\n"),
        envLines: [`KEY_CREW=${CREW}`, ...roles.map((n) => `KEY_${n}=${CREW}-${n}`)],
      });
      const { body } = await home.call("GET", `${K(h)}/thredz`);
      const identities = body["identities"] as { identity: string; reachable: boolean }[];
      expect(identities).toHaveLength(IDENTITIES_MAX);
      expect(body["leftOut"]).toBe(41 - IDENTITIES_MAX);
      expect(asked).toBe(IDENTITIES_MAX * 2);
      // Two questions about each key.
      expect(most).toBeLessThanOrEqual(PROBES_AT_ONCE * 2);
      expect(identities.some((each) => each.reachable)).toBe(false);
    } finally {
      await server.stop(true);
    }
  }, 60_000);
});

describe("a retired harness", () => {
  test("a change it makes in Thredz says it is not in search", async () => {
    workspace({ workspace: { articles: [{ slug: "hours", space: "desk" }] } });
    const h = await harness("retired-t", "  space: desk");
    openHangarRegistry({
      root: home.t.registryRoot,
      env: { CREWHAUS_WATCHME_ROOT: join(home.t.workspace, "watchme") },
      now: Date.now,
      onWarn: () => {},
    }).archive(h.id, { at: new Date().toISOString(), by: "sam", cmd: "cmd_x" });
    const res = await send(item(h, "wiki~-~c.desk~hours", "revise"), {
      body: "Open at nine.",
      expectVersion: 1,
    });
    expect([res.status, receiptOf(res).state]).toEqual([200, "succeeded"]);
    expect(receiptOf(res).effects?.at(-1)).toEqual({
      kind: "index",
      status: "skipped",
      note: "A retired harness is not in Home's search.",
    });
  }, 60_000);
});

describe("what Home knows of a workspace", () => {
  let h: Harness;
  const countOf = async (): Promise<unknown> =>
    ((await home.t.api(`/api/h/${h.id}`)).body["memory"] as { articles: unknown }).articles;
  const status = async (): Promise<Record<string, unknown>> => {
    const res = await home.call("GET", `${K(h)}/thredz`);
    const schema = (SCHEMAS as unknown as Record<string, Schema>)[
      "knowledgeThredzStatus"
    ] as Schema;
    expect(schema.safeParse(res.body).error).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(CREW);
    return res.body;
  };
  beforeAll(async () => {
    workspace({
      workspace: {
        articles: [
          { slug: "hours", space: "desk", title: "Opening hours" },
          { slug: "lunch", space: "desk" },
        ],
      },
    });
    h = await harness(
      "names-w",
      "  space: desk",
      "  roles:",
      "    writer:",
      "      api_key: $WRITER_VALUE",
      "    absent:",
      "      api_key: $NOT_SET_VALUE",
    );
    await wikiOf(h, "names-w").write({ slug: "local", title: "Local", body: "Only here." });
  }, 60_000);

  test("what each key can do, and where it comes from, with no key in it", async () => {
    fake.route("GET /keys", (call) =>
      call.keyLabel === "crew" ? { status: 200, body: { keys: [] } } : { status: 403, body: {} },
    );
    const body = await status();
    const identities = body["identities"] as {
      identity: string;
      space?: string;
      source?: string;
      reachable: boolean;
      note?: string;
      objects: { object: string; read: boolean; write: boolean }[];
    }[];
    expect(
      identities.map((each) => [each.identity, each.space, each.source, each.reachable]),
    ).toEqual([
      ["crew", "desk", "The harness's .env", true],
      ["role:writer", "desk", "The harness's .env", true],
      ["role:absent", "desk", undefined, false],
    ]);
    const can = (n: number, object: string) =>
      identities[n]?.objects.find((each) => each.object === object)?.read;
    expect([can(0, "credential"), can(1, "credential"), can(2, "article")]).toEqual([
      true,
      false,
      false,
    ]);
    expect(identities[2]?.note).toContain("not in the harness's own .env");
    expect([identities[0]?.note, identities[1]?.note]).toEqual([undefined, undefined]);
    expect(body["index"]).toMatchObject({ enabled: true });
  });

  test("the Overview counts Thredz's articles once Home has read their names, and none before", async () => {
    expect(await countOf()).toBeNull();
    await later(60_000);
    // The names are asked for beside the tick, never in it.
    const names = async () => (await status())["index"] as { state: string; asOf?: string };
    await until(async () => (await names()).asOf !== undefined);
    expect((await names()).state).toBe("live");
    const done = await send(`${K(h)}/reindex`, {});
    expect(receiptOf(done).effects?.at(-1)).toMatchObject({ kind: "index", status: "done" });
    // The crew's and the writer's: each key's own view of the space.
    expect(await countOf()).toBe(4);
    const found = await home.call("POST", "/api/v1/search", { body: { q: "opening hours" } });
    expect(JSON.stringify(found.body["items"])).toContain("wiki~-~c.desk~hours");
  }, 60_000);

  test("a change there is in search when its receipt says so, with no new reading", async () => {
    const listings = () => fake.calls().filter((call) => call.path === "/wiki/articles").length;
    const before = listings();
    const res = await send(item(h, "wiki~-~c.desk~hours", "revise"), {
      title: "Visiting times",
      body: "Open at nine.",
      expectVersion: 1,
    });
    expect(receiptOf(res).effects?.at(-1)).toMatchObject({ kind: "index", status: "done" });
    expect(listings()).toBe(before);
    const found = await home.call("POST", "/api/v1/search", { body: { q: "visiting times" } });
    expect(JSON.stringify(found.body["items"])).toContain("wiki~-~c.desk~hours");
    expect((await send(item(h, "wiki~-~c.desk~lunch", "trash"), {})).status).toBe(200);
    expect(await countOf()).toBe(3);
  }, 60_000);

  test("turned off: nothing is asked, the names leave the index, and only who manages Home may", async () => {
    await home.sync();
    const operator = await home.member("operator-names", "operator");
    const path = "/api/v1/knowledge/thredz-index";
    const refused = await home.call("POST", path, {
      body: { enabled: false },
      secret: operator.secret,
    });
    expect(refused.status).toBe(403);
    const off = await send(path, { enabled: false });
    expect([off.status, receiptOf(off).state]).toEqual([200, "succeeded"]);
    const settings = JSON.parse(readFileSync(join(home.t.hangarRoot, "settings.json"), "utf8"));
    expect(settings["knowledge"]).toEqual({ thredzIndex: false });
    const from = fake.calls().length;
    await later(20 * 60_000);
    await knowledgePass({
      hangarRoot: home.t.hangarRoot,
      harnesses: [h],
      now: Date.now() + shift,
      warn: () => {},
    });
    expect(fake.calls()).toHaveLength(from);
    expect(await countOf()).toBeNull();
    expect((await status())["index"]).toEqual({ enabled: false, state: "off" });
    const found = await home.call("POST", "/api/v1/search", { body: { q: "visiting times" } });
    expect(JSON.stringify(found.body["items"])).not.toContain("c.desk~hours");
    const written = await send(item(h, "wiki~-~c.desk~hours", "revise"), {
      body: "Open at ten.",
      expectVersion: 2,
    });
    expect(receiptOf(written).effects?.at(-1)).toMatchObject({ kind: "index", status: "skipped" });
    const on = await send(path, { enabled: true });
    expect(on.status).toBe(200);
    const back = JSON.parse(readFileSync(join(home.t.hangarRoot, "settings.json"), "utf8"));
    expect(back["knowledge"]).toBeUndefined();
  }, 60_000);
});
