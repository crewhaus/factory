/**
 * Which conversation each text of a work item was written in: what a write notes, what an
 * edit carries on, and a revision without the words of some conversations.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createContinuityStore, writingAs } from "@crewhaus/continuity-store";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { createWorkTools } from "../index";
import {
  type WorkActor,
  type WorkRevision,
  type WorkWrite,
  continuityGoalSource,
  openWorkStore,
  revisionRelOf,
  withoutWordsOf,
} from "./index";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function harness(): string {
  const dir = mkdtempSync(join(tmpdir(), "tool-work-written-in-"));
  dirs.push(dir);
  return dir;
}

const [A, B] = ["sess_00000000000000a1", "sess_00000000000000b2"] as const;
const UNNAMED = "sess_unnamed";
const PERSON: WorkActor = { by: mintId("prn"), via: "home", role: "person" };
const by = (session?: string): WorkActor => ({
  by: "sys:runtime",
  via: "tool",
  role: "harness",
  ...(session !== undefined ? { session } : {}),
});
const ASSESSMENT = {
  problem: "Imports fail.",
  evidence: [{ label: "observed", kind: "observed-usage", ref: "run:abc", note: "Three failed." }],
  counterEvidence: [],
};
const PROPOSAL = {
  title: "Fix the import",
  goal: "Dates parse.",
  kind: "fix",
  basis: "user-pain",
  assessment: ASSESSMENT,
} as const;

function ok(write: WorkWrite): Extract<WorkWrite, { ok: true }>["item"] {
  if (!write.ok) throw new Error(`${write.code}: ${write.message}`);
  return write.item;
}
const fileOf = (dir: string, wi: string, rev: number): string =>
  join(dir, revisionRelOf(dir, wi, rev));
const raw = (dir: string, wi: string, rev: number): WorkRevision =>
  JSON.parse(readFileSync(fileOf(dir, wi, rev), "utf8"));
const goes =
  (...ids: string[]) =>
  (session: string) =>
    ids.includes(session);

describe("a write notes the conversation of each text it sets", () => {
  test("a field keeps everyone who wrote it while it has text; a person adds nobody and removes nobody", async () => {
    const dir = harness();
    const store = openWorkStore(dir);
    const wi = ok(await store.propose(PROPOSAL, by(A))).id;
    expect(raw(dir, wi, 1).writtenIn).toEqual({ title: [A], goal: [A], assessment: [A] });
    ok(await store.update(wi, { expect: 1, goal: "Every date parses." }, by(B)));
    expect(raw(dir, wi, 2).writtenIn).toEqual({ title: [A], goal: [A, B], assessment: [A] });
    ok(await store.update(wi, { expect: 2, title: "Fix dates", acceptance: ["It works"] }, PERSON));
    expect(raw(dir, wi, 3).writtenIn).toEqual({ title: [A], goal: [A, B], assessment: [A] });
    // Set to the words it has, by a person or a run, a field keeps its note, or its want of one.
    const same = { goal: "Every date parses.", title: " Fix dates ", assessment: ASSESSMENT };
    ok(await store.update(wi, { expect: 3, ...same }, PERSON));
    expect(raw(dir, wi, 4).writtenIn).toEqual({ title: [A], goal: [A, B], assessment: [A] });
    // No line of the log says it.
    expect(JSON.stringify(store.fold())).not.toContain("sess_");
  });

  test("a field that was emptied starts anew, and a list a person wrote names who adds to it", async () => {
    const dir = harness();
    const store = openWorkStore(dir);
    const wi = ok(await store.propose({ ...PROPOSAL, acceptance: ["ISO dates"] }, by(A))).id;
    ok(await store.update(wi, { expect: 1, acceptance: ["ISO dates", "Others"] }, by(B)));
    expect(raw(dir, wi, 2).writtenIn?.acceptance).toEqual([A, B]);
    ok(await store.update(wi, { expect: 2, acceptance: [] }, by(A)));
    expect(raw(dir, wi, 3).writtenIn).toEqual({ title: [A], goal: [A], assessment: [A] });
    ok(await store.update(wi, { expect: 3, acceptance: ["Every date"] }, by(B)));
    expect(raw(dir, wi, 4).writtenIn?.acceptance).toEqual([B]);
    // The same of the words a tool call edits, and of a goal that a filtered copy lost.
    const left = withoutWordsOf(raw(dir, wi, 4), goes(A)).revision;
    writeFileSync(fileOf(dir, wi, 4), `${JSON.stringify(left)}\n`);
    ok(await store.apply(wi, { edit: { expect: 4, goal: "Dates." } }, by(B)));
    expect(raw(dir, wi, 5).writtenIn?.goal).toEqual([B]);
    ok(await store.update(wi, { expect: 5, goal: "All dates." }, PERSON));
    expect(raw(dir, wi, 6).writtenIn?.goal).toEqual([B]);
    const mine = ok(await store.create({ title: "T", kind: "fix" }, PERSON)).id;
    ok(await store.update(mine, { expect: 1, goal: "Mine." }, PERSON));
    expect(raw(dir, mine, 2).writtenIn).toBeUndefined();
  });

  test("a field more conversations wrote than are listed is nobody's to name, and never no one's", async () => {
    const dir = harness();
    const store = openWorkStore(dir);
    const wi = ok(await store.propose(PROPOSAL, by(A))).id;
    for (let n = 0; n < 32; n += 1) {
      const session = `sess_${(0xc00 + n).toString(16).padStart(16, "0")}`;
      ok(await store.update(wi, { expect: n + 1, goal: `Goal ${n}.` }, by(session)));
    }
    expect(raw(dir, wi, 32).writtenIn?.goal).toHaveLength(32);
    expect(raw(dir, wi, 33).writtenIn?.goal).toEqual([UNNAMED]);
    ok(await store.update(wi, { expect: 33, goal: "Another." }, by(B)));
    expect(raw(dir, wi, 34).writtenIn?.goal).toEqual([B, UNNAMED]);
  });

  test("notes and deliveries, by each way to add one", async () => {
    const dir = harness();
    const store = openWorkStore(dir);
    const wi = ok(await store.create({ title: "Fix", kind: "fix" }, PERSON)).id;
    ok(await store.update(wi, { expect: 1, note: "one" }, by(A)));
    ok(await store.apply(wi, { note: "two", deliver: { kind: "pr", ref: "r#1" } }, by(B)));
    ok(await store.deliver(wi, { kind: "pr", ref: "r#2" }, by()));
    ok(await store.update(wi, { expect: 4, note: "mine" }, PERSON));
    const close = { outcome: "done", reasonCode: "fixed", note: "three" } as const;
    ok(await store.transition(wi, "closed", close, by(A)));
    const last = store.revision(wi, 6);
    expect(last?.notes?.map(({ text, writtenIn }) => [text, writtenIn])).toEqual([
      ["one", [A]],
      ["two", [B]],
      ["mine", undefined],
      ["three", [A]],
    ]);
    expect(last?.delivered?.map(({ writtenIn }) => writtenIn)).toEqual([[B], [UNNAMED]]);
    expect(raw(dir, wi, 6).writtenIn).toBeUndefined();
  });

  test("an actor whose conversation is none is refused", async () => {
    const store = openWorkStore(harness());
    const refused = await store.propose(PROPOSAL, by("somebody"));
    expect(refused).toMatchObject({ ok: false, reason: "invalid_actor" });
  });

  test("the tools name the conversation of the call, by its run context or the bridge's", async () => {
    const dir = harness();
    const { workPropose, workUpdate } = createWorkTools({ harnessDir: dir });
    const store = openWorkStore(dir);
    const said = String(
      await workPropose.execute(PROPOSAL, { runContext: { sessionId: A } } as never),
    );
    const wi = /wi_[0-9A-Z]{26}/i.exec(said)?.[0] as string;
    expect(raw(dir, wi, 1).writtenIn?.title).toEqual([A]);
    const ctx = { bridge: { runContext: { sessionId: B, runId: mintRunId() } } };
    await workUpdate.execute({ work: wi, note: "seen" }, ctx as never);
    await workUpdate.execute({ work: wi, note: "again" });
    expect(store.get(wi)).toMatchObject({
      revision: { notes: [{ writtenIn: [B] }, { writtenIn: [UNNAMED] }] },
    });
  });
});

describe("a goal a person adopts", () => {
  const adopted = async (
    dir: string,
    logs: readonly string[] | undefined = [join(dir, ".crewhaus", "sessions")],
  ): Promise<WorkRevision> => {
    const store = openWorkStore(dir);
    const read = continuityGoalSource(
      dir,
      "notes",
      "goal-0001",
      () => logs,
      () => [],
    );
    const item = ok(await store.adopt({ kind: "continuity-goal", ref: "goal-0001" }, read, PERSON));
    return raw(dir, item.id, 1);
  };
  const goals = (dir: string) =>
    createContinuityStore({ specName: "notes", rootDir: join(dir, ".crewhaus", "state") });

  test("keeps who wrote the goals: the click doesn't make the words the person's", async () => {
    const dir = harness();
    for (const session of [B, A])
      await writingAs(session, () => goals(dir).writeGoal({ title: "g" }));
    expect((await adopted(dir)).writtenIn).toEqual({ title: [A, B], source: [A, B] });
    const own = harness();
    await goals(own).writeGoal({ title: "g" });
    expect((await adopted(own)).writtenIn).toBeUndefined();
  });

  test("names one that writes the goals while they are read, and one that is cleared then", async () => {
    const dir = harness();
    await writingAs(A, () => goals(dir).writeGoal({ title: "g" }));
    const reading = continuityGoalSource(
      dir,
      "notes",
      "goal-0001",
      () => [],
      () => [],
    )();
    // The goals are read by now, and made anew before the answer is given.
    const row = { v: 1, file: "goals", session: B, new: true };
    appendFileSync(join(goals(dir).dir(), "writers.jsonl"), `${JSON.stringify(row)}\n`);
    expect(await reading).toMatchObject({ title: "g", sessions: [A, B] });
  });

  test("is nobody's to name when more wrote them than are listed, or the record can't be read", async () => {
    const many = harness();
    for (let n = 0; n < 33; n += 1) {
      const session = `sess_${n.toString(16).padStart(16, "0")}`;
      await writingAs(session, () => goals(many).writeGoal({ title: `g${n}` }));
    }
    expect((await adopted(many)).writtenIn?.title).toEqual([UNNAMED]);
    const damaged = harness();
    await goals(damaged).writeGoal({ title: "g" });
    writeFileSync(join(goals(damaged).dir(), "writers.jsonl"), "{\n");
    expect((await adopted(damaged)).writtenIn?.title).toEqual([UNNAMED]);
  });

  test("is nobody's to name when nobody is on record and the harness may have lost who wrote them", async () => {
    const run = mintRunId();
    const sub = { kind: "run_stamp", ts: 1, payload: { run, parent: "?" } };
    const cases: readonly (readonly [string, Record<string, string>, boolean])[] = [
      ["no profile was used", {}, false],
      // The mark alone says that conversations used a profile, and not which.
      ["which ones did is gone", { ".crewhaus/sessions/.people": "" }, true],
      ["the same, by logs kept elsewhere", { "chats/.people": "" }, true],
      // A start that is no run's id: whoever it was may have used one.
      [
        "one can't be placed",
        {
          ".crewhaus/sessions/.people": "",
          ".crewhaus/run/control/people/touched.jsonl": `${JSON.stringify({ v: 1, at: "2026-11-20T00:00:00.000Z", session: B })}\n`,
          [`.crewhaus/sessions/${A}.jsonl`]: `${JSON.stringify(sub)}\n`,
        },
        true,
      ],
    ];
    for (const [name, put, isLost] of cases) {
      const dir = harness();
      await writingAs(A, () => goals(dir).writeGoal({ title: "g" }));
      rmSync(join(goals(dir).dir(), "writers.jsonl"));
      for (const [rel, text] of Object.entries(put)) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), text);
      }
      const logs = [join(dir, ".crewhaus", "sessions"), join(dir, "chats")].filter(existsSync);
      const by = isLost ? { title: [UNNAMED], source: [UNNAMED] } : undefined;
      expect([name, (await adopted(dir, logs)).writtenIn]).toEqual([name, by]);
    }
  });

  test("where the folders of its logs can't all be read, only when the harness holds people records", async () => {
    /** The usual folder is a link to one outside the harness. */
    const linked = (dir: string, isMarked: boolean): void => {
      const away = harness();
      if (isMarked) writeFileSync(join(away, ".people"), "");
      symlinkSync(away, join(dir, ".crewhaus", "sessions"));
    };
    const cases: readonly (readonly [string, (dir: string) => void, boolean])[] = [
      ["no profile was used", () => {}, false],
      ["nor was one, and the logs are behind a link", (dir) => linked(dir, false), false],
      [
        "the logs lead nowhere",
        (dir) => symlinkSync(join(dir, "gone"), join(dir, ".crewhaus", "sessions")),
        false,
      ],
      [
        "a record of who did",
        (dir) => mkdirSync(join(dir, ".crewhaus/run/control/people"), { recursive: true }),
        true,
      ],
      [
        "the mark alone",
        (dir) => {
          mkdirSync(join(dir, ".crewhaus", "sessions"));
          writeFileSync(join(dir, ".crewhaus", "sessions", ".people"), "");
        },
        true,
      ],
      ["the mark alone, behind a link", (dir) => linked(dir, true), true],
    ];
    for (const [name, prepare, isLost] of cases) {
      const dir = harness();
      await goals(dir).writeGoal({ title: "g" });
      prepare(dir);
      const store = openWorkStore(dir);
      const read = continuityGoalSource(
        dir,
        "notes",
        "goal-0001",
        () => undefined,
        () => [],
      );
      const from = { kind: "continuity-goal", ref: "goal-0001" } as const;
      const item = ok(await store.adopt(from, read, PERSON));
      const by = isLost ? { title: [UNNAMED], source: [UNNAMED] } : undefined;
      expect([name, raw(dir, item.id, 1).writtenIn]).toEqual([name, by]);
    }
  });
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a goal nobody is on record for goes by the folder a setting names, and by one that can't be looked in",
  async () => {
    const usualOf = (dir: string) => join(dir, ".crewhaus", "sessions");
    /** The usual folder leads nowhere, and no record is left of who used a profile. */
    const nowhere = (dir: string) => symlinkSync(join(dir, "gone"), usualOf(dir));
    const cases: readonly (readonly [string, (dir: string) => string, boolean])[] = [
      [
        "the mark is in the folder a setting names",
        (dir) => {
          nowhere(dir);
          mkdirSync(join(dir, "chats"));
          writeFileSync(join(dir, "chats", ".people"), "");
          return join(dir, "chats");
        },
        true,
      ],
      [
        "that folder has none",
        (dir) => {
          nowhere(dir);
          mkdirSync(join(dir, "chats"));
          return join(dir, "chats");
        },
        false,
      ],
      [
        "that folder is not there",
        (dir) => {
          nowhere(dir);
          return join(dir, "chats");
        },
        false,
      ],
      [
        "the usual folder can't be looked in",
        (dir) => {
          mkdirSync(usualOf(dir), { mode: 0o000 });
          return harness();
        },
        true,
      ],
    ];
    for (const [name, prepare, isLost] of cases) {
      const dir = harness();
      const store = createContinuityStore({
        specName: "notes",
        rootDir: join(dir, ".crewhaus", "state"),
      });
      await store.writeGoal({ title: "g" });
      const named = prepare(dir);
      try {
        const places = () => [named, usualOf(dir)];
        const read = continuityGoalSource(dir, "notes", "goal-0001", () => undefined, places);
        const from = { kind: "continuity-goal", ref: "goal-0001" } as const;
        const item = ok(await openWorkStore(dir).adopt(from, read, PERSON));
        const by = isLost ? { title: [UNNAMED], source: [UNNAMED] } : undefined;
        expect([name, raw(dir, item.id, 1).writtenIn]).toEqual([name, by]);
      } finally {
        if (name.startsWith("the usual")) chmodSync(usualOf(dir), 0o700);
      }
    }
  },
);

