/**
 * A harness's own values are found where JSON wrote them with escapes, up to three texts deep, and
 * with other line ends than they are stored with; the text around them stays as it came.
 */
import { describe, expect, test } from "bun:test";
import {
  ALNUM,
  BASE64,
  WRITERS,
  leftOf,
  readBack,
  seeded,
  writtenBy,
} from "../../spec-patch/src/__test__/written-json";
import { createEnvScrubber } from "./scrub";

const { chars } = seeded(82);
// Made-up values. A key file's lines, a JSON value, a password with a quote and a backslash, one
// in base64, and one beyond ASCII.
const lines = [`-----BEGIN ${"X"} KEY-----`, chars(48, BASE64), chars(48, BASE64), "-----END-----"];
const VALUES: Readonly<Record<string, string>> = {
  SIGNING_FILE: lines.join("\n"),
  ACCOUNTS: JSON.stringify({ bob: chars(12, ALNUM), url: "https://x.test/a" }),
  DB_PASS: `p${chars(6, ALNUM)}"w\\${chars(6, ALNUM)}`,
  BLOB: `${chars(20, BASE64)}+/${chars(6, ALNUM)}==`,
  PHRASE: `n\u00e9e ${chars(6, ALNUM)} \u{1f511} ${chars(4, ALNUM)}`,
};
const scrub = createEnvScrubber(VALUES);

describe("a value that JSON writes with escapes", () => {
  test("is replaced whole, as text and up to three JSON texts deep, and the JSON still parses", () => {
    for (const [name, value] of Object.entries(VALUES)) {
      const say = (shown: string): string => `it is "${shown}"\nand\tmore \\ of /it`;
      for (const [writer, write] of WRITERS) {
        for (let depth = 0; depth <= 3; depth += 1) {
          const got = readBack(scrub(writtenBy(write, say(value), depth)), depth);
          expect([name, writer, depth, got]).toEqual([name, writer, depth, say(`«${name}»`)]);
        }
      }
    }
  });

  test("is found whichever of its characters a writer chose to escape", () => {
    const values = {
      DASHES: `plain-${chars(6, ALNUM)}_x`,
      SIGNS: "abc;def,ghi",
      WORDS: "p@ss word 1",
    };
    const known = createEnvScrubber(values);
    const code = (c: string): string => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
    for (const [name, value] of Object.entries(values)) {
      for (const upper of [false, true]) {
        for (let at = 0; at < value.length; at += 1) {
          const one = code(value.charAt(at));
          const escaped = `${value.slice(0, at)}${upper ? one.toUpperCase().replace("U", "u") : one}${value.slice(at + 1)}`;
          expect([escaped, known(`{"a":"${escaped}"}`)]).toEqual([
            escaped,
            `{"a":"\u00ab${name}\u00bb"}`,
          ]);
        }
      }
      const all = [...value].map(code).join("");
      expect(known(`{"a":"${all}"}`)).toBe(`{"a":"\u00ab${name}\u00bb"}`);
      expect(known(JSON.stringify({ t: `{"a":"${all}"}` }))).toBe(
        JSON.stringify({ t: `{"a":"\u00ab${name}\u00bb"}` }),
      );
    }
  });

  test("each value is searched for once in each reading of a text, however long it is", () => {
    const many = createEnvScrubber(
      Object.fromEntries(
        Array.from({ length: 20 }, (_, i) => [`V${i}`, `work-fixture-${1000 + i}`]),
      ),
    );
    const searches = (lines: number): number => {
      const text = "a \\n b\\u002Dc\n".repeat(lines);
      const real = String.prototype.indexOf;
      let asked = 0;
      String.prototype.indexOf = function (this: string, what: string, from?: number) {
        if (what.startsWith("work-fixture-")) asked += 1;
        return real.call(this, what, from);
      };
      try {
        expect(many(text)).toBe(text);
      } finally {
        String.prototype.indexOf = real;
      }
      return asked;
    };
    expect(searches(10)).toBeGreaterThanOrEqual(20);
    expect(searches(10)).toBeLessThanOrEqual(3 * 20);
    expect(searches(1_000)).toBe(searches(10));
  });

  test("beside others of its kind, no eight characters of any are left", () => {
    const text = Object.values(VALUES).join(" | ");
    for (const [, write] of WRITERS) {
      for (let depth = 0; depth <= 3; depth += 1) {
        const shown = scrub(writtenBy(write, text, depth));
        const left = Object.values(VALUES).map((value) => leftOf(value, readBack(shown, depth)));
        expect(left).toEqual(left.map(() => undefined));
      }
    }
  });

  test("the lines of a longer value may be values of their own: the longer one is replaced", () => {
    const both = createEnvScrubber({ LINE: lines[1], ...VALUES });
    const text = `${lines[1]} then ${VALUES["SIGNING_FILE"]}`;
    for (let depth = 0; depth <= 3; depth += 1) {
      const got = readBack(both(writtenBy(JSON.stringify, text, depth)), depth);
      expect(got).toBe("«LINE» then «SIGNING_FILE»");
    }
    // Also when both begin at the same place.
    const first = createEnvScrubber({ SHORT: "one/two/three", LONG: "one/two/three/four" });
    expect(first('{"a":"one\\/two\\/three\\/four"}')).toBe('{"a":"«LONG»"}');
  });

  test("a piece of a longer value may be a value of its own, wherever the text has a backslash", () => {
    const piece = `k${chars(9, ALNUM)}`;
    const whole = `${piece}#\\b\\t\\"\\q${chars(8, ALNUM)}\\u0041${chars(4, ALNUM)}`;
    const both = createEnvScrubber({ PIECE: piece, WHOLE: whole });
    /** With an invisible character after each of its own, as a reader never sees it. */
    const split = (text: string): string => [...text].join("\u200b");
    for (const shown of [whole, split(whole), `${piece}#${split(whole.slice(piece.length + 1))}`]) {
      for (let depth = 0; depth <= 3; depth += 1) {
        const text = writtenBy(JSON.stringify, `it is ${shown}\u200b, C:\\new`, depth);
        const got = readBack(both(text), depth);
        expect([shown, depth, got]).toEqual([shown, depth, "it is «WHOLE»\u200b, C:\\new"]);
      }
    }
  });

  test("two that overlap are replaced as one", () => {
    const pair = createEnvScrubber({ FIRST: "one/two/three", SECOND: "three/four/five" });
    expect(pair('{"a":"one\\/two\\/three\\/four\\/five."}')).toBe('{"a":"«FIRST»."}');
  });

  test("a text with none of them comes back as it came", () => {
    for (const text of [
      '{"a":"C:\\\\new\\\\table","b":"\\u00e9\\/","c":"x\\r\\ny"}',
      "a \\ b \\u12 \\x \\",
      "\\".repeat(41),
      "one\r\ntwo\rthree\r\r\nfour",
    ]) {
      expect(scrub(text)).toBe(text);
    }
  });
});

