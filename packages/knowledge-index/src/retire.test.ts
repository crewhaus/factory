/** Retiring one lesson: its line goes, with a record, and everything else stays byte for byte. */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeTempDirs, tempDir, write } from "./__test__/fixtures";
import { LESSONS_MARKER, lessonIdOf } from "./adapters/sources";
import { retireLesson, withoutLesson } from "./retire";

afterAll(removeTempDirs);

const HEAD = `# My notes\n\n- Use metric units\n\n${LESSONS_MARKER}\n`;
const BODY = `
## Corrections & preferences

- Use metric units
- Answer in one line

## Known failure patterns

- Forgets the time zone
`;
const at = "2026-11-01T00:00:00.000Z";

describe("one lesson out of the file", () => {
  test("only below the marker, and a heading with none left goes with it", () => {
    const metric = withoutLesson(HEAD + BODY, lessonIdOf("Use metric units"));
    expect(metric).toBe(HEAD + BODY.replace("- Use metric units\n", ""));
    const zone = withoutLesson(HEAD + BODY, lessonIdOf("Forgets the time zone"));
    expect(zone?.startsWith(HEAD)).toBe(true);
    expect(zone).toContain("- Answer in one line");
    expect(zone).not.toContain("## Known failure patterns");
  });

  test("a lesson that is not there, and a file with no marker, change nothing", () => {
    expect(withoutLesson(HEAD + BODY, "l0000000000000000")).toBeUndefined();
    expect(withoutLesson(`# My notes${BODY}`, lessonIdOf("Use metric units"))).toBeUndefined();
  });
});

describe("the file and its record", () => {
  test("names who, which command and why, and is readable by its owner only", () => {
    const dir = tempDir();
    write(dir, "LESSONS.md", HEAD + BODY);
    const lesson = lessonIdOf("Answer in one line");
    expect(
      retireLesson(dir, lesson, { at, reason: "too short", by: "prn_x", cmd: "cmd_x" }),
    ).toEqual({ ok: true });
    expect(readFileSync(join(dir, "LESSONS.md"), "utf8")).not.toContain("- Answer in one line");
    const record = join(dir, ".crewhaus", "lessons", "retired.jsonl");
    expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({
      v: 1,
      at,
      lesson,
      reason: "too short",
      by: "prn_x",
      cmd: "cmd_x",
    });
    if (process.platform !== "win32") expect(statSync(record).mode & 0o777).toBe(0o600);
    expect(retireLesson(dir, lesson, { at })).toEqual({ ok: false, code: "not-found" });
  });

  test.skipIf(process.platform === "win32")("a link in place of the file is not followed", () => {
    const dir = tempDir();
    const elsewhere = join(tempDir(), "notes.md");
    writeFileSync(elsewhere, HEAD + BODY);
    symlinkSync(elsewhere, join(dir, "LESSONS.md"));
    const answer = retireLesson(dir, lessonIdOf("Use metric units"), { at });
    expect(answer.ok).toBe(false);
    expect(readFileSync(elsewhere, "utf8")).toBe(HEAD + BODY);
    expect(existsSync(join(dir, ".crewhaus", "lessons", "retired.jsonl"))).toBe(false);
  });
});
