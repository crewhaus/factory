/**
 * The knowledge writes: one receipt for each change and none for a refusal, what moved since it
 * was read refused with what is there now, personal data changed by its handle only, an
 * erasure that does what its dry run showed, and what every receipt says of search.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DomainChecker } from "@crewhaus/access-control";
import { createContinuityStore, moveToTrash, restoredBy } from "@crewhaus/continuity-store";
import { KNOWLEDGE_MODULE, mintId, mintRunId } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { append, appendTouchedRow, ensureDigestKey, runsLedger } from "@crewhaus/control-records";
import { recordRunSensitivity } from "@crewhaus/control-service";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import { KNOWLEDGE_INDEX_REL } from "@crewhaus/knowledge-index";
import { createMemoryStore } from "@crewhaus/memory-store";
import { createWikiStore } from "@crewhaus/wiki-store";
import { removeFolderLink } from "../__test__/links";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { _resetKnowledgePassesForTest, knowledgePass } from "./knowledge-index-sweep";

/** A mark as Home leaves it for a value under a credential's name. */
const REDACTED = ["[redac", "ted]"].join("");

type Schema = { safeParse(value: unknown): { success: boolean; error?: unknown } };
type Answer = { status: number; body: Record<string, unknown>; headers: Headers };
type Harness = { id: string; dir: string };

const SESSION = "sess_00000000000000c1";
const EVICTED = "sess_00000000000000c2";

let home: V1Home;
beforeAll(async () => {
  _resetKnowledgePassesForTest();
  home = await v1Home();
}, 120_000);
afterAll(() => home?.t.stop());

const K = (h: Harness): string => `/api/v1/harnesses/${h.id}/knowledge`;
const itemPath = (h: Harness, item: string, verb: string): string =>
  `${K(h)}/items/${item}/${verb}`;
const factId = (name: string, id: string): string => `facts~${name}~-~${id}`;
const errorOf = (res: Answer): Record<string, unknown> =>
  res.body["error"] as Record<string, unknown>;
type Receipt = {
  id: string;
  kind: string;
  target: string;
  state: string;
  effects: { kind: string; status: string; note?: string }[];
};
const receiptOf = (res: Answer): Receipt => res.body["receipt"] as Receipt;

/** One command, its answer held to the operation's response schema when it was accepted. */
async function send(
  path: string,
  body: unknown,
  opts: { secret?: string; headers?: Record<string, string> } = {},
): Promise<Answer> {
  const res = await home.call("POST", path, { body, ...opts });
  if (res.status < 300) {
    const schema = (SCHEMAS as unknown as Record<string, Schema>)["knowledgeChanged"] as Schema;
    const parsed = schema.safeParse(res.body);
    expect([path, parsed.success, parsed.error]).toEqual([path, true, undefined]);
  }
  return res;
}

/** Every receipt of knowledge commands in a harness's own ledger, newest last. */
function ledgerOf(h: Harness): Receipt[] {
  const dir = join(h.dir, ".crewhaus", "run", "control", "commands");
  if (!existsSync(dir)) return [];
  const rows = new Map<string, Receipt>();
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".jsonl")) continue;
    for (const line of readFileSync(join(dir, name), "utf8").split("\n")) {
      if (line === "") continue;
      const row = JSON.parse(line) as Receipt;
      if (row.kind?.startsWith("knowledge.")) rows.set(row.id, row);
    }
  }
  return [...rows.values()];
}

/** Every file under a folder with what it holds, to see what a call changed. */
function treeOf(dir: string, skip: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (folder: string, rel: string): void => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      const to = rel === "" ? name : `${rel}/${name}`;
      if (skip.some((each) => to.startsWith(each))) continue;
      const at = statSync(path);
      if (at.isDirectory()) visit(path, to);
      else if (at.isFile()) out[to] = readFileSync(path, "utf8");
    }
  };
  visit(dir, "");
  return out;
}

const memory = (h: Harness, name: string) =>
  createMemoryStore({ specName: name, rootDir: join(h.dir, ".crewhaus", "memories") });
const wiki = (h: Harness, name: string) =>
  createWikiStore({ specName: name, rootDir: join(h.dir, ".crewhaus", "wiki") });
const working = (h: Harness, name: string) =>
  createContinuityStore({ specName: name, rootDir: join(h.dir, ".crewhaus", "state") });

/** The personal row's handle, as the list gives it. */
async function handleIn(h: Harness): Promise<string> {
  const res = await home.call("GET", `${K(h)}/items?type=facts`);
  const items = res.body["items"] as { id: string; category?: string }[];
  const found = items.filter((item) => item.category === "person");
  expect(found).toHaveLength(1);
  return (found[0] as { id: string }).id;
}

