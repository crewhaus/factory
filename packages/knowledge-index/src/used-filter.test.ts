/**
 * A list by its use: what each word keeps and in which order, the same from the stores, from
 * an index, and for a store that changed since the index was built. Every date is a fixture's.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { KnowledgeUsed } from "@crewhaus/control-contract";
import { append, controlPaths, ensureDigestKey, harnessLedger } from "@crewhaus/control-records";
import { createMemoryStore } from "@crewhaus/memory-store";
import { createWikiStore } from "@crewhaus/wiki-store";
import {
  HRN,
  NOW,
  SESS,
  now,
  removeTempDirs,
  seedHarness,
  seedTenant,
  snapshot,
  tempDir,
} from "./__test__/fixtures";
import { type ReadItemsOptions, readItems } from "./items";
import type { RecordRef } from "./model";
import { buildShard } from "./shard";
import { itemDigest } from "./usage";

afterAll(removeTempDirs);

const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * 86_400_000);
const at = (days: number): string => daysAgo(days).toISOString();

async function use(
  dir: string,
  run: string,
  ref: Omit<RecordRef, "backend" | "spec">,
  days: number,
): Promise<void> {
  const key = await ensureDigestKey(dir);
  if (key.state !== "present") throw new Error(key.reason);
  const record = { backend: "local", spec: "bot", ...ref } as RecordRef;
  const written = append(harnessLedger(dir, { dir: controlPaths(dir).knowledgeUsageDir }), {
    v: 1,
    at: at(days),
    run,
    session: SESS,
    item: await itemDigest(key.hmac, record),
    store: record.store,
    backend: record.backend,
    ...(ref.version !== undefined ? { version: ref.version } : {}),
    via: "recall",
    status: "included",
  });
  if (!written.ok) throw new Error(written.reason);
}

/** The stores as they were on another day: what is written then is as old as that. */
const factsOn = (dir: string, days: number) =>
  createMemoryStore({
    specName: "bot",
    rootDir: join(dir, ".crewhaus", "memories"),
    now: () => daysAgo(days),
  });
const wikiOn = (dir: string, days: number) =>
  createWikiStore({
    specName: "bot",
    rootDir: join(dir, ".crewhaus", "wiki"),
    now: () => daysAgo(days),
  });

type Made = Readonly<
  Record<"often" | "once" | "tied" | "longAgo" | "never" | "yesterday" | "personal", string>
>;
let dir: string;
let home: string;
let made: Made;

const id = (local: string): string => `facts~bot~-~${local}`;

async function list(used: KnowledgeUsed, over: Partial<ReadItemsOptions> = {}) {
  return readItems({
    harnessDir: dir,
    hrn: HRN,
    now,
    canReadContent: true,
    filter: { used },
    ...over,
  });
}
const idsOf = async (used: KnowledgeUsed, over: Partial<ReadItemsOptions> = {}) =>
  (await list(used, over)).items.map((item) => item.id);

beforeAll(async () => {
  dir = tempDir();
  home = tempDir();
  const old = factsOn(dir, 90);
  const write = async (text: string) => (await old.remember(text)).id;
  made = {
    often: await write("Refunds take five days"),
    once: await write("The office is in Leeds"),
    tied: await write("Invoices go out on Mondays"),
    longAgo: await write("The fair is in June"),
    never: await write("The printer is on floor 2"),
    yesterday: (await factsOn(dir, 1).remember("The lift is being repaired")).id,
    personal: await write("Sam prefers mornings"),
  };
  await old.annotate(made.personal, { category: "person" });
  const superseded = await old.remember("The old address");
  await old.supersede(superseded.id, "The new address", { reason: "moved" });
  await seedTenant(dir);
  const article = { slug: "hours", title: "Hours" };
  await wikiOn(dir, 80).write({ ...article, body: "Open at eight." });
  await wikiOn(dir, 60).write({ ...article, body: "Open at nine.", expectedVersion: 1 });

  const fact = (localId: string) => ({ store: "fact", localId }) as const;
  await use(dir, "run_a", fact(made.often), 9);
  await use(dir, "run_b", fact(made.often), 8);
  await use(dir, "run_c", fact(made.often), 7);
  await use(dir, "run_a", fact(made.once), 2);
  await use(dir, "run_b", fact(made.tied), 2);
  await use(dir, "run_old", fact(made.longAgo), 45);
  await use(dir, "run_a", fact(made.personal), 1);
  await use(dir, "run_a", fact(superseded.id), 1);
  await use(dir, "run_d", { store: "wiki", localId: "hours", version: 1 }, 3);
  await use(dir, "run_e", { store: "wiki", localId: "hours", version: 2 }, 1);
  await buildShard({ harnessDir: dir, hrn: HRN, now, hangarRoot: home });
}, 30_000);

