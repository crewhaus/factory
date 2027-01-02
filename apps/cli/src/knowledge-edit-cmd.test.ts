/**
 * The knowledge-editing verbs, against temp harness directories with an
 * injected clock and confirm: each verb's happy path, and every refusal.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContinuityStore, withScopeLocks } from "@crewhaus/continuity-store";
import { mintId } from "@crewhaus/control-contract";
import { appendTouchedRow } from "@crewhaus/control-records";
import { type ParsedArgs, parseArgs } from "@crewhaus/infra-utils";
import { retireLesson } from "@crewhaus/knowledge-index";
import { createMemoryStore } from "@crewhaus/memory-store";
import { createWikiStore } from "@crewhaus/wiki-store";
import * as SCHEMAS from "./arg-schemas";
import {
  KnowledgeEditError,
  type KnowledgeEditIo,
  lessonId,
  readRetiredLessons,
  recordLessonProvenance,
  runLessonsRetire,
  runMemoryCorrect,
  runMemoryMark,
  runStateClear,
  runStateRestoreTrash,
  runStateTrash,
  runWikiArchive,
  runWikiRollback,
  runWikiWrite,
} from "./knowledge-edit-cmd";
import { type Lesson, mergeLessons, parseLessonsMd, renderLessonsMd } from "./lessons";

let cwd: string;
let out: string[];
let asked: string[];
let answer: boolean;
const NOW = new Date("2026-11-11T12:00:00.000Z");

function io(): KnowledgeEditIo {
  return {
    cwd,
    stdout: (line) => out.push(line),
    now: () => NOW,
    confirm: async (prompt) => {
      asked.push(prompt);
      return answer;
    },
  };
}

const memArgs = (argv: string[]): ParsedArgs => parseArgs(argv, SCHEMAS.MEMORY_SCHEMA);
const wikiArgs = (argv: string[]): ParsedArgs => parseArgs(argv, SCHEMAS.WIKI_SCHEMA);
const stateArgs = (argv: string[]): ParsedArgs => parseArgs(argv, SCHEMAS.STATE_SCHEMA);
const lessonArgs = (argv: string[]): ParsedArgs => parseArgs(argv, SCHEMAS.LESSONS_SCHEMA);

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "crewhaus-knowledge-edit-"));
  out = [];
  asked = [];
  answer = true;
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function memory() {
  return createMemoryStore({ specName: "bot", rootDir: join(cwd, ".crewhaus", "memories") });
}

describe("memory correct", () => {
  test("asks, then replaces the fact and keeps the old one superseded", async () => {
    const old = await memory().remember("the office is on floor 3", ["office"]);
    const code = await runMemoryCorrect(
      memArgs(["correct", old.id, "--text", "the office is on floor 4", "--reason", "moved"]),
      io(),
    );
    expect(code).toBe(0);
    expect(asked).toHaveLength(1);
    expect(out.join("\n")).toContain("old: the office is on floor 3");
    expect(out.join("\n")).toContain("new: the office is on floor 4");
    const items = await memory().list();
    expect(items.find((i) => i.entry.id === old.id)?.status).toBe("superseded");
    const live = items.find((i) => i.status === "live");
    expect(live?.entry.text).toBe("the office is on floor 4");
    expect(live?.entry.provenance?.author).toEqual({ kind: "operator", via: "cli" });
  });

  test("--text-file reads the new text; a declined confirm changes nothing", async () => {
    const old = await memory().remember("x");
    writeFileSync(join(cwd, "fix.txt"), "y\n");
    answer = false;
    await runMemoryCorrect(
      memArgs(["correct", old.id, "--text-file", "fix.txt", "--reason", "r"]),
      io(),
    );
    expect(out.at(-1)).toBe("[memory] nothing changed");
    expect(await memory().size()).toBe(1);
    answer = true;
    await runMemoryCorrect(
      memArgs(["correct", old.id, "--text-file", "fix.txt", "--reason", "r", "--yes"]),
      io(),
    );
    expect((await memory().list()).find((i) => i.status === "live")?.entry.text).toBe("y");
  });

  test("refusals: a non-live id, a missing reason, both text flags, neither, a bad id", async () => {
    const old = await memory().remember("x");
    await memory().forget(old.id);
    await expect(
      runMemoryCorrect(memArgs(["correct", old.id, "--text", "y", "--reason", "r", "--yes"]), io()),
    ).rejects.toThrow(`${old.id} is superseded`);
    const live = await memory().remember("z");
    await expect(
      runMemoryCorrect(memArgs(["correct", live.id, "--text", "y"]), io()),
    ).rejects.toThrow("--reason");
    await expect(
      runMemoryCorrect(
        memArgs(["correct", live.id, "--text", "y", "--text-file", "f", "--reason", "r"]),
        io(),
      ),
    ).rejects.toThrow("exactly one of --text or --text-file");
    await expect(
      runMemoryCorrect(memArgs(["correct", live.id, "--reason", "r"]), io()),
    ).rejects.toThrow("exactly one of --text or --text-file");
    await expect(
      runMemoryCorrect(memArgs(["correct", "fact-1", "--text", "y", "--reason", "r"]), io()),
    ).rejects.toBeInstanceOf(KnowledgeEditError);
    await expect(
      runMemoryCorrect(
        memArgs(["correct", "mem_0000000000000000", "--text", "y", "--reason", "r"]),
        io(),
      ),
    ).rejects.toThrow("no fact mem_0000000000000000");
  });
});

describe("memory mark", () => {
  test("marks and unmarks; refuses both flags and an unknown id", async () => {
    const e = await memory().remember("Dana's birthday is in June");
    await runMemoryMark(memArgs(["mark", e.id, "--personal"]), io());
    expect((await memory().list())[0]?.category).toBe("person");
    await runMemoryMark(memArgs(["mark", e.id, "--not-personal"]), io());
    expect((await memory().list())[0]?.category).toBeUndefined();
    await expect(
      runMemoryMark(memArgs(["mark", e.id, "--personal", "--not-personal"]), io()),
    ).rejects.toThrow("exactly one of --personal or --not-personal");
    await expect(
      runMemoryMark(memArgs(["mark", "mem_0000000000000000", "--personal"]), io()),
    ).rejects.toThrow("no fact");
  });
});

describe("wiki write, archive and rollback", () => {
  const wiki = () => createWikiStore({ specName: "bot", rootDir: join(cwd, ".crewhaus", "wiki") });

  test("--expect 0 creates, named by crewhaus.yaml; a person's version carries author", async () => {
    writeFileSync(join(cwd, "crewhaus.yaml"), "name: bot\n");
    writeFileSync(join(cwd, "faq.md"), "Refunds take 30 days.\n");
    expect(
      await runWikiWrite(
        wikiArgs(["write", "faq", "--body-file", "faq.md", "--expect", "0", "--title", "FAQ"]),
        io(),
      ),
    ).toBe(0);
    const a = await wiki().get("faq");
    expect(a?.version).toBe(1);
    expect(a?.author).toEqual({ kind: "operator", via: "cli" });
    writeFileSync(join(cwd, "faq.md"), "Refunds take 14 days.\n");
    expect(
      await runWikiWrite(
        wikiArgs(["write", "faq", "--body-file", "faq.md", "--expect", "1"]),
        io(),
      ),
    ).toBe(0);
    expect((await wiki().get("faq"))?.title).toBe("FAQ");
    expect((await wiki().get("faq"))?.version).toBe(2);
  });

  test("a stale --expect prints the current version and exits 1; a create needs a title", async () => {
    await wiki().write({ slug: "faq", title: "FAQ", body: "v1" });
    await wiki().write({ slug: "faq", title: "FAQ", body: "v2", expectedVersion: 1 });
    writeFileSync(join(cwd, "faq.md"), "mine\n");
    expect(
      await runWikiWrite(
        wikiArgs(["write", "faq", "--body-file", "faq.md", "--expect", "1"]),
        io(),
      ),
    ).toBe(1);
    expect(out.join("\n")).toContain('"faq" is at version 2, not 1');
    expect(out.join("\n")).toContain("--expect 2");
    expect((await wiki().get("faq"))?.body).toBe("v2");
    await expect(
      runWikiWrite(wikiArgs(["write", "new", "--body-file", "faq.md", "--expect", "0"]), io()),
    ).rejects.toThrow("--title");
    await expect(
      runWikiWrite(wikiArgs(["write", "faq", "--body-file", "faq.md"]), io()),
    ).rejects.toThrow("--expect");
  });

  test("archive and --undo change the status only; a stale version exits 1", async () => {
    await wiki().write({ slug: "faq", title: "FAQ", body: "keep these bytes" });
    expect(await runWikiArchive(wikiArgs(["archive", "faq", "--expect", "1"]), io())).toBe(0);
    expect((await wiki().get("faq"))?.status).toBe("archived");
    expect((await wiki().get("faq"))?.body).toBe("keep these bytes");
    expect((await wiki().get("faq"))?.version).toBe(1);
    expect(
      await runWikiArchive(wikiArgs(["archive", "faq", "--expect", "1", "--undo"]), io()),
    ).toBe(0);
    expect((await wiki().get("faq"))?.status).toBe("published");
    expect(await runWikiArchive(wikiArgs(["archive", "faq", "--expect", "4"]), io())).toBe(1);
  });

  test("rollback writes a new version with an older text; refusals name what is there", async () => {
    await wiki().write({ slug: "faq", title: "FAQ one", body: "first", tags: ["t"] });
    await wiki().write({ slug: "faq", title: "FAQ two", body: "second", expectedVersion: 1 });
    expect(
      await runWikiRollback(wikiArgs(["rollback", "faq", "--to", "1", "--expect", "2"]), io()),
    ).toBe(0);
    const now = await wiki().get("faq");
    expect([now?.version, now?.title, now?.body, now?.tags]).toEqual([
      3,
      "FAQ one",
      "first",
      ["t"],
    ]);
    expect(now?.author).toEqual({ kind: "operator", via: "cli" });
    await expect(
      runWikiRollback(wikiArgs(["rollback", "faq", "--to", "9", "--expect", "3"]), io()),
    ).rejects.toThrow('"faq" has no v9');
    await expect(
      runWikiRollback(wikiArgs(["rollback", "faq", "--to", "3", "--expect", "3"]), io()),
    ).rejects.toThrow("already at v3");
    expect(
      await runWikiRollback(wikiArgs(["rollback", "faq", "--to", "1", "--expect", "2"]), io()),
    ).toBe(1);
  });

  test("a version written in a conversation that used a person's profile is not one to go back to", async () => {
    const [noted, plain] = ["sess_00000000000000a1", "sess_00000000000000a2"];
    const write = (body: string, version: number, sessionId: string) =>
      wiki().write({
        slug: "faq",
        title: "FAQ",
        body,
        createdBy: { sessionId },
        ...(version > 1 ? { expectedVersion: version - 1 } : {}),
      });
    await write("Sam opens at eight", 1, noted);
    await write("We open at nine", 2, plain);
    const written = await appendTouchedRow(
      cwd,
      {
        at: NOW.toISOString(),
        session: noted,
        grant: mintId("pgr"),
        rev: 1,
        slot: "asker",
        purpose: "communication",
        domains: ["work"],
        claims: 1,
      },
      { sessionRoot: join(cwd, ".crewhaus", "sessions") },
    );
    expect(written).toBe(true);
    const back = (to: number, expected: number) =>
      runWikiRollback(
        wikiArgs(["rollback", "faq", "--to", String(to), "--expect", String(expected)]),
        io(),
      );
    await expect(back(1, 2)).rejects.toThrow(
      'wiki rollback: "faq" has no v1; there is no version it can go back to',
    );
    expect(await wiki().get("faq")).toMatchObject({ version: 2, body: "We open at nine" });
    for (const [body, version] of [
      ["We open at ten", 3],
      ["We open at eleven", 4],
      ["We open at noon", 5],
    ] as const) {
      await write(body, version, plain);
    }
    await expect(back(1, 5)).rejects.toThrow("the versions it can go back to are v2 to v4");
    expect(out).toEqual([]);
    expect(await back(2, 5)).toBe(0);
    expect((await wiki().get("faq"))?.body).toBe("We open at nine");
  });

  test("nor is a version that says a conversation wrote it and not which, where one used a profile", async () => {
    const [noted, plain] = ["sess_00000000000000a1", "sess_00000000000000a2"];
    for (const [n, body] of ["Sam opens at eight", "We open at nine"].entries()) {
      await wiki().write({
        slug: "faq",
        title: "FAQ",
        body,
        createdBy: { sessionId: plain },
        ...(n > 0 ? { expectedVersion: n } : {}),
      });
    }
    const file = join(wiki().path(), "versions", "faq", "1.md");
    const text = readFileSync(file, "utf8");
    const back = (expected: number) =>
      runWikiRollback(
        wikiArgs(["rollback", "faq", "--to", "1", "--expect", String(expected)]),
        io(),
      );
    writeFileSync(file, text.replace(/createdBy:\n {2}sessionId: .*/, "createdBy:"));
    expect(readFileSync(file, "utf8")).not.toBe(text);
    expect(await back(2)).toBe(0);
    const use = { at: NOW.toISOString(), session: noted, grant: mintId("pgr"), rev: 1 };
    const why = { slot: "asker", purpose: "communication", domains: ["work"], claims: 1 };
    const places = { sessionRoot: join(cwd, ".crewhaus", "sessions") };
    expect(await appendTouchedRow(cwd, { ...use, ...why }, places)).toBe(true);
    await expect(back(3)).rejects.toThrow('"faq" has no v1; the versions it can go back to are v2');
    expect((await wiki().get("faq"))?.version).toBe(3);
  });

  test("a sub-agent's version is judged by the logs of the folder the harness keeps them in", async () => {
    const [noted, child] = ["sess_00000000000000a1", "sess_00000000000000a3"];
    await wiki().write({
      slug: "faq",
      title: "FAQ",
      body: "Sam opens at eight",
      createdBy: { sessionId: child },
    });
    await wiki().write({ slug: "faq", title: "FAQ", body: "We open at nine", expectedVersion: 1 });
    writeFileSync(join(cwd, ".env"), "CREWHAUS_SESSION_DIR=data/sessions\n");
    mkdirSync(join(cwd, "data", "sessions"), { recursive: true });
    const start = { kind: "sub_agent_start", payload: { childSessionId: child } };
    const named = join(cwd, "data", "sessions", `${noted}.jsonl`);
    writeFileSync(named, `${JSON.stringify(start)}\n`);
    const written = await appendTouchedRow(
      cwd,
      {
        at: NOW.toISOString(),
        session: noted,
        grant: mintId("pgr"),
        rev: 1,
        slot: "asker",
        purpose: "communication",
        domains: ["work"],
        claims: 1,
      },
      { sessionRoot: join(cwd, ".crewhaus", "sessions") },
    );
    expect(written).toBe(true);
    await expect(
      runWikiRollback(wikiArgs(["rollback", "faq", "--to", "1", "--expect", "2"]), io()),
    ).rejects.toThrow('"faq" has no v1; there is no version it can go back to');
    expect((await wiki().get("faq"))?.version).toBe(2);
    // The log stayed in the usual folder, which then leads to one outside.
    const usual = join(cwd, ".crewhaus", "sessions");
    const away = mkdtempSync(join(tmpdir(), "knowledge-edit-away-"));
    try {
      for (const leave of [
        () => {
          mkdirSync(usual, { recursive: true });
          renameSync(named, join(usual, `${noted}.jsonl`));
        },
        () => {
          rmSync(usual, { recursive: true });
          symlinkSync(away, usual, "junction");
        },
      ]) {
        leave();
        await expect(
          runWikiRollback(wikiArgs(["rollback", "faq", "--to", "1", "--expect", "2"]), io()),
        ).rejects.toThrow('"faq" has no v1; there is no version it can go back to');
        expect((await wiki().get("faq"))?.version).toBe(2);
      }
    } finally {
      rmSync(away, { recursive: true, force: true });
    }
  });
});

