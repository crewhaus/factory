/**
 * A YAML reason says why and where in one line, and never holds the text it is about,
 * whichever way the text is broken.
 */
import { describe, expect, test } from "bun:test";
import { yamlFaultWords } from "@crewhaus/errors";
import { parse } from "yaml";
import { GraderError, GradersRuleError, applyGradersEdits, parseGradersConfig } from "./index";

/** Opaque, and in the broken place of each text. */
const HELD = ["Qq1Rr2", "Ss3Tt4", "Uu5Vv6"].join("");

/** Each broken text, and the reason it is told by. */
const BROKEN: Readonly<Record<string, readonly [text: string, reason: string]>> = {
  "an implicit key over two lines": [
    `KEY=${HELD}\nfoo: [`,
    "a name goes on over several lines (line 1, column 1)",
  ],
  "a key twice": [
    `${HELD}: 1\n${HELD}: 2\n`,
    "a name stands twice in the same map (line 2, column 1)",
  ],
  "an unclosed quote": [
    `a: "${HELD}\n`,
    "a quote, a bracket, a comma, a colon or a space is missing (line 2, column 1)",
  ],
  "an unresolved alias": [
    `a: *${HELD}\n`,
    "a value begins with *, which names an anchor that is not there",
  ],
  "a bad escape": [
    `a: "\\U${HELD}"\n`,
    "a \\ in double quotes begins no escape YAML knows (line 1, column 5)",
  ],
  "a block scalar header": [
    `a: |${HELD}\n  x\n`,
    "something stands where YAML expects nothing or something else (line 1, column 5)",
  ],
  "an unknown tag handle": [
    `a: !${HELD}!x y\n`,
    "a tag does not fit its value, or is none YAML knows (line 1, column 4)",
  ],
};

describe("the words for a graders file that is not YAML", () => {
  for (const [what, [text, reason]] of Object.entries(BROKEN)) {
    test(`${what} is told in one line, without the text`, () => {
      let thrown: unknown;
      try {
        parse(text);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(text).toContain(HELD);
      expect(yamlFaultWords(thrown)).toBe(reason);
    });
  }

  test("a code told in words has its own words, whatever the error's message says", () => {
    for (const code of [
      "ALIAS_PROPS",
      "BAD_INDENT",
      "BLOCK_AS_IMPLICIT_KEY",
      "BLOCK_IN_FLOW",
      "DUPLICATE_KEY",
      "KEY_OVER_1024_CHARS",
      "MISSING_CHAR",
      "MULTILINE_IMPLICIT_KEY",
      "MULTIPLE_ANCHORS",
      "MULTIPLE_DOCS",
      "MULTIPLE_TAGS",
      "TAB_AS_INDENT",
    ]) {
      const reason = yamlFaultWords(
        Object.assign(new Error(`${HELD}\n${HELD}`), { code, linePos: [{ line: 3, col: 7 }] }),
      );
      expect([code, reason.includes(HELD), reason.includes("\n")]).toEqual([code, false, false]);
      expect(reason).toEndWith(" (line 3, column 7)");
      expect(reason).not.toStartWith("it can't be read");
    }
  });

  test("an error that is not the parser's is told in fixed words", () => {
    for (const thrown of [
      new Error(HELD),
      Object.assign(new Error(HELD), { code: "ENOENT" }),
      Object.assign(new Error(HELD), { linePos: [{ line: HELD, col: 1 }] }),
      HELD,
      undefined,
      null,
    ]) {
      expect(yamlFaultWords(thrown)).toBe("it can't be read");
    }
  });
});

describe("a graders file that is not YAML", () => {
  test("is refused in one line by the parser and by an edit, without the text", () => {
    for (const [what, [text]] of Object.entries(BROKEN)) {
      for (const read of [() => parseGradersConfig(text), () => applyGradersEdits(text, [])]) {
        let message = "";
        try {
          read();
        } catch (err) {
          message = (err as Error).message;
        }
        expect([what, message.startsWith("eval-grader: malformed YAML: ")]).toEqual([what, true]);
        expect([what, message.includes("\n"), message.includes(HELD)]).toEqual([
          what,
          false,
          false,
        ]);
      }
    }
  });
});

describe("a refused edit of a graders file", () => {
  const FILE = `graders:
  - name: one
    type: exact_match
  - name: two
    type: exact_match
criteria:
  - id: first
    scope: &${HELD}
      metadata: { lang: [en] }
    measured_by: [one]
  - id: second
    scope: *${HELD}
    measured_by: [two]
`;
  const refused = (edits: Parameters<typeof applyGradersEdits>[1]): Error => {
    try {
      applyGradersEdits(FILE, edits);
    } catch (err) {
      return err as Error;
    }
    throw new Error("not refused");
  };

  test("by a rule names the criteria and graders it is about", () => {
    for (const [edit, message] of [
      [
        { op: "bind", id: "first", grader: "two" },
        'eval-grader: invalid graders config: grader "two" is bound by criteria "first" and "second" — a grader measures at most one criterion',
      ],
      [
        { op: "bind", id: "first", grader: "one" },
        'eval-grader: edit #0 (bind): "one" already measures "first"',
      ],
      [
        { op: "removeCriterion", id: "third" },
        'eval-grader: edit #0 (removeCriterion): no criterion "third" in this file',
      ],
    ] as const) {
      const err = refused([edit]);
      expect(err).toBeInstanceOf(GradersRuleError);
      expect(err).toBeInstanceOf(GraderError);
      expect(err.message).toBe(message);
    }
  });

  test("for any other reason is not told apart as a rule", () => {
    for (const edit of [
      { op: "unbind", id: "first", grader: "one" },
      { op: "removeCriterion", id: "first" },
    ] as const) {
      expect(refused([edit])).not.toBeInstanceOf(GradersRuleError);
    }
  });
});
