/**
 * What the collector reads: the harness's own session logs and feedback files, whole, and
 * none of a conversation that used a person's profile. What it could not read is counted.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOG_MAX_BYTES } from "@crewhaus/tool-safety/regular-file";
import { collectFeedbackFromDisk, readFeedbackDir, readOwnFile } from "./collect";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "collect-")));
  dirs.push(dir);
  return dir;
}

const [GOOD, SECOND, THIRD, CHILD] = ["a1", "b2", "c3", "d4"].map(
  (end) => `sess_00000000000000${end}`,
) as [string, string, string, string];
const CANARY = ["CANARY", "elsewhere", "7712"].join("-");

const jsonl = (events: readonly unknown[]): string =>
  events.map((event) => `${JSON.stringify(event)}\n`).join("");
const talk = (text: string): string =>
  jsonl([
    { kind: "user_message", payload: { content: text } },
    { kind: "assistant_message", payload: { content: [{ type: "text", text: "done" }] } },
  ]);
const rating = (sessionId: string, comment: string) => ({
  schemaVersion: 1,
  id: `fb_${sessionId.slice(-4)}`,
  sessionId,
  turnNumber: 1,
  ts: "2026-11-20T00:00:00.000Z",
  source: "web",
  modality: "binary",
  rating: { thumbs: "up" },
  comment,
});

function harness(): { root: string; sessions: string; feedback: string } {
  const root = tempDir();
  const sessions = join(root, ".crewhaus", "sessions");
  const feedback = join(root, ".crewhaus", "feedback");
  for (const dir of [sessions, feedback]) mkdirSync(dir, { recursive: true });
  return { root, sessions, feedback };
}
const collect = (root: string, env = {}) => collectFeedbackFromDisk(root, { env });

describe("the harness's own files", () => {
  test("only the harness's own logs are read", () => {
    const { root, sessions, feedback } = harness();
    const elsewhere = tempDir();
    writeFileSync(join(sessions, `${GOOD}.jsonl`), talk("what are the hours?"));
    writeFileSync(join(elsewhere, "log.jsonl"), talk(CANARY));
    writeFileSync(join(elsewhere, "ui.jsonl"), jsonl([rating(GOOD, CANARY)]));
    symlinkSync(join(elsewhere, "log.jsonl"), join(sessions, `${SECOND}.jsonl`));
    mkdirSync(join(sessions, `${THIRD}.jsonl`));
    symlinkSync(join(elsewhere, "ui.jsonl"), join(feedback, "ui.jsonl"));
    writeFileSync(join(feedback, "web.jsonl"), jsonl([rating(GOOD, "right"), rating(SECOND, "?")]));
    const read = collect(root);
    expect(read.turns.map((turn) => turn.input)).toEqual(["what are the hours?"]);
    expect([read.sessionCount, read.filesLeftOut]).toEqual([1, 3]);
    // Nor is a rating of a conversation whose log could not be read.
    expect(read.records.map((record) => record.sessionId)).toEqual([GOOD]);
    expect(JSON.stringify(read)).not.toContain(CANARY);
  });

  test("a log is the file of its own name, wherever in the harness another one is", () => {
    const { root, sessions } = harness();
    writeFileSync(join(sessions, `${GOOD}.jsonl`), talk("what are the hours?"));
    const other = join(root, ".crewhaus", "other.jsonl");
    writeFileSync(other, talk(CANARY));
    symlinkSync(other, join(sessions, `${SECOND}.jsonl`));
    const read = collect(root);
    expect(read.turns.map((turn) => turn.input)).toEqual(["what are the hours?"]);
    expect(read.filesLeftOut).toBe(1);
  });

  test("only the harness's own folders are read, and one that is not counts as one file", () => {
    for (const which of ["sessions", "feedback"] as const) {
      const made = harness();
      writeFileSync(join(made.sessions, `${GOOD}.jsonl`), talk("what are the hours?"));
      writeFileSync(join(made.feedback, "web.jsonl"), jsonl([rating(GOOD, "right")]));
      const elsewhere = tempDir();
      for (const id of [SECOND, THIRD]) writeFileSync(join(elsewhere, `${id}.jsonl`), talk(CANARY));
      rmSync(made[which], { recursive: true });
      symlinkSync(elsewhere, made[which]);
      const read = collect(made.root);
      expect([which, read.filesLeftOut]).toEqual([which, 1]);
      expect([which, read.turns.length, read.records.length]).toEqual(
        which === "sessions" ? [which, 0, 1] : [which, 1, 0],
      );
      expect(JSON.stringify(read)).not.toContain(CANARY);
    }
  });

  test("a folder the environment names is read as it is, and so is a state folder kept elsewhere", () => {
    const { root, sessions } = harness();
    const kept = tempDir();
    writeFileSync(join(kept, `${GOOD}.jsonl`), talk("what are the hours?"));
    const named = join(tempDir(), "named");
    symlinkSync(kept, named);
    expect(collect(root, { CREWHAUS_SESSION_DIR: named }).turns).toHaveLength(1);
    writeFileSync(join(sessions, `${GOOD}.jsonl`), talk("what are the hours?"));
    const away = join(tempDir(), "state");
    renameSync(join(root, ".crewhaus"), away);
    symlinkSync(away, join(root, ".crewhaus"));
    expect([collect(root).turns.length, collect(root).filesLeftOut]).toEqual([1, 0]);
  });

  test("a file is read whole or not at all, and one that is not there is no file left out", () => {
    const { root, sessions, feedback } = harness();
    writeFileSync(join(sessions, "big.jsonl"), "");
    truncateSync(join(sessions, "big.jsonl"), LOG_MAX_BYTES + 1);
    expect(readOwnFile(sessions, "big.jsonl")).toEqual({ ok: false, absent: false });
    expect(readOwnFile(sessions, "none.jsonl")).toEqual({ ok: false, absent: true });
    writeFileSync(join(sessions, "small.jsonl"), "é\n");
    expect(readOwnFile(sessions, "small.jsonl")).toEqual({ ok: true, text: "é\n" });
    rmSync(feedback, { recursive: true });
    expect(readFeedbackDir(root)).toEqual({ records: [], filesLeftOut: 0 });
    expect(readFeedbackDir(join(root, "nowhere"))).toEqual({ records: [], filesLeftOut: 0 });
  });
});

describe("a conversation that used a person's profile", () => {
  const start = { kind: "sub_agent_start", payload: { name: "h", childSessionId: CHILD } };
  const touched = (root: string, line: string): void => {
    const people = join(root, ".crewhaus", "run", "control", "people");
    mkdirSync(people, { recursive: true });
    writeFileSync(join(people, "touched.jsonl"), `${line}\n`);
  };
  const row = JSON.stringify({ v: 1, at: "2026-11-20T00:00:00.000Z", session: GOOD });

  test("gives no rating either, nor does one it started in another of the folders", () => {
    const { root, feedback } = harness();
    const [first, second] = [tempDir(), tempDir()];
    writeFileSync(join(first, `${GOOD}.jsonl`), talk("one") + jsonl([start]));
    writeFileSync(join(second, `${CHILD}.jsonl`), talk("two"));
    writeFileSync(join(second, `${SECOND}.jsonl`), talk("three"));
    writeFileSync(
      join(feedback, "web.jsonl"),
      jsonl([rating(GOOD, "a"), rating(CHILD, "b"), rating(SECOND, "c")]),
    );
    touched(root, row);
    const read = collectFeedbackFromDisk(root, { sessionsDirs: [first, second] });
    expect(read.turns.map((turn) => turn.input)).toEqual(["three"]);
    expect(read.records.map((record) => record.sessionId)).toEqual([SECOND]);
    expect([read.sessionCount, read.peopleLeftOut]).toEqual([1, 2]);
  });

  test("is known by the logs in a folder of the state that is not collected, and by its trace", () => {
    const { root, sessions, feedback } = harness();
    const older = join(root, ".crewhaus", "older");
    mkdirSync(older);
    writeFileSync(join(older, `${GOOD}.jsonl`), talk("one") + jsonl([start]));
    for (const [id, about] of [
      [CHILD, "two"],
      [SECOND, "three"],
      [THIRD, "four"],
    ] as const) {
      writeFileSync(join(sessions, `${id}.jsonl`), talk(about));
    }
    const carried = {
      kind: "people_context",
      slot: "asker",
      grant: "pgr_x",
      rev: 1,
      items: 1,
      withheld: 0,
    };
    writeFileSync(join(sessions, `${THIRD}.events.jsonl`), jsonl([carried]));
    writeFileSync(join(sessions, `${SECOND}.events.jsonl`), jsonl([{ kind: "eval_graded" }]));
    writeFileSync(join(feedback, "web.jsonl"), jsonl([rating(CHILD, "b"), rating(THIRD, "d")]));
    touched(root, row);
    const read = collect(root);
    expect(read.turns.map((turn) => turn.input)).toEqual(["three"]);
    expect([read.records, read.peopleLeftOut, read.filesLeftOut]).toEqual([[], 2, 0]);
  });

  test("may be one whose trace can't be read whole, where the harness holds people records", () => {
    const { root, sessions } = harness();
    writeFileSync(join(sessions, `${SECOND}.jsonl`), talk("three"));
    writeFileSync(join(sessions, `${SECOND}.events.jsonl`), '{"ts":');
    expect(collect(root).turns.map((turn) => turn.input)).toEqual(["three"]);
    touched(root, row);
    const read = collect(root);
    expect([read.turns, read.peopleLeftOut]).toEqual([[], 1]);
  });

  test("when which ones did can't be told, no rating is collected, and none counts as read", () => {
    const { root, sessions, feedback } = harness();
    writeFileSync(join(sessions, `${GOOD}.jsonl`), talk("one"));
    writeFileSync(join(feedback, "web.jsonl"), jsonl([rating(GOOD, "a")]));
    touched(root, "not a row");
    const read = collect(root);
    expect([read.turns, read.records, read.sessionCount]).toEqual([[], [], 0]);
  });
});
