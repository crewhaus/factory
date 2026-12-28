/**
 * When two things a harness knows disagree: what is compared with what, and what is never
 * compared. Every case that is no conflict differs from one that is in a single way.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { isRef } from "@crewhaus/control-contract";
import { ensureDigestKey, rotateDigestKey } from "@crewhaus/control-records";
import { createMemoryStore } from "@crewhaus/memory-store";
import { createWikiStore } from "@crewhaus/wiki-store";
import { IN_PROPORTION, growth } from "../../control-records/src/__test__/work";
import {
  GONE_SESS,
  HRN,
  OTHER_SESS,
  SESS,
  marker,
  memories,
  now,
  removeTempDirs,
  snapshot,
  state,
  tempDir,
  touchedSession,
  wiki,
  writeJson,
} from "./__test__/fixtures";
import {
  CONFLICTS_MAX,
  type ConflictSource,
  conflictKeyOf,
  conflictMarks,
  conflictText,
  findConflicts,
  readConflicts,
  sourceStatements,
} from "./conflicts";
import { HarnessRead } from "./context";
import { buildShard } from "./shard";

afterEach(removeTempDirs);

const KEY = "key:office-hours";
const readOf = (dir: string, at = now) => new HarnessRead({ harnessDir: dir, hrn: HRN, now: at });
const find = async (dir: string, sources: readonly ConflictSource[] = [], localWiki = true) =>
  (await findConflicts(readOf(dir), { localWiki, sources: () => sources })).conflicts;

/** A fact store whose clock is `minute` past the hour, so facts have an order. */
const factsAt = (dir: string, minute: number, base = ".crewhaus", spec = "bot") =>
  createMemoryStore({
    specName: spec,
    rootDir: join(dir, base, "memories"),
    now: () => new Date(Date.UTC(2026, 9, 1, 0, minute)),
  });
const wikiAt = (dir: string, minute: number) =>
  createWikiStore({
    specName: "bot",
    rootDir: join(dir, ".crewhaus", "wiki"),
    now: () => new Date(Date.UTC(2026, 9, 1, 0, minute)),
  });

const SRC = (n: number): string => `src_01kab0c9qzv8m4r7t2w5x6y${String(n).padStart(3, "0")}`;
const source = (
  n: number,
  text: string,
  happenedAt = `2026-10-0${n}T00:00:00.000Z`,
  verdict = "clean",
): ConflictSource => ({ id: SRC(n), happenedAt, chunks: [{ text, verdict }] });

