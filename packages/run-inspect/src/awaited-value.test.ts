/**
 * One text recorded as many strings, the lines of a file or the pieces of a stream: where a secret's
 * name or flag ends one of them, the value that begins the next is hidden as in the whole text.
 */
import { describe, expect, test } from "bun:test";
import { REDACTED_VALUE, isCredentialKey, maskText } from "@crewhaus/spec-patch";
import { beforeMask } from "./before-mask";
import { maskTree } from "./mask-tree";

const OPTIONS = { isSecretName: isCredentialKey, redacted: REDACTED_VALUE, mask: maskText };
const shown = (view: unknown): unknown => maskTree(beforeMask(view, OPTIONS), OPTIONS);

// Short made-up values: nothing but the name in front of one says what it is.
const VALUE = ["kv", "7q"].join("-");
const OTHER = ["pw", "9z"].join("-");
const file = (first: string, second: string): string =>
  JSON.stringify(
    { mcp: { crm: { command: "npx", args: ["srv", "--api-key", first, "-v"], pass: second } } },
    null,
    2,
  );

/** Each way a text may lie in a view, and how it is read back out of it. */
const PLACES: ReadonlyArray<
  readonly [string, (parts: string[]) => unknown, (view: unknown) => string[]]
> = [
  ["a list of the view", (parts) => ({ lines: parts }), (v) => (v as { lines: string[] }).lines],
  [
    "a JSON text",
    (parts) => ({ out: JSON.stringify({ lines: parts }) }),
    (v) => (JSON.parse((v as { out: string }).out) as { lines: string[] }).lines,
  ],
  [
    "a JSON text in a JSON text",
    (parts) => ({ out: JSON.stringify({ log: JSON.stringify({ lines: parts }) }) }),
    (v) => {
      const { log } = JSON.parse((v as { out: string }).out) as { log: string };
      return (JSON.parse(log) as { lines: string[] }).lines;
    },
  ],
];

describe("a value that begins in the string after its name", () => {
  test("the lines of a file hide what the file hides as one text", () => {
    const text = file(VALUE, OTHER).replace('"pass": ', '"password":\n      ');
    for (const [place, put, take] of PLACES) {
      const lines = take(shown(put(text.split("\n"))));
      expect([place, lines.join("\n")]).toEqual([
        place,
        text.replace(VALUE, REDACTED_VALUE).replace(OTHER, REDACTED_VALUE),
      ]);
    }
    expect(shown(text)).not.toContain(VALUE);
  });

  test("the pieces of a stream cut anywhere between the name and the value", () => {
    // What stands in front of the separator, between it and the value, and behind the value.
    for (const [name, gap, rest] of [
      ['{"a": 1, "password" :', '  "', '", "b": 2}'],
      ['["-y", "--api-key" ,', '  "', '", "x"]'],
      ['{\\"password\\":', ' \\"', '\\", \\"b\\": 2}'],
      ['{"password":', "\n  ", ', "b": 2}'],
    ] as const) {
      const quote = gap.search(/\\?"|$/);
      for (let cut = 0; cut <= quote; cut += 1) {
        for (const between of [[], [""], ["", " ", "\n"]]) {
          const parts = [name + gap.slice(0, cut), ...between, gap.slice(cut) + VALUE + rest];
          for (const [place, put, take] of PLACES) {
            const got = take(shown(put(parts)));
            const wanted = [...parts.slice(0, -1), gap.slice(cut) + REDACTED_VALUE + rest];
            expect([place, got]).toEqual([place, wanted]);
          }
        }
      }
    }
  });

  test("a value that goes on is hidden in the strings after it, up to its quote", () => {
    const parts = ['{"password":', '"first', "second", 'third", "b": "kept"}'];
    for (const [place, put, take] of PLACES) {
      const got = take(shown(put(parts)));
      expect([place, got]).toEqual([
        place,
        [parts[0], `"${REDACTED_VALUE}`, REDACTED_VALUE, `${REDACTED_VALUE}", "b": "kept"}`],
      ]);
    }
  });

  test("another string, a key and what lies outside the list keep theirs", () => {
    for (const view of [
      // The flag is an object's value, and a key follows.
      { lines: ['  "flag": "--api-key",', '  "next": "kept"'] },
      { lines: ['  "name": "crm",', '  "url": "kept"'] },
      // What follows is no value of the name: an object, a list, another kind of quote.
      { lines: ['"--api-key",', '\\"kept\\"'] },
      { lines: ['"--api-key",', "kept"] },
      { lists: [['"password":'], ['"kept"']] },
      { a: '"password":', b: '"kept"' },
      { out: JSON.stringify({ lists: [['"password":'], ['"kept"']] }) },
      { out: JSON.stringify({ rows: [{ t: '"password":' }, { t: '"kept"' }] }) },
      { lines: ["a", "b", '"password"', '"kept"'] },
    ]) {
      expect(shown(view)).toEqual(view);
    }
    // An object's key stands between two parts of a text and is none of them.
    const record = JSON.stringify({ a: '"password":', '"k"': `"${VALUE}"` });
    expect(shown(record)).toBe(record.replace(VALUE, REDACTED_VALUE));
  });

  test("a long run of space or of names behind a separator is read a bounded number of times", () => {
    const reads = (text: string): number => {
      let count = 0;
      const real = RegExp.prototype.exec;
      RegExp.prototype.exec = function (this: RegExp, input: string) {
        count += 1;
        return real.call(this, input);
      };
      try {
        beforeMask({ lines: [text, text] }, { ...OPTIONS, mask: (s) => s });
      } finally {
        RegExp.prototype.exec = real;
      }
      return count;
    };
    for (const unit of [" ", "\\n", '"a":', '"--api-key",']) {
      const once = reads(`"password":${unit.repeat(2_000)}`);
      const twice = reads(`"password":${unit.repeat(4_000)}`);
      expect([unit, twice <= 2.05 * once + 50]).toEqual([unit, true]);
    }
  });
});