describe("facts", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await home.harness("facts-w", { sessions: [{ id: SESSION, name: "hours" }] });
  }, 60_000);

  test("a correction keeps the old fact, names who and which command, and finds the new one", async () => {
    const store = memory(h, "facts-w");
    const fact = await store.remember("The office opens at eight", ["hours"], {
      provenance: { sessionId: SESSION },
    });
    const before = ledgerOf(h).length;
    const res = await send(itemPath(h, factId("facts-w", fact.id), "correct"), {
      text: "  The office opens at nine  ",
      reason: "read the sign",
    });
    expect(res.status).toBe(200);
    const receipt = receiptOf(res);
    expect(receipt.state).toBe("succeeded");
    expect(ledgerOf(h)).toHaveLength(before + 1);
    const items = await store.list();
    const next = items.find((item) => item.status === "live");
    expect(next?.entry.text).toBe("The office opens at nine");
    expect(next?.entry.tags).toEqual(["hours"]);
    expect(next?.entry.provenance?.author).toEqual({
      kind: "operator",
      via: "hangar",
      cmd: receipt.id,
    });
    // Ordinary knowledge is not tied to the conversation its first version came from.
    expect(next?.entry.provenance?.sessionId).toBeUndefined();
    expect(items.find((item) => item.entry.id === fact.id)?.entry.supersededBy).toBe(
      next?.entry.id as string,
    );
    expect(res.body["item"]).toBe(factId("facts-w", next?.entry.id as string));
    const raw = readFileSync(join(h.dir, ".crewhaus", "memories", "facts-w.jsonl"), "utf8");
    expect(raw).toContain(`"cmd":"${receipt.id}"`);
    expect(raw).toContain('"reason":"read the sign"');
  });

  test("a fact that was replaced answers 409 with the one that replaced it, and writes nothing", async () => {
    const store = memory(h, "facts-w");
    const fact = await store.remember("Deploys go out on Friday", []);
    const { successor } = await store.supersede(fact.id, "Deploys go out on Monday", {
      reason: "new rule",
    });
    const before = treeOf(h.dir);
    for (const [verb, body] of [
      ["correct", { text: "Deploys go out daily", reason: "x" }],
      ["forget", { reason: "x" }],
    ] as const) {
      const res = await send(itemPath(h, factId("facts-w", fact.id), verb), body);
      expect([verb, res.status]).toEqual([verb, 409]);
      expect(errorOf(res)["reason"]).toBe("not_live");
      expect(errorOf(res)["current"]).toEqual({
        status: "superseded",
        supersededBy: factId("facts-w", successor.id),
      });
    }
    expect(treeOf(h.dir)).toEqual(before);
  });

  test("forgetting names the person and the command on the fact's end", async () => {
    const store = memory(h, "facts-w");
    const fact = await store.remember("The old printer is on floor two", []);
    const res = await send(itemPath(h, factId("facts-w", fact.id), "forget"), {
      reason: "it is gone",
    });
    expect(res.status).toBe(200);
    const raw = readFileSync(join(h.dir, ".crewhaus", "memories", "facts-w.jsonl"), "utf8");
    const line = raw
      .split("\n")
      .find((each) => each.includes('"tombstone"') && each.includes(fact.id)) as string;
    expect(JSON.parse(line)).toMatchObject({
      target: fact.id,
      reason: "it is gone",
      by: home.owner,
      cmd: receiptOf(res).id,
    });
  });

  test("text with more hidden parts than what is stored is refused, and nothing is written", async () => {
    const store = memory(h, "facts-w");
    const fact = await store.remember("The wifi name is upstairs *** guest", ["wifi"]);
    const before = treeOf(h.dir);
    for (const body of [
      { text: "The wifi name is *** upstairs ***", reason: "x" },
      { text: "The wifi name is upstairs", tags: ["wifi", "***"], reason: "x" },
      { text: `The wifi name is ${REDACTED}`, reason: "x" },
      { text: "   ", reason: "x" },
    ]) {
      const res = await send(itemPath(h, factId("facts-w", fact.id), "correct"), body);
      expect(res.status).toBe(400);
    }
    expect(treeOf(h.dir)).toEqual(before);
    const kept = await send(itemPath(h, factId("facts-w", fact.id), "correct"), {
      text: "The wifi name is downstairs *** guest",
      reason: "moved",
    });
    expect(kept.status).toBe(200);
  });

  test("an id that is not there, and another kind of item, change nothing", async () => {
    const missing = await send(itemPath(h, factId("facts-w", "mem_00000000000000ff"), "forget"), {
      reason: "x",
    });
    expect([missing.status, errorOf(missing)["reason"]]).toEqual([404, "item_unknown"]);
    await wiki(h, "facts-w").write({ slug: "a-page", title: "A page", body: "Text." });
    const wrong = await send(itemPath(h, "wiki~facts-w~-~a-page", "forget"), { reason: "x" });
    expect([wrong.status, errorOf(wrong)["reason"]]).toEqual([400, "wrong_kind"]);
  });

  test("a repeated key answers the first receipt, though the fact is gone by then", async () => {
    const store = memory(h, "facts-w");
    const fact = await store.remember("Lunch is at one", []);
    const opts = { headers: { "idempotency-key": "forget-lunch" } };
    const path = itemPath(h, factId("facts-w", fact.id), "forget");
    const first = await send(path, { reason: "moved" }, opts);
    const again = await send(path, { reason: "moved" }, opts);
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(receiptOf(again).id).toBe(receiptOf(first).id);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    const other = await send(path, { reason: "something else" }, opts);
    expect(other.status).toBe(422);
  });

  test("a harness's first command, sent again, answers its one receipt, named by a handle", async () => {
    const bodies = {
      correct: { text: "The office opens at nine", reason: "read the sign" },
      forget: { reason: "it moved" },
      "keep-evidence": {},
      mark: { category: "person" },
    };
    for (const [verb, body] of Object.entries(bodies)) {
      const name = `first-${verb}`;
      const fresh = await home.harness(name, {
        sessions: [{ id: SESSION, name: "hours", updatedAt: new Date().toISOString(), log: [{}] }],
      });
      const fact = await memory(fresh, name).remember("The office opens at eight", [], {
        provenance: { sessionId: SESSION },
      });
      const path = itemPath(fresh, factId(name, fact.id), verb);
      const key = join(fresh.dir, ".crewhaus", "run", "digest.key");
      // One that is refused makes no key, and no other file.
      const before = treeOf(fresh.dir);
      const unknown = itemPath(fresh, factId(name, "mem_00000000000000ff"), verb);
      expect([verb, (await send(unknown, body)).status]).toEqual([verb, 404]);
      expect(treeOf(fresh.dir)).toEqual(before);
      expect([verb, existsSync(key)]).toEqual([verb, false]);

      const opts = { headers: { "idempotency-key": `first-${verb}` } };
      const first = await send(path, body, opts);
      const again = await send(path, body, opts);
      expect([verb, first.status, again.status]).toEqual([verb, 200, 200]);
      expect(receiptOf(again).id).toBe(receiptOf(first).id);
      expect(again.headers.get("idempotent-replayed")).toBe("true");
      expect(receiptOf(first).target).toStartWith(`${fresh.id}/knowledge/facts~`);
      expect(receiptOf(first).target).not.toContain(fact.id);
      expect(JSON.stringify(ledgerOf(fresh))).not.toContain(fact.id);
      expect(ledgerOf(fresh)).toHaveLength(1);
    }
  }, 60_000);

  test("read-only mode refuses every write and lets a search through", async () => {
    const on = await home.call("PUT", "/api/read-only", { body: { enabled: true } });
    expect(on.status).toBe(200);
    try {
      const writes = KNOWLEDGE_MODULE.operations.filter((op) => op.receipt !== "none");
      expect(writes.length).toBeGreaterThanOrEqual(18);
      for (const op of writes) {
        const path = op.path
          .replace("{h}", h.id)
          .replace("{item}", factId("facts-w", "mem_00000000000000ff"));
        const res = await home.call("POST", path, { body: {} });
        expect([op.id, res.status]).toEqual([op.id, 403]);
      }
      const found = await home.call("POST", "/api/v1/search", { body: { q: "office" } });
      expect(found.status).toBe(200);
    } finally {
      const off = await home.call("PUT", "/api/read-only", { body: { enabled: false } });
      expect(off.status).toBe(200);
    }
  });
});

describe("personal facts", () => {
  const PERSON = ["CANARY", "samlikes", "7710"].join("");
  let h: Harness;
  let raw: string;
  const shard = () => join(home.t.hangarRoot, KNOWLEDGE_INDEX_REL, h.id);
  beforeAll(async () => {
    h = await home.harness("marks-w");
    raw = (await memory(h, "marks-w").remember(`Sam takes ${PERSON} in tea`, ["people"])).id;
    await knowledgePass({
      hangarRoot: home.t.hangarRoot,
      harnesses: [h],
      now: Date.now(),
      warn: () => {},
    });
  }, 60_000);

  test("marking one takes its words out of the index, and no record names its own id", async () => {
    expect(existsSync(shard())).toBe(true);
    expect(JSON.stringify(treeOf(shard()))).toContain(PERSON.toLowerCase());
    const res = await send(itemPath(h, factId("marks-w", raw), "mark"), { category: "person" });
    expect(res.status).toBe(200);
    expect(JSON.stringify(treeOf(shard())).toLowerCase()).not.toContain(PERSON.toLowerCase());
    const handle = await handleIn(h);
    expect(res.body["item"]).toBe(handle);
    expect(handle).not.toContain(raw);
    const receipt = receiptOf(res);
    expect(receipt.target).toBe(`${h.id}/knowledge/${handle}`);
    expect(JSON.stringify(ledgerOf(h))).not.toContain(raw);
    expect(receipt.effects.at(-1)).toMatchObject({ kind: "index", status: "done" });
  });

  test("it is corrected by its handle only, stays personal, and no answer names its own id", async () => {
    const handle = await handleIn(h);
    const unknown = await send(itemPath(h, factId("marks-w", "mem_00000000000000ff"), "correct"), {
      text: "x",
      reason: "x",
    });
    const byRaw = await send(itemPath(h, factId("marks-w", raw), "correct"), {
      text: "x",
      reason: "x",
    });
    expect([byRaw.status, errorOf(byRaw)]).toEqual([unknown.status, errorOf(unknown)]);
    const res = await send(itemPath(h, handle, "correct"), {
      text: `Sam takes ${PERSON} in coffee`,
      reason: "asked",
    });
    expect(res.status).toBe(200);
    const live = (await memory(h, "marks-w").list()).filter((item) => item.status === "live");
    expect(live).toHaveLength(1);
    const next = live[0]?.entry.id as string;
    const listed = await home.call("GET", `${K(h)}/items?type=facts&status=live`);
    const items = listed.body["items"] as { id: string; category?: string; title: string }[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: res.body["item"], category: "person" });
    for (const text of [res.body, listed.body, ledgerOf(h)]) {
      expect(JSON.stringify(text)).not.toContain(next);
      expect(JSON.stringify(text)).not.toContain(PERSON);
    }
  });

  test("the mark comes off by the handle, and the fact answers by its own id again", async () => {
    const listed = await home.call("GET", `${K(h)}/items?type=facts&status=live`);
    const [item] = listed.body["items"] as { id: string }[];
    const res = await send(itemPath(h, item?.id as string, "mark"), { category: null });
    expect(res.status).toBe(200);
    const live = (await memory(h, "marks-w").list()).filter((each) => each.status === "live");
    expect(res.body["item"]).toBe(factId("marks-w", live[0]?.entry.id as string));
    const read = await home.call("GET", `${K(h)}/items/${res.body["item"]}`);
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).toContain(PERSON);
  });
});

