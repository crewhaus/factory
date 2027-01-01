/**
 * Where a harness keeps its session files, found by what is in its folders, and which
 * conversations a reader leaves out by all of them.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import * as io from "./io";
import { controlPaths } from "./paths";
import { PEOPLE_MARKER } from "./people";
import {
  conversationsLeftOut,
  leavesConversation,
  logMaySayUse,
  ownFilesLeaveOut,
  peopleHeldInHarness,
  touchedForLogsIn,
  touchedInHarness,
} from "./people-folders";
import {
  isGone,
  isLeftBehind,
  isSessionId,
  sessionFoldersWithin,
  sessionOfFile,
} from "./session-folders";
import { removeTempDirs, tempDir } from "./test-helpers";

afterAll(removeTempDirs);

const [USED, CHILD, PLAIN] = ["a1", "c1", "f1"].map((end) => `sess_00000000000000${end}`) as [
  string,
  string,
  string,
];
const START = `${JSON.stringify({ kind: "sub_agent_start", payload: { childSessionId: CHILD } })}\n`;

function put(root: string, rel: string, text = ""): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
/** A harness where a conversation used a profile; the log of what it started is in `folder`. */
function harness(root: string, folder: string): void {
  const row = { v: 1, at: "2026-11-20T00:00:00.000Z", session: USED };
  put(root, controlPaths(root).peopleTouchedFile, `${JSON.stringify(row)}\n`);
  put(root, `.crewhaus/sessions/${PEOPLE_MARKER}`);
  put(root, `.crewhaus/sessions/${PLAIN}.jsonl`);
  put(root, `${folder}/${USED}.jsonl`, START);
}
const found = ({ sessions, undetermined }: ReturnType<typeof touchedInHarness>) => [
  [...sessions].sort(),
  undetermined,
];