describe("two facts under one key", () => {
  const early = { provenance: { sessionId: SESS } };
  const late = { provenance: { sessionId: OTHER_SESS } };

  test("that say different things from different places are one conflict, the older first", async () => {
    const dir = tempDir();
    const old = await factsAt(dir, 1).remember("The office opens at eight", [KEY, "hours"], early);
    const next = await factsAt(dir, 2).remember("The office opens at nine", [KEY], late);
    const [conflict, ...rest] = await find(dir);
    expect(rest).toEqual([]);
    expect(conflict).toEqual({
      kind: "fact",
      a: { ref: `${HRN}/knowledge/facts~bot~-~${old.id}`, at: "2026-10-01T00:01:00.000Z" },
      b: { ref: `${HRN}/knowledge/facts~bot~-~${next.id}`, at: "2026-10-01T00:02:00.000Z" },
      others: 0,
      rev: expect.stringMatching(/^[0-9a-f]{16}$/) as unknown as string,
    });
    for (const side of [conflict?.a, conflict?.b]) expect(isRef(side?.ref)).toBe(true);
  });

  type Case = {
    readonly name: string;
    readonly second: (dir: string) => Promise<unknown>;
    readonly after?: (dir: string) => Promise<unknown>;
    readonly at?: () => Date;
  };
  const nine = "The office opens at nine";
  const cases: readonly Case[] = [
    { name: "no tag", second: (d) => factsAt(d, 2).remember(nine, ["office-hours"], late) },
    { name: "another key", second: (d) => factsAt(d, 2).remember(nine, ["key:lunch"], late) },
    {
      name: "a tag that is not a key",
      second: (d) => factsAt(d, 2).remember(nine, ["key: office-hours", "key:", "keys:x"], late),
    },
    {
      name: "the same words but for case, spacing and punctuation",
      second: (d) => factsAt(d, 2).remember("the OFFICE opens, at eight!", [KEY], late),
    },
    {
      name: "the same conversation",
      second: (d) => factsAt(d, 2).remember(nine, [KEY], early),
    },
    {
      name: "a fact that was corrected",
      second: async (d) => {
        const fact = await factsAt(d, 2).remember(nine, [KEY], late);
        await factsAt(d, 3).forget(fact.id, { reason: "wrong" });
      },
    },
    {
      name: "a fact that expired by its own time",
      second: (d) => factsAt(d, 2).remember(nine, [KEY], { ...late, ttlMs: 1000 }),
    },
    {
      name: "personal data",
      second: async (d) => {
        const fact = await factsAt(d, 2).remember(nine, [KEY], late);
        await factsAt(d, 3).annotate(fact.id, { category: "person" });
      },
    },
    {
      name: "a conversation that used a person's profile",
      second: async (d) => {
        await factsAt(d, 2).remember(nine, [KEY], late);
        await touchedSession(d, OTHER_SESS);
      },
    },
    {
      name: "a customer's memory",
      second: (d) => factsAt(d, 2, ".crewhaus/tenants/acme").remember(nine, [KEY], late),
    },
    {
      name: "another spec's memory",
      second: (d) => factsAt(d, 2, ".crewhaus", "other").remember(nine, [KEY], late),
    },
    {
      name: "what looks like a credential",
      second: (d) =>
        factsAt(d, 2).remember(`${nine} ${["sk", "ant", "x".repeat(40)].join("-")}`, [KEY], late),
    },
    {
      name: "a fact against an article",
      second: (d) => wikiAt(d, 2).write({ slug: "hours", title: "Hours", body: nine, tags: [KEY] }),
    },
    {
      name: "a fact against working memory",
      second: (d) => state(d).writeFocus(`${KEY} ${nine}`),
    },
    {
      name: "a fact against a source",
      second: async () => undefined,
    },
  ];
  test.each(cases.map((each) => [each.name, each] as const))("no conflict: %s", async (_, at) => {
    const dir = tempDir();
    await factsAt(dir, 1).remember("The office opens at eight", [KEY], early);
    await at.second(dir);
    const sources = at.name === "a fact against a source" ? [source(2, `${KEY} ${nine}`)] : [];
    expect(await find(dir, sources)).toEqual([]);
  });

  test("a synced fact comes from the harness it was pulled from, whoever says it again", async () => {
    const dir = tempDir();
    const origin = (harness: string, fact: string) => ({
      kind: "sync" as const,
      harness,
      fact,
      contentHash: "c".repeat(64),
    });
    const path = join(dir, ".crewhaus", "memories", "bot.jsonl");
    await factsAt(dir, 1).remember("The office opens at eight", []);
    const pulled = (id: string, text: string, from: string, fact: string) =>
      appendFileSync(
        path,
        `${JSON.stringify({
          id,
          text,
          tags: [KEY],
          createdAt: "2026-10-01T00:05:00.000Z",
          schemaVersion: 2,
          provenance: { origin: origin(from, fact) },
        })}\n`,
      );
    pulled("mem_00000000000000a1", "Opens at eight", "hrn_00000000000000b1", "mem_1");
    pulled("mem_00000000000000a2", "Opens at nine", "hrn_00000000000000b1", "mem_1");
    expect(await find(dir)).toEqual([]);
    pulled("mem_00000000000000a3", "Opens at ten", "hrn_00000000000000b2", "mem_1");
    expect(await find(dir)).toHaveLength(1);
  });

  test("the oldest that is contradicted, the newest that does, and how many more there are", async () => {
    const dir = tempDir();
    const say = (minute: number, text: string, sessionId: string) =>
      factsAt(dir, minute).remember(text, [KEY], { provenance: { sessionId } });
    // Same words as the last, so the first has nothing against it but what is between them.
    const first = await say(1, "Opens at nine", SESS);
    await say(2, "Opens at eight", SESS);
    const eight = await say(3, "Opens at eight", OTHER_SESS);
    await say(4, "Opens at nine", GONE_SESS);
    const [conflict] = await find(dir);
    expect(conflict?.a.ref).toEndWith(first.id);
    expect(conflict?.b.ref).toEndWith(eight.id);
    expect(conflict?.others).toBe(2);
  });

  test("two keys over the same facts are one conflict, under both names", async () => {
    const dir = tempDir();
    await factsAt(dir, 1).remember("Opens at eight", [KEY, "KEY:Opening"], early);
    await factsAt(dir, 2).remember("Opens at nine", ["key:opening", KEY], late);
    const { conflicts } = await readConflicts(readOf(dir), { localWiki: true });
    expect(conflicts.map((each) => each.about)).toEqual([["office-hours", "opening"]]);
  });
});