describe("articles kept here", () => {
  let h: Harness;
  const ID = "wiki~wiki-w~-~hours";
  beforeAll(async () => {
    h = await home.harness("wiki-w");
    await wiki(h, "wiki-w").write({
      slug: "hours",
      title: "Opening hours",
      tags: ["hours"],
      body: "We open at eight.",
    });
  }, 60_000);

  test("a new version keeps the old one, the title and the tags, and names the command", async () => {
    const res = await send(itemPath(h, ID, "revise"), {
      body: "We open at nine.",
      expectVersion: 1,
    });
    expect(res.status).toBe(200);
    expect(res.body["version"]).toBe(2);
    const article = await wiki(h, "wiki-w").get("hours");
    expect(article).toMatchObject({
      title: "Opening hours",
      tags: ["hours"],
      version: 2,
      author: { kind: "operator", via: "hangar", cmd: receiptOf(res).id },
    });
    expect((await wiki(h, "wiki-w").getVersion("hours", 1))?.body.trim()).toBe("We open at eight.");
  });

  test("a version that moved answers 412 with the one there now, and nothing is written", async () => {
    const before = treeOf(h.dir);
    for (const [verb, body] of [
      ["revise", { body: "Never.", expectVersion: 1 }],
      ["archive", { archived: true, expectVersion: 1 }],
      ["rollback", { toVersion: 1, expectVersion: 1 }],
      ["signals", { verified: true, expectVersion: 1 }],
    ] as const) {
      const res = await send(itemPath(h, ID, verb), body);
      expect([verb, res.status, errorOf(res)["code"], errorOf(res)["current"]]).toEqual([
        verb,
        412,
        "precondition_failed",
        { version: 2 },
      ]);
    }
    expect(treeOf(h.dir)).toEqual(before);
  });

  test("a masked view is not saved as the article", async () => {
    for (const body of [
      { body: "The code is ***.", expectVersion: 2 },
      { title: "Opening ***", body: "We open at nine.", expectVersion: 2 },
      { tags: ["***"], body: "We open at nine.", expectVersion: 2 },
      { body: `The code is ${REDACTED}.`, expectVersion: 2 },
      { title: `Opening ${REDACTED}`, body: "We open at nine.", expectVersion: 2 },
    ]) {
      const res = await send(itemPath(h, ID, "revise"), body);
      expect([res.status, errorOf(res)["reason"]]).toEqual([400, "masked_text"]);
    }
  });

  test("what Home shows of an article with a hidden part is not taken back as its text", async () => {
    const hidden = ["door", "bell", "fourteen"].join("-");
    writeFileSync(join(h.dir, ".env"), `ACME_HOST=${hidden}\n`);
    const store = wiki(h, "wiki-w");
    // No setting holds this one: only the newer routes hide it, for the name it stands under.
    const named = ["blue", "door", "nine"].join("-");
    for (const [slug, value, stored, mark] of [
      ["by-name", named, `{"password": "${named}"}`, REDACTED],
      ["by-env", hidden, `Ask at ${hidden} first.`, "«ACME_HOST»"],
    ] as const) {
      await store.write({ slug, title: slug, body: stored });
      const at = `wiki~wiki-w~-~${slug}`;
      const read = await home.call("GET", `${K(h)}/items/${at}`);
      const shown = String(read.body["body"]);
      expect([slug, shown.includes(value), shown.includes(mark)]).toEqual([slug, false, true]);
      const res = await send(itemPath(h, at, "revise"), {
        body: `${shown} And a word.`,
        expectVersion: 1,
      });
      expect([slug, res.status, errorOf(res)["reason"]]).toEqual([slug, 400, "masked_text"]);
      // Nor by the older editor's way in, which shows less of it as hidden.
      const older = await home.call("PUT", `/api/h/${h.id}/memory/wiki/${slug}`, {
        body: { body: `${shown} And a word.`, expectedVersion: 1 },
      });
      expect([slug, older.body["ok"], older.body["code"]]).toEqual([slug, false, "masked_text"]);
      expect((await store.get(slug))?.body.trim()).toBe(stored);
    }
    // A quotation of a person's own is text, and so is one more of a word the article quotes.
    for (const [body, expectVersion] of [
      [`Ask on the «Fram», or at ${hidden}.`, 1],
      [`Ask on the «Fram», or at ${hidden}. The «Fram» is blue.`, 2],
    ] as const) {
      const quoted = await send(itemPath(h, "wiki~wiki-w~-~by-env", "revise"), {
        body,
        expectVersion,
      });
      expect([body, quoted.status]).toEqual([body, 200]);
    }
  });

  test("a check, an archive and its undo keep the version; a roll back is a new one", async () => {
    const store = wiki(h, "wiki-w");
    expect(
      (
        await send(itemPath(h, ID, "signals"), {
          verified: true,
          confidence: 0.9,
          expectVersion: 2,
        })
      ).status,
    ).toBe(200);
    expect(await store.get("hours")).toMatchObject({ version: 2, verified: true, confidence: 0.9 });
    expect(
      (await send(itemPath(h, ID, "archive"), { archived: true, expectVersion: 2 })).status,
    ).toBe(200);
    expect(await store.get("hours")).toMatchObject({ version: 2, status: "archived" });
    expect(
      (await send(itemPath(h, ID, "archive"), { archived: false, expectVersion: 2 })).status,
    ).toBe(200);
    expect(await store.get("hours")).toMatchObject({ version: 2, status: "published" });
    const res = await send(itemPath(h, ID, "rollback"), { toVersion: 1, expectVersion: 2 });
    expect([res.status, res.body["version"]]).toEqual([200, 3]);
    expect((await store.get("hours"))?.body.trim()).toBe("We open at eight.");
    const none = await send(itemPath(h, ID, "rollback"), { toVersion: 9, expectVersion: 3 });
    expect([none.status, errorOf(none)["reason"]]).toEqual([409, "version_unknown"]);
  });

  test("where the harness asks for sources, an article without them is refused", async () => {
    const asks = await home.harness("wiki-src", {
      specExtra: "memory:\n  wiki:\n    requireSources: true\n",
    });
    await wiki(asks, "wiki-src").write({
      slug: "hours",
      title: "Opening hours",
      body: "We open at eight.\n\n## Sources\n- the door\n",
    });
    const path = itemPath(asks, "wiki~wiki-src~-~hours", "revise");
    const without = await send(path, { body: "We open at nine.", expectVersion: 1 });
    expect([without.status, errorOf(without)["reason"]]).toEqual([400, "no_sources"]);
    const body = "We open at nine.\n\n## Sources\n- the sign\n";
    expect((await send(path, { body, expectVersion: 1 })).status).toBe(200);
  });

  test("a copy the harness does not read is never written", async () => {
    const elsewhere = await home.harness("wiki-th", { specExtra: "thredz: true\n" });
    await wiki(elsewhere, "wiki-th").write({ slug: "hours", title: "Hours", body: "Eight." });
    const before = treeOf(elsewhere.dir);
    const res = await send(itemPath(elsewhere, "wiki~wiki-th~-~hours", "revise"), {
      body: "Nine.",
      expectVersion: 1,
    });
    expect([res.status, errorOf(res)["reason"]]).toEqual([409, "kept_in_thredz"]);
    expect(treeOf(elsewhere.dir)).toEqual(before);
  });
});

