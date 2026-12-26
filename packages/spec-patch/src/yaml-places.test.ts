/** Where each value of a YAML text is written, so that it can be changed there and nothing else. */
import { describe, expect, test } from "bun:test";
import { Parser } from "yaml";
import { type PlacedNode, placedYaml, yamlFault } from "./yaml-places";

/** Each scalar of `text` as the text that is written there, a list or a map as itself. */
function written(text: string): unknown {
  const say = (node: PlacedNode | undefined): unknown => {
    if (node === undefined) return null;
    if (node.kind === "scalar") return text.slice(node.start, node.end);
    if (node.kind === "alias") return `alias ${node.of}: ${text.slice(node.start, node.end)}`;
    if (node.kind === "list") return node.items.map(say);
    return node.pairs.map(({ key, value }) => [say(key), say(value)]);
  };
  return placedYaml(text)?.roots.map(say);
}
const scalarsOf = (text: string): Array<Extract<PlacedNode, { kind: "scalar" }>> => {
  const out: Array<Extract<PlacedNode, { kind: "scalar" }>> = [];
  const walk = (node: PlacedNode | undefined): void => {
    if (node?.kind === "scalar") out.push(node);
    else if (node?.kind === "list") node.items.forEach(walk);
    else if (node?.kind === "map") {
      for (const { key, value } of node.pairs) {
        walk(key);
        walk(value);
      }
    }
  };
  placedYaml(text)?.roots.forEach(walk);
  return out;
};

test("each document of a text has a value at the top, an empty one too", () => {
  for (const [text, documents] of [
    ["a: 1\n", 1],
    ["---\na: 1\n", 1],
    ["a:\n---\n1\n", 2],
    ["a:\n...\n1\n", 2],
    ["a: 1\n---\n", 2],
    ["# a\n---\n# b\n", 1],
    ["---\n---\n---\na\n", 3],
  ] as const) {
    expect([text, placedYaml(text)?.roots.length]).toEqual([text, documents]);
  }
});

describe("yamlFault", () => {
  test("answers what the fault is and its place, and nothing for YAML", () => {
    for (const [text, fault] of [
      [
        "a: 1\nb: 'x' y\n",
        "something stands where YAML expects nothing or something else (line 2, column 8)",
      ],
      ["a: 1\n---\nb: 2\n", "the text holds more than one document (line 2, column 1)"],
      ["a: *x\n", "a value begins with *, which names an anchor that is not there"],
      ["a: &x 1\nb: *x\nc: !own 2\n", undefined],
      ["", undefined],
    ] as const) {
      expect([text, yamlFault(text)]).toEqual([text, fault]);
    }
  });

  test("the library's own message, which has a line of the text in it, is made for no fault", () => {
    // It marks the place under that line with a run of spaces.
    const real = String.prototype.repeat;
    let made = 0;
    String.prototype.repeat = function (this: string, count: number) {
      made += 1;
      return real.call(this, count);
    };
    try {
      expect(yamlFault("a: ]]]]]]]]\n]\n")).toEndWith("(line 1, column 4)");
    } finally {
      String.prototype.repeat = real;
    }
    expect(made).toBe(0);
  });
});

