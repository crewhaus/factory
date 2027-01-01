/**
 * The record of which conversation wrote each file of a scope's working state: what a write
 * notes and when, and what of it goes into the trash and comes back.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trashHolding } from "./erasure";
import {
  type ContinuityStoreOptions,
  createContinuityStore,
  restoreBlockedBy,
  restoreFromTrash,
} from "./index";
import {
  UNNAMED_SESSION,
  WRITERS_FILE,
  WRITERS_MAX_BYTES,
  isWritersRecord,
  noteWriter,
  readWriters,
  restoredWriters,
  rowsForSnapshot,
  stateScopeOf,
  writersForCopy,
  writersOf,
  writingAs,
} from "./writers";

const [A, B] = ["sess_00000000000000a1", "sess_00000000000000b2"] as const;
let dir: string; // the .crewhaus directory
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "continuity-writers-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const scope = (): string => join(dir, "state", "bot");
const record = (): string => join(scope(), WRITERS_FILE);
const rows = (at = record()): unknown[] =>
  readFileSync(at, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
const store = (over: Partial<ContinuityStoreOptions> = {}) =>
  createContinuityStore({ specName: "bot", rootDir: join(dir, "state"), ...over });
const now = (file: string): readonly string[] => writersOf(scope(), file);

describe("a write notes the conversation it is made in", () => {
  test("once for each file and conversation, in a file of its own mode", async () => {
    const s = store();
    for (const session of [A, B, A]) await writingAs(session, () => s.writeFocus(`by ${session}`));
    expect(rows()).toEqual([
      { v: 1, file: "focus", session: A, new: true },
      { v: 1, file: "focus", session: B },
    ]);
    if (process.platform !== "win32") expect(statSync(record()).mode & 0o777).toBe(0o600);
  });

  test("each of the store's writes does, a plan by its id and with no word of its title", async () => {
    const s = store();
    await writingAs(A, async () => {
      await s.createPlan({ title: "Call Morgan", steps: ["one"] });
      await s.writeGoal({ title: "Morgan is happy" });
    });
    expect([now("plan-0001"), now("focus"), now("goals")]).toEqual([[A], [A], [A]]);
    await writingAs(B, async () => {
      await s.addStep("plan-0001", "two");
      await s.updateGoal("goal-0001", { current: 1 });
      await s.setActivePlan(null);
    });
    expect([now("plan-0001"), now("focus"), now("goals")]).toEqual([
      [A, B],
      [A, B],
      [A, B],
    ]);
    expect(readFileSync(record(), "utf8")).not.toMatch(/morgan/i);
  });

  test("and is not made when that can't be noted, with nothing written through a link", async () => {
    const s = store();
    mkdirSync(scope(), { recursive: true });
    const away = join(dir, "away.jsonl");
    writeFileSync(away, "kept\n");
    symlinkSync(away, record());
    await expect(writingAs(A, () => s.writeFocus("x"))).rejects.toThrow(/could not be noted/);
    expect([readFileSync(away, "utf8"), existsSync(join(scope(), "focus.md"))]).toEqual([
      "kept\n",
      false,
    ]);
  });

  test("before the file is written: the row is there when the write after it fails", async () => {
    const s = store();
    await writingAs(A, () => s.writeFocus("x"));
    mkdirSync(join(dir, "elsewhere"));
    symlinkSync(join(dir, "elsewhere"), join(scope(), "plans"));
    await expect(writingAs(B, () => s.createPlan({ title: "p" }))).rejects.toThrow();
    expect(now("plan-0001")).toEqual([B]);
    expect(readdirSync(join(dir, "elsewhere"))).toEqual([]);
  });

  test("a person's write names nobody, a store's own conversation does, and a run's is noted as nobody's", async () => {
    await store().writeFocus("mine");
    expect(existsSync(record())).toBe(false);
    await store({ sessionId: A }).writeFocus("x");
    await writingAs(B, () => store({ sessionId: A }).writeFocus("x"));
    expect(now("focus")).toEqual([A, B]);
    await store({ forRun: true }).writeGoal({ title: "g" });
    await writingAs("not an id", () => store().createPlan({ title: "p" }));
    expect([now("goals"), now("plan-0001")]).toEqual([[UNNAMED_SESSION], [UNNAMED_SESSION]]);
  });

  test("two at once keep their own conversations", async () => {
    const [one, two] = [store(), store({ specName: "other" })];
    await Promise.all([
      writingAs(A, () => one.writeFocus("a")),
      writingAs(B, () => two.writeFocus("b")),
    ]);
    expect([now("focus"), writersOf(two.dir(), "focus")]).toEqual([[A], [B]]);
  });

  test("a rendered handoff and a requirement note nobody", async () => {
    const s = store({ forRun: true });
    await writingAs(A, async () => {
      await s.appendRequirement({ text: "tabs", source: { sessionId: A, turn: 1 } });
      await s.writeHandoff();
    });
    expect(existsSync(record())).toBe(false);
  });
});

describe("a file made from nothing begins anew", () => {
  test("only who wrote it since counts, also when a person or a requirement makes it", async () => {
    const s = store();
    const cleared = async (): Promise<void> => {
      await writingAs(A, () => s.writeFocus("x"));
      expect(now("focus")).toContain(A);
      await s.clear("focus");
    };
    await cleared();
    await writingAs(B, () => s.writeFocus("y"));
    expect(now("focus")).toEqual([B]);
    await cleared();
    await s.writeFocus("mine");
    expect(now("focus")).toEqual([]);
    await cleared();
    await s.appendRequirement({ text: "tabs", source: { sessionId: B, turn: 1 } });
    expect(now("focus")).toEqual([]);
    expect(rows().at(-1)).toEqual({ v: 1, file: "focus", new: true });
  });
});

describe("the record", () => {
  const focus = (session: string | undefined, made = false) => ({ file: "focus", session, made });

  test("holds one more row a file at most once it is full, and names nobody then", () => {
    mkdirSync(scope(), { recursive: true });
    for (const [session, made] of [
      [A, true],
      [B, false],
      ["sess_00000000000000c3", false],
      ["sess_00000000000000d4", true],
    ] as const) {
      expect(noteWriter(scope(), focus(session, made), 2)).toBeUndefined();
    }
    expect(now("focus")).toEqual([A, B, UNNAMED_SESSION]);
    // Nor does it begin anew: whoever is on record still counts.
    noteWriter(scope(), focus(undefined, true), 2);
    expect(rows().length).toBe(3);
  });

  test("a damaged line, or a last one without an end, stops no write", async () => {
    const s = store();
    await writingAs(A, () => s.writeFocus("x"));
    appendFileSync(record(), '{"v":1,"file":"foc');
    await writingAs(B, () => s.writeFocus("y"));
    const lines = readFileSync(record(), "utf8").split("\n");
    expect(lines.slice(1, 3)).toEqual([
      '{"v":1,"file":"foc',
      `{"v":1,"file":"focus","session":"${B}"}`,
    ]);
    // Who wrote the file can't be told whole from it.
    expect(now("focus")).toEqual([A, B, UNNAMED_SESSION]);
  });

  test("a line of any other shape is none of its own", () => {
    mkdirSync(scope(), { recursive: true });
    for (const line of [
      '{"v":2,"file":"focus","session":"sess_00000000000000a1"}',
      '{"v":1,"file":"words","session":"sess_00000000000000a1"}',
      '{"v":1,"file":"focus","session":"somebody"}',
      '{"v":1,"file":"focus","new":false}',
      '{"v":1,"file":"focus"}',
      '{"v":1,"file":"focus","new":true,"said":"words"}',
      "[]",
      "null",
    ]) {
      writeFileSync(record(), `${line}\n`);
      expect([line, readWriters(scope())]).toEqual([
        line,
        { state: "read", rows: [], damaged: true, open: false },
      ]);
    }
  });

  test("nothing is added to one past what is read, and no write is refused for it", async () => {
    mkdirSync(scope(), { recursive: true });
    writeFileSync(record(), "");
    truncateSync(record(), WRITERS_MAX_BYTES + 1);
    await writingAs(A, () => store().writeFocus("x"));
    expect(statSync(record()).size).toBe(WRITERS_MAX_BYTES + 1);
    expect(now("focus")).toEqual([UNNAMED_SESSION]);
  });
});

test("a file of a state directory is in the scope it lies in, live, in the trash or a customer's", () => {
  const own = `state/bot/sessions/${A}`;
  for (const [rel, scope, within, isTrash] of [
    ["state/bot/focus.md", "state/bot", "focus.md", false],
    [`${own}/plans/plan-0001-x.md`, own, "plans/plan-0001-x.md", false],
    ["state/bot/sessions/other/x", "state/bot", "sessions/other/x", false],
    [`trash/T/${own}/goals.yaml`, `trash/T/${own}`, "goals.yaml", true],
    ["tenants/acme/trash/T/state/bot/a", "tenants/acme/trash/T/state/bot", "a", true],
  ] as const) {
    expect(stateScopeOf(rel)).toEqual({ scope, within, isTrash });
  }
  for (const rel of ["state/bot", "memories/bot.jsonl", "x/state/bot/focus.md"]) {
    expect([rel, stateScopeOf(rel)]).toEqual([rel, undefined]);
  }
  expect([
    isWritersRecord("trash/T/state/bot/writers.jsonl"),
    isWritersRecord("state/bot/a"),
  ]).toEqual([true, false]);
});

test("the record of a copy taken meanwhile lets no file begin anew", () => {
  const row = (over: object) => `${JSON.stringify({ v: 1, file: "focus", ...over })}\n`;
  const then = row({ session: A, new: true });
  const since = row({ session: B, new: true }) + row({ new: true }) + row({ session: B });
  expect(writersForCopy(then, then + since)).toBe(then + row({ session: B }) + row({ session: B }));
  expect(writersForCopy(then, then)).toBe(then);
  expect(writersForCopy("", "")).toBe("");
  // One that was replaced: both say who.
  expect(writersForCopy(then, row({ session: B, new: true }))).toBe(
    `${then}\n${row({ session: B })}`,
  );
  // A line cut short stays one, and a record that can't be read is none anybody can go by.
  mkdirSync(scope(), { recursive: true });
  for (const now of [`${then}{"v":1,`, undefined]) {
    writeFileSync(record(), writersForCopy(then, now));
    expect(readWriters(scope())).toMatchObject({ state: "read", damaged: true });
  }
});

describe("clear and restore", () => {
  test("a snapshot is tied to who wrote what is in it, though none of its files says it", async () => {
    const s = store();
    await writingAs(A, () => s.writeFocus("x"));
    await writingAs(B, () => s.writeGoal({ title: "g" }));
    await s.writeHandoff();
    const { ts, moved } = await s.clear("focus");
    expect(moved).toEqual(["state/bot/focus.md"]);
    expect(readFileSync(join(dir, "trash", ts, "state", "bot", "focus.md"), "utf8")).not.toContain(
      A,
    );
    expect([trashHolding(dir, [A]).stamps, trashHolding(dir, [B]).stamps]).toEqual([[ts], []]);
    // The record is no file of the snapshot.
    expect((await s.listTrash()).map(({ files }) => files)).toEqual([["state/bot/focus.md"]]);
    // A handoff is made from the rest, so it is tied to everyone.
    const all = await s.clear("all");
    expect(trashHolding(dir, [A]).stamps).toEqual([ts, all.ts].sort());
  });

  test("put back, a file is its writers' again, whoever wrote and cleared it meanwhile", async () => {
    const s = store();
    await writingAs(A, () => s.createPlan({ title: "p" }));
    const first = await s.clear("plans");
    await writingAs(B, () => s.createPlan({ title: "q" }));
    await s.clear("plans");
    expect(now("plan-0001")).toEqual([B]);
    const { restored } = await restoreFromTrash(first.ts, dir);
    expect(restored).toEqual(["state/bot/plans/plan-0001-p.md"]);
    expect(now("plan-0001")).toEqual([A]);
    expect(existsSync(join(dir, "trash", first.ts))).toBe(false);
  });

  test("a plan does not go back beside another with its id, whatever that is called", async () => {
    const s = store();
    await writingAs(A, () => s.createPlan({ title: "first" }));
    const { ts } = await s.clear("plans");
    await writingAs(B, () => s.createPlan({ title: "second" }));
    const inTheWay = "state/bot/plans/plan-0001-second.md";
    const refused = { reason: "occupied", paths: [inTheWay] };
    expect(await restoreBlockedBy(ts, dir)).toMatchObject(refused);
    await expect(s.restore(ts)).rejects.toMatchObject(refused);
    expect([now("plan-0001"), existsSync(join(dir, inTheWay))]).toEqual([[B], true]);
    expect((await s.listTrash()).map((each) => each.ts)).toEqual([ts]);
  });

  test("a file brought in beside one of its name takes nobody's place in the record", async () => {
    const s = store();
    await writingAs(A, () => s.createPlan({ title: "first" }));
    await writingAs(B, () => s.writeFocus("x"));
    const kept = join(dir, "elsewhere", "state", "bot");
    mkdirSync(kept, { recursive: true });
    const at = { live: scope(), kept };
    // Nobody is on record for it there.
    expect(restoredWriters("state/bot", at, ["plan-0001", "focus", "goals"]).rows).toEqual([]);
    const there = (file: string, session: string) =>
      `${JSON.stringify({ v: 1, file, session, new: true })}\n`;
    writeFileSync(join(kept, WRITERS_FILE), there("plan-0001", B) + there("focus", B));
    expect(
      restoredWriters("state/bot", at, ["plan-0001", "focus", "handoff", "goals"]).rows,
    ).toEqual([
      { v: 1, file: "plan-0001", session: B },
      { v: 1, file: "handoff", session: B, new: true },
    ]);
  });

  test("a file from where the record may be lost was written by somebody nobody can name", () => {
    const kept = join(dir, "elsewhere", "state", "bot");
    const at = { live: scope(), kept };
    const named = (isLost: boolean) => restoredWriters("state/bot", at, ["goals"], { isLost }).rows;
    expect(named(false)).toEqual([]);
    expect(named(true)).toEqual([{ v: 1, file: "goals", session: UNNAMED_SESSION, new: true }]);
    // One that is there says who did, and nobody for a file it does not name.
    mkdirSync(kept, { recursive: true });
    writeFileSync(
      join(kept, WRITERS_FILE),
      `${JSON.stringify({ v: 1, file: "focus", session: A })}\n`,
    );
    expect(named(true)).toEqual([]);
  });

  test("waits for who writes in a scope it puts files back to", async () => {
    const s = store();
    await writingAs(A, () => s.writeFocus("x"));
    const { ts } = await s.clear("focus");
    const lock = join(scope(), ".lock");
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, acquiredAt: "x" })}\n`);
    const quick = { waitMs: 1, pollMs: 1 };
    await expect(restoreFromTrash(ts, dir, { lock: quick })).rejects.toThrow(/lock/);
    await expect(store({ lock: quick }).restore(ts)).rejects.toThrow(/lock/);
    expect(existsSync(join(scope(), "focus.md"))).toBe(false);
    // What the other made meanwhile stays, and so does who made it.
    let asked = 0;
    const meanwhile = {
      pollMs: 1,
      // Read when the lock is asked for, once the restore has looked and found its place free.
      get waitMs(): number {
        if (asked++ === 0) {
          writeFileSync(join(scope(), "focus.md"), "another's");
          rmSync(lock);
        }
        return 60_000;
      },
    };
    const late = restoreFromTrash(ts, dir, { lock: meanwhile });
    await expect(late).rejects.toMatchObject({ reason: "occupied" });
    expect(asked).toBeGreaterThan(0);
    expect(readFileSync(join(scope(), "focus.md"), "utf8")).toBe("another's");
    expect(existsSync(lock)).toBe(false);
    rmSync(join(scope(), "focus.md"));
    expect((await restoreFromTrash(ts, dir)).restored).toEqual(["state/bot/focus.md"]);
  });

  test("the store's own restore, in a conversation's scope, does the same", async () => {
    const s = store({ scope: { kind: "session", sessionId: B } });
    await writingAs(A, () => s.writeGoal({ title: "g" }));
    const { ts } = await s.clear("goals");
    rmSync(join(s.dir(), WRITERS_FILE));
    expect((await s.restore(ts)).restored).toEqual([`state/bot/sessions/${B}/goals.yaml`]);
    expect(writersOf(s.dir(), "goals")).toEqual([A]);
  });

  test("a snapshot from before there was a record goes back, and is nobody's", async () => {
    const s = store();
    await s.writeFocus("old");
    const { ts } = await s.clear("focus");
    expect(existsSync(join(dir, "trash", ts, "state", "bot", WRITERS_FILE))).toBe(false);
    await writingAs(A, () => s.writeFocus("x"));
    await s.clear("focus");
    await restoreFromTrash(ts, dir);
    expect(now("focus")).toEqual([]);
  });

  test("what a damaged record says of its files is nobody's to name, live or in a snapshot", async () => {
    const s = store();
    await writingAs(A, () => s.writeFocus("x"));
    appendFileSync(record(), "{\n");
    expect(rowsForSnapshot(scope(), ["focus", "goals"])).toEqual([
      { v: 1, file: "focus", session: A },
      { v: 1, file: "focus", session: UNNAMED_SESSION },
      { v: 1, file: "goals", session: UNNAMED_SESSION },
    ]);
    writeFileSync(record(), "");
    await writingAs(A, () => s.writeFocus("x"));
    const { ts } = await s.clear("focus");
    appendFileSync(join(dir, "trash", ts, "state", "bot", WRITERS_FILE), "{\n");
    rmSync(record());
    await restoreFromTrash(ts, dir);
    expect(now("focus")).toEqual([A, UNNAMED_SESSION]);
  });

  test("a record that is a link is refused, and nothing goes back", async () => {
    const s = store();
    await writingAs(A, () => s.writeFocus("x"));
    const { ts } = await s.clear("focus");
    const kept = join(dir, "trash", ts, "state", "bot", WRITERS_FILE);
    const away = join(dir, "away.jsonl");
    writeFileSync(away, readFileSync(kept));
    rmSync(kept);
    symlinkSync(away, kept);
    await expect(restoreFromTrash(ts, dir)).rejects.toMatchObject({
      reason: "unsafe",
      paths: [`state/bot/${WRITERS_FILE}`],
    });
    // The live one too.
    rmSync(kept);
    rmSync(record());
    symlinkSync(away, record());
    await expect(restoreFromTrash(ts, dir)).rejects.toMatchObject({ reason: "unsafe" });
    expect(existsSync(join(scope(), "focus.md"))).toBe(false);
    expect(existsSync(join(dir, "trash", ts, "state", "bot", "focus.md"))).toBe(true);
  });

  test("into a full record, a restored file's writers go unnamed", async () => {
    const s = store();
    await writingAs(A, () => s.writeFocus("x"));
    const { ts } = await s.clear("focus");
    await writingAs(B, () => s.writeFocus("y"));
    await s.clear("focus");
    const kept = join(dir, "trash", ts, "state", "bot");
    const { rows: added } = restoredWriters("state/bot", { live: scope(), kept }, ["focus"], {
      limit: 1,
    });
    expect(added).toEqual([{ v: 1, file: "focus", session: UNNAMED_SESSION }]);
  });
});