describe("sessionFoldersWithin", () => {
  test("finds each folder by what is in it, follows no link, and says where a mark is", () => {
    const state = tempDir();
    const rels = [`a/b/${PLAIN}.jsonl`, "c/approvals.jsonl", "d/notes.txt", `f/${PLAIN}.lock`];
    for (const rel of rels) put(state, rel);
    symlinkSync(join(state, "a"), join(state, "linked"));
    expect(sessionFoldersWithin(state)).toEqual({
      folders: ["a/b", "c"],
      marked: false,
      closed: [],
    });
    put(state, `e/${PEOPLE_MARKER}`);
    expect(sessionFoldersWithin(state)).toMatchObject({ folders: ["a/b", "c", "e"], marked: true });
    expect([sessionOfFile(`${PLAIN}.events.jsonl`), sessionOfFile("notes.txt")]).toEqual([
      PLAIN,
      undefined,
    ]);
  });

  test("a folder that is gone holds nothing", () => {
    const nowhere = join(tempDir(), "gone");
    expect(sessionFoldersWithin(nowhere)).toEqual({ folders: [], marked: false, closed: [] });
    expect(["ENOENT", "ENOTDIR", "EACCES"].map((code) => isGone({ code }))).toEqual([
      true,
      true,
      false,
    ]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a folder that is there and can't be listed is named, and leaves it untold where there is anything to tell",
    () => {
      const root = tempDir();
      const shut = join(root, ".crewhaus", "shut");
      mkdirSync(shut, { recursive: true });
      chmodSync(shut, 0o000);
      try {
        expect(sessionFoldersWithin(join(root, ".crewhaus")).closed).toEqual(["shut"]);
        expect(found(touchedInHarness(root, []))).toEqual([[], false]);
        harness(root, ".crewhaus/sessions");
        expect(found(touchedInHarness(root, []))).toEqual([[USED, CHILD], true]);
      } finally {
        chmodSync(shut, 0o700);
      }
    },
  );
});

test("the copies that rehearsals run in are no folder of the harness's logs", () => {
  const root = tempDir();
  harness(root, ".crewhaus/sessions");
  const copy = ".crewhaus/rehearsal-work/rh_1/.crewhaus/sessions";
  put(root, `${copy}/${PLAIN}.jsonl`, '{"kind":"people_projected\n');
  put(root, `${copy}/${PEOPLE_MARKER}`);
  expect(sessionFoldersWithin(join(root, ".crewhaus")).folders).toEqual(["sessions"]);
  expect(found(touchedInHarness(root, []))).toEqual([[USED, CHILD], false]);
  // Under that name in another place it is a folder like any other.
  put(root, `.crewhaus/tenants/a/rehearsal-work/${PLAIN}.jsonl`);
  expect(sessionFoldersWithin(join(root, ".crewhaus")).folders).toContain(
    "tenants/a/rehearsal-work",
  );
});

test("a conversation whose log is gone is left out by its saved summary, a customer's too", () => {
  const root = tempDir();
  const [run, kid] = ["run_00000000000000a1", "run_00000000000000c1"];
  const row = { v: 1, at: "2026-11-20T00:00:00.000Z", session: USED, run };
  put(root, controlPaths(root).peopleTouchedFile, `${JSON.stringify(row)}\n`);
  const save = (at: string, session: string, runs: unknown): void =>
    put(root, `.crewhaus/${at}sessions-index/${session}.json`, JSON.stringify({ runs }));
  save("tenants/acme/", CHILD, [{ run: kid, parent: run }]);
  save("", PLAIN, [{ run: "run_00000000000000f1" }]);
  expect(found(touchedInHarness(root, []))).toEqual([[USED, CHILD], false]);
  // One that can't be read whole is left out by itself.
  save("", PLAIN, [{ run: "" }]);
  expect(found(touchedInHarness(root, []))).toEqual([[USED, CHILD, PLAIN], false]);
  // The harness's own folder of them may be kept elsewhere and linked to.
  const index = join(root, ".crewhaus", "sessions-index");
  const kept = join(tempDir(), "kept");
  renameSync(index, kept);
  symlinkSync(kept, index);
  expect(found(touchedInHarness(root, []))).toEqual([[USED, CHILD, PLAIN], false]);
});

test("a reader asks each folder of the state, named by a setting or not", () => {
  const root = tempDir();
  harness(root, ".crewhaus/older/chats");
  const usual = join(root, ".crewhaus", "sessions");
  expect(found(touchedInHarness(root, [usual]))).toEqual([[USED, CHILD], false]);
  expect(found(touchedInHarness(join(root, ".crewhaus"), [usual], "state"))).toEqual([
    [USED, CHILD],
    false,
  ]);
});

test("a conversation's id is one spelling, and a name of another kind is nobody's", () => {
  const spellings = [
    PLAIN,
    PLAIN.toUpperCase(),
    PLAIN.replace("sess", "Sess"),
    `${PLAIN}.events`,
    `${PLAIN}.jsonl`,
    `${PLAIN}\n`,
    "",
  ];
  expect(spellings.map(isSessionId)).toEqual([true, false, false, false, false, false, false]);
  const some = { sessions: new Set([USED]), undetermined: false };
  const none = { sessions: new Set<string>(), undetermined: false };
  const asked = [USED, PLAIN, USED.toUpperCase(), "approvals"];
  expect(asked.map((id) => leavesConversation(some, id))).toEqual([true, false, true, true]);
  expect(asked.map((id) => leavesConversation(none, id))).toEqual([false, false, false, false]);
  expect(leavesConversation({ ...none, undetermined: true }, PLAIN)).toBe(true);
});

test("a lock and what a system leaves in a folder are no record", () => {
  const left = [".lock", "lock", "a.lock", ".gitkeep", ".DS_Store", "Thumbs.db", "desktop.ini"];
  expect([...left, "._focus.md", "thumbs.db"].filter((name) => !isLeftBehind(name))).toEqual([]);
  const records = ["blocks", "lock.md", "a.locked", "focus.md", ".people", "thumbs.db.md"];
  expect(records.filter(isLeftBehind)).toEqual([]);
});

describe("a tool that learns from a folder of logs", () => {
  const env = {};
  test("goes by the harness the folder is in, or by the one it runs in", () => {
    const work = tempDir();
    // Another harness inside the workspace answers for its own logs, and nothing else does.
    harness(join(work, "bots", "a"), ".crewhaus/sessions");
    const inside = join("bots", "a", ".crewhaus", "sessions");
    expect(found(touchedForLogsIn(inside, work, env))).toEqual([[USED, CHILD], false]);
    expect(found(touchedForLogsIn(".crewhaus/sessions", work, env))).toEqual([[], false]);
    // A folder of the harness it runs in, outside its state.
    const own = tempDir();
    harness(own, "logs");
    expect(found(touchedForLogsIn("logs", own, env))).toEqual([[USED, CHILD], false]);
    const elsewhere = { CREWHAUS_SESSION_DIR: "logs" };
    expect(found(touchedForLogsIn(".crewhaus/sessions", own, env))).toEqual([[USED], false]);
    expect(found(touchedForLogsIn(".crewhaus/sessions", own, elsewhere))).toEqual([
      [USED, CHILD],
      false,
    ]);
  });

  test("can't tell when the rows are lost, and goes on where a state is linked to", () => {
    const root = tempDir();
    harness(root, ".crewhaus/sessions");
    const kept = join(tempDir(), "kept");
    renameSync(join(root, ".crewhaus"), kept);
    symlinkSync(kept, join(root, ".crewhaus"));
    expect(found(touchedForLogsIn(".crewhaus/sessions", root, env))).toEqual([
      [USED, CHILD],
      false,
    ]);
    rmSync(join(root, controlPaths(root).peopleTouchedFile));
    expect(touchedForLogsIn(".crewhaus/sessions", root, env).undetermined).toBe(true);
  });
});

/** A line of a log that says a profile was used, and of the trace beside one. */
const SAYS = `${JSON.stringify({ ts: 1, kind: "people_projected", payload: { slot: "asker" } })}\n`;
const TRACE_SAYS = `${JSON.stringify({ kind: "people_context", slot: "asker" })}\n`;
const ORDINARY = `${JSON.stringify({ ts: 1, kind: "user_message", payload: { content: "people_projected" } })}\n`;

describe("logMaySayUse", () => {
  const says = (text: string): string => {
    const folder = tempDir();
    writeFileSync(join(folder, "a.jsonl"), text);
    return logMaySayUse(folder, "a.jsonl");
  };

  test("says no only of a log that is not there, or was read to its end without such a line", () => {
    expect(logMaySayUse(tempDir(), "a.jsonl")).toBe("no");
    expect(logMaySayUse(join(tempDir(), "none"), "a.jsonl")).toBe("no");
    expect([says(""), says(ORDINARY), says(`${ORDINARY}\n${ORDINARY}`)]).toEqual([
      "no",
      "no",
      "no",
    ]);
    // A whole last line without its newline is a line.
    expect(says(ORDINARY.trimEnd())).toBe("no");
    expect(says(SAYS.trimEnd())).toBe("yes");
  });

  test("says yes for a line that says it, and one that is damaged or cut off and may", () => {
    for (const use of [SAYS, TRACE_SAYS]) {
      expect([says(use), says(ORDINARY + use + ORDINARY)]).toEqual(["yes", "yes"]);
      expect(says(`${ORDINARY}${use.slice(0, -4)}\n${ORDINARY}`)).toBe("yes");
      expect(says(ORDINARY + use.slice(0, -4))).toBe("yes");
    }
  });

  test("can't tell of a last line cut off before its kind, and can of one cut off after it", () => {
    expect(says(ORDINARY + SAYS.slice(0, SAYS.indexOf("projected")))).toBe("untold");
    expect(says(`${ORDINARY}{"ts":`)).toBe("untold");
    expect(says(`${ORDINARY}{"ts":2,"kind":"user_message","payl`)).toBe("no");
  });

  test("answers the same of a damaged line wherever it stands, on its own or with the next one on its end", () => {
    const next = JSON.stringify({ ts: 3, kind: "user_message", payload: { content: "hello" } });
    for (const [cut, answer] of [
      [`{"ts":2,"ki`, "untold"],
      [`{"ts":2,"kind":"people_pro`, "untold"],
      [`{"ts":2,"kind":"`, "untold"],
      [`{"ts":`, "untold"],
      ["not json", "untold"],
      // The kind of something inside an event is not the event's own.
      [`{"payload":{"kind":"user_message"},"ki`, "untold"],
      [`{"ts":2,"kind":"user_message","payl`, "no"],
      [`{"ts":2,"at":"a \\" b","kind":"user_message","payload":{"kind":"note","te`, "no"],
      [SAYS.slice(0, -4), "yes"],
      [`{"ts":2,"kind":"user_message","payl{"ts":3,"kind":"people_pro`, "untold"],
    ] as const) {
      expect([cut, says(ORDINARY + cut)]).toEqual([cut, answer]);
      expect([cut, says(`${ORDINARY}${cut}\n${ORDINARY}`)]).toEqual([cut, answer]);
      expect([cut, says(`${ORDINARY}${cut}${next}\n`)]).toEqual([cut, answer]);
    }
    expect(says(`{"ts":2,"ki${SAYS}`)).toBe("yes");
  });

  test("goes by a first line of a log past the limit, and can't tell of one without", () => {
    const folder = tempDir();
    for (const [name, text] of [
      ["a.jsonl", SAYS],
      ["b.jsonl", ORDINARY],
    ] as const) {
      writeFileSync(join(folder, name), text);
      truncateSync(join(folder, name), 256 * 1024 * 1024 + 1);
    }
    expect(logMaySayUse(folder, "a.jsonl")).toBe("yes");
    expect(logMaySayUse(folder, "b.jsonl")).toBe("untold");
  }, 60_000); // reads 256 MiB of nothing

  test("can't tell of a link, a folder, one that can't be opened, or one that changes meanwhile", () => {
    const folder = tempDir();
    writeFileSync(join(folder, "real.jsonl"), ORDINARY);
    symlinkSync(join(folder, "real.jsonl"), join(folder, "link.jsonl"));
    symlinkSync(join(folder, "nowhere"), join(folder, "loose.jsonl"));
    mkdirSync(join(folder, "folder.jsonl"));
    for (const name of ["link", "loose", "folder"]) {
      expect([name, logMaySayUse(folder, `${name}.jsonl`)]).toEqual([name, "untold"]);
    }
    let asked = 0;
    const identity = spyOn(io, "descriptorIdentity").mockImplementation(() => `v${asked++}`);
    try {
      expect(logMaySayUse(folder, "real.jsonl")).toBe("untold");
    } finally {
      identity.mockRestore();
    }
    expect([asked, logMaySayUse(folder, "real.jsonl")]).toEqual([2, "no"]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "can't tell of one it may not open",
    () => {
      const folder = tempDir();
      writeFileSync(join(folder, "a.jsonl"), ORDINARY);
      chmodSync(join(folder, "a.jsonl"), 0o000);
      expect(logMaySayUse(folder, "a.jsonl")).toBe("untold");
    },
  );
});

test("a tool that hands on what logs say leaves both files of a conversation out, and counts it once", () => {
  const SAID = "sess_00000000000000b1";
  const folder = ".crewhaus/sessions";
  const files = [USED, CHILD, SAID, PLAIN].flatMap((id) => [`${id}.events.jsonl`, `${id}.jsonl`]);
  const names = ["approvals.jsonl", ...files];
  const go = (root: string) => {
    const people = conversationsLeftOut(folder, root, {});
    return [names.filter((name) => !people.leaves(name)), people.count(), people.undetermined];
  };
  // Without a record, by what either file says; what lies beside the logs says nothing.
  const others = names.filter((name) => !name.startsWith(SAID));
  for (const [ending, use] of [
    [".events.jsonl", TRACE_SAYS],
    [".jsonl", SAYS],
  ]) {
    const root = tempDir();
    put(root, `${folder}/${PLAIN}.jsonl`, ORDINARY);
    expect(go(root)).toEqual([names, 0, false]);
    put(root, `${folder}/${SAID}${ending}`, use);
    expect(go(root)).toEqual([others, 1, false]);
  }
  const root = tempDir();
  harness(root, folder);
  put(root, `${folder}/${SAID}.jsonl`, SAYS);
  const plain = [`${PLAIN}.events.jsonl`, `${PLAIN}.jsonl`];
  expect(go(root)).toEqual([plain, 3, false]);
  // One the records name is not opened to ask.
  const asked: string[] = [];
  const people = conversationsLeftOut(folder, root, {});
  io._setIoTapForTest({ open: (given) => asked.push(given) });
  try {
    for (const name of names) people.leaves(name);
  } finally {
    io._setIoTapForTest(undefined);
  }
  expect(asked.filter((name) => name.startsWith(USED))).toEqual([]);
  expect(asked.length).toBeGreaterThan(0);
  rmSync(join(root, controlPaths(root).peopleTouchedFile));
  expect(go(root)).toEqual([[], 4, true]);
});

test("a log or a trace whose name is a link is asked what it leads to, also where no people records are", () => {
  const folder = ".crewhaus/sessions";
  for (const [ending, use] of [
    [".jsonl", SAYS],
    [".events.jsonl", TRACE_SAYS],
  ] as const) {
    const root = tempDir();
    put(root, `kept/log${ending}`, ORDINARY + use);
    put(root, "kept/log.jsonl", ending === ".jsonl" ? ORDINARY + use : ORDINARY);
    put(root, "kept/plain.jsonl", ORDINARY);
    mkdirSync(join(root, folder), { recursive: true });
    symlinkSync(join(root, "kept", "log.jsonl"), join(root, folder, `${USED}.jsonl`));
    symlinkSync(join(root, "kept", "plain.jsonl"), join(root, folder, `${PLAIN}.jsonl`));
    expect(peopleHeldInHarness(root, [])).toBe(false);
    const people = conversationsLeftOut(folder, root, {});
    expect([people.why(`${USED}.jsonl`), people.why(`${USED}.events.jsonl`)]).toEqual([
      "used",
      "used",
    ]);
    expect([people.leaves(`${PLAIN}.jsonl`), people.count()]).toEqual([false, 1]);
  }
});

test("what a reader has read of a log is asked too, whatever the file says since", () => {
  const root = tempDir();
  const folder = ".crewhaus/sessions";
  put(root, `${folder}/${PLAIN}.jsonl`, ORDINARY);
  const people = conversationsLeftOut(folder, root, {});
  expect(people.leaves(`${PLAIN}.jsonl`, ORDINARY)).toBe(false);
  expect(people.leaves(`${PLAIN}.jsonl`, ORDINARY + SAYS)).toBe(true);
  // The conversation is left out from then on, with its other file.
  expect([people.why(`${PLAIN}.events.jsonl`), people.count()]).toEqual(["used", 1]);
  expect(people.leaves(`${CHILD}.jsonl`, SAYS.slice(0, -4))).toBe(true);
});

test("a log that can't be read whole is left out where the harness holds people records, and says why", () => {
  const root = tempDir();
  const folder = ".crewhaus/sessions";
  put(root, `${folder}/${PLAIN}.jsonl`, `${ORDINARY}{"ts":`);
  const why = (name: string) => conversationsLeftOut(folder, root, {}).why(name);
  // No profile was ever used here.
  expect([peopleHeldInHarness(root, []), why(`${PLAIN}.jsonl`)]).toEqual([false, undefined]);
  harness(root, folder);
  put(root, `${folder}/${PLAIN}.jsonl`, `${ORDINARY}{"ts":`);
  expect(peopleHeldInHarness(root, [])).toBe(true);
  expect(
    [`${PLAIN}.jsonl`, `${PLAIN}.events.jsonl`, `${USED}.jsonl`, "old.jsonl"].map(why),
  ).toEqual(["untold", "untold", "used", "unnamed"]);
  expect(ownFilesLeaveOut(join(root, folder), PLAIN, () => true)).toBe("untold");
  expect(ownFilesLeaveOut(join(root, folder), PLAIN, () => false)).toBeUndefined();
  rmSync(join(root, controlPaths(root).peopleTouchedFile));
  expect(why(`${PLAIN}.jsonl`)).toBe("undetermined");
  // A mark in a folder no setting names says it too.
  const other = tempDir();
  put(other, `.crewhaus/older/${PLAIN}.jsonl`, ORDINARY);
  expect(peopleHeldInHarness(other, [])).toBe(false);
  put(other, `.crewhaus/older/${PEOPLE_MARKER}`);
  expect(peopleHeldInHarness(other, [])).toBe(true);
});
