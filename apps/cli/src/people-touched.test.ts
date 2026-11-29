/**
 * The learning verbs leave out every conversation that used a person's profile: by its own
 * log, or by the harness's people records. Each verb's session loop goes through the one
 * helper, and a pin below says so.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leftOutLine, withoutTouched } from "./people-touched";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const BY_LOG = "sess_00000000000000a1";
const BY_RECORD = "sess_00000000000000a2";
const PLAIN = "sess_00000000000000b3";

describe("withoutTouched", () => {
  test("leaves out a conversation whose log, or whose harness, says it used a profile", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "people-touched-")));
    dirs.push(dir);
    const sessions = join(dir, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    const line = (kind: string) => `${JSON.stringify({ kind, payload: {} })}\n`;
    writeFileSync(
      join(sessions, `${BY_LOG}.jsonl`),
      line("user_message") + line("people_projected"),
    );
    writeFileSync(join(sessions, `${BY_RECORD}.jsonl`), line("user_message"));
    writeFileSync(join(sessions, `${PLAIN}.jsonl`), line("user_message") + line("people_withheld"));
    const people = join(dir, ".crewhaus", "run", "control", "people");
    mkdirSync(people, { recursive: true });
    writeFileSync(
      join(people, "touched.jsonl"),
      `${JSON.stringify({ v: 1, at: "2026-11-20T00:00:00.000Z", session: BY_RECORD })}\n`,
    );
    expect(withoutTouched(dir, sessions, [BY_LOG, BY_RECORD, PLAIN])).toEqual({
      kept: [PLAIN],
      leftOut: 2,
      undetermined: false,
    });
    expect(leftOutLine("distill", 2)).toBe(
      "[distill] left out 2 conversation(s) that used a person's profile\n",
    );
  });

  test("people records that cannot be read whole leave every conversation out, and say why", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "people-touched-")));
    dirs.push(dir);
    const sessions = join(dir, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, `${PLAIN}.jsonl`),
      `${JSON.stringify({ kind: "user_message" })}\n`,
    );
    const people = join(dir, ".crewhaus", "run", "control", "people");
    mkdirSync(people, { recursive: true });
    writeFileSync(join(people, "touched.jsonl"), "not a row\n");
    expect(withoutTouched(dir, sessions, [PLAIN])).toEqual({
      kept: [],
      leftOut: 1,
      undetermined: true,
    });
    expect(leftOutLine("distill", 1, true)).toContain("could not be read whole");
  });

  test("each learning verb's session loop leaves them out", () => {
    const cli = readFileSync(join(import.meta.dir, "index.ts"), "utf8");
    for (const verb of [
      "distill",
      "optimize --ratings",
      "dataset mine",
      "lessons",
      "auto-distill",
    ]) {
      expect({ verb, wired: cli.includes(`leftOutLine("${verb}"`) }).toEqual({ verb, wired: true });
    }
    expect(cli.split("withoutTouched(").length - 1).toBe(5);
    const watchme = readFileSync(join(import.meta.dir, "watchme-report.ts"), "utf8");
    expect(watchme).toContain("if (isPeopleTouched(parsed)) continue;");
  });
});
