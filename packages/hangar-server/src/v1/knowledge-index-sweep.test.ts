/**
 * Home's passes over the search index: an index is built when there is none and when its
 * stores moved, holds no words of something marked personal after the next pass, is renewed
 * for new runs at most once a minute, and writes nothing when nothing moved.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  conflictSnapshotRecord,
  conflictSnapshotRel,
  readConflictSnapshot,
} from "@crewhaus/attention";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { append, runsLedger, writeIndexRecord, writeNudgeMarker } from "@crewhaus/control-records";
import {
  HarnessRead,
  INDEX_PENDING,
  KNOWLEDGE_INDEX_REL,
  KNOWLEDGE_PROJECTION,
  Shard,
  _resetSearchProvidersForTest,
  _setShardTapForTest,
  buildShard,
} from "@crewhaus/knowledge-index";
import { createMemoryStore } from "@crewhaus/memory-store";
import { knownHarnesses } from "../sweeps";
import {
  KNOWLEDGE_INDEX_SWEEP,
  type KnowledgePassOptions,
  PASS_BUILDS,
  PROVIDERS_EVERY_MS,
  THREDZ_NAMES_SWEEP,
  _resetKnowledgePassesForTest,
  indexedNow,
  knowledgePass,
  nudgeKnowledge,
} from "./knowledge-index-sweep";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACT_WORDS = ["PLANTED", "sweepfact", "5512"].join("");
const hrnOf = (n: number): string => `hrn_00000000000000${n.toString(16).padStart(2, "0")}`;

let root: string;
let hangarRoot: string;
let warned: string[];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "knowledge-sweep-")));
  hangarRoot = join(root, "home");
  mkdirSync(hangarRoot, { mode: 0o700 });
  warned = [];
  _resetKnowledgePassesForTest();
});
afterEach(() => {
  _setShardTapForTest(undefined);
  _resetSearchProvidersForTest();
  rmSync(root, { recursive: true, force: true });
});

function harness(n: number): { id: string; dir: string } {
  const dir = join(root, `h${n}`);
  mkdirSync(join(dir, ".crewhaus"), { recursive: true });
  writeFileSync(join(dir, "crewhaus.yaml"), "name: bot\ntarget: cli\n");
  return { id: hrnOf(n), dir };
}

const facts = (dir: string) =>
  createMemoryStore({
    specName: "bot",
    rootDir: join(dir, ".crewhaus", "memories"),
    now: () => new Date(NOW),
  });

const pass = (
  harnesses: KnowledgePassOptions["harnesses"],
  over: Partial<KnowledgePassOptions> = {},
) =>
  knowledgePass({
    hangarRoot,
    harnesses,
    registered: harnesses.map((h) => h.id),
    now: NOW,
    warn: (message) => warned.push(message),
    ...over,
  });

const shardDir = (id: string): string => join(hangarRoot, KNOWLEDGE_INDEX_REL, id);

/** Every file of a harness's index, by name, with its text and its last change. */
function shardFiles(id: string): Record<string, { text: string; at: number }> {
  if (!existsSync(shardDir(id))) return {};
  return Object.fromEntries(
    readdirSync(shardDir(id)).map((name) => {
      const path = join(shardDir(id), name);
      return [name, { text: readFileSync(path, "utf8"), at: statSync(path).mtimeMs }];
    }),
  );
}

const textOf = (id: string): string =>
  Object.values(shardFiles(id))
    .map((file) => file.text)
    .join("\n")
    .toLowerCase();

