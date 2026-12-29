import { describe, expect, test } from "bun:test";
import { PLANTED_TEXT, noneRaw, rawMarks } from "./__fixtures__/display-controls";
import { candidateQuestion } from "./dataset-review";

const KEYS = "  [a]ccept / [r]eject / [s]kip? ";

describe("the question dataset mine --review asks about a candidate", () => {
  test("shows an ordinary one as it is", () => {
    expect(
      candidateQuestion({
        signal: "loop",
        sessionId: "sess_1",
        turnNumber: 2,
        input: "sum it up",
        reason: "the same call three times",
      }),
    ).toBe(`\n[loop] sess_1 turn 2\n  sum it up\n  (the same call three times)\n${KEYS}`);
  });

  test("keeps each value on one line, its line breaks and controls as escapes", () => {
    const forged = `${PLANTED_TEXT}\n${KEYS}\r\n[loop] sess_9 turn 9`;
    for (const field of ["input", "reason", "sessionId", "signal"] as const) {
      const candidate = {
        signal: "loop",
        sessionId: "sess_1",
        turnNumber: 2,
        input: "sum it up",
        reason: "why",
        [field]: forged,
      } as Parameters<typeof candidateQuestion>[0];
      const asked = candidateQuestion(candidate);
      const lines = asked.split("\n");
      expect(lines).toHaveLength(5);
      expect(lines.at(-1)).toBe(KEYS);
      expect(asked).toContain("\\u000a  [a]ccept");
      expect(rawMarks(asked)).toEqual([...noneRaw]);
    }
  });
});