describe("a value of several lines", () => {
  const ENDS = ["\n", "\r\n", "\r", "\r\r\n"];

  test("is found whatever line ends it is stored and shown with, in JSON too", () => {
    for (const stored of ENDS) {
      const one = createEnvScrubber({ SIGNING_FILE: lines.join(stored) });
      for (const shown of ENDS) {
        const text = `a${shown}${lines.join(shown)}${shown}b`;
        for (let depth = 0; depth <= 3; depth += 1) {
          const got = readBack(one(writtenBy(JSON.stringify, text, depth)), depth);
          expect([stored, shown, depth, got]).toEqual([
            stored,
            shown,
            depth,
            `a${shown}«SIGNING_FILE»${shown}b`,
          ]);
        }
      }
    }
  });
});

describe("a value an env file writes on one line", () => {
  test("is found with its breaks as written and as line breaks, in JSON too", () => {
    const stored = lines.join("\\n");
    const one = createEnvScrubber({ SIGNING_FILE: stored });
    for (const shown of [stored, lines.join("\n"), lines.join("\r\n")]) {
      for (let depth = 0; depth <= 3; depth += 1) {
        const got = readBack(one(writtenBy(JSON.stringify, `a ${shown} b`, depth)), depth);
        expect([shown, depth, got]).toEqual([shown, depth, "a «SIGNING_FILE» b"]);
      }
    }
  });
});

describe("the work", () => {
  test("is one search for each value in each reading, however long the text is", () => {
    const searches = (text: string): number => {
      let count = 0;
      const real = String.prototype.indexOf;
      String.prototype.indexOf = function (this: string, ...args: [string, number?]) {
        count += 1;
        return real.apply(this, args);
      };
      try {
        expect(scrub(text)).toBe(text);
      } finally {
        String.prototype.indexOf = real;
      }
      return count;
    };
    for (const unit of ['{"a":"b\\n\\u00e9"}\r\n', "\\\\", "\\\\\\\\n", "\r", "\\r"]) {
      const few = searches(unit.repeat(50));
      expect(few).toBeGreaterThan(0);
      // A value with a `\` in it is looked for in two forms.
      expect(few).toBeLessThanOrEqual(5 * (Object.keys(VALUES).length + 1));
      expect(searches(unit.repeat(5_000))).toBe(few);
    }
  });

  test("a line of 4 MB of escapes is read, and a value at its end is found", () => {
    const line = JSON.stringify({ log: "\n\u00e9/".repeat(1_000_000) });
    const text = line.replace(/"\}$/, `${JSON.stringify(VALUES["SIGNING_FILE"]).slice(1, -1)}"}`);
    const shown = scrub(text);
    expect(shown.endsWith('«SIGNING_FILE»"}')).toBe(true);
    expect(shown.length).toBe(line.length + "«SIGNING_FILE»".length);
  }, 20_000);
});