describe("a retired harness has no index", () => {
  test("its folder is still there, and no pass builds one or leaves one", async () => {
    const [kept, retired] = [harness(1), harness(2)];
    await facts(retired.dir).remember("The office opens at nine", []);
    expect((await pass([kept, retired])).built).toEqual([kept.id, retired.id]);
    const registered = [kept.id];
    expect(await pass([kept, retired], { registered })).toMatchObject({
      built: [],
      dropped: [retired.id],
    });
    for (let n = 0; n < 2; n += 1) {
      expect(await pass([kept, retired], { registered })).toMatchObject({ built: [], dropped: [] });
      expect(existsSync(shardDir(retired.id))).toBe(false);
    }
    expect(existsSync(shardDir(kept.id))).toBe(true);
  });

  test("a write to it builds none, removes one that is there, and its receipt says why", async () => {
    const h = harness(1);
    await pass([h]);
    expect(existsSync(shardDir(h.id))).toBe(true);
    const of = (retired: boolean) =>
      indexedNow({
        hangarRoot,
        harness: h,
        retired,
        now: NOW,
        warn: (message) => warned.push(message),
      });
    expect(await of(true)).toEqual({
      kind: "index",
      status: "skipped",
      note: "A retired harness is not in Home's search.",
    });
    expect(existsSync(shardDir(h.id))).toBe(false);
    expect(await of(false)).toMatchObject({ kind: "index", status: "done" });
  });

  test("the sweeps that read beside the index visit only the harnesses that keep one", () => {
    const [kept, retired] = [harness(1), harness(2)];
    const liveHarnesses = () => [kept, retired];
    expect(knownHarnesses({ liveHarnesses, registeredHarnesses: () => [kept.id] })).toEqual([kept]);
    expect(knownHarnesses({ liveHarnesses })).toEqual([kept, retired]);
    const asked: unknown[] = [];
    const home = {
      hangarRoot,
      liveHarnesses,
      registeredHarnesses: () => [kept.id],
      refreshThredzNames: async (live: unknown) => void asked.push(live),
    };
    THREDZ_NAMES_SWEEP.run({ home, now: NOW } as never);
    expect(asked).toEqual([[kept]]);
  });
});

describe("an index holds nothing of what is personal now", () => {
  test("a fact marked personal leaves no words in any index file after the next pass", async () => {
    const h = harness(1);
    const store = facts(h.dir);
    const text = `Prefers ${FACT_WORDS} appointments on quietmornings`;
    const { id } = await store.remember(text, ["scheduling"]);
    await store.remember("The office opens at nine", []);
    expect((await pass([h])).built).toEqual([h.id]);
    const before = shardFiles(h.id);
    expect(before["items.jsonl"]?.text).toContain(FACT_WORDS);
    expect(before["postings.json"]?.text.toLowerCase()).toContain(FACT_WORDS.toLowerCase());

    await store.annotate(id, { category: "person" });
    const second = await pass([h]);
    expect(second.built).toEqual([h.id]);
    const after = textOf(h.id);
    expect(after).not.toBe("");
    for (const word of ["prefers", FACT_WORDS, "appointments", "quietmornings", "scheduling", id]) {
      expect(`${word}: ${after.includes(word.toLowerCase())}`).toBe(`${word}: false`);
    }
    // What was never personal is still found.
    expect(after).toContain("office");
  });

  test("a pass that can't build it again removes it, and the next one builds it", async () => {
    const h = harness(1);
    const store = facts(h.dir);
    const { id } = await store.remember(`Likes ${FACT_WORDS}`, []);
    await pass([h]);
    await store.annotate(id, { category: "person" });
    const failing = await pass([h], {
      build: async () => ({ ok: false, code: "unreadable", reason: `${h.dir} is gone` }) as never,
    });
    expect(failing).toEqual({ built: [], dropped: [h.id], failed: [h.id] });
    expect(existsSync(shardDir(h.id))).toBe(false);
    // The warning names the harness by its id, and no folder.
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(h.id);
    expect(warned[0]).not.toContain(h.dir);
    expect((await pass([h])).built).toEqual([h.id]);
  });

  test("with no builds left in a pass, the index goes, and that harness is first next time", async () => {
    const all = [1, 2, 3].map(harness);
    const last = all[2] as { id: string; dir: string };
    await facts(last.dir).remember(`Likes ${FACT_WORDS}`, []);
    await pass(all);
    const { id } = (await facts(last.dir).list())[0]?.entry as { id: string };
    await facts(last.dir).annotate(id, { category: "person" });
    expect((await pass(all, { budget: 0 })).dropped).toEqual([last.id]);
    expect(existsSync(shardDir(last.id))).toBe(false);
    // Everyone is owed a look; the one without an index comes first.
    for (const h of all.slice(0, 2)) await facts(h.dir).remember("New here", []);
    expect((await pass(all, { budget: 1 })).built).toEqual([last.id]);
  });

  test("a document that changed keeps its index until a later pass builds it", async () => {
    const h = harness(1);
    const corpus = join(h.dir, ".crewhaus", "datasets", "orders");
    mkdirSync(corpus, { recursive: true });
    writeFileSync(join(corpus, "v1.jsonl"), '{"id":"a"}\n');
    await pass([h]);
    mkdirSync(join(h.dir, ".crewhaus", "datasets", "refunds"), { recursive: true });
    writeFileSync(join(h.dir, ".crewhaus", "datasets", "refunds", "v1.jsonl"), '{"id":"b"}\n');
    const shard = Shard.open(hangarRoot, h.id, h.dir) as Shard;
    const changed = shard.changed(new HarnessRead({ harnessDir: h.dir, hrn: h.id }));
    expect([...changed]).toEqual(["datasets"]);
    expect(await pass([h], { budget: 0 })).toEqual({ built: [], dropped: [], failed: [] });
    expect(existsSync(shardDir(h.id))).toBe(true);
    expect((await pass([h])).built).toEqual([h.id]);
  });
});