describe("the revision", () => {
  async function two(dir: string) {
    const a = await factsAt(dir, 1).remember("Opens at eight", [KEY]);
    const b = await factsAt(dir, 2).remember("Opens at nine", [KEY]);
    return { a, b };
  }
  const revOf = async (dir: string) => (await find(dir))[0]?.rev;

  test("stays through a new digest key, a compaction, a new index and a check of nothing new", async () => {
    const dir = tempDir();
    await two(dir);
    const before = await revOf(dir);
    expect(before).toBeDefined();
    await ensureDigestKey(dir);
    expect(await rotateDigestKey(dir)).toEqual({ rotated: true });
    const dead = await factsAt(dir, 3).remember("Unrelated", []);
    await factsAt(dir, 3).forget(dead.id, { reason: "x" });
    await factsAt(dir, 4).compact();
    await buildShard({ harnessDir: dir, hrn: HRN, now, hangarRoot: tempDir() });
    expect(await revOf(dir)).toBe(before as string);
  });

  test("moves with another statement under the key, and back when that one goes", async () => {
    const dir = tempDir();
    await two(dir);
    const before = await revOf(dir);
    const third = await factsAt(dir, 3).remember("Opens at ten", [KEY]);
    expect(await revOf(dir)).not.toBe(before as string);
    await factsAt(dir, 4).forget(third.id, { reason: "wrong" });
    expect(await revOf(dir)).toBe(before as string);
  });

  test("of two articles moves with a version and not with a check, nor do the sides trade places", async () => {
    const dir = tempDir();
    const write = (minute: number, slug: string, body: string) =>
      wikiAt(dir, minute).write({ slug, title: slug, body, tags: [KEY] });
    await write(1, "hours", "Opens at eight");
    await write(2, "visiting", "Opens at nine");
    const [before] = await find(dir);
    expect(before?.kind).toBe("wiki");
    expect([before?.a.version, before?.b.version]).toEqual([1, 1]);
    await wikiAt(dir, 9).setSignals("hours", { verified: true });
    expect(await find(dir)).toEqual([before as never]);
    await wikiAt(dir, 10).write({
      slug: "hours",
      title: "hours",
      body: "Opens at ten",
      expectedVersion: 1,
    });
    const [after] = await find(dir);
    expect(after?.a.version).toBe(2);
    expect(after?.rev).not.toBe(before?.rev as string);
  });
});

describe("two articles under one key", () => {
  const write = (dir: string, minute: number, slug: string, body: string, more = {}) =>
    wikiAt(dir, minute).write({ slug, title: slug, body, tags: [KEY], ...more });

  test.each([
    ["archived", (d: string) => wikiAt(d, 3).setStatus("visiting", "archived")],
    ["a draft", (d: string) => wikiAt(d, 3).setStatus("visiting", "draft")],
    ["in review", (d: string) => wikiAt(d, 3).setStatus("visiting", "review")],
  ] as const)("no conflict while one is %s", async (_, change) => {
    const dir = tempDir();
    await write(dir, 1, "hours", "Opens at eight");
    await write(dir, 2, "visiting", "Opens at nine");
    expect(await find(dir)).toHaveLength(1);
    await change(dir);
    expect(await find(dir)).toEqual([]);
  });

  test("no conflict when one came from a conversation that used a person's profile", async () => {
    const dir = tempDir();
    await write(dir, 1, "hours", "Opens at eight");
    await write(dir, 2, "visiting", "Opens at nine", { createdBy: { sessionId: OTHER_SESS } });
    expect(await find(dir)).toHaveLength(1);
    await touchedSession(dir, OTHER_SESS);
    expect(await find(dir)).toEqual([]);
  });

  test("no article is compared on a harness that keeps its wiki elsewhere", async () => {
    const dir = tempDir();
    await write(dir, 1, "hours", "Opens at eight");
    await write(dir, 2, "visiting", "Opens at nine");
    expect(await find(dir, [], false)).toEqual([]);
  });
});