describe("a list with nothing in it", () => {
  const emptyIn = async (h: Harness) => {
    const res = await home.call("GET", `${K(h)}/items`);
    return [res.status, res.body["total"], res.body["empty"]];
  };

  test("says that nothing was kept only where none of it is kept in Thredz", async () => {
    const here = await home.harness("nothing-w");
    expect(await emptyIn(here)).toEqual([
      200,
      0,
      { reason: "no-data", remedy: "This harness hasn't kept anything yet." },
    ]);
    const there = await home.harness("nothing-th", { specExtra: "thredz: true\n" });
    expect(await emptyIn(there)).toEqual([
      200,
      0,
      {
        reason: "no-data",
        remedy:
          "Home has nothing of this harness to list. What it keeps in Thredz is listed by name once Home has looked there.",
      },
    ]);
  });
});

describe("lessons and evidence", () => {
  let h: Harness;
  const HEAD = "# House rules\n\nAlways be kind.\n\n<!-- crewhaus:lessons -->\n";
  beforeAll(async () => {
    h = await home.harness("lessons-w", {
      sessions: [{ id: SESSION, name: "kept", updatedAt: new Date().toISOString(), log: [{}] }],
    });
    writeFileSync(
      join(h.dir, "LESSONS.md"),
      `${HEAD}\n## Corrections & preferences\n\n- Use metric units\n- Answer in one line\n\n## Known failure patterns\n\n- Forgets the time zone\n`,
    );
  }, 60_000);

  const lessons = async () =>
    (await home.call("GET", `${K(h)}/items?type=lessons&status=live`)).body["items"] as {
      id: string;
      title: string;
    }[];

  test("one is taken out, what a person wrote stays, and the record names the command", async () => {
    const zone = (await lessons()).find((each) => each.title.includes("time zone"));
    const res = await send(itemPath(h, zone?.id as string, "retire"), { reason: "fixed" });
    expect(res.status).toBe(200);
    const text = readFileSync(join(h.dir, "LESSONS.md"), "utf8");
    expect(text.startsWith(HEAD)).toBe(true);
    expect(text).toContain("- Use metric units");
    expect(text).not.toContain("time zone");
    expect(text).not.toContain("## Known failure patterns");
    const row = JSON.parse(
      readFileSync(join(h.dir, ".crewhaus", "lessons", "retired.jsonl"), "utf8"),
    );
    expect(row).toMatchObject({ v: 1, reason: "fixed", cmd: receiptOf(res).id, by: home.owner });
    const again = await send(itemPath(h, zone?.id as string, "retire"), {});
    expect([again.status, errorOf(again)["reason"]]).toEqual([409, "not_offered"]);
  });

  test("the conversation behind a fact is kept; one that is gone can't be", async () => {
    const store = memory(h, "lessons-w");
    const kept = await store.remember("The door code changes in May", [], {
      provenance: { sessionId: SESSION },
    });
    const gone = await store.remember("The lift is slow", [], {
      provenance: { sessionId: EVICTED },
    });
    const none = await store.remember("Parking is free", []);
    const keep = (id: string) => send(itemPath(h, factId("lessons-w", id), "keep-evidence"), {});
    expect((await keep(kept.id)).status).toBe(200);
    const policy = JSON.parse(readFileSync(join(h.dir, ".crewhaus", "retention.json"), "utf8"));
    expect(policy.pins).toEqual([SESSION]);
    for (const [id, reason] of [
      [gone.id, "evidence_gone"],
      [none.id, "no_evidence"],
    ] as const) {
      const res = await keep(id);
      expect([res.status, errorOf(res)["reason"]]).toEqual([409, reason]);
    }
  });
});

describe("working memory", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await home.harness("state-w");
    await working(h, "state-w").writeFocus("Answer the hours question");
  }, 60_000);

  const plan = async (body: unknown) => {
    const res = await home.call("POST", `${K(h)}/working/plan`, { body });
    expect(res.status).toBe(200);
    const schema = (SCHEMAS as unknown as Record<string, Schema>)["knowledgeWorkingPlan"] as Schema;
    expect(schema.safeParse(res.body).success).toBe(true);
    return res.body as { fingerprint: string; files: { path: string }[]; restorableDays: number };
  };

  test("a clear moves what the list showed, and a restore brings it back", async () => {
    const before = treeOf(join(h.dir, ".crewhaus"), ["run/", "state/.locks"]);
    const listed = await plan({ scope: "focus" });
    expect(treeOf(join(h.dir, ".crewhaus"), ["run/", "state/.locks"])).toEqual(before);
    expect(listed.files.map((file) => file.path)).toEqual(["state/state-w/focus.md"]);
    expect(listed.restorableDays).toBe(7);
    await working(h, "state-w").writeFocus("Something newer");
    const stale = await send(`${K(h)}/working/clear`, {
      scope: "focus",
      fingerprint: listed.fingerprint,
    });
    expect([stale.status, errorOf(stale)["reason"]]).toEqual([412, "stale_plan"]);
    const now = errorOf(stale)["current"] as { fingerprint: string };
    const focus = join(h.dir, ".crewhaus", "state", "state-w", "focus.md");
    expect(existsSync(focus)).toBe(true);
    const done = await send(`${K(h)}/working/clear`, {
      scope: "focus",
      fingerprint: now.fingerprint,
    });
    expect(done.status).toBe(200);
    expect(existsSync(focus)).toBe(false);
    const stamp = done.body["stamp"] as string;

    await working(h, "state-w").writeFocus("Written since");
    const over = await send(`${K(h)}/working/restore`, { stamp });
    expect([over.status, errorOf(over)["reason"]]).toEqual([409, "would_overwrite"]);
    expect(readFileSync(focus, "utf8")).toContain("Written since");
    const listedAgain = await plan({ scope: "focus", spec: "state-w" });
    await send(`${K(h)}/working/clear`, {
      scope: "focus",
      spec: "state-w",
      fingerprint: listedAgain.fingerprint,
    });
    const back = await send(`${K(h)}/working/restore`, { stamp });
    expect(back.status).toBe(200);
    expect(readFileSync(focus, "utf8")).toContain("Something newer");
    // The trash's own record names the command, which is what settles one that was interrupted.
    expect(await restoredBy(receiptOf(back).id, join(h.dir, ".crewhaus"))).toBe(true);
    const gone = await send(`${K(h)}/working/restore`, { stamp });
    expect([gone.status, errorOf(gone)["reason"]]).toEqual([404, "trash_unknown"]);
  });

  test("a trash kept elsewhere is none, and a restore puts back working memory only", async () => {
    const own = await home.harness("state-links");
    const root = join(own.dir, ".crewhaus");
    const stamp = "2026-12-01T00-00-00";
    const restore = async () => {
      const res = await send(`${K(own)}/working/restore`, { stamp });
      return [res.status, errorOf(res)["reason"]];
    };
    const elsewhere = join(home.t.workspace, "kept-elsewhere");
    const focus = join(elsewhere, stamp, "state", "state-links", "focus.md");
    mkdirSync(join(focus, ".."), { recursive: true });
    writeFileSync(focus, "Not this harness's");
    const placed = join(root, "state", "state-links", "focus.md");

    symlinkSync(elsewhere, join(root, "trash"));
    expect(await restore()).toEqual([404, "trash_unknown"]);
    removeFolderLink(join(root, "trash"));
    mkdirSync(join(root, "trash"));
    symlinkSync(join(elsewhere, stamp), join(root, "trash", stamp));
    expect(await restore()).toEqual([404, "trash_unknown"]);
    removeFolderLink(join(root, "trash", stamp));

    const rules = join(root, "run", "control", "standing-rules.jsonl");
    const held = join(root, "trash", stamp);
    for (const rel of ["state/state-links/focus.md", "run/control/standing-rules.jsonl"]) {
      mkdirSync(join(held, rel, ".."), { recursive: true });
      writeFileSync(join(held, rel), "{}\n");
    }
    expect(await restore()).toEqual([409, "not_restorable"]);
    expect([existsSync(placed), existsSync(rules), existsSync(focus)]).toEqual([
      false,
      false,
      true,
    ]);
    rmSync(join(held, "run"), { recursive: true });
    expect((await send(`${K(own)}/working/restore`, { stamp })).status).toBe(200);
    expect(readFileSync(placed, "utf8")).toBe("{}\n");
  });

  test("nothing is cleared into a trash kept elsewhere, nor from working memory kept elsewhere", async () => {
    const own = await home.harness("state-kept");
    const root = join(own.dir, ".crewhaus");
    await working(own, "state-kept").writeFocus("Answer the hours question");
    const focus = join(root, "state", "state-kept", "focus.md");
    const { body } = await home.call("POST", `${K(own)}/working/plan`, {
      body: { scope: "focus" },
    });
    const clear = async () => {
      const res = await send(`${K(own)}/working/clear`, {
        scope: "focus",
        fingerprint: body["fingerprint"],
      });
      return [res.status, errorOf(res)?.["reason"]];
    };
    const elsewhere = join(home.t.workspace, "kept-for-state");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(root, "trash"));
    expect(await clear()).toEqual([409, "no_trash"]);
    expect([existsSync(focus), readdirSync(elsewhere)]).toEqual([true, []]);
    removeFolderLink(join(root, "trash"));

    // Somewhere else in the harness, and somewhere else altogether: that is not its own.
    for (const [to, reason] of [
      [join(own.dir, "moved-state"), "no_trash"],
      [join(elsewhere, "state"), "nothing_to_clear"],
    ] as const) {
      renameSync(join(root, "state"), to);
      symlinkSync(to, join(root, "state"));
      expect(await clear()).toEqual([409, reason]);
      expect([existsSync(focus), existsSync(join(root, "trash"))]).toEqual([true, false]);
      removeFolderLink(join(root, "state"));
      renameSync(to, join(root, "state"));
    }
    expect(await clear()).toEqual([200, undefined]);
    expect(existsSync(focus)).toBe(false);
  });

  test("what an operating system left in the trash stops no restore", async () => {
    const own = await home.harness("state-strays");
    const trash = join(own.dir, ".crewhaus", "trash");
    await working(own, "state-strays").writeFocus("Answer the hours question");
    const { ts } = await working(own, "state-strays").clear("focus");
    writeFileSync(join(trash, ts, ".DS_Store"), "x");
    const rows = (await home.call("GET", `${K(own)}/items?type=focus`)).body["items"] as {
      lifecycle: string;
      operations: { op: string; supported: boolean }[];
    }[];
    expect(rows.map((row) => [row.lifecycle, row.operations])).toEqual([
      [
        "deleted-restorable",
        [expect.objectContaining({ op: "restore", supported: true }) as unknown as never],
      ],
    ] as never);
    expect((await send(`${K(own)}/working/restore`, { stamp: ts })).status).toBe(200);
    expect(
      readFileSync(join(own.dir, ".crewhaus", "state", "state-strays", "focus.md"), "utf8"),
    ).toContain("Answer the hours question");
  });

  test("nothing to clear is said, and a harness with several specs asks which", async () => {
    const empty = await plan({ scope: "goals" });
    const res = await send(`${K(h)}/working/clear`, {
      scope: "goals",
      fingerprint: empty.fingerprint,
    });
    expect([res.status, errorOf(res)["reason"]]).toEqual([409, "nothing_to_clear"]);
  });
});

