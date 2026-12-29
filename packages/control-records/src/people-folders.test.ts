/**
 * Where a harness keeps its session files, found by what is in its folders, and which
 * conversations a reader leaves out by all of them.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { controlPaths } from "./paths";
import { PEOPLE_MARKER } from "./people";
import {
  conversationsLeftOut,
  leavesConversation,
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

test("a tool that hands on what logs say leaves both files of a conversation out, and counts it once", () => {
  const root = tempDir();
  const SAID = "sess_00000000000000b1";
  const folder = ".crewhaus/sessions";
  const asked: string[] = [];
  const left = (says: string) =>
    conversationsLeftOut(folder, root, {}, (name) => {
      asked.push(name);
      return name === says;
    });
  const files = [USED, CHILD, SAID, PLAIN].flatMap((id) => [`${id}.events.jsonl`, `${id}.jsonl`]);
  const names = ["approvals.jsonl", ...files];
  const go = (people: ReturnType<typeof left>) => [
    names.filter((name) => !people.leaves(name)),
    people.count(),
    people.undetermined,
  ];
  // Without a record, by what either file says; what lies beside the logs says nothing.
  const others = names.filter((name) => !name.startsWith(SAID));
  expect(go(left(`${SAID}.events.jsonl`))).toEqual([others, 1, false]);
  expect(go(left(`${SAID}.jsonl`))).toEqual([others, 1, false]);
  expect(go(left(""))).toEqual([names, 0, false]);
  harness(root, folder);
  asked.length = 0;
  const plain = [`${PLAIN}.events.jsonl`, `${PLAIN}.jsonl`];
  expect(go(left(`${SAID}.jsonl`))).toEqual([plain, 3, false]);
  // One the records name is not opened to ask.
  expect(asked.filter((name) => name.startsWith(USED))).toEqual([]);
  rmSync(join(root, controlPaths(root).peopleTouchedFile));
  expect(go(left(""))).toEqual([[], 4, true]);
});