/** The same question asked of the stores and of an index. */
const BOTH = [
  ["the stores", () => ({})],
  ["an index", () => ({ hangarRoot: home })],
] as const;

describe.each(BOTH)("from %s", (from, over) => {
  test("most: used at least once, by runs, then the last use, then the id", async () => {
    const read = await list("most", over());
    expect(read.freshness.from).toBe(from === "an index" ? "index" : "direct-fold");
    expect(read.items.map((item) => item.id)).toEqual([
      id(made.often),
      "wiki~bot~-~hours",
      ...[id(made.once), id(made.tied)].sort(),
      id(made.longAgo),
    ]);
    expect(read.items.map((item) => item.usage?.runs)).toEqual([3, 2, 1, 1, 1]);
  });

  test("older: only what a run saw at a version below today's, and how many runs", async () => {
    const read = await list("older", over());
    expect(read.items.map((item) => [item.id, item.usage])).toEqual([
      ["wiki~bot~-~hours", { runs: 2, lastUsedAt: at(1), recorded: true, older: 1 }],
    ]);
  });

  test("idle: no use in 30 days and not new, never used first, then the longest ago", async () => {
    const ids = await idsOf("idle", over());
    expect(ids).toContain(id(made.never));
    expect(ids.at(-1)).toBe(id(made.longAgo));
    for (const absent of [made.often, made.once, made.yesterday]) {
      expect([absent, ids.includes(id(absent))]).toEqual([absent, false]);
    }
  });

  test("only what is live and whose use can be on record: no personal, customer or replaced row", async () => {
    for (const used of ["most", "idle", "older"] as const) {
      const read = await list(used, { ...over(), limit: 500 });
      for (const item of read.items) {
        expect([item.id, item.usage?.recorded, item.lifecycle]).toEqual([item.id, true, "live"]);
        expect([item.id, item.category, item.scope.kind]).toEqual([item.id, undefined, "spec"]);
      }
    }
  });

  test("the total, the counts and the next page are of what the word keeps", async () => {
    const first = await list("most", { ...over(), limit: 2 });
    expect([first.total, first.next, first.stores]).toEqual([5, 2, { facts: 4, wiki: 1 }]);
    const rest = await list("most", { ...over(), limit: 5, offset: 2 });
    expect([rest.total, rest.next, rest.items.length]).toEqual([5, undefined, 3]);
    expect([...first.items, ...rest.items].map((item) => item.id)).toEqual(
      await idsOf("most", over()),
    );
    expect(first.epoch).toBe(rest.epoch);
  });
});

test("every kind of thing a harness keeps: only those a run records the use of", async () => {
  dir = tempDir();
  await seedHarness(dir);
  await use(dir, "run_a", { store: "fact", localId: "mem_ffffffffffffffff" }, 1);
  const later = () => new Date(NOW.getTime() + 60 * 86_400_000);
  const read = await list("idle", { now: later, limit: 500 });
  const kinds = new Set(read.items.map((item) => item.ref.store));
  for (const absent of ["datasets", "requirements", "lessons", "suggestions", "shared"] as const) {
    expect([absent, kinds.has(absent)]).toEqual([absent, false]);
  }
  expect([...kinds]).toEqual(expect.arrayContaining(["facts", "wiki", "plans", "documents"]));
});