describe("project sources", () => {
  test("two that name one key on different dates, the newer second, with the line of each", async () => {
    const dir = tempDir();
    const [conflict] = await find(dir, [
      source(2, `# Notes\n\n- ${KEY} Opens at nine\n`),
      source(1, `${KEY} Opens at eight`),
    ]);
    expect(conflict).toMatchObject({
      kind: "source",
      a: { ref: `${HRN}/source/${SRC(1)}`, at: "2026-10-01T00:00:00.000Z", line: 1 },
      b: { ref: `${HRN}/source/${SRC(2)}`, at: "2026-10-02T00:00:00.000Z", line: 3 },
    });
    expect(isRef(conflict?.a.ref)).toBe(true);
  });

  const eight = source(1, `${KEY} Opens at eight`);
  test.each([
    ["the same words", source(2, `${KEY} opens at EIGHT.`)],
    ["the same date", source(2, `${KEY} Opens at nine`, eight.happenedAt)],
    ["no date", source(2, `${KEY} Opens at nine`, "")],
    ["inside a code fence", source(2, `\`\`\`\n${KEY} Opens at nine\n\`\`\`\n`)],
    [
      "a piece that was not checked clean",
      source(2, `${KEY} Opens at nine`, undefined, "suspicious"),
    ],
    ["a key in the middle of a line", source(2, `See ${KEY} Opens at nine`)],
    ["nothing after the key", source(2, `${KEY} \n`)],
    ["a line of more than 200 characters", source(2, `${KEY} ${"nine ".repeat(41)}`)],
    ["a credential", source(2, `${KEY} ${["sk", "ant", "y".repeat(40)].join("-")}`)],
  ])("no conflict: %s", async (_, second) => {
    expect(await find(tempDir(), [eight, second])).toEqual([]);
  });

  test("one source that says two things is no conflict with itself", async () => {
    expect(await find(tempDir(), [source(1, `${KEY} Eight\n${KEY} Nine`)])).toEqual([]);
  });

  test("two that disagree on very many lines are one conflict, found at a cost that grows with them", async () => {
    const read = (count: number) => {
      const lines = (says: string) =>
        Array.from({ length: count }, (_, i) => `key:rule-${i} ${says}`).join("\n");
      const sources = [source(1, lines("on")), source(2, lines("off"))];
      return () => readConflicts(readOf(tempDir()), { localWiki: false, sources: () => sources });
    };
    const { conflicts } = await read(300)();
    expect(conflicts.map((each) => each.about.length)).toEqual([300]);
    expect(conflicts[0]?.about.slice(0, 2)).toEqual(["rule-0", "rule-1"]);
    expect(await growth(read, 300)).toBeLessThan(IN_PROPORTION);
  }, 60_000);

  test("a line is read as it was written, across the pieces it was cut into", () => {
    const pieces = (verdicts: [string, string]) => [
      { text: "key:a one\nkey:b two and", verdict: verdicts[0] },
      { text: " a half\r\nkey:c three", verdict: verdicts[1] },
    ];
    expect(sourceStatements(pieces(["clean", "clean"]))).toEqual([
      { key: "a", line: 1, text: "one" },
      { key: "b", line: 2, text: "two and a half" },
      { key: "c", line: 3, text: "three" },
    ]);
    expect(sourceStatements(pieces(["clean", "suspicious"])).map((each) => each.key)).toEqual([
      "a",
    ]);
  });

  test("a fence is closed by its own kind, at least as long, with nothing after it", () => {
    const text = (body: string) =>
      sourceStatements([{ text: body, verdict: "clean" }]).map((each) => each.key);
    expect(text("~~~\nkey:a x\n```\nkey:b x\n~~~\nkey:c x")).toEqual(["c"]);
    expect(text("````\n```\nkey:a x\n```` no\nkey:b x\n````\nkey:c x")).toEqual(["c"]);
    expect(text("```js\nkey:a x")).toEqual([]);
    expect(text("* key:a x\n2) key:b x\n  - KEY:C x")).toEqual(["a", "b", "c"]);
  });
});