describe("a revision without the words of some conversations", () => {
  test("loses them in each revision that has them, whoever edited them, and keeps another's", async () => {
    const dir = harness();
    const store = openWorkStore(dir);
    const wi = ok(await store.propose(PROPOSAL, by(A))).id;
    const mine = { goal: "Dates parse. Mine.", acceptance: ["Mine."], note: "a person's" };
    ok(await store.update(wi, { expect: 1, ...mine }, PERSON));
    ok(await store.update(wi, { expect: 2, note: "used" }, by(A)));
    ok(await store.update(wi, { expect: 3, note: "plain" }, by(B)));
    for (let rev = 1; rev <= 4; rev += 1) {
      const left = withoutWordsOf(raw(dir, wi, rev), goes(A));
      expect([rev, left.removed]).toEqual([rev, true]);
      const text = JSON.stringify(left.revision);
      expect(text).not.toMatch(/Fix the import|Dates parse|Imports fail|"used"/);
      expect(text).not.toContain(A);
      expect(left.revision).toMatchObject({ wi, rev, title: "Left out of this copy", kind: "fix" });
      // A person added to the used one's goal, and wrote the criteria alone.
      expect([left.revision.goal, left.revision.acceptance]).toEqual([
        undefined,
        rev === 1 ? undefined : ["Mine."],
      ]);
      writeFileSync(fileOf(dir, wi, rev), `${JSON.stringify(left.revision)}\n`);
    }
    expect(raw(dir, wi, 4).notes?.map(({ text }) => text)).toEqual(["a person's", "plain"]);
    expect(raw(dir, wi, 4).writtenIn).toBeUndefined();
    // It loads, and a person can go on with it.
    ok(await store.update(wi, { expect: 4, title: "Fix it again" }, PERSON));
    expect(store.revision(wi, 5)).toMatchObject({ title: "Fix it again", acceptance: ["Mine."] });
  });

  test("a source keeps its kind, and an excerpt goes", () => {
    const given = {
      title: "T",
      source: { kind: "github-issue", ref: "o/r#1", url: "https://example.test/1" },
      sourceExcerpt: "words",
      fieldOrigins: { title: "api", source: "mcp", excerpt: "mcp" },
      writtenIn: { source: [A], excerpt: [B, A] },
    };
    const before = JSON.stringify(given);
    expect(withoutWordsOf(given, goes(A)).revision as object).toEqual({
      title: "T",
      source: { kind: "github-issue" },
      fieldOrigins: { title: "api" },
    });
    expect(JSON.stringify(given)).toBe(before);
  });

  test("is the very same object when none of its words go, noted or not", () => {
    for (const given of [
      { title: "T", notes: [{ text: "n" }], fieldOrigins: {} },
      { title: "T", writtenIn: { title: [B] }, notes: [{ text: "n", writtenIn: [B] }] },
      { title: "T", notes: "none" },
    ]) {
      const left = withoutWordsOf(given, goes(A));
      expect([left.revision === given, left.removed]).toEqual([true, false]);
    }
  });

  test("a note the store does not write keeps no words", () => {
    const words = { title: "T", goal: "G", fieldOrigins: { title: "api", goal: "api" } };
    const gone = { title: "Left out of this copy", fieldOrigins: {} };
    for (const writtenIn of ["x", null, [A], { words: [B] }]) {
      const left = withoutWordsOf({ ...words, writtenIn }, goes());
      expect([writtenIn, left.revision as object]).toEqual([writtenIn, gone]);
    }
    for (const entry of [[], B, ["x"], [B, 1], null]) {
      const left = withoutWordsOf(
        { ...words, writtenIn: { goal: entry }, notes: [{ text: "n", writtenIn: entry }] },
        goes(),
      );
      expect([entry, left.revision as object]).toEqual([
        entry,
        { title: "T", fieldOrigins: { title: "api" }, notes: [] },
      ]);
    }
  });

  test("a note the store does not write is read as one nobody can name, and an edit carries that on", async () => {
    const dir = harness();
    const store = openWorkStore(dir);
    const wi = ok(await store.create({ title: "T", goal: "G", kind: "fix" }, PERSON)).id;
    writeFileSync(
      fileOf(dir, wi, 1),
      JSON.stringify({ ...raw(dir, wi, 1), writtenIn: "x", notes: [{ text: "n", writtenIn: 1 }] }),
    );
    ok(await store.update(wi, { expect: 1, title: "U" }, PERSON));
    expect(raw(dir, wi, 2)).toMatchObject({
      writtenIn: { goal: [UNNAMED], title: [UNNAMED] },
      notes: [{ writtenIn: [UNNAMED] }],
    });
  });
});