describe("erasing personal data", () => {
  const CANARY = ["CANARY", "erasedname", "7720"].join("");
  let h: Harness;
  let other: Harness;
  let handle: string;
  const planned = (secret?: string) =>
    home.call("POST", `${K(h)}/erase/plan`, {
      body: { items: [handle] },
      ...(secret !== undefined ? { secret } : {}),
    });

  beforeAll(async () => {
    h = await home.harness("erase-w");
    other = await home.harness("erase-o");
    const store = memory(h, "erase-w");
    const fact = await store.remember(`Robin is ${CANARY}`, ["people"]);
    expect((await ensureDigestKey(h.dir)).state).toBe("present");
    await store.annotate(fact.id, { category: "person" });
    handle = await handleIn(h);
    // The other harness pulled a copy of it before it was marked.
    await memory(other, "erase-o").importSynced([
      {
        ...fact,
        provenance: {
          author: { kind: "sync" },
          origin: {
            kind: "sync",
            harness: "erase-w",
            fact: fact.id,
            // As a pull records it: the text, then the tags.
            contentHash: createHash("sha256").update(`${fact.text}\npeople`).digest("hex"),
          },
        },
      },
    ]);
  }, 60_000);

  test("the dry run writes nothing and says no text, folder or name", async () => {
    const before = [treeOf(h.dir), treeOf(other.dir)];
    const res = await planned();
    expect(res.status).toBe(200);
    const schema = (SCHEMAS as unknown as Record<string, Schema>)["knowledgeErasePlan"] as Schema;
    expect(schema.safeParse(res.body).success).toBe(true);
    expect([treeOf(h.dir), treeOf(other.dir)]).toEqual(before);
    const said = JSON.stringify(res.body);
    for (const word of [CANARY, h.dir, other.dir, "erase-o"]) expect(said).not.toContain(word);
    expect((res.body["targets"] as { store: string }[]).map((each) => each.store)).toContain(
      "facts",
    );
  });

  test("a wrong name, another digest and a harness that is not yours each refuse the whole of it", async () => {
    const { digest } = (await planned()).body as { digest: string };
    const below = await home.member("eraser", "maintainer", { scope: `harness:${h.id}` });
    // This one may erase here, and not in the harness that holds the copy.
    const only = await home.service("eraser-here", [h.id], {
      permissions: ["home.read", "h.retention.manage"],
      contentRead: true,
    });
    const before = [treeOf(h.dir), treeOf(other.dir)];
    const body = { items: [handle], digest, confirmName: "erase-w" };
    const name = await send(`${K(h)}/erase`, { ...body, confirmName: "erase" });
    expect([name.status, errorOf(name)["reason"]]).toEqual([400, "wrong_name"]);
    const moved = await send(`${K(h)}/erase`, { ...body, digest: "0".repeat(64) });
    expect([moved.status, errorOf(moved)["code"]]).toEqual([412, "precondition_failed"]);
    expect((errorOf(moved)["current"] as { digest: string }).digest).toBe(digest);
    expect((await send(`${K(h)}/erase`, body, { secret: below.secret })).status).toBe(403);
    for (const res of [
      await send(`${K(h)}/erase`, body, { secret: only.secret }),
      await planned(only.secret),
    ]) {
      expect([res.status, errorOf(res)["reason"]]).toEqual([403, "reaches_another_harness"]);
      expect(JSON.stringify(res.body)).not.toContain("erase-o");
      expect(JSON.stringify(res.body)).not.toContain(other.id);
    }
    expect([treeOf(h.dir), treeOf(other.dir)]).toEqual(before);
  });

  test("the real run leaves none of it, here or where it was copied, and the receipt holds none", async () => {
    const { digest } = (await planned()).body as { digest: string };
    const res = await send(`${K(h)}/erase`, { items: [handle], digest, confirmName: "erase-w" });
    expect(res.status).toBe(200);
    expect(receiptOf(res).state).toBe("succeeded");
    for (const dir of [h.dir, other.dir, home.t.hangarRoot]) {
      expect(JSON.stringify(treeOf(dir))).not.toContain(CANARY);
    }
    expect(Object.keys(res.body["removed"] as object).length).toBeGreaterThan(0);
    expect(JSON.stringify(res.body)).not.toContain(CANARY);
    const gone = await home.call("POST", `${K(h)}/erase/plan`, { body: { items: [handle] } });
    expect((gone.body["refusals"] as unknown[]).length).toBe(1);
  });
});