describe("what is kept, and what is shown", () => {
  test("a conflict holds no text, no key and no tag", async () => {
    const dir = tempDir();
    const [words, name] = [marker("TEXT"), marker("name").toLowerCase()];
    await factsAt(dir, 1).remember(`Opens at ${words}`, [`key:${name}`, `tag-${words}`]);
    await factsAt(dir, 2).remember(`Opens at nine ${words}`, [`key:${name}`]);
    const found = await findConflicts(readOf(dir), {
      localWiki: true,
      sources: () => [source(1, `key:${name} ${words} a`), source(2, `key:${name} ${words} b`)],
    });
    expect(found.conflicts.map((each) => each.kind).sort()).toEqual(["fact", "source"]);
    const kept = JSON.stringify(found).toLowerCase();
    expect(kept).not.toContain(words.toLowerCase());
    expect(kept).not.toContain(name);
  });

  test("what it is about is read now, cut short, and gone once the conflict is", async () => {
    const dir = tempDir();
    await factsAt(dir, 1).remember(`Opens at eight ${"and more ".repeat(60)}`, [KEY]);
    const nine = await factsAt(dir, 2).remember("Opens at nine", [KEY]);
    const rev = (await find(dir))[0]?.rev as string;
    const read = readOf(dir);
    const shown = await conflictText(read, { localWiki: true }, rev);
    expect(shown?.about).toEqual(["office-hours"]);
    expect(shown?.b).toBe("Opens at nine");
    expect([...(shown?.a ?? "")].length).toBeLessThanOrEqual(280);
    expect(await conflictText(read, { localWiki: true }, "0".repeat(16))).toBeUndefined();
    await factsAt(dir, 3).forget(nine.id, { reason: "x" });
    expect(await conflictText(readOf(dir), { localWiki: true }, rev)).toBeUndefined();
  });

  test("reading writes nothing, and a store that did not move has the same marks", async () => {
    const dir = tempDir();
    await factsAt(dir, 1).remember("Opens at eight", [KEY]);
    await wiki(dir).write({ slug: "hours", title: "Hours", body: "Eight", tags: [KEY] });
    const [files, marks] = [snapshot(dir), conflictMarks(readOf(dir))];
    await find(dir);
    expect(snapshot(dir)).toEqual(files);
    expect(conflictMarks(readOf(dir))).toEqual(marks);
    await memories(dir).remember("Another", []);
    expect(conflictMarks(readOf(dir))).not.toEqual(marks);
  });

  test(`at most ${CONFLICTS_MAX}, the newest, and it says when there are more`, async () => {
    const dir = tempDir();
    const path = join(".crewhaus", "memories", "bot.jsonl");
    writeJson(dir, path, { note: "other" });
    const lines = Array.from({ length: 2 * (CONFLICTS_MAX + 5) }, (_, n) =>
      JSON.stringify({
        id: `mem_${String(n).padStart(16, "0")}`,
        text: `Value ${n}`,
        tags: [`key:k${n >> 1}`],
        createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, n)).toISOString(),
        schemaVersion: 2,
      }),
    );
    appendFileSync(join(dir, path), `${lines.join("\n")}\n`);
    const found = await findConflicts(readOf(dir), { localWiki: true });
    expect([found.conflicts.length, found.truncated]).toEqual([CONFLICTS_MAX, true]);
    expect(found.conflicts[0]?.b.ref).toEndWith(String(2 * (CONFLICTS_MAX + 5) - 1));
  });

  test("a key's name is one whatever its width or case", () => {
    expect(conflictKeyOf("ＫＥＹ：Office-Hours")).toBe("office-hours");
    for (const tag of ["key:", "key:-x", "key:a b", `key:${"x".repeat(65)}`, "akey:x", "key:é"]) {
      expect([tag, conflictKeyOf(tag)]).toEqual([tag, undefined]);
    }
  });
});
