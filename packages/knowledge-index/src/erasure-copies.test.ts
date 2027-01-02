/**
 * What a copy of a state directory keeps of conversations that used a person's profile:
 * nothing they saved, whichever store it is in, and everything any other conversation did.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  UNNAMED_SESSION,
  WRITERS_FILE,
  createContinuityStore,
  moveToTrash,
  restoreFromTrash,
  writingAs,
} from "@crewhaus/continuity-store";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { openWorkStore } from "@crewhaus/tool-work/work-items";
import {
  GONE_SESS,
  OTHER_SESS,
  SESS,
  holding,
  marker,
  memories,
  now,
  removeTempDirs,
  seedHarness,
  snapshot,
  state,
  tempDir,
  wiki,
  write,
  writeJson,
} from "./__test__/fixtures";
import { type TouchedAnswer, leaveOutConversations, unreadForConversations } from "./erasure";

afterAll(removeTempDirs);

const USED = marker("used");
const PLAIN = marker("plain");
const COPY = "copied-state";

const usedBy = (...sessions: string[]): TouchedAnswer => ({
  sessions: new Set(sessions),
  undetermined: false,
});
const UNTOLD: TouchedAnswer = { sessions: new Set(), undetermined: true };
const NOTHING = {
  facts: 0,
  forgetReasons: 0,
  wikiVersions: 0,
  workingMemory: 0,
  trash: 0,
  evidenceQuotes: 0,
  workItems: [],
  unread: 0,
  unreadPlaces: [],
};

/** What one conversation saves, each with `word` in it, in the stores at `base`. */
async function saves(dir: string, base: string, session: string, word: string): Promise<void> {
  const facts = memories(dir, "bot", base);
  const first = await facts.remember(`${word} pays on Mondays`, [], {
    provenance: { sessionId: session },
  });
  const { successor: second } = await facts.supersede(first.id, `${word} pays on Tuesdays`, {
    reason: "asked again",
    author: { kind: "operator", via: "cli" },
  });
  await facts.compact();
  await facts.supersede(second.id, `${word} pays on Wednesdays`, {
    reason: "asked once more",
    author: { kind: "operator", via: "cli" },
  });
  const articles = wiki(dir, "bot", base);
  const slug = `terms-${word.toLowerCase()}`;
  await articles.write({
    slug,
    title: "Terms",
    body: "Ten days.",
    createdBy: { sessionId: GONE_SESS },
  });
  await articles.write({
    slug,
    title: `Terms of ${word}`,
    body: `${word} pays late.`,
    expectedVersion: 1,
    createdBy: { sessionId: session },
  });
  const spec = state(dir, { base });
  await spec.writeFocus("ship the quarterly report");
  await spec.appendRequirement({
    text: `write to ${word}`,
    source: { sessionId: session, turn: 1 },
  });
  await state(dir, { base, session }).writeFocus(`answer ${word}`);
  const cleared = join(dir, base, "state", "bot", "sessions", session, "old.md");
  writeFileSync(cleared, `about ${word}\n`);
  await moveToTrash([cleared], join(dir, base), { now });
}

const evidence = (session: string, word: string) => ({
  label: "observed",
  kind: "user-message",
  ref: `session:${session}#4`,
  quote: `${word} said it is broken`,
  note: "a person said so",
});

/** A copy with what two conversations saved, in the harness's own stores and a customer's. */
async function copied(): Promise<{ readonly dir: string; readonly copy: string }> {
  const dir = tempDir();
  const copy = join(dir, COPY);
  for (const base of [COPY, join(COPY, "tenants", "acme")]) {
    await saves(dir, base, SESS, USED);
    await saves(dir, base, OTHER_SESS, PLAIN);
  }
  writeJson(copy, "run/control/work/items/wi_1/1.json", {
    v: 1,
    title: "Fix the import",
    assessment: {
      problem: "dates do not parse",
      evidence: [evidence(SESS, USED), evidence(OTHER_SESS, PLAIN)],
      counterEvidence: [evidence(SESS, USED)],
    },
  });
  return { dir, copy };
}

const locks = (copy: string): string[] => [...snapshot(copy).keys()].filter((p) => /lock$/.test(p));

