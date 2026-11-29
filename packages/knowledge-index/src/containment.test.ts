/**
 * A conversation that used a person's profile feeds nothing shared or derived into what a
 * harness knows: its summary, its working state and the lessons mined from it are not
 * listed or indexed, and a fact or a wiki version written in it is listed only as the
 * content-free row that offers to erase it. Its untouched twin is listed as before.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDigestKey } from "@crewhaus/control-records";
import {
  HRN,
  SESS,
  holding,
  memories,
  now,
  removeTempDirs,
  seedHarness,
  tempDir,
  wiki,
  writeJson,
} from "./__test__/fixtures";
import { planErasure } from "./erasure";
import { readItems } from "./items";
import { buildShard } from "./shard";

afterAll(removeTempDirs);

const opts = (dir: string) => ({ harnessDir: dir, hrn: HRN, harnessName: "bot", now });

/** A seeded harness, with `SESS` recorded as a conversation that used a profile when `touched`. */
async function harness(touched: boolean) {
  const dir = tempDir();
  const ids = await seedHarness(dir);
  await wiki(dir).write({
    slug: "call-notes",
    title: "Call notes",
    body: "Sam asked about the invoice.",
    createdBy: { sessionId: SESS },
  });
  if (touched) {
    writeJson(dir, ".crewhaus/run/control/people/touched.jsonl", {
      v: 1,
      at: "2026-10-20T00:00:00.000Z",
      session: SESS,
      grant: "pgr_01jd0000000000000000000000",
      rev: 1,
    });
  }
  await ensureDigestKey(dir);
  const home = tempDir("knowledge-index-home-");
  const built = await buildShard({ ...opts(dir), hangarRoot: home });
  if (!built.ok) throw new Error(built.reason);
  return { dir, home, ids };
}

/** Every list the harness answers: from its index, and from its stores directly. */
async function lists(dir: string, home: string) {
  return [
    await readItems({ ...opts(dir), hangarRoot: home, canReadContent: true, limit: 500 }),
    await readItems({ ...opts(dir), canReadContent: true, limit: 500 }),
  ];
}

describe("a conversation that used a person's profile", () => {
  test("lists no summary, working state or lesson of it, and its facts and wiki versions only as content-free rows", async () => {
    const touched = await harness(true);
    const twin = await harness(false);
    const said = ["The refund was granted", "send it every Friday", "Confirm the currency"];
    const written = [
      "Refunds over 500 need a manager",
      "Call notes",
      "Sam asked about the invoice",
    ];
    for (const list of await lists(twin.dir, twin.home)) {
      const text = JSON.stringify(list.items);
      for (const words of [...said, ...written])
        expect({ words, in: text.includes(words) }).toEqual({ words, in: true });
      expect(list.items.some((item) => item.ref.store === "sessions")).toBe(true);
    }
    for (const list of await lists(touched.dir, touched.home)) {
      const text = JSON.stringify(list.items);
      for (const words of [...said, ...written])
        expect({ words, in: text.includes(words) }).toEqual({ words, in: false });
      expect(list.items.some((item) => item.ref.store === "sessions")).toBe(false);
      // The fact captured in it is the row that offers to erase it, under its handle.
      expect(JSON.stringify(list.items)).not.toContain(touched.ids.refunds);
      const rows = list.items.filter((item) => item.category === "person");
      expect(rows.map((item) => item.ref.store).sort()).toEqual(
        expect.arrayContaining(["facts", "wiki"]),
      );
      for (const item of rows) {
        expect(item.title).toBe("Personal data");
        expect(item.preview).toBeUndefined();
      }
      // Another conversation's working state, a wiki page and a lesson from outside it stay.
      expect(text).toContain("answer the customer");
      expect(text).toContain("Billing FAQ");
      expect(text).toContain("the mail tool times out");
    }
    // Nor does the index hold any of it.
    for (const words of [...said, ...written]) {
      expect({ words, held: holding(touched.home, words) }).toEqual({ words, held: [] });
    }
  }, 20_000);

  test("every erase it offers plans with no refusal; a row from such a conversation sends to the person's erasure", async () => {
    const touched = await harness(true);
    // A fact marked personal on its own, from no conversation: the knowledge erasure's.
    const marked = await memories(touched.dir).remember("Pat's number is on the card", []);
    await memories(touched.dir).annotate(marked.id, { category: "person" });
    const rebuilt = await buildShard({ ...opts(touched.dir), hangarRoot: touched.home });
    if (!rebuilt.ok) throw new Error(rebuilt.reason);
    for (const list of await lists(touched.dir, touched.home)) {
      let offered = 0;
      let sent = 0;
      for (const item of list.items.filter((i) => i.category === "person")) {
        const erase = item.operations.find((op) => op.op === "erase");
        expect(erase).toBeDefined();
        if (erase?.supported === true) {
          offered += 1;
          const id = /^crewhaus knowledge erase (\S+)$/.exec(erase.cliTwin ?? "")?.[1];
          expect(id).toBe(item.id);
          const plan = await planErasure({
            ...opts(touched.dir),
            items: [id as string],
            includeSources: false,
            basis: { kind: "marked" },
          });
          expect(plan.refusals).toEqual([]);
          expect(plan.scopes.length).toBeGreaterThan(0);
        } else {
          sent += 1;
          expect(erase?.cliTwin).toBeNull();
          expect(erase?.reason).toContain("crewhaus people erase");
        }
      }
      expect(offered).toBe(1);
      expect(sent).toBeGreaterThanOrEqual(2);
    }
  }, 20_000);

  test("people records that cannot be read whole list no conversation's summary or fact text", async () => {
    const dir = tempDir();
    await seedHarness(dir);
    await ensureDigestKey(dir);
    const real = join(tempDir(), "touched.jsonl");
    writeFileSync(real, "");
    mkdirSync(join(dir, ".crewhaus", "run", "control", "people"), { recursive: true });
    symlinkSync(real, join(dir, ".crewhaus", "run", "control", "people", "touched.jsonl"));
    const list = await readItems({ ...opts(dir), canReadContent: true, limit: 500 });
    const text = JSON.stringify(list.items);
    expect(text).not.toContain("The refund was granted");
    expect(text).not.toContain("Refunds over 500 need a manager");
    expect(list.items.some((item) => item.ref.store === "sessions")).toBe(false);
    expect(JSON.stringify(list)).toContain("could not be read whole");
  }, 20_000);
});