describe("state clear, trash and restore --trash", () => {
  const store = () =>
    createContinuityStore({ specName: "bot", rootDir: join(cwd, ".crewhaus", "state") });

  test("without --yes it lists, prints the command, and moves nothing", async () => {
    await store().writeFocus("ship it");
    await store().createPlan({ title: "p", steps: ["a"] });
    expect(await runStateClear(stateArgs(["clear", "--scope", "all"]), io())).toBe(0);
    const text = out.join("\n");
    expect(text).toContain(".crewhaus/state/bot/focus.md");
    expect(text).toContain("They stay in the trash until 2026-11-18");
    expect(text).toMatch(/crewhaus state clear --scope all --spec bot --yes --expect [0-9a-f]{64}/);
    expect(existsSync(join(cwd, ".crewhaus", "state", "bot", "focus.md"))).toBe(true);
    expect(existsSync(join(cwd, ".crewhaus", "trash"))).toBe(false);
  });

  test("--yes with the printed fingerprint clears; a stale one moves nothing and exits 1", async () => {
    await store().writeFocus("ship it");
    await runStateClear(stateArgs(["clear", "--scope", "focus"]), io());
    const fp = /--expect ([0-9a-f]{64})/.exec(out.join("\n"))?.[1] as string;
    await store().writeFocus("changed since the listing");
    out = [];
    expect(
      await runStateClear(stateArgs(["clear", "--scope", "focus", "--yes", "--expect", fp]), io()),
    ).toBe(1);
    expect(out.join("\n")).toContain("Nothing was moved");
    expect(existsSync(join(cwd, ".crewhaus", "state", "bot", "focus.md"))).toBe(true);
    out = [];
    expect(await runStateClear(stateArgs(["clear", "--scope", "focus", "--yes"]), io())).toBe(0);
    expect(existsSync(join(cwd, ".crewhaus", "state", "bot", "focus.md"))).toBe(false);
    const stamp = /--trash (\S+)/.exec(out.join("\n"))?.[1] as string;

    out = [];
    await runStateTrash(stateArgs(["trash"]), io());
    expect(out[0]).toContain(stamp);
    await runStateRestoreTrash(stateArgs(["restore", "--trash", stamp]), io());
    expect(readFileSync(join(cwd, ".crewhaus", "state", "bot", "focus.md"), "utf8")).toContain(
      "changed since the listing",
    );
  });

  test("a restore while another writer holds the state says so, and moves nothing", async () => {
    await store().writeFocus("ship it");
    await runStateClear(stateArgs(["clear", "--scope", "focus", "--yes"]), io());
    const stamp = /--trash (\S+)/.exec(out.join("\n"))?.[1] as string;
    const restore = () => runStateRestoreTrash(stateArgs(["restore", "--trash", stamp]), io());
    const focus = "state/bot/focus.md";
    await withScopeLocks(join(cwd, ".crewhaus"), [focus], async () => {
      const refused = await restore().catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(KnowledgeEditError);
      expect((refused as Error).message).toMatch(/^state restore: .*lock/);
    });
    expect(existsSync(join(cwd, ".crewhaus", focus))).toBe(false);
    expect(await restore()).toBe(0);
    expect(existsSync(join(cwd, ".crewhaus", focus))).toBe(true);
  }, 20_000); // waits for a lock

  test("nothing is cleared into a trash behind a link, and what can't go back says why in the list", async () => {
    await store().writeFocus("ship it");
    const focus = join(cwd, ".crewhaus", "state", "bot", "focus.md");
    const trash = join(cwd, ".crewhaus", "trash");
    symlinkSync(cwd, trash);
    const clear = () => runStateClear(stateArgs(["clear", "--scope", "focus", "--yes"]), io());
    await expect(clear()).rejects.toThrow(KnowledgeEditError);
    expect(existsSync(focus)).toBe(true);
    rmSync(trash);
    expect(await clear()).toBe(0);
    out = [];
    await runStateTrash(stateArgs(["trash"]), io());
    expect(out.join("\n")).not.toContain("can't be restored");
    await store().writeFocus("since");
    out = [];
    await runStateTrash(stateArgs(["trash"]), io());
    expect(out.join("\n")).toContain("can't be restored now");
  });

  test("refusals: a bad scope, no working memory, a bad session, a bad stamp; an empty trash says why", async () => {
    await expect(runStateClear(stateArgs(["clear", "--scope", "kv"]), io())).rejects.toThrow(
      "--scope must be one of",
    );
    await expect(runStateClear(stateArgs(["clear", "--scope", "all"]), io())).rejects.toThrow(
      "no working memory",
    );
    await store().writeFocus("x");
    await expect(
      runStateClear(stateArgs(["clear", "--scope", "all", "--session", "s1"]), io()),
    ).rejects.toThrow("not a session id");
    await runStateTrash(stateArgs(["trash"]), io());
    expect(out.at(-1)).toContain("the trash is empty");
    await expect(
      runStateRestoreTrash(stateArgs(["restore", "--trash", "yesterday"]), io()),
    ).rejects.toThrow("invalid trash timestamp");
  });
});