describe("an erasure that can't look everywhere", () => {
  const CANARY = ["CANARY", "linkedname", "7721"].join("");
  const STAMP = "2026-11-01T00-00-00";
  const cases: readonly (readonly [string, (trash: string, elsewhere: string) => void])[] = [
    ["trash", (trash, elsewhere) => symlinkSync(elsewhere, trash)],
    [
      "snapshot",
      (trash, elsewhere) => {
        mkdirSync(trash);
        symlinkSync(join(elsewhere, STAMP), join(trash, STAMP));
      },
    ],
  ];
  for (const [name, link] of cases) {
    test(`a ${name} behind a link is said before anyone confirms, and the receipt does not say it succeeded`, async () => {
      const own = await home.harness(`erase-${name}`, {
        sessions: [{ id: SESSION, name: "hours", updatedAt: new Date().toISOString() }],
      });
      const elsewhere = join(home.t.workspace, `trash-of-${name}`);
      const copy = join(elsewhere, STAMP, "state", "erase", "sessions", SESSION, "focus.md");
      mkdirSync(join(copy, ".."), { recursive: true });
      writeFileSync(copy, `Robin is ${CANARY}`);
      link(join(own.dir, ".crewhaus", "trash"), elsewhere);
      const store = memory(own, `erase-${name}`);
      const { id } = await store.remember(`Robin is ${CANARY}`, [], {
        provenance: { sessionId: SESSION },
      });
      expect((await ensureDigestKey(own.dir)).state).toBe("present");
      await store.annotate(id, { category: "person" });
      const body = { items: [await handleIn(own)], includeSources: true };
      const plan = await home.call("POST", `${K(own)}/erase/plan`, { body });
      expect(plan.body["residue"]).toContainEqual(expect.objectContaining({ code: "unread-here" }));
      const res = await send(`${K(own)}/erase`, {
        ...body,
        digest: plan.body["digest"],
        confirmName: `erase-${name}`,
      });
      expect(receiptOf(res).state).not.toBe("succeeded");
      expect(receiptOf(res).effects).toContainEqual(
        expect.objectContaining({ kind: "trash", status: "failed" }),
      );
      // The rest is gone; what is behind the link was not touched.
      expect(await memory(own, `erase-${name}`).list()).toEqual([]);
      expect(readFileSync(copy, "utf8")).toContain(CANARY);
    });
  }
});

describe("a retired harness", () => {
  test("its changes say it is not in search, and it can't be indexed", async () => {
    const own = await home.harness("retired-w");
    const store = memory(own, "retired-w");
    const path = async (text: string, verb: string) =>
      itemPath(own, factId("retired-w", (await store.remember(text, [])).id), verb);
    await working(own, "retired-w").writeFocus("Look busy");
    await wiki(own, "retired-w").write({ slug: "notes", title: "Notes", body: "Eight." });
    const shard = join(home.t.hangarRoot, KNOWLEDGE_INDEX_REL, own.id);
    const before = await send(await path("The cat is in", "forget"), { reason: "out" });
    expect(receiptOf(before).effects.at(-1)).toMatchObject({ kind: "index", status: "done" });
    expect(existsSync(shard)).toBe(true);

    const registry = openHangarRegistry({
      root: home.t.registryRoot,
      env: { CREWHAUS_WATCHME_ROOT: join(home.t.workspace, "watchme") },
      now: Date.now,
      onWarn: () => {},
    });
    registry.archive(own.id, { at: new Date().toISOString(), by: "sam", cmd: "cmd_x" });
    const { fingerprint } = (
      await home.call("POST", `${K(own)}/working/plan`, { body: { scope: "focus" } })
    ).body;
    const writes: readonly (readonly [string, () => Promise<Answer>])[] = [
      ["forget", async () => send(await path("The dog is in", "forget"), { reason: "out" })],
      [
        "an article, through the earlier route",
        () =>
          home.call("POST", `/api/h/${own.id}/memory/wiki/notes/archive`, {
            body: { archived: true, confirm: true },
          }),
      ],
      ["clear", () => send(`${K(own)}/working/clear`, { scope: "focus", fingerprint })],
      ["mark", async () => send(await path("Ada sings", "mark"), { category: "person" })],
      [
        "erase",
        async () => {
          const items = [await handleIn(own)];
          const plan = await home.call("POST", `${K(own)}/erase/plan`, { body: { items } });
          const { digest } = plan.body;
          return send(`${K(own)}/erase`, { items, digest, confirmName: "retired-w" });
        },
      ],
    ];
    for (const [name, write] of writes) {
      const res = await write();
      expect([name, res.status, receiptOf(res).state]).toEqual([name, 200, "succeeded"]);
      expect([name, receiptOf(res).effects.at(-1)]).toEqual([
        name,
        {
          kind: "index",
          status: "skipped",
          note: "A retired harness is not in Home's search.",
        },
      ] as never);
      expect([name, existsSync(shard)]).toEqual([name, false]);
    }
    const reindex = await send(`${K(own)}/reindex`, {});
    expect([reindex.status, errorOf(reindex)["reason"]]).toEqual([409, "retired"]);
    expect(existsSync(shard)).toBe(false);
  }, 60_000);
});

describe("what a receipt says of search", () => {
  test("every write's receipt ends with whether search shows it yet", async () => {
    const h = await home.harness("index-w", {
      sessions: [{ id: SESSION, name: "hours", updatedAt: new Date().toISOString(), log: [{}] }],
    });
    writeFileSync(
      join(h.dir, "LESSONS.md"),
      "<!-- crewhaus:lessons -->\n\n## Corrections & preferences\n\n- Use metric units\n",
    );
    const store = memory(h, "index-w");
    const remember = async (text: string) =>
      factId(
        "index-w",
        (await store.remember(text, [], { provenance: { sessionId: SESSION } })).id,
      );
    await wiki(h, "index-w").write({ slug: "hours", title: "Hours", body: "Eight." });
    await working(h, "index-w").writeFocus("Look busy");
    const article = "wiki~index-w~-~hours";
    const lesson = (
      (await home.call("GET", `${K(h)}/items?type=lessons`)).body["items"] as { id: string }[]
    )[0]?.id as string;
    const cleared = (await home.call("POST", `${K(h)}/working/plan`, { body: { scope: "focus" } }))
      .body["fingerprint"];
    const personal = await remember("Ada sings on Sundays");

    const writes: readonly [string, () => Promise<Answer>][] = [
      [
        "knowledge.facts.correct",
        async () =>
          send(itemPath(h, await remember("The bus is blue"), "correct"), {
            text: "The bus is red",
            reason: "seen",
          }),
      ],
      [
        "knowledge.facts.forget",
        async () => send(itemPath(h, await remember("The cat is in"), "forget"), { reason: "out" }),
      ],
      [
        "knowledge.evidence.keep",
        async () => send(itemPath(h, await remember("The sky is up"), "keep-evidence"), {}),
      ],
      ["knowledge.facts.mark", () => send(itemPath(h, personal, "mark"), { category: "person" })],
      [
        "knowledge.wiki.revise",
        () => send(itemPath(h, article, "revise"), { body: "Nine.", expectVersion: 1 }),
      ],
      [
        "knowledge.wiki.signals",
        () => send(itemPath(h, article, "signals"), { verified: true, expectVersion: 2 }),
      ],
      [
        "knowledge.wiki.archive",
        () => send(itemPath(h, article, "archive"), { archived: true, expectVersion: 2 }),
      ],
      [
        "knowledge.wiki.rollback",
        () => send(itemPath(h, article, "rollback"), { toVersion: 1, expectVersion: 2 }),
      ],
      ["knowledge.lessons.retire", () => send(itemPath(h, lesson, "retire"), {})],
      [
        "knowledge.working.clear",
        () => send(`${K(h)}/working/clear`, { scope: "focus", fingerprint: cleared }),
      ],
      [
        "knowledge.working.restore",
        async () => {
          const trash = join(h.dir, ".crewhaus", "trash");
          return send(`${K(h)}/working/restore`, { stamp: readdirSync(trash)[0] });
        },
      ],
      [
        "knowledge.erase",
        async () => {
          const items = [await handleIn(h)];
          const { digest } = (await home.call("POST", `${K(h)}/erase/plan`, { body: { items } }))
            .body as { digest: string };
          return send(`${K(h)}/erase`, { items, digest, confirmName: "index-w" });
        },
      ],
      ["knowledge.reindex", () => send(`${K(h)}/reindex`, {})],
    ];
    const local = KNOWLEDGE_MODULE.operations.filter(
      (op) => op.receipt !== "none" && !/\.(?:thredz|records)\./.test(op.id),
    );
    expect(writes.map(([id]) => id).sort()).toEqual(local.map((op) => op.id).sort());
    for (const [id, write] of writes) {
      const res = await write();
      expect([id, res.status, errorOf(res)]).toEqual([id, 200, undefined as never]);
      const receipt = receiptOf(res);
      expect([id, receipt.kind, receipt.state]).toEqual([id, id, "succeeded"]);
      expect([id, receipt.effects.at(-1)]).toMatchObject([id, { kind: "index", status: "done" }]);
    }
  }, 120_000);

  test("an index that can't be built yet is said, the change stands, and the next one says done", async () => {
    const h = await home.harness("index-late");
    const store = memory(h, "index-late");
    const path = async (text: string) =>
      itemPath(h, factId("index-late", (await store.remember(text, [])).id), "forget");
    // Nothing can be built where a file is in the way.
    const root = join(home.t.hangarRoot, KNOWLEDGE_INDEX_REL);
    mkdirSync(root, { recursive: true });
    rmSync(join(root, h.id), { recursive: true, force: true });
    writeFileSync(join(root, h.id), "in the way");
    const late = await send(await path("The gate is locked"), { reason: "open now" });
    expect([late.status, receiptOf(late).state]).toEqual([200, "succeeded"]);
    expect(receiptOf(late).effects.at(-1)).toEqual({
      kind: "index",
      status: "unknown",
      note: "applies when Home next runs",
    });
    expect((await store.list()).every((item) => item.status === "superseded")).toBe(true);
    rmSync(join(root, h.id), { force: true });
    const next = await send(await path("The shed is open"), { reason: "locked now" });
    expect(receiptOf(next).effects.at(-1)).toMatchObject({ kind: "index", status: "done" });
  }, 60_000);
});

