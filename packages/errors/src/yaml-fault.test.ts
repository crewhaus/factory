import { describe, expect, test } from "bun:test";
import { yamlFaultWords } from "./index";

/** An error as the `yaml` package makes one. */
const fault = (code: string, line?: number): Error =>
  Object.assign(new Error("Unexpected plain-Zq7w at line 1"), {
    code,
    ...(line === undefined ? {} : { linePos: [{ line, col: 4 }] }),
  });

describe("yamlFaultWords", () => {
  test("answers the fault in fixed words and its place", () => {
    expect(yamlFaultWords(fault("TAB_AS_INDENT", 3))).toBe(
      "a tab can't be used to indent (line 3, column 4)",
    );
    expect(yamlFaultWords(fault("TAB_AS_INDENT"))).toBe("a tab can't be used to indent");
  });

  test("an alias without an anchor, too many of them, and a tag, by the parser's words alone", () => {
    const alias = new ReferenceError("Unresolved alias (the anchor must be set before): Zq7w");
    expect(yamlFaultWords(alias)).toContain("names an anchor that is not there");
    const many = new ReferenceError("Excessive alias count indicates a resource exhaustion attack");
    expect(yamlFaultWords(many)).toBe("its aliases stand for too many values");
    const tag = new Error("Unresolved tag: !Zq7w");
    expect(yamlFaultWords(tag)).toBe("a tag does not fit its value, or is none YAML knows");
  });

  test("never repeats what it does not know", () => {
    for (const said of [
      fault("NEW_FAULT"),
      new Error("Zq7w"),
      "Zq7w",
      undefined,
      { code: "Zq7w" },
    ]) {
      expect(yamlFaultWords(said)).toBe("it can't be read");
    }
    expect(yamlFaultWords(fault("Zq7w", 2))).toBe("it can't be read (line 2, column 4)");
  });
});