describe("lessons retire and update provenance", () => {
  const lessons: Lesson[] = [
    { key: "avoid — x", text: "avoid — X", kind: "correction" },
    { key: "watch out: y.", text: "Watch out: Y.", kind: "failure-fix" },
  ];

  test("retire removes the lesson, keeps a record, and update never re-adds it", async () => {
    writeFileSync(join(cwd, "LESSONS.md"), renderLessonsMd(lessons, "# My notes"));
    const id = lessonId(lessons[0] as Lesson);
    expect(id).toMatch(/^l[0-9a-f]{16}$/);
    await runLessonsRetire(lessonArgs(["retire", id, "--reason", "it was wrong"]), io());
    const after = parseLessonsMd(readFileSync(join(cwd, "LESSONS.md"), "utf8"));
    expect(after.preamble).toBe("# My notes");
    expect(after.lessons.map((l) => l.text)).toEqual(["Watch out: Y."]);
    const record = JSON.parse(
      readFileSync(join(cwd, ".crewhaus", "lessons", "retired.jsonl"), "utf8").trim(),
    );
    expect(record).toEqual({ v: 1, at: NOW.toISOString(), lesson: id, reason: "it was wrong" });
    // What `lessons update` does with the retired set: the lesson does not come back.
    const retired = readRetiredLessons(cwd);
    const fresh = lessons.filter((l) => !retired.has(lessonId(l)));
    expect(mergeLessons(after.lessons, fresh).map((l) => l.text)).toEqual(["Watch out: Y."]);
  });

  test("Home retires a lesson to the same file and the same record", async () => {
    const files = (dir: string) => [
      readFileSync(join(dir, "LESSONS.md"), "utf8"),
      readFileSync(join(dir, ".crewhaus", "lessons", "retired.jsonl"), "utf8"),
    ];
    const other = mkdtempSync(join(tmpdir(), "crewhaus-knowledge-edit-"));
    try {
      for (const each of lessons) {
        for (const dir of [cwd, other]) {
          writeFileSync(join(dir, "LESSONS.md"), renderLessonsMd(lessons, "# My notes"));
          rmSync(join(dir, ".crewhaus"), { recursive: true, force: true });
        }
        const id = lessonId(each);
        await runLessonsRetire(lessonArgs(["retire", id, "--reason", "it was wrong"]), io());
        const at = NOW.toISOString();
        expect(retireLesson(other, id, { at, reason: "it was wrong" })).toEqual({ ok: true });
        expect(files(other)).toEqual(files(cwd));
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  test("an unknown lesson id is refused, listing the ids there are", async () => {
    writeFileSync(join(cwd, "LESSONS.md"), renderLessonsMd(lessons));
    const err = await runLessonsRetire(lessonArgs(["retire", "l0000000000000000"]), io()).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(KnowledgeEditError);
    expect((err as Error).message).toContain("no lesson l0000000000000000");
    expect((err as Error).message).toContain(lessonId(lessons[1] as Lesson));
    await expect(runLessonsRetire(lessonArgs(["retire", "lesson-1"]), io())).rejects.toThrow(
      "not a lesson id",
    );
  });

  test("provenance records the sessions and turns of each new lesson, ids only", () => {
    recordLessonProvenance(
      cwd,
      [
        {
          ...(lessons[0] as Lesson),
          sources: {
            sessions: ["sess_00000000000000a1"],
            turns: [{ sessionId: "sess_00000000000000a1", turnNumber: 2 }],
          },
        },
        { ...(lessons[1] as Lesson), sources: { sessions: ["sess_00000000000000b2"] } },
      ],
      () => NOW,
    );
    const lines = readFileSync(join(cwd, ".crewhaus", "lessons", "provenance.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines).toEqual([
      {
        v: 1,
        at: NOW.toISOString(),
        lesson: lessonId(lessons[0] as Lesson),
        kind: "correction",
        sessions: ["sess_00000000000000a1"],
        turns: [{ sessionId: "sess_00000000000000a1", turnNumber: 2 }],
      },
      {
        v: 1,
        at: NOW.toISOString(),
        lesson: lessonId(lessons[1] as Lesson),
        kind: "failure-fix",
        sessions: ["sess_00000000000000b2"],
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain("avoid");
  });
});

describe("what Home's search index is told", () => {
  test("a verb that changed something says so once; a refusal, a dry run and a read say nothing", async () => {
    let told = 0;
    const telling = (): KnowledgeEditIo => ({
      ...io(),
      changed: () => {
        told += 1;
      },
    });
    const toldBy = async (run: () => Promise<unknown>): Promise<number> => {
      const before = told;
      await run();
      return told - before;
    };
    const fact = await memory().remember("the office is on floor 3");
    const correct = ["correct", fact.id, "--text", "floor 4", "--reason", "moved"];
    answer = false;
    expect(await toldBy(() => runMemoryCorrect(memArgs(correct), telling()))).toBe(0);
    answer = true;
    expect(await toldBy(() => runMemoryCorrect(memArgs(correct), telling()))).toBe(1);
    const live = (await memory().list()).find((i) => i.status === "live")?.entry.id as string;
    const mark = memArgs(["mark", live, "--personal"]);
    expect(await toldBy(() => runMemoryMark(mark, telling()))).toBe(1);

    writeFileSync(join(cwd, "page.md"), "Open at eight.\n");
    const write = (expect: string) =>
      wikiArgs([
        "write",
        "hours",
        "--body-file",
        "page.md",
        "--title",
        "Hours",
        "--expect",
        expect,
      ]);
    writeFileSync(join(cwd, "crewhaus.yaml"), "name: bot\ntarget: cli\n");
    expect(await toldBy(() => runWikiWrite(write("0"), telling()))).toBe(1);
    expect(await toldBy(() => runWikiWrite(write("7"), telling()))).toBe(0);
    const archive = wikiArgs(["archive", "hours", "--expect", "1"]);
    expect(await toldBy(() => runWikiArchive(archive, telling()))).toBe(1);

    const state = createContinuityStore({
      specName: "bot",
      rootDir: join(cwd, ".crewhaus", "state"),
    });
    await state.writeFocus("finish the report");
    const clear = (more: string[]) => stateArgs(["clear", "--scope", "focus", ...more]);
    expect(await toldBy(() => runStateClear(clear([]), telling()))).toBe(0);
    expect(await toldBy(() => runStateClear(clear(["--yes"]), telling()))).toBe(1);
    expect(await toldBy(() => runStateTrash(stateArgs(["trash"]), telling()))).toBe(0);
  });
});