/** Record that a conversation used a person's profile. */
async function touch(dir: string, session: string): Promise<void> {
  const written = await appendTouchedRow(
    dir,
    {
      at: "2026-12-01T00:00:00.000Z",
      session,
      grant: mintId("pgr"),
      rev: 1,
      slot: "asker",
      purpose: "communication",
      domains: ["work"],
      claims: 1,
    },
    { sessionRoot: join(dir, ".crewhaus", "sessions") },
  );
  expect(written).toBe(true);
}

describe("putting a conversation's working memory back", () => {
  let own: V1Home;
  let first: { principal: string; secret: string };
  let second: { principal: string; secret: string };
  /** The one caller the marked run is released to, and until when. */
  let releasedTo = "";
  let until: () => boolean = () => true;
  const people: DomainChecker = (request) =>
    request.ref !== undefined && request.principal.id === releasedTo && until()
      ? { allow: true, grant: "test-people-rule" }
      : { allow: false, needs: request.permission, role: null };
  beforeAll(async () => {
    own = await v1Home({ domains: { people } });
    first = await own.member("first", "maintainer");
    second = await own.member("second", "maintainer");
    releasedTo = first.principal;
  }, 120_000);
  afterAll(() => own?.t.stop());

  /** A harness whose marked conversation has its working memory in the trash. */
  async function trashed(name: string): Promise<{ h: Harness; stamp: string; focus: string }> {
    const h = await own.harness(name, { sessions: [{ id: SESSION, name: "hours" }] });
    const run = mintRunId();
    const at = "2026-12-01T00:00:00.000Z";
    const written = append(runsLedger(h.dir), { id: run, state: "running", at, session: SESSION });
    expect(written.ok).toBe(true);
    expect(
      await recordRunSensitivity(h.dir, run, {
        peopleProjection: [`home/person/${mintId("psn")}`],
      }),
    ).toEqual({ ok: true });
    const store = createContinuityStore({
      specName: name,
      rootDir: join(h.dir, ".crewhaus", "state"),
      scope: { kind: "session", sessionId: SESSION },
    });
    await store.writeFocus("What this conversation is about");
    const { ts, moved } = await store.clear("all");
    expect(moved.length).toBeGreaterThan(0);
    const focus = join(h.dir, ".crewhaus", moved[0] as string);
    return { h, stamp: ts, focus };
  }
  const restore = async (h: Harness, stamp: string, secret: string) => {
    const res = await own.call("POST", `${K(h)}/working/restore`, { body: { stamp }, secret });
    return { status: res.status, error: res.body["error"] as Record<string, unknown> | undefined };
  };
  const older = async (h: Harness, stamp: string, secret: string) =>
    (
      await own.call("POST", `/api/h/${h.id}/memory/continuity/restore`, {
        body: { stamp, confirm: true },
        secret,
      })
    ).body;
  const kept = (h: Harness) => {
    const root = join(h.dir, ".crewhaus");
    return Object.entries(treeOf(root)).filter(([rel]) => /^(?:trash|state)\//.test(rel));
  };

  test("a caller who may not read it gets the answer of a stamp that is not there", async () => {
    const { h, stamp, focus } = await trashed("restore-kept");
    const unknown = await restore(h, "2026-01-01T00-00-00", second.secret);
    expect([unknown.status, unknown.error?.["reason"]]).toEqual([404, "trash_unknown"]);
    const before = kept(h);
    const plain = (error: Record<string, unknown> | undefined) => [
      error?.["reason"],
      error?.["message"],
    ];
    for (const occupied of [false, true]) {
      if (occupied) {
        mkdirSync(join(focus, ".."), { recursive: true });
        writeFileSync(focus, "Written since");
      }
      const refused = await restore(h, stamp, second.secret);
      expect([occupied, refused.status, plain(refused.error)]).toEqual([
        occupied,
        404,
        plain(unknown.error),
      ]);
      const { stamp: _a, receipt: _c, ...answer } = await older(h, stamp, second.secret);
      const {
        stamp: _b,
        receipt: _d,
        ...absent
      } = await older(h, "2026-01-01T00-00-00", second.secret);
      expect([occupied, answer]).toEqual([occupied, absent]);
      expect(answer["code"]).toBe("no_such_snapshot");
      if (occupied) rmSync(focus);
      expect(kept(h)).toEqual(before);
    }
    expect((await restore(h, stamp, first.secret)).status).toBe(200);
    expect(readFileSync(focus, "utf8")).toContain("What this conversation is about");
  }, 30_000);

  test("the older route puts it back for a caller it is released to", async () => {
    const { h, stamp, focus } = await trashed("restore-older");
    expect((await older(h, stamp, second.secret))["code"]).toBe("no_such_snapshot");
    expect((await older(h, stamp, first.secret))["ok"]).toBe(true);
    expect(existsSync(focus)).toBe(true);
  }, 30_000);

  test("what the caller may read is asked again once the command is written", async () => {
    const { h, stamp, focus } = await trashed("restore-late");
    const before = kept(h);
    const commands = join(h.dir, ".crewhaus", "run", "control", "commands");
    let sawReceipt = false;
    until = () => {
      const written = existsSync(commands) && readdirSync(commands).length > 0;
      sawReceipt ||= written;
      return !written;
    };
    try {
      const refused = await restore(h, stamp, first.secret);
      expect([refused.status, refused.error?.["reason"]]).toEqual([404, "trash_unknown"]);
    } finally {
      until = () => true;
    }
    expect(sawReceipt).toBe(true);
    expect(existsSync(focus)).toBe(false);
    expect(kept(h)).toEqual(before);
  }, 30_000);

  test("a snapshot kept the older way is of its conversation as well", async () => {
    const { h } = await trashed("restore-old-layout");
    const state = join(h.dir, ".crewhaus", "state", "sessions", SESSION);
    mkdirSync(state, { recursive: true });
    const focus = join(state, "focus.md");
    writeFileSync(focus, "Kept the older way");
    const { ts } = await moveToTrash([focus], join(h.dir, ".crewhaus"), {
      now: () => new Date("2026-12-02T00:00:00.000Z"),
    });
    const refused = await restore(h, ts, second.secret);
    expect([refused.status, refused.error?.["reason"]]).toEqual([404, "trash_unknown"]);
    expect(existsSync(focus)).toBe(false);
    expect((await restore(h, ts, first.secret)).status).toBe(200);
    expect(readFileSync(focus, "utf8")).toBe("Kept the older way");
  }, 30_000);

  test("a snapshot with no conversation in it goes back for either", async () => {
    const { h } = await trashed("restore-spec");
    const store = createContinuityStore({
      specName: "restore-spec",
      rootDir: join(h.dir, ".crewhaus", "state"),
    });
    for (const { secret } of [first, second]) {
      await store.writeFocus("The harness's own");
      const { ts } = await store.clear("focus");
      expect((await restore(h, ts, secret)).status).toBe(200);
    }
  }, 30_000);
});

describe("what was written in a conversation that used a person's profile", () => {
  test("has no evidence to keep, and no receipt names the conversation", async () => {
    const h = await home.harness("personal-evidence", {
      sessions: [{ id: SESSION, name: "hours" }],
    });
    await ensureDigestKey(h.dir);
    await memory(h, "personal-evidence").remember("Sam likes calls at noon", [], {
      provenance: { sessionId: SESSION },
    });
    await touch(h.dir, SESSION);
    const res = await send(itemPath(h, await handleIn(h), "keep-evidence"), {});
    expect([res.status, errorOf(res)["reason"]]).toEqual([409, "no_evidence"]);
    expect(JSON.stringify([res.body, ledgerOf(h)])).not.toContain(SESSION);
    expect(existsSync(join(h.dir, ".crewhaus", "retention.json"))).toBe(false);
  });

  test("an article's version from one is not rolled back to, nor offered", async () => {
    const h = await home.harness("personal-version");
    const ID = "wiki~personal-version~-~hours";
    const store = wiki(h, "personal-version");
    const write = (body: string, version: number, session: string) =>
      store.write({
        slug: "hours",
        title: "Opening hours",
        body,
        createdBy: { sessionId: session },
        ...(version > 1 ? { expectedVersion: version - 1 } : {}),
      });
    await write("Sam opens at eight.", 1, SESSION);
    await write("We open at nine.", 2, EVICTED);
    const offer = async () => {
      const res = await home.call("GET", `${K(h)}/items/${ID}`);
      const item = (res.body["item"] ?? res.body) as { operations: { op: string }[] };
      return item.operations.find(({ op }) => op === "rollback");
    };
    expect(await offer()).toMatchObject({ supported: true });
    await touch(h.dir, SESSION);
    const files = () => treeOf(join(h.dir, ".crewhaus", "wiki"));
    const before = files();
    const none = await send(itemPath(h, ID, "rollback"), { toVersion: 7, expectVersion: 2 });
    const refused = await send(itemPath(h, ID, "rollback"), { toVersion: 1, expectVersion: 2 });
    expect([refused.status, errorOf(refused)["reason"]]).toEqual([409, "version_unknown"]);
    expect(String(errorOf(refused)["message"]).replace("1", "7")).toBe(
      String(errorOf(none)["message"]),
    );
    expect(files()).toEqual(before);
    expect(await offer()).toMatchObject({
      supported: false,
      reason: "There is no earlier version.",
    });
    // One written elsewhere can be taken back.
    await write("We open at ten.", 3, EVICTED);
    const back = await send(itemPath(h, ID, "rollback"), { toVersion: 2, expectVersion: 3 });
    expect([back.status, back.body["version"]]).toEqual([200, 4]);
  }, 30_000);

  /** Two versions of one article, the first written in a sub-agent's conversation. */
  async function versions(
    name: string,
    opts: Parameters<V1Home["harness"]>[1] = {},
    own: V1Home = home,
  ) {
    const h = await own.harness(name, opts);
    const store = wiki(h, name);
    const write = (body: string, version: number, session: string) =>
      store.write({
        slug: "hours",
        title: "Opening hours",
        body,
        createdBy: { sessionId: session },
        ...(version > 1 ? { expectedVersion: version - 1 } : {}),
      });
    const CHILD = "sess_00000000000000c9";
    await write("Sam opens at eight.", 1, CHILD);
    await write("We open at nine.", 2, EVICTED);
    const ID = `wiki~${name}~-~hours`;
    const offered = async () => {
      const res = await own.call("GET", `${K(h)}/items/${ID}`);
      const item = (res.body["item"] ?? res.body) as {
        operations?: { op: string; supported: boolean }[];
      };
      return item.operations?.find(({ op }) => op === "rollback")?.supported;
    };
    const back = () =>
      own.call("POST", itemPath(h, ID, "rollback"), { body: { toVersion: 1, expectVersion: 2 } });
    const files = () => treeOf(join(h.dir, ".crewhaus", "wiki"));
    return { h, CHILD, offered, back, files };
  }

  test("an article is judged by the session logs of the folder the harness keeps them in", async () => {
    const { h, CHILD, offered, back, files } = await versions("moved-logs", {
      envLines: ["CREWHAUS_SESSION_DIR=data/sessions"],
    });
    mkdirSync(join(h.dir, "data", "sessions"), { recursive: true });
    const start = { kind: "sub_agent_start", payload: { childSessionId: CHILD } };
    writeFileSync(
      join(h.dir, "data", "sessions", `${SESSION}.jsonl`),
      `${JSON.stringify(start)}\n`,
    );
    expect(await offered()).toBe(true);
    await touch(h.dir, SESSION);
    const before = files();
    expect(await offered()).toBe(false);
    const refused = await back();
    expect([refused.status, errorOf(refused)["reason"]]).toEqual([409, "version_unknown"]);
    expect(files()).toEqual(before);
  }, 30_000);

  test("with the session logs in a folder outside the harness, no version that names a conversation is taken", async () => {
    const { h, offered, back, files } = await versions("linked-logs");
    const outside = join(home.t.workspace, "linked-logs-elsewhere");
    mkdirSync(outside);
    expect(await offered()).toBe(true);
    rmSync(join(h.dir, ".crewhaus", "sessions"), { recursive: true, force: true });
    symlinkSync(outside, join(h.dir, ".crewhaus", "sessions"), "junction");
    // The harness's people mark may be in that folder, with no other people record there.
    expect(await offered()).not.toBe(true);
    await touch(h.dir, SESSION);
    const before = files();
    // Every version that names one may be about a person, the current one too.
    expect(await offered()).not.toBe(true);
    expect((await back()).status).toBeGreaterThanOrEqual(400);
    expect(files()).toEqual(before);
  }, 30_000);

  test("what a rollback may take is asked again once the command is written", async () => {
    // Home asks the time as it writes the command: the row lands once the receipt is there.
    let land: (() => void) | undefined;
    const own = await v1Home({
      now: () => {
        land?.();
        return Date.now();
      },
    });
    try {
      const { h, CHILD, back, files } = await versions("late-row", {}, own);
      const before = files();
      const control = join(h.dir, ".crewhaus", "run", "control");
      const commands = join(control, "commands");
      let landed = false;
      land = () => {
        if (landed || !existsSync(commands) || readdirSync(commands).length === 0) return;
        landed = true;
        mkdirSync(join(control, "people"), { recursive: true });
        const at = "2026-12-01T00:00:00.000Z";
        const touchedRow = { v: 1, at, session: CHILD, grant: mintId("pgr") };
        writeFileSync(join(control, "people", "touched.jsonl"), `${JSON.stringify(touchedRow)}\n`);
      };
      const refused = await back();
      expect(landed).toBe(true);
      expect([refused.status, errorOf(refused)["reason"]]).toEqual([409, "version_unknown"]);
      expect(files()).toEqual(before);
    } finally {
      land = undefined;
      await own.t.stop();
    }
  }, 60_000);
});