describe("a pass does only what is needed", () => {
  test("builds what has none, then writes nothing while nothing moves", async () => {
    const [a, b] = [harness(1), harness(2)];
    await facts(a.dir).remember("The office opens at nine", []);
    expect((await pass([a, b])).built.slice().sort()).toEqual([a.id, b.id]);
    const before = [shardFiles(a.id), shardFiles(b.id)];
    expect(await pass([a, b])).toEqual({ built: [], dropped: [], failed: [] });
    expect([shardFiles(a.id), shardFiles(b.id)]).toEqual(before);

    // One harness moved: only its index is read past its own record, and built.
    await facts(b.dir).remember("The shop opens at ten", []);
    const opened: string[] = [];
    _setShardTapForTest({ open: (file) => opened.push(file) });
    const built: string[] = [];
    await pass([a, b], {
      build: async (opts) => {
        built.push(opts.hrn);
        return buildShard(opts);
      },
    });
    expect(built).toEqual([b.id]);
    expect(
      opened.filter((file) => file.startsWith(a.id)).map((f) => f.split("/")[1]),
    ).not.toContain("items.jsonl");
    expect(shardFiles(a.id)).toEqual(before[0] as never);
  });

  test("new runs renew an index at most once a minute, and leave its stores unchanged", async () => {
    const h = harness(1);
    await facts(h.dir).remember("The office opens at nine", []);
    await pass([h]);
    const runHere = (): void => {
      const at = new Date(NOW).toISOString();
      const row = { id: mintRunId(), state: "succeeded", at, trigger: { kind: "api" } };
      expect(append(runsLedger(h.dir), row).ok).toBe(true);
    };
    runHere();
    const shard = Shard.open(hangarRoot, h.id, h.dir) as Shard;
    const read = new HarnessRead({ harnessDir: h.dir, hrn: h.id, hangarRoot });
    expect(shard.changed(read).size).toBe(0);
    expect(shard.changedProviders(read).has("run")).toBe(true);
    expect((await pass([h], { now: NOW + PROVIDERS_EVERY_MS - 1 })).built).toEqual([]);
    expect((await pass([h], { now: NOW + PROVIDERS_EVERY_MS })).built).toEqual([h.id]);
    runHere();
    expect((await pass([h], { now: NOW + PROVIDERS_EVERY_MS + 1 })).built).toEqual([]);
  });

  test("an index built without Home's kinds is built again with them", async () => {
    const h = harness(1);
    const { ok } = await buildShard({
      hangarRoot,
      hrn: h.id,
      harnessDir: h.dir,
      now: () => new Date(NOW - PROVIDERS_EVERY_MS),
    });
    expect(ok).toBe(true);
    expect((await pass([h])).built).toEqual([h.id]);
    const { kinds } = (Shard.open(hangarRoot, h.id, h.dir) as Shard).meta;
    expect(kinds).toEqual(expect.arrayContaining(["run", "decision", "session"]));
  });

  test(`builds at most ${PASS_BUILDS} indexes, and reaches everyone in turn`, async () => {
    const all = [1, 2, 3, 4, 5, 6].map(harness);
    const first = (await pass(all)).built;
    expect(first).toHaveLength(PASS_BUILDS);
    const second = (await pass(all)).built;
    expect([...first, ...second].sort()).toEqual(all.map((h) => h.id).sort());
  });

  test("a nudge, here or left by another process, puts a harness first", async () => {
    const all = [1, 2, 3].map(harness);
    nudgeKnowledge(hrnOf(3));
    expect((await pass(all, { budget: 1 })).built).toEqual([hrnOf(3)]);
    expect(writeNudgeMarker(hangarRoot, KNOWLEDGE_PROJECTION, hrnOf(2))).toBeDefined();
    expect((await pass(all, { budget: 1 })).built).toEqual([hrnOf(2)]);
  });

  test("one harness that fails stops no other", async () => {
    const [a, b] = [harness(1), harness(2)];
    const answer = await pass([a, b], {
      build: async (opts) => {
        if (opts.hrn === a.id) throw new Error(`cannot read ${a.dir}`);
        return buildShard(opts);
      },
    });
    expect(answer.built).toEqual([b.id]);
    expect(answer.failed).toEqual([a.id]);
    expect(warned.join("\n")).not.toContain(a.dir);
  });
});