test("a store changed since the index was built is counted with the uses on record", async () => {
  dir = tempDir();
  home = tempDir();
  const first = await factsOn(dir, 90).remember("Refunds take five days");
  await wikiOn(dir, 80).write({ slug: "hours", title: "Hours", body: "Open at eight." });
  await use(dir, "run_a", { store: "fact", localId: first.id }, 9);
  await use(dir, "run_a", { store: "wiki", localId: "hours", version: 1 }, 3);
  await buildShard({ harnessDir: dir, hrn: HRN, now, hangarRoot: home });
  expect(await idsOf("older", { hangarRoot: home })).toEqual([]);

  // Edited since: the index still counts no use at an earlier version.
  const edited = { slug: "hours", title: "Hours", body: "Open at nine.", expectedVersion: 1 };
  await wikiOn(dir, 1).write(edited);
  const later = await factsOn(dir, 70).remember("The office is in Leeds");
  await use(dir, "run_b", { store: "fact", localId: later.id }, 1);
  await use(dir, "run_c", { store: "fact", localId: later.id }, 1);
  const read = await list("most", { hangarRoot: home });
  expect(read.freshness.from).toBe("direct-fold");
  expect(read.items.map((item) => [item.id, item.usage?.runs])).toEqual([
    [id(later.id), 2],
    ["wiki~bot~-~hours", 1],
    [id(first.id), 1],
  ]);
  expect(await idsOf("older", { hangarRoot: home })).toEqual(["wiki~bot~-~hours"]);
});

test("a use since the last page is another list: a place in the first is none in it", async () => {
  dir = tempDir();
  const [a, b] = [await factsOn(dir, 90).remember("one"), await factsOn(dir, 90).remember("two")];
  await use(dir, "run_a", { store: "fact", localId: a.id }, 3);
  await use(dir, "run_a", { store: "fact", localId: b.id }, 2);
  const before = await list("most");
  await use(dir, "run_b", { store: "fact", localId: a.id }, 1);
  const after = await list("most");
  expect([before.items[0]?.id, after.items[0]?.id]).toEqual([id(b.id), id(a.id)]);
  expect(after.total).toBe(before.total);
  expect(after.epoch).not.toBe(before.epoch);
});

test("idle puts the longest unused first, whatever their ids", async () => {
  dir = tempDir();
  const wanted: string[] = [];
  for (const days of [80, 70, 60, 50, 40]) {
    const { id: fact } = await factsOn(dir, 90).remember(`Last used ${days} days ago`);
    await use(dir, "run_a", { store: "fact", localId: fact }, days);
    wanted.push(id(fact));
  }
  const unused = (await factsOn(dir, 90).remember("Never used")).id;
  expect(await idsOf("idle")).toEqual([id(unused), ...wanted]);
});

test("without a usage log nothing is listed, and the read says why", async () => {
  dir = tempDir();
  await factsOn(dir, 90).remember("Refunds take five days");
  for (const used of ["most", "idle", "older"] as const) {
    const read = await list(used);
    expect([used, read.usageRecorded, read.items, read.total]).toEqual([used, false, [], 0]);
  }
});

test("an ordinary list says nothing of earlier versions, and asking writes nothing", async () => {
  dir = tempDir();
  await wikiOn(dir, 80).write({ slug: "hours", title: "Hours", body: "Open at eight." });
  const edited = { slug: "hours", title: "Hours", body: "Open at nine.", expectedVersion: 1 };
  await wikiOn(dir, 60).write(edited);
  await use(dir, "run_a", { store: "wiki", localId: "hours", version: 1 }, 3);
  const before = snapshot(dir);
  const plain = await readItems({ harnessDir: dir, hrn: HRN, now, canReadContent: true });
  expect(plain.items[0]?.usage).toEqual({ runs: 1, lastUsedAt: at(3), recorded: true });
  await list("older");
  expect(snapshot(dir)).toEqual(before);
});