describe("a copy of a state directory", () => {
  test("keeps none of what a conversation that used a profile saved, and all of the rest", async () => {
    const { copy } = await copied();
    expect(holding(copy, USED).length).toBeGreaterThan(10);
    const plain = holding(copy, PLAIN);
    const left = await leaveOutConversations(copy, usedBy(SESS));
    expect(holding(copy, USED)).toEqual([]);
    expect(holding(copy, SESS)).toEqual(["run/control/work/items/wi_1/1.json"]);
    expect(holding(copy, PLAIN)).toEqual(plain);
    // Both places: three facts of one chain, a version, a requirement and a state, a snapshot.
    // The other's facts were corrected twice by nobody who is named, live and archived.
    expect(left).toEqual({
      facts: 6,
      forgetReasons: 4,
      wikiVersions: 2,
      workingMemory: 4,
      trash: 2,
      evidenceQuotes: 2,
      workItems: [],
      unread: 0,
      unreadPlaces: [],
    });
    expect(locks(copy)).toEqual([]);
    // The article rolled back to the version another conversation wrote.
    expect(holding(copy, "Ten days.")).toContain(
      `wiki/bot/articles/terms-${USED.toLowerCase()}.md`,
    );
    // An entry that lost its quote keeps the rest.
    const item = JSON.parse(
      readFileSync(join(copy, "run/control/work/items/wi_1/1.json"), "utf8"),
    ) as { assessment: { evidence: unknown[]; counterEvidence: unknown[] } };
    const { quote: _, ...rest } = evidence(SESS, USED);
    expect(item.assessment.evidence).toEqual([rest, evidence(OTHER_SESS, PLAIN)]);
    expect(item.assessment.counterEvidence).toEqual([rest]);
    // Asked again, there is nothing left to take.
    const before = snapshot(copy);
    expect(await leaveOutConversations(copy, usedBy(SESS))).toEqual(NOTHING);
    expect(snapshot(copy)).toEqual(before);
  });

  test("keeps a fact forgotten, without the reason such a conversation gave, or nobody is named for", async () => {
    const dir = tempDir();
    const copy = join(dir, COPY);
    const facts = memories(dir, "bot", COPY);
    const why = async (session: string | undefined, over: object, reason: string) => {
      const { id } = await facts.remember(`fact: ${reason}`, [], {
        provenance: { sessionId: OTHER_SESS },
      });
      await facts.forget(id, { reason, ...over, ...(session !== undefined ? { session } : {}) });
      return id;
    };
    const forget = async () => [
      await why(SESS, {}, `${USED} asked`),
      await why(UNNAMED_SESSION, {}, `${USED} or so`),
      await why(undefined, {}, `${USED} as somebody said`),
      await why(OTHER_SESS, {}, `${PLAIN} asked`),
      await why(undefined, { by: "prn_1" }, `${PLAIN}, says a person`),
      await why(undefined, { cmd: "cmd_1" }, `${PLAIN}, by a command`),
    ];
    const archived = await forget();
    await facts.compact();
    const ids = [...archived, ...(await forget())];
    const words = [`"reason":"${USED}`, `"reason":"${PLAIN}`];
    const lines = (word: string) =>
      holding(copy, word).map(
        (rel) => readFileSync(join(copy, rel), "utf8").split(word).length - 1,
      );
    expect(words.map(lines)).toEqual([
      [3, 3],
      [3, 3],
    ]);
    expect(await unreadForConversations(copy, usedBy(SESS))).toEqual([]);
    const left = await leaveOutConversations(copy, usedBy(SESS));
    expect([left.forgetReasons, left.facts, left.unread]).toEqual([6, 0, 0]);
    expect(words.map(lines)).toEqual([[], [3, 3]]);
    const after = memories(dir, "bot", COPY);
    expect(await after.size()).toBe(0);
    expect((await after.history()).filter(({ line }) => "tombstone" in (line ?? {}))).toHaveLength(
      6,
    );
    expect(ids).toHaveLength(12);
    expect((await leaveOutConversations(copy, usedBy(SESS))).forgetReasons).toBe(0);
  });

  test("keeps no correction of a fact that is not in it", async () => {
    const { dir, copy } = await copied();
    // As when the copy was asked to leave the archive out: only the last wording is here.
    rmSync(join(copy, "memories", "archive"), { recursive: true });
    await memories(dir, "bot", COPY).remember(`${PLAIN} said hello`);
    await leaveOutConversations(copy, usedBy(SESS));
    expect(holding(join(copy, "memories"), USED)).toEqual([]);
    expect(readFileSync(join(copy, "memories", "bot.jsonl"), "utf8")).toContain("said hello");
  });

  test("keeps no version of an article that doesn't say who wrote it, and the one before it stands", async () => {
    const { copy } = await copied();
    const articles = wiki(join(copy, ".."), "bot", COPY);
    const slug = `terms-${PLAIN.toLowerCase()}`;
    const file = join(articles.path(), "articles", `${slug}.md`);
    const text = readFileSync(file, "utf8");
    writeFileSync(file, text.replace(/createdBy:\n {2}sessionId: .*/, "createdBy:"));
    expect(readFileSync(file, "utf8")).not.toBe(text);
    const body = async () => (await articles.get(slug))?.body;
    // Where nobody used a profile there is nothing to go by it for.
    expect(await leaveOutConversations(copy, usedBy())).toEqual(NOTHING);
    expect(await body()).toBe(`${PLAIN} pays late.`);
    const left = await leaveOutConversations(copy, usedBy(SESS));
    expect([left.wikiVersions, left.unread]).toEqual([3, 0]);
    expect(await body()).toBe("Ten days.");
    expect(holding(join(copy, "wiki"), `${PLAIN} pays late`)).toEqual([]);
    // Another conversation's in a customer's wiki stays.
    expect(holding(join(copy, "tenants", "acme", "wiki"), `${PLAIN} pays late`)).toHaveLength(1);
  });

  test("a record made after a torn last line was taken out is one of its own", async () => {
    const { copy, dir } = await copied();
    const file = join(copy, "memories", "bot.jsonl");
    appendFileSync(file, '{"id":"mem_torn","text":"half a');
    // A conversation with no fact here: nothing else of the file is written.
    const left = await leaveOutConversations(copy, usedBy("sess_00000000000000ff"));
    expect(left.unreadPlaces).toEqual(["memories/bot.jsonl"]);
    expect(readFileSync(file, "utf8")).toEndWith("\n");
    const facts = memories(dir, "bot", COPY);
    const before = (await facts.list()).map(({ entry }) => entry.text);
    expect(before.length).toBeGreaterThan(0);
    await facts.remember("said after");
    const after = (await facts.list()).map(({ entry }) => entry.text);
    expect(after.sort()).toEqual([...before, "said after"].sort());
  });

  test("with no such conversation, is written nowhere", async () => {
    const { copy } = await copied();
    const before = snapshot(copy);
    expect(await leaveOutConversations(copy, usedBy())).toEqual(NOTHING);
    expect(snapshot(copy)).toEqual(before);
  });

  test("when it can't be told, keeps nothing that names a conversation, and what names none", async () => {
    const { dir, copy } = await copied();
    const facts = memories(dir, "bot", COPY);
    await facts.remember("The office opens at 9");
    await wiki(dir, "bot", COPY).write({
      slug: "hours",
      title: "Hours",
      body: "Nine to five.",
      author: { kind: "operator", via: "cli" },
    });
    const left = await leaveOutConversations(copy, UNTOLD);
    for (const word of [USED, PLAIN, "Ten days."])
      expect([word, holding(copy, word)]).toEqual([word, []]);
    expect(holding(copy, "The office opens at 9")).toEqual(["memories/bot.jsonl"]);
    expect(holding(copy, "Nine to five.")).toEqual(["wiki/bot/articles/hours.md"]);
    // Nothing says who wrote this one, and the record of it may be lost.
    expect(holding(copy, "ship the quarterly report")).toEqual([]);
    expect(existsSync(join(copy, "trash"))).toBe(false);
    expect([left.facts, left.trash, left.evidenceQuotes]).toEqual([12, 4, 3]);
    expect(left.unreadPlaces).toContain("state/bot");
  });

  test("reads nothing around it, and leaves the live stores beside it alone", async () => {
    const dir = tempDir();
    await seedHarness(dir);
    await saves(dir, COPY, SESS, USED);
    const live = snapshot(join(dir, ".crewhaus"));
    await leaveOutConversations(join(dir, COPY), usedBy(SESS));
    expect(snapshot(join(dir, ".crewhaus"))).toEqual(live);
    // A link from the copy to a live store is taken out, never followed.
    symlinkSync(join(dir, ".crewhaus", "wiki"), join(dir, COPY, "wiki-live"));
    const other = tempDir();
    const copy = join(other, COPY);
    mkdirSync(copy);
    symlinkSync(join(dir, ".crewhaus", "wiki"), join(copy, "wiki"));
    mkdirSync(join(copy, "state"));
    symlinkSync(join(dir, ".crewhaus", "state", "bot"), join(copy, "state", "bot"));
    const left = await leaveOutConversations(copy, usedBy(SESS));
    expect(left).toEqual({ ...NOTHING, unread: 2, unreadPlaces: ["state/bot", "wiki"] });
    expect(readdirSync(copy)).toEqual(["state"]);
    expect(snapshot(join(dir, ".crewhaus"))).toEqual(live);
  });

  test("that is a link, or no directory, is refused", async () => {
    const { dir, copy } = await copied();
    const before = snapshot(copy);
    symlinkSync(copy, join(dir, "link"));
    write(dir, "file", "");
    for (const name of ["link", "file"]) {
      await expect(leaveOutConversations(join(dir, name), usedBy(SESS))).rejects.toThrow(
        /not a directory of its own/,
      );
    }
    expect(snapshot(copy)).toEqual(before);
  });

  test("keeps no store that can't be read whole, and names each", async () => {
    const { copy } = await copied();
    // An article nobody can say who wrote, plan proofs that don't parse, a fact cut short, a
    // revision that is none, and a trash folder that is a link.
    write(copy, "wiki/bot/articles/loose.md", `${USED} with no front matter\n`);
    write(copy, "state/bot/goals.yaml", `goals: [${USED}\n`);
    appendFileSync(join(copy, "memories", "bot.jsonl"), `{"id":"mem_x","text":"${USED} likes te`);
    write(copy, "run/control/work/items/wi_1/2.json", `{"title":"${USED}`);
    symlinkSync(tempDir(), join(copy, "tenants", "acme", "wiki", "bot", "articles", "away.md"));
    const places = [
      "memories/bot.jsonl",
      "run/control/work/items/wi_1/2.json",
      "state/bot",
      "tenants/acme/wiki/bot",
      "wiki/bot",
    ];
    // A look names the same, and writes nothing.
    const before = snapshot(copy);
    expect(await unreadForConversations(copy, usedBy(SESS))).toEqual(places);
    expect(await unreadForConversations(copy, usedBy())).toEqual([]);
    expect(snapshot(copy)).toEqual(before);
    const left = await leaveOutConversations(copy, usedBy(SESS));
    expect(left.unreadPlaces).toEqual(places);
    expect(left.unread).toBe(5);
    expect(holding(copy, USED)).toEqual([]);
    // Of the facts only the line that was cut short went.
    expect(holding(copy, `${PLAIN} pays on Wednesdays`)).toContain("memories/bot.jsonl");
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps no folder that can't be opened, however deep, and names it",
    async () => {
      const { copy } = await copied();
      mkdirSync(join(copy, "wiki", "closed", "articles"), { recursive: true });
      mkdirSync(join(copy, "state", "closed"), { recursive: true });
      for (const rel of ["wiki/closed/articles", "wiki/closed", "state/closed"]) {
        chmodSync(join(copy, rel), 0o000);
      }
      const left = await leaveOutConversations(copy, usedBy(SESS));
      expect(left.unreadPlaces).toEqual(["state/closed", "wiki/closed"]);
      expect(readdirSync(join(copy, "wiki"))).toEqual(["bot"]);
      expect(readdirSync(join(copy, "state"))).toEqual(["bot"]);
    },
  );

  test("keeps no store with a file in its own names that the store did not write", async () => {
    const texts: Readonly<Record<string, string>> = {
      "state/bot/focus.md": `${USED} with no marker\n`,
      "state/bot/handoff.md": `${USED} with no marker\n`,
      "state/bot/goals.yaml": `${USED}\n`,
      "state/bot/plans/plan-0009-a.md": `${USED} with no front matter\n`,
      "state/bot/thredz-goals.json": JSON.stringify({ about: `${USED} pays late` }),
      "wiki/bot/index.json": JSON.stringify({ version: 1, articles: { [USED]: {} } }),
    };
    for (const [rel, text] of Object.entries(texts)) {
      const { copy } = await copied();
      write(copy, rel, text);
      const store = rel.split("/").slice(0, 2).join("/");
      expect([rel, await unreadForConversations(copy, usedBy(SESS))]).toEqual([rel, [store]]);
      await leaveOutConversations(copy, usedBy(SESS));
      expect([rel, holding(copy, USED)]).toEqual([rel, []]);
    }
    // Of a record file, only the lines the store did not write.
    const lines: Readonly<Record<string, string>> = {
      "memories/bot.jsonl": `{"note":"${USED}"}`,
      "memories/shared.jsonl": `{"text":"${USED}"}`,
      "memories/archive/bot/000009.jsonl": `{"v":1,"archivedAt":"x","line":{"said":"${USED}"}}`,
      "trash/restored.jsonl": `{"v":1,"at":"x","snapshot":"y","cmd":"z","said":"${USED}"}`,
    };
    const mixed = (await copied()).copy;
    for (const [rel, text] of Object.entries(lines)) {
      mkdirSync(join(mixed, rel, ".."), { recursive: true });
      appendFileSync(join(mixed, rel), `${text}\n`);
    }
    write(mixed, "memories/what was said.jsonl", `${USED}\n`);
    write(mixed, "run/control/work/items/wi_1/words.json", JSON.stringify({ text: USED }));
    const others = [
      ...Object.keys(lines),
      "memories/what was said.jsonl",
      "run/control/work/items/wi_1/words.json",
    ].sort();
    expect(await unreadForConversations(mixed, usedBy(SESS))).toEqual(others);
    expect((await leaveOutConversations(mixed, usedBy(SESS))).unreadPlaces).toEqual(others);
    expect(holding(mixed, USED)).toEqual([]);
    expect(holding(mixed, `${PLAIN} pays on Wednesdays`)).toContain("memories/bot.jsonl");
    // Nor a folder of its own with no more than such a file, and versions of no article.
    const alone = (await copied()).copy;
    write(alone, "state/notes/thredz-goals.json", JSON.stringify({ text: USED }));
    write(alone, "wiki/notes/versions/terms/1.md", `${USED}\n`);
    const found = await unreadForConversations(alone, usedBy(SESS));
    expect(found).toEqual(["state/notes", "wiki/notes/versions/terms"]);
    // What memory-service writes there is a map of ids.
    const { copy } = await copied();
    write(copy, "state/bot/thredz-goals.json", '{"goal-0001":"665f0c2e9b1d4c0012ab34cd"}\n');
    expect(await unreadForConversations(copy, usedBy(SESS))).toEqual([]);
  }, 20_000); // eight copies, each with everything two conversations saved

  test("that is the only one left loses nothing because it could not be read", async () => {
    const parts: Readonly<Record<string, string>> = {
      "wiki/bot/articles/loose.md": "no front matter\n",
      "state/bot/goals.yaml": "goals: [\n",
      "memories/bot.jsonl": '{"id":"mem_x","te',
      "run/control/work/items/wi_1/2.json": "{",
    };
    for (const [rel, text] of Object.entries(parts)) {
      const { copy } = await copied();
      expect(await unreadForConversations(copy, usedBy(SESS))).toEqual([]);
      mkdirSync(join(copy, rel, ".."), { recursive: true });
      appendFileSync(join(copy, rel), text);
      const refused = leaveOutConversations(copy, usedBy(SESS), { unreadPart: "refuse" });
      await expect(refused).rejects.toThrow(/could not be read/);
      expect([rel, readFileSync(join(copy, rel), "utf8").endsWith(text)]).toEqual([rel, true]);
    }
    // Where all of it can be read, it takes out the same.
    const { copy } = await copied();
    const left = await leaveOutConversations(copy, usedBy(SESS), { unreadPart: "refuse" });
    expect([left.facts, left.unread, holding(copy, USED)]).toEqual([6, 0, []]);
  }, 20_000); // five copies, each with everything two conversations saved

  test("a writer's lock that was copied with its store holds nothing up", async () => {
    const { copy } = await copied();
    for (const rel of ["wiki/bot/.lock", "state/bot/.lock", "memories/.bot.lock"]) {
      write(copy, rel, `${process.ppid}\n`);
    }
    const left = await leaveOutConversations(copy, usedBy(SESS));
    expect([left.unread, holding(copy, USED), locks(copy)]).toEqual([0, [], []]);
  });

  test("what a system leaves in a store's folders is no part of it, and goes unnamed", async () => {
    const { copy } = await copied();
    for (const folder of [
      "memories",
      "wiki/bot",
      "state/bot",
      "trash",
      "run/control/work/items/wi_1",
    ]) {
      for (const name of [".DS_Store", "Thumbs.db", "desktop.ini", "._1.json", "._bot.jsonl"]) {
        write(copy, `${folder}/${name}`, `${USED} in ${SESS}\n`);
      }
    }
    expect(await unreadForConversations(copy, usedBy(SESS))).toEqual([]);
    const left = await leaveOutConversations(copy, usedBy(SESS), { unreadPart: "refuse" });
    expect([left.unread, left.trash, holding(copy, USED)]).toEqual([0, 2, []]);
  });

  test("a wiki whose index still lists an article a person removed is read, and listed again", async () => {
    const { copy } = await copied();
    // One more article of each conversation, removed by hand.
    const articles = wiki(copy, "bot", ".");
    for (const [slug, title, session] of [
      ["gone-used", USED, SESS],
      ["gone-plain", "Gone", OTHER_SESS],
    ] as const) {
      await articles.write({ slug, title, body: "x", createdBy: { sessionId: session } });
      rmSync(join(copy, "wiki", "bot", "articles", `${slug}.md`));
    }
    const index = join(copy, "wiki", "bot", "index.json");
    const listed = () => Object.keys(JSON.parse(readFileSync(index, "utf8")).articles).sort();
    expect(listed()).toContain("gone-plain");
    expect(await unreadForConversations(copy, usedBy(SESS))).toEqual([]);
    // Also where nothing else of the wiki goes.
    const before = readdirSync(join(copy, "wiki", "bot", "articles"));
    const other = await leaveOutConversations(copy, usedBy("sess_00000000000000ee"), {
      unreadPart: "refuse",
    });
    expect([other.unread, other.wikiVersions]).toEqual([0, 0]);
    expect(listed()).toEqual(before.map((name) => name.slice(0, -".md".length)).sort());
    // One that is right keeps its bytes.
    const text = readFileSync(index);
    await leaveOutConversations(copy, usedBy("sess_00000000000000ee"));
    expect(readFileSync(index)).toEqual(text);
    const left = await leaveOutConversations(copy, usedBy(SESS));
    expect([left.unread, holding(copy, USED)]).toEqual([0, []]);
    expect(holding(copy, PLAIN)).toContain(`wiki/bot/articles/terms-${PLAIN.toLowerCase()}.md`);
  });

  test("versions whose article a person removed go by themselves, and the rest of the wiki stays", async () => {
    const { copy } = await copied();
    const plain = `wiki/bot/articles/terms-${PLAIN.toLowerCase()}.md`;
    const orphan = `wiki/bot/versions/terms-${USED.toLowerCase()}`;
    rmSync(join(copy, "wiki", "bot", "articles", `terms-${USED.toLowerCase()}.md`));
    expect(existsSync(join(copy, orphan))).toBe(true);
    const before = snapshot(copy);
    expect(await unreadForConversations(copy, usedBy(SESS))).toEqual([orphan]);
    expect(snapshot(copy)).toEqual(before);
    const refused = leaveOutConversations(copy, usedBy(SESS), { unreadPart: "refuse" });
    await expect(refused).rejects.toThrow(orphan);
    expect(snapshot(copy)).toEqual(before);
    const left = await leaveOutConversations(copy, usedBy(SESS));
    expect([left.unreadPlaces, existsSync(join(copy, orphan))]).toEqual([[orphan], false]);
    expect([holding(copy, USED), holding(copy, PLAIN).includes(plain)]).toEqual([[], true]);
  });

  test("a file of shared facts that can't be read whole goes, and is named", async () => {
    const { copy } = await copied();
    const rel = "memories/shared.jsonl";
    write(copy, rel, "");
    // One byte over what is read of a file.
    truncateSync(join(copy, rel), 64 * 1024 * 1024 + 1);
    expect(await unreadForConversations(copy, usedBy(SESS))).toEqual([rel]);
    expect(existsSync(join(copy, rel))).toBe(true);
    const left = await leaveOutConversations(copy, usedBy(SESS));
    expect([left.unreadPlaces, existsSync(join(copy, rel))]).toEqual([[rel], false]);
    expect([left.facts, holding(copy, USED)]).toEqual([6, []]);
  });

  test("a snapshot that a command put back leaves a record that is read", async () => {
    const { copy } = await copied();
    const [ts] = readdirSync(join(copy, "trash")).filter((name) =>
      readdirSync(join(copy, "trash", name), { recursive: true })
        .join()
        .includes(OTHER_SESS),
    );
    await restoreFromTrash(ts as string, copy, { cmd: mintId("cmd"), now });
    const record = readFileSync(join(copy, "trash", "restored.jsonl"), "utf8");
    expect(record).toContain(ts as string);
    expect(await unreadForConversations(copy, usedBy(SESS))).toEqual([]);
    expect((await leaveOutConversations(copy, usedBy(SESS))).unread).toBe(0);
    expect(readFileSync(join(copy, "trash", "restored.jsonl"), "utf8")).toBe(record);
  });
});

describe("a spec's working state in a copy", () => {
  const BOT = join(COPY, "state", "bot");
  const shared = (dir: string, spec = "bot") =>
    createContinuityStore({ specName: spec, rootDir: join(dir, COPY, "state"), now });
  const names = (dir: string, rel = BOT): string[] =>
    readdirSync(join(dir, rel), { recursive: true }).map(String).sort();

  /** What each of two conversations writes in the one store: focus, a plan of its own, the goals. */
  async function written(): Promise<{ readonly dir: string; readonly copy: string }> {
    const dir = tempDir();
    const store = shared(dir);
    for (const [session, word] of [
      [SESS, USED],
      [OTHER_SESS, PLAIN],
    ] as const) {
      await writingAs(session, async () => {
        await store.writeFocus(`about ${word}`);
        await store.createPlan({ title: `Plan ${word}` });
        await store.writeGoal({ title: `Goal ${word}` });
      });
    }
    await store.writeHandoff();
    write(
      join(dir, COPY),
      "state/bot/thredz-goals.json",
      '{"goal-0001":"665f0c2e9b1d4c0012ab34cd"}\n',
    );
    return { dir, copy: join(dir, COPY) };
  }

  test("holds no file such a conversation wrote, what is made of them, or who wrote the rest", async () => {
    const { dir, copy } = await written();
    const before = snapshot(copy);
    expect(await unreadForConversations(copy, usedBy(SESS))).toEqual([]);
    expect(snapshot(copy)).toEqual(before);
    const left = await leaveOutConversations(copy, usedBy(SESS));
    expect(names(dir)).toEqual([
      "plans",
      join("plans", `plan-0002-plan-${PLAIN.toLowerCase()}.md`),
    ]);
    expect(holding(copy, USED)).toEqual([]);
    expect([left.workingMemory, left.unread]).toEqual([5, 0]);
    const after = snapshot(copy);
    expect((await leaveOutConversations(copy, usedBy(SESS))).workingMemory).toBe(0);
    expect(snapshot(copy)).toEqual(after);
  });

  test("keeps all of it, with who wrote it, for one that wrote none of it", async () => {
    const { dir, copy } = await written();
    const kept = names(dir).filter((name) => name !== WRITERS_FILE);
    const left = await leaveOutConversations(copy, usedBy(GONE_SESS));
    expect([names(dir), left.workingMemory]).toEqual([kept, 0]);
  });

  test("keeps a file another conversation made anew, and not the snapshot or the older handoff", async () => {
    const dir = tempDir();
    const store = shared(dir);
    await writingAs(SESS, () => store.writeFocus(`about ${USED}`));
    await store.writeHandoff();
    await store.clear("focus");
    await writingAs(OTHER_SESS, () => store.writeFocus(`about ${PLAIN}`));
    const copy = join(dir, COPY);
    const left = await leaveOutConversations(copy, usedBy(SESS));
    expect([names(dir), holding(copy, USED), left.trash]).toEqual([["focus.md"], [], 1]);
    expect(holding(copy, PLAIN)).toEqual(["state/bot/focus.md"]);
  });

  test("a snapshot that stays holds no record of who wrote it, and one whose record is damaged is not gone by", async () => {
    const dir = tempDir();
    const store = shared(dir);
    await writingAs(OTHER_SESS, () => store.writeGoal({ title: PLAIN }));
    const { ts: kept } = await store.clear("goals");
    const copy = join(dir, COPY);
    const at = (ts: string) => join("trash", ts, "state", "bot");
    expect(existsSync(join(copy, at(kept), WRITERS_FILE))).toBe(true);
    await leaveOutConversations(copy, usedBy(SESS));
    expect(names(dir, join(COPY, at(kept)))).toEqual(["goals.yaml"]);
    await writingAs(SESS, () => store.writeFocus(USED));
    const { ts } = await store.clear("focus");
    const record = join(copy, at(ts), WRITERS_FILE);
    // Cut inside the conversation's id.
    writeFileSync(record, readFileSync(record, "utf8").slice(0, 45));
    expect(await unreadForConversations(copy, usedBy(SESS))).toEqual(["trash"]);
    const refused = leaveOutConversations(copy, usedBy(SESS), { unreadPart: "refuse" });
    await expect(refused).rejects.toThrow("trash could not be read");
    expect((await leaveOutConversations(copy, usedBy(SESS))).unreadPlaces).toEqual(["trash"]);
    expect(holding(copy, USED)).toEqual([]);
  });

  test("a run nobody can name goes with them, from the store and from the trash", async () => {
    const dir = tempDir();
    const store = createContinuityStore({
      specName: "bot",
      rootDir: join(dir, COPY, "state"),
      forRun: true,
      now,
    });
    await store.writeGoal({ title: USED });
    await store.clear("goals");
    await store.writeFocus(USED);
    const copy = join(dir, COPY);
    expect(holding(copy, UNNAMED_SESSION).length).toBe(2);
    const left = await leaveOutConversations(copy, usedBy(GONE_SESS));
    expect([left.workingMemory, left.trash, holding(copy, USED)]).toEqual([1, 1, []]);
  });

  test("when it can't be told, goes of every conversation, and with a file nobody is on record for, whole and named", async () => {
    const { dir, copy } = await written();
    const mine = shared(dir, "mine");
    await mine.writeFocus("ship the quarterly report");
    await writingAs(OTHER_SESS, () => mine.writeGoal({ title: PLAIN }));
    const left = await leaveOutConversations(copy, UNTOLD);
    expect([holding(copy, USED), holding(copy, PLAIN)]).toEqual([[], []]);
    // The other spec's files each have somebody on record, so nothing there is unread.
    expect(left.unreadPlaces).toEqual(["state/mine"]);
    expect(existsSync(join(copy, "state", "mine"))).toBe(false);
    expect(existsSync(join(copy, "state", "bot"))).toBe(true);
  });

  /** A write of another conversation, after the record of who wrote the rest was lost. */
  const SINCE: Readonly<Record<string, (store: ReturnType<typeof shared>) => Promise<unknown>>> = {
    "a focus": (store) => store.writeFocus(PLAIN),
    "a plan": (store) => store.createPlan({ title: PLAIN }),
    goals: (store) => store.writeGoal({ title: PLAIN }),
    "a cleared file, put back beside it": async (store) => {
      const { ts } = await store.clear("goals");
      const root = join(store.dir(), "..", "..");
      rmSync(join(root, "trash", ts, "state", "bot", WRITERS_FILE), { force: true });
      await store.writeFocus(PLAIN);
      await store.createPlan({ title: PLAIN });
      expect(await store.restore(ts)).toBeDefined();
    },
  };
  for (const [name, since] of Object.entries(SINCE)) {
    test(`whose record was lost goes where that can't be told, also once another wrote ${name}`, async () => {
      for (const [touched, isWhole] of [
        [UNTOLD, false],
        [usedBy(SESS), true],
      ] as const) {
        const { dir, copy } = await written();
        rmSync(join(copy, "state", "bot", WRITERS_FILE));
        await writingAs(OTHER_SESS, () => since(shared(dir)));
        expect(existsSync(join(copy, "state", "bot", WRITERS_FILE))).toBe(true);
        expect(holding(copy, USED).some((rel) => rel.startsWith("state/bot/"))).toBe(true);
        const places = isWhole ? [] : ["state/bot"];
        expect(await unreadForConversations(copy, touched)).toEqual(places);
        expect((await leaveOutConversations(copy, touched)).unreadPlaces).toEqual(places);
        // Where it can be told, a file nobody is on record for stays.
        expect(holding(copy, USED).length > 0).toBe(isWhole);
      }
    });
  }

  test("with no record of who wrote it goes where that may be lost, and is named", async () => {
    for (const [touched, unreadPlaces] of [
      [UNTOLD, ["state/mine"]],
      [usedBy(SESS), []],
    ] as const) {
      const { dir, copy } = await written();
      await shared(dir, "mine").writeFocus("ship the quarterly report");
      expect(await unreadForConversations(copy, touched)).toEqual(unreadPlaces);
      expect((await leaveOutConversations(copy, touched)).unreadPlaces).toEqual(unreadPlaces);
      expect(existsSync(join(copy, "state", "mine"))).toBe(unreadPlaces.length === 0);
    }
  });

  test("a conversation's own scope that another one wrote in loses that file", async () => {
    const dir = tempDir();
    const own = createContinuityStore({
      specName: "bot",
      rootDir: join(dir, COPY, "state"),
      scope: { kind: "session", sessionId: OTHER_SESS },
      now,
    });
    await writingAs(OTHER_SESS, () => own.writeGoal({ title: PLAIN }));
    await writingAs(SESS, () => own.writeFocus(USED));
    await leaveOutConversations(join(dir, COPY), usedBy(SESS));
    expect(names(dir, join(BOT, "sessions", OTHER_SESS))).toEqual(["goals.yaml"]);
  });

  test("whose record can't be read whole is dropped and named, and a retire refuses", async () => {
    const damage: Readonly<Record<string, (record: string) => void>> = {
      "a line cut short": (record) => appendFileSync(record, '{"v":1,"file":"fo'),
      "a line of another writer": (record) => appendFileSync(record, `{"said":"${USED}"}\n`),
      "a link": (record) => {
        rmSync(record);
        symlinkSync(join(tempDir(), "away"), record);
      },
      "past what is read": (record) => truncateSync(record, 8 * 1024 * 1024 + 1),
    };
    for (const [what, damaged] of Object.entries(damage)) {
      const { copy } = await written();
      damaged(join(copy, "state", "bot", WRITERS_FILE));
      const before = holding(copy, USED);
      const refused = leaveOutConversations(copy, usedBy(SESS), { unreadPart: "refuse" });
      await expect(refused).rejects.toThrow(/could not be read/);
      expect([what, holding(copy, USED)]).toEqual([what, before]);
      const left = await leaveOutConversations(copy, usedBy(SESS));
      expect(left.unreadPlaces[0]).toMatch(/^state\/bot/);
      expect([what, existsSync(join(copy, "state", "bot"))]).toEqual([what, false]);
    }
  });

  test("a folder with a file of that name which another tool wrote is dropped and named", async () => {
    const dir = tempDir();
    write(
      dir,
      join(COPY, "state/journal/writers.jsonl"),
      `{"at":"x","entry":{"said":"${USED}"}}\n`,
    );
    const copy = join(dir, COPY);
    expect(await unreadForConversations(copy, usedBy(SESS))).toEqual(["state/journal"]);
    const refused = leaveOutConversations(copy, usedBy(SESS), { unreadPart: "refuse" });
    await expect(refused).rejects.toThrow("state/journal");
    await leaveOutConversations(copy, usedBy(SESS));
    expect(holding(copy, USED)).toEqual([]);
  });
});

test("the words of a work item that such a conversation wrote are in no revision, and the item is named", async () => {
  const dir = tempDir();
  const copy = join(dir, COPY);
  const items = "run/control/work/items/wi_1";
  const revision = (rev: number, over: object) => ({
    v: 1,
    wi: "wi_1",
    rev,
    title: `About ${USED}`,
    goal: `Help ${USED}`,
    kind: "fix",
    fieldOrigins: { title: "memory", goal: "memory" },
    writtenIn: { title: [SESS], goal: [SESS] },
    ...over,
  });
  writeJson(copy, `${items}/1.json`, revision(1, {}));
  const goal = { goal: `Help ${PLAIN}`, writtenIn: { title: [SESS] } };
  writeJson(copy, `${items}/2.json`, revision(2, goal));
  writeJson(copy, "run/control/work/items/wi_2/1.json", {
    ...revision(1, {}),
    title: PLAIN,
    goal: PLAIN,
    writtenIn: { title: [OTHER_SESS], goal: [OTHER_SESS] },
  });
  writeJson(copy, "run/control/work/items/wi_3/1.json", {
    ...revision(1, {}),
    writtenIn: { title: [UNNAMED_SESSION], goal: [UNNAMED_SESSION] },
  });
  const other = readFileSync(join(copy, "run/control/work/items/wi_2/1.json"));
  const left = await leaveOutConversations(copy, usedBy(SESS));
  expect([left.workItems, left.evidenceQuotes]).toEqual([["wi_1", "wi_3"], 0]);
  expect(holding(copy, USED)).toEqual([]);
  expect(readFileSync(join(copy, "run/control/work/items/wi_2/1.json"))).toEqual(other);
  const second = JSON.parse(readFileSync(join(copy, items, "2.json"), "utf8"));
  expect([second.goal, second.kind, second.rev]).toEqual([`Help ${PLAIN}`, "fix", 2]);
});

test("a title that was edited since goes with who wrote it first, and so do its words in a branch", async () => {
  const dir = tempDir();
  const copy = join(dir, COPY);
  mkdirSync(copy);
  // The store keeps its records in a harness's state directory, which is then what is copied.
  const harness = tempDir();
  const store = openWorkStore(harness);
  const person = { by: mintId("prn"), via: "home", role: "person" } as const;
  const run = (session: string) =>
    ({ by: "sys:runtime", via: "tool", role: "harness", session, run: mintRunId() }) as const;
  const propose = async (word: string, session: string) => {
    const made = await store.propose(
      { title: `About ${word}`, goal: `Help ${word}`, kind: "fix", basis: "speculative" },
      run(session),
    );
    if (!made.ok) throw new Error(made.message);
    return made.item.id;
  };
  const [used, plain] = [await propose(USED, SESS), await propose(PLAIN, OTHER_SESS)];
  await store.update(used, { expect: 1, goal: `Help ${USED}, and more` }, run(OTHER_SESS));
  await store.update(used, { expect: 2, title: `About ${USED}.`, acceptance: ["Mine"] }, person);
  await store.transition(used, "open", {}, person);
  const closing = run(SESS);
  const reasonCode = `${USED.toLowerCase()}-is-done`;
  await store.transition(used, "closed", { outcome: "done", reasonCode }, closing);
  await store.transition(plain, "open", {}, person);
  const other = run(OTHER_SESS);
  await store.transition(plain, "closed", { outcome: "done", reasonCode: "shipped" }, other);
  cpSync(join(harness, ".crewhaus"), copy, { recursive: true });
  const work = "run/control/work";
  const slug = (word: string) => `crewhaus/01abc-about-${word.toLowerCase()}`;
  // One whose revisions were left out of the copy, and one with a revision nobody can read.
  const [bare, cut] = [mintId("wi"), mintId("wi")];
  mkdirSync(join(copy, work, "items", bare), { recursive: true });
  write(copy, `${work}/items/${cut}/1.json`, '{"title":"');
  // A run closed it, and the line doesn't say which.
  const closed = { v: 1, id: used, via: "tool", reasonCode };
  appendFileSync(join(copy, work, "000001.jsonl"), `${JSON.stringify(closed)}\n`);
  for (const [folder, line] of [
    ["workspaces", (wi: string) => ({ v: 1, id: wi, state: "open" })],
    ["publish", (wi: string) => ({ v: 1, id: `${wi}:1`, wi, attempt: 1 })],
  ] as const) {
    const rows = [
      { ...line(used), branch: slug(USED) },
      { ...line(plain), branch: slug(PLAIN) },
      // An item that is not here: nobody can say whose its title was.
      { ...line(mintId("wi")), branch: slug(USED) },
      { ...line(bare), branch: slug(USED) },
      { ...line(cut), branch: slug(USED) },
      line(used),
    ];
    write(
      copy,
      `${work}/${folder}/000001.jsonl`,
      rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
    );
  }
  const all = { ...usedBy(SESS), runs: [closing.run] };
  const unread = [`${work}/items/${cut}/1.json`];
  expect(await unreadForConversations(copy, all)).toEqual(unread);
  const left = await leaveOutConversations(copy, all);
  expect([left.workItems, left.unreadPlaces]).toEqual([[used], unread]);
  expect([holding(copy, USED), holding(copy, USED.toLowerCase())]).toEqual([[], []]);
  for (const folder of ["workspaces", "publish"]) {
    const branches = readFileSync(join(copy, work, folder, "000001.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).branch);
    const short = "crewhaus/01abc";
    expect(branches).toEqual([short, slug(PLAIN), short, short, short, undefined]);
  }
  // The criteria are the person's own, and the other run's code for the end is its own.
  const last = JSON.parse(readFileSync(join(copy, work, "items", used, "3.json"), "utf8"));
  expect([last.title, last.goal, last.acceptance]).toEqual([
    "Left out of this copy",
    undefined,
    ["Mine"],
  ]);
  expect(holding(copy, '"reasonCode":"shipped"')).toEqual([`${work}/000001.jsonl`]);
  // Without knowing whose the runs were, no run's own word for an end stays.
  await leaveOutConversations(copy, usedBy(SESS));
  expect(holding(copy, '"reasonCode"')).toEqual([]);
});