describe("indexes that can't be built", () => {
  test("wait their turn like the rest: however many there are, the others are built", async () => {
    const bad = [1, 2, 3, 4, 5].map(harness);
    const good = [6, 7].map(harness);
    const cannot = new Set(bad.map(({ id }) => id));
    const tried: string[] = [];
    const build: KnowledgePassOptions["build"] = async (opts) => {
      tried.push(opts.hrn);
      if (cannot.has(opts.hrn)) throw new Error("no");
      return buildShard(opts);
    };
    const built: string[] = [];
    for (let n = 0; n < 4; n += 1) {
      built.push(...(await pass([...bad, ...good], { budget: 2, build })).built);
    }
    expect(built.sort()).toEqual(good.map(({ id }) => id));
    // Those that failed are tried again in turn, and nudged or not, never before the others.
    for (const { id } of bad) nudgeKnowledge(id);
    for (const h of good) await facts(h.dir).remember("New here", []);
    tried.length = 0;
    for (let n = 0; n < 4; n += 1) {
      for (const { id } of bad) nudgeKnowledge(id);
      await pass([...bad, ...good], { budget: 2, build });
    }
    expect(tried).toEqual(expect.arrayContaining([...bad, ...good].map(({ id }) => id)));
    // One that can be built again is, and is first again when it is nudged.
    cannot.clear();
    for (let n = 0; n < 4; n += 1) await pass([...bad, ...good], { budget: 2, build });
    expect(bad.every(({ id }) => existsSync(shardDir(id)))).toBe(true);
  });
});

describe("the kept list of what disagrees", () => {
  const HOUR = new Date(NOW - 3_600_000).toISOString();
  const kept = (id: string): string => JSON.stringify(readConflictSnapshot(hangarRoot, id) ?? {});

  test("names no fact by its own id once it is marked personal outside Home, whether or not the index is built", async () => {
    const h = harness(1);
    const store = facts(h.dir);
    const made = [];
    for (const text of ["Opens at eight", "Opens at nine", "Closes at five", "Closes at six"]) {
      made.push((await store.remember(text, [])).id);
    }
    const refs = made.map((id) => `${h.id}/knowledge/facts~bot~-~${id}`);
    const conflict = (a: number, b: number) => ({
      kind: "fact" as const,
      a: { ref: refs[a] as string, at: HOUR },
      b: { ref: refs[b] as string, at: HOUR },
      others: 0,
      rev: String(a).repeat(16),
    });
    const keep = (...conflicts: ReturnType<typeof conflict>[]) =>
      expect(
        writeIndexRecord(
          hangarRoot,
          conflictSnapshotRel(h.id),
          conflictSnapshotRecord(HOUR, { conflicts, truncated: false }),
        ).ok,
      ).toBe(true);
    keep(conflict(0, 1), conflict(2, 3));
    await pass([h]);
    expect(readConflictSnapshot(hangarRoot, h.id)?.conflicts).toHaveLength(2);
    // As the command line marks it: Home is told nothing.
    await store.annotate(made[1] as string, { category: "person" });
    await pass([h]);
    expect(kept(h.id)).not.toContain(made[1] as string);
    expect(readConflictSnapshot(hangarRoot, h.id)?.conflicts).toHaveLength(1);
    // With no build left in the pass, and with one that fails.
    await store.annotate(made[3] as string, { category: "person" });
    expect(kept(h.id)).toContain(made[3] as string);
    await pass([h], { budget: 0 });
    expect(kept(h.id)).not.toContain(made[3] as string);
    keep(conflict(0, 2));
    await store.annotate(made[2] as string, { category: "person" });
    const failed = await pass([h], {
      build: async () => {
        throw new Error("no");
      },
    });
    expect(failed.failed).toEqual([h.id]);
    expect(kept(h.id)).not.toContain(made[2] as string);
  });

  test("keeps what is between two project sources, whatever leaves it beside them", async () => {
    const h = harness(1);
    const store = facts(h.dir);
    const side = (ref: string) => ({ ref: `${h.id}/${ref}`, at: HOUR });
    const sources = {
      kind: "source" as const,
      a: { ...side(`source/${mintId("src")}`), line: 1 },
      b: { ...side(`source/${mintId("src")}`), line: 1 },
      others: 0,
      rev: "a".repeat(16),
    };
    const fact = async (text: string) => (await store.remember(text, [])).id;
    const build = async () => {
      throw new Error("no");
    };
    for (const [n, over] of [{}, { budget: 0 }, { build }].entries()) {
      const [one, two] = [await fact(`Opens at ${n}`), await fact(`Closes at ${n}`)];
      const between = {
        kind: "fact" as const,
        a: side(`knowledge/facts~bot~-~${one}`),
        b: side(`knowledge/facts~bot~-~${two}`),
        others: 0,
        rev: "b".repeat(16),
      };
      for (const conflicts of [[sources], [between, sources]]) {
        const record = conflictSnapshotRecord(HOUR, { conflicts, truncated: false });
        expect(writeIndexRecord(hangarRoot, conflictSnapshotRel(h.id), record).ok).toBe(true);
        await store.annotate(two, { category: "person" });
        await pass([h], over);
        expect(readConflictSnapshot(hangarRoot, h.id)?.conflicts).toEqual([sources]);
      }
    }
  });
});

