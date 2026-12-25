/**
 * What a change touches decides who may adopt it: a change to a protected bar, the
 * intent or a security surface (or one that can raise spending) needs the owner; any
 * other needs a maintainer.
 */
import { describe, expect, test } from "bun:test";
import { requiredClassFor, touchesOf, touchesOfGraders } from "./touches";

const BASE = `name: shop
target: cli
agent:
  model: claude-sonnet-4-5
  instructions: Help.
tools: [read]
budget:
  usd: 5
evaluation:
  protected: true
  threshold: 0.8
`;

describe("touchesOf", () => {
  test("a prompt-only change touches prompts and needs a maintainer", () => {
    const touches = touchesOf(BASE, BASE.replace("Help.", "Help kindly."));
    expect(touches).toEqual({
      surfaces: ["prompts"],
      protected: false,
      intent: false,
      security: false,
    });
    expect(requiredClassFor(touches)).toBe("maintainer");
  });

  test("tools and budgets travel as their own surfaces", () => {
    expect(touchesOf(BASE, BASE.replace("tools: [read]", "tools: [read, write]")).surfaces).toEqual(
      ["tools"],
    );
    expect(touchesOf(BASE, BASE.replace("usd: 5", "usd: 2")).surfaces).toEqual(["budgets"]);
  });

  test("a spec that holds itself is refused by which one it is, never compared", () => {
    const itself = `${BASE}loop: &loop\n  again: *loop\n`;
    expect(() => touchesOf(BASE, itself)).toThrow("the proposed spec does not parse");
    expect(() => touchesOf(itself, BASE)).toThrow("the current spec does not parse");
  });

  test("a lowered protected bar is protected, and needs the owner", () => {
    const touches = touchesOf(BASE, BASE.replace("threshold: 0.8", "threshold: 0.5"));
    expect(touches.protected).toBe(true);
    expect(requiredClassFor(touches)).toBe("owner");
  });

  test("an intent edit is intent, and needs the owner", () => {
    const touches = touchesOf(BASE, `${BASE}intent:\n  goal: sell shoes\n`);
    expect(touches.intent).toBe(true);
    expect(requiredClassFor(touches)).toBe("owner");
  });

  test("a permissions edit and a raised budget are security, and need the owner", () => {
    const permissions = touchesOf(BASE, `${BASE}permissions:\n  allow: ["Write(**)"]\n`);
    expect(permissions.security).toBe(true);
    expect(requiredClassFor(permissions)).toBe("owner");
    const raised = touchesOf(BASE, BASE.replace("usd: 5", "usd: 50"));
    expect(raised.security).toBe(true);
    expect(requiredClassFor(raised)).toBe("owner");
    // A lowered budget is not a raise.
    expect(touchesOf(BASE, BASE.replace("usd: 5", "usd: 1")).security).toBe(false);
  });
});

describe("a file that does not parse", () => {
  /** Opaque, and in the broken place of each text. */
  const HELD = ["Qq1Rr2", "Ss3Tt4", "Uu5Vv6"].join("");
  const BROKEN: Readonly<Record<string, string>> = {
    "an implicit key over two lines": `KEY=${HELD}\nfoo: [`,
    "an unresolved alias": `a: *${HELD}\n`,
    "a bad escape": `a: "\\U${HELD}"\n`,
    "a block scalar header": `a: |${HELD}\n  x\n`,
    "an unknown tag handle": `a: !${HELD}!x y\n`,
    "an unclosed quote": `a: "${HELD}\n`,
  };
  const GRADERS = "graders:\n  - name: exact\n    type: exact_match\n";
  const said = (act: () => unknown): string => {
    try {
      act();
    } catch (err) {
      return (err as Error).message;
    }
    return "";
  };

  for (const [what, text] of Object.entries(BROKEN)) {
    test(`${what} is refused in one line, by which file it is, without its text`, () => {
      for (const [file, message] of [
        ["the proposed spec", said(() => touchesOf(BASE, text))],
        ["the current spec", said(() => touchesOf(text, BASE))],
        ["the proposed graders file", said(() => touchesOfGraders(GRADERS, text))],
        ["the current graders file", said(() => touchesOfGraders(text, GRADERS))],
      ] as const) {
        expect([file, message.startsWith(`${file} does not parse: `)]).toEqual([file, true]);
        expect([file, message.includes("\n"), message.includes(HELD)]).toEqual([
          file,
          false,
          false,
        ]);
      }
    });
  }

  test("the reason says why and where", () => {
    expect(said(() => touchesOf(BASE, `KEY=${HELD}\nfoo: [`))).toBe(
      "the proposed spec does not parse: Implicit keys need to be on a single line at line 1, column 1",
    );
  });

  test("a graders file that is YAML and no graders config is refused in fixed words", () => {
    const invalid = `${GRADERS}criteria:\n  - id: c1\n    title: One\n    measured_by: [exact]\n    mode: ${HELD}\n`;
    expect(said(() => touchesOfGraders(GRADERS, invalid))).toBe(
      "the proposed graders file is not a valid graders config",
    );
    expect(said(() => touchesOfGraders(invalid, GRADERS))).toBe(
      "the current graders file is not a valid graders config",
    );
  });
});

describe("touchesOfGraders", () => {
  const GRADERS = `graders:
  - name: exact
    type: exact_match
criteria:
  - id: dates
    description: dates are right
    measured_by: [exact]
    protected: true
`;

  test("a protected criterion that moves is protected", () => {
    const loosened = touchesOfGraders(GRADERS, GRADERS.replace("    protected: true\n", ""));
    expect(loosened).toMatchObject({ surfaces: ["criteria"], protected: true });
    expect(requiredClassFor(loosened)).toBe("owner");
  });

  test("an unprotected edit is not", () => {
    const plain = GRADERS.replace("    protected: true\n", "");
    const edited = touchesOfGraders(
      plain,
      plain.replace("dates are right", "dates are right, always"),
    );
    expect(edited.protected).toBe(false);
    expect(requiredClassFor(edited)).toBe("maintainer");
  });
});
