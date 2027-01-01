/**
 * What a copy of a state directory keeps of conversations that used a person's profile:
 * nothing they saved, whichever store it is in, and everything any other conversation did.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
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
import { moveToTrash, restoreFromTrash } from "@crewhaus/continuity-store";
import { mintId } from "@crewhaus/control-contract";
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
  wikiVersions: 0,
  workingMemory: 0,
  trash: 0,
  evidenceQuotes: 0,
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
    expect(left).toEqual({
      facts: 6,
      wikiVersions: 2,
      workingMemory: 4,
      trash: 2,
      evidenceQuotes: 2,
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
    expect(holding(copy, "ship the quarterly report")).toContain("state/bot/focus.md");
    expect(existsSync(join(copy, "trash"))).toBe(false);
    expect([left.facts, left.trash, left.evidenceQuotes, left.unread]).toEqual([12, 4, 3, 0]);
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