describe("which harnesses have an index", () => {
  test("one that is retired or gone from Home has none; one whose folder is missing keeps it", async () => {
    const [a, b, c] = [harness(1), harness(2), harness(3)];
    await pass([a, b, c]);
    // `b`'s folder is not there now, and `c` is retired: it is listed nowhere.
    const answer = await pass([a], { registered: [a.id, b.id] });
    expect(answer.dropped).toEqual([c.id]);
    expect([a, b, c].map((h) => existsSync(shardDir(h.id)))).toEqual([true, true, false]);
  });
});

describe("a write says whether search shows it", () => {
  const now = (h: { id: string; dir: string }, over: object = {}) =>
    indexedNow({
      hangarRoot,
      harness: h,
      retired: false,
      now: NOW,
      warn: (m) => warned.push(m),
      ...over,
    });

  test("done once the index holds the stores as they are", async () => {
    const h = harness(1);
    await facts(h.dir).remember("The office opens at nine", []);
    expect(await now(h)).toMatchObject({ kind: "index", status: "done" });
  });

  test("unknown, with the reason, when the pass takes longer, and the pass carries on", async () => {
    const h = harness(1);
    await facts(h.dir).remember("The office opens at nine", []);
    let finish: () => void = () => {};
    const held = new Promise<void>((done) => {
      finish = done;
    });
    let running: Promise<unknown> | undefined;
    const effect = await now(h, {
      timeUp: async () => {},
      build: (opts: Parameters<typeof buildShard>[0]) => {
        const build = held.then(() => buildShard(opts));
        running = build;
        return build;
      },
    });
    expect(effect).toEqual({ kind: "index", status: "unknown", note: INDEX_PENDING });
    finish();
    await running;
    expect(await now(h)).toMatchObject({ kind: "index", status: "done" });
  });

  test("a build that fails leaves the write as it is", async () => {
    const h = harness(1);
    const effect = await now(h, {
      build: async () => {
        throw new Error("no room");
      },
    });
    expect(effect).toEqual({ kind: "index", status: "unknown", note: INDEX_PENDING });
  });
});

test("Home's sweep passes over the harnesses it has", async () => {
  const h = harness(1);
  await KNOWLEDGE_INDEX_SWEEP.run({
    home: {
      hangarRoot,
      liveHarnesses: () => [h],
      registeredHarnesses: () => [h.id],
    } as never,
    now: NOW,
    warn: (message) => warned.push(message),
  } as never);
  expect(existsSync(shardDir(h.id))).toBe(true);
  expect(dirname(shardDir(h.id)).startsWith(join(hangarRoot, "cache"))).toBe(true);
});