describe("placedYaml", () => {
  test("a value's place holds its quotes or its block's sign, and no line break at its end", () => {
    for (const [text, places] of [
      ["a: b\n", [[["a", "b"]]]],
      ["a: 'x''y' # c\r\n", [[["a", "'x''y'"]]]],
      [
        "a: |+ # c\n  x\n  y\n\n\nb: >-\n  q\n  r\n",
        [
          [
            ["a", "|+ # c\n  x\n  y"],
            ["b", ">-\n  q\n  r"],
          ],
        ],
      ],
      ['a: "x\\\n  y"\n', [[["a", '"x\\\n  y"']]]],
      [
        "a: b\n  c\nd:\n",
        [
          [
            ["a", "b\n  c"],
            ["d", ""],
          ],
        ],
      ],
      [
        '{"a": [1, true], b: {c: d}}',
        [
          [
            ['"a"', ["1", "true"]],
            ["b", [["c", "d"]]],
          ],
        ],
      ],
      [
        "? a\n: b\n? [c]\n: d\n",
        [
          [
            ["a", "b"],
            [["c"], "d"],
          ],
        ],
      ],
      ["[a: b, c]", [[[["a", "b"]], "c"]]],
      ["- &k !!str x\n- *k\n- !!int 5\n", [["x", "alias k: *k", "5"]]],
      ["!!omap [a: 1]", [[[["a", "1"]]]]],
      ["a: 1\n---\n- b\n", [[["a", "1"]], ["b"]]],
      ["# only\n", []],
      ["", []],
    ] as const) {
      expect([text, written(text)]).toEqual([text, places as unknown]);
    }
  });

  test("a value says what it reads as, how it is written, its anchor and its tag's place", () => {
    const text = `a: &k !!str 'x''y'\nb: !!int &m 5\nc: |\n  z\nd: "\\u0041"\n`;
    const [, a, , b, , c, , d] = scalarsOf(text);
    expect([a?.says, a?.style, a?.anchor]).toEqual(["x'y", "quoted", "k"]);
    expect([b?.says, b?.style, b?.anchor]).toEqual(["5", "plain", "m"]);
    expect([c?.says, c?.style, c?.anchor]).toEqual(["z\n", "block", undefined]);
    expect(d?.says).toBe("A");
    expect([a, b, c].map((node) => node?.tag && text.slice(node.tag.start, node.tag.end))).toEqual([
      "!!str",
      "!!int",
      undefined,
    ]);
  });

  test("a list and a map have a place, and what stands in front of any value has one", () => {
    const text = "a: &m !t {b: !u}\nc: !!seq\n  - &n\n  - [d: e]\n";
    const pairs = placedYaml(text)?.roots.flatMap((root) =>
      root.kind === "map" ? root.pairs : [],
    );
    const [map, list] = (pairs ?? []).map(({ value }) => value);
    const say = (place?: { start: number; end: number }) =>
      place && text.slice(place.start, place.end);
    expect([say(map), say(map?.tag), say(map?.anchorAt), map?.anchor]).toEqual([
      "{b: !u}",
      "!t",
      "&m",
      "m",
    ]);
    const inner = map?.kind === "map" ? map.pairs[0]?.value : undefined;
    expect([say(inner), say(inner?.tag)]).toEqual(["", "!u"]);
    expect([say(list)?.startsWith("- &n"), say(list?.tag)]).toEqual([true, "!!seq"]);
    const items = list?.kind === "list" ? list.items : [];
    expect([say(items[0]), say(items[0]?.anchorAt)]).toEqual(["", "&n"]);
    const nested = items[1]?.kind === "list" ? items[1].items[0] : undefined;
    expect([nested?.kind, say(nested)]).toEqual(["map", "d: e"]);
  });

  test("every comment has its place, in the order they are written", () => {
    const text = `# 1\na: b # 2\nc: # 3\n  # 4\n  - |- # 5\n    # no\n  - {d: [e, # 6\n    f]} # 7\n"#": '# no' #8\n---\n# 9\n`;
    const read = placedYaml(text);
    expect(read?.comments.map(({ start, end }) => text.slice(start, end))).toEqual([
      "# 1",
      "# 2",
      "# 3",
      "# 4",
      "# 5",
      "# 6",
      "# 7",
      "#8",
      "# 9",
    ]);
    const marked = "\ufeff%YAML 1.2\n--- # a\n!t &x {a: *x , ? b : !u}\n...\n";
    expect(placedYaml(marked)?.roots.length).toBe(1);
  });

  test("a text that is not all YAML is not read", () => {
    for (const text of [
      "a: b: c\nd: e\n",
      'd: e\nx: "\n',
      "d: e\n]\n",
      "[d, e",
      // The library passes over what stands behind the second quote without an error.
      "? ''x'\n: 1\nd: e\n",
    ]) {
      expect([text, placedYaml(text)]).toEqual([text, undefined]);
    }
  });

  test("a text with more than 256 spaces and tabs in a row is not read", () => {
    const parse = Parser.prototype.parse;
    let parsed = 0;
    Parser.prototype.parse = function (this: Parser, ...args: Parameters<typeof parse>) {
      parsed += 1;
      return parse.apply(this, args);
    };
    try {
      for (const blank of [" ", "\t", " \t"]) {
        const row = (length: number): string => blank.repeat(length).slice(0, length);
        for (const say of [
          (row: string) => `a: x\n ${row}y\n`,
          (row: string) => `a: 'x\n ${row}y'\n`,
          (row: string) => `a: x ${row}y\n`,
        ]) {
          expect(placedYaml(say(row(255)))).toBeDefined();
          expect(yamlFault(say(row(255)))).toBeUndefined();
          expect(parsed).toBe(2);
          expect(placedYaml(say(row(256)))).toBeUndefined();
          expect(yamlFault(say(row(256)))).toBe("it can't be read");
          expect(parsed).toBe(2);
          parsed = 0;
        }
      }
    } finally {
      Parser.prototype.parse = parse;
    }
  });

  test("reads no further than the first thing the parser takes for a fault", () => {
    const parse = Parser.prototype.parse;
    let taken = 0;
    Parser.prototype.parse = function* (this: Parser, ...args: Parameters<typeof parse>) {
      for (const token of parse.apply(this, args)) {
        taken += 1;
        yield token;
      }
    };
    try {
      expect(placedYaml(`a: b\n${"]".repeat(1_000)}`)).toBeUndefined();
    } finally {
      Parser.prototype.parse = parse;
    }
    expect(taken).toBeLessThan(5);
  });

  test("a text too deep or too long is not read", () => {
    const deep = (levels: number): string => `${"[".repeat(levels)}${"]".repeat(levels)}`;
    expect(placedYaml(deep(200))).toBeDefined();
    for (const levels of [300, 100_000]) expect(placedYaml(deep(levels))).toBeUndefined();
    const nested = Array.from({ length: 300 }, (_, i) => `${" ".repeat(i)}a:`).join("\n");
    expect(placedYaml(nested)).toBeUndefined();
    expect(placedYaml("a".repeat(1024 * 1024 + 1))).toBeUndefined();
    // The text of a hundred thousand brackets is read by the library's parser, which takes a while.
  }, 20_000);
});
