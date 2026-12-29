/** How a refusal writes the path it is about. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { quotePath, resolveContained } from "./index";

describe("a path in a refusal", () => {
  test("a relative path is written with / where the system writes \\, and an absolute one is kept", () => {
    for (const [given, written] of [
      [".crewhaus\\run\\control\\000001.jsonl", '".crewhaus/run/control/000001.jsonl"'],
      ["a/b\\c.txt", '"a/b/c.txt"'],
      ["..\\outside", '"../outside"'],
      ["C:\\work\\a.txt", '"C:\\\\work\\\\a.txt"'],
      ["\\\\host\\share\\a.txt", '"\\\\\\\\host\\\\share\\\\a.txt"'],
      ['a\\b\n"c"', '"a/b\\n\\"c\\""'],
    ] as const) {
      expect(quotePath(given, "\\")).toBe(written);
    }
  });

  test("where the system writes /, a \\ is a character of a name like any other", () => {
    expect(quotePath("a\\b", "/")).toBe('"a\\\\b"');
  });

  test("a refusal names the caller's path that way, and hands it back as it was given", () => {
    const given = join("..", "outside", "a.txt");
    const refused = resolveContained(import.meta.dir, given);
    expect(refused).toMatchObject({ ok: false, code: "escapes-root", path: given });
    expect(refused.ok ? "" : refused.reason).toStartWith('"../outside/a.txt" ');
  });
});
