/**
 * A save keeps every value Home hides: a mark Home shows in the place of a value is never
 * written for it, whichever editor sends it, and an author's own marks stay.
 *
 * First the walk and the one rule on their own, then a comparison over random files, then the
 * doors of a running Home: the versioned API's save of criteria, the older editor's checks
 * route in both its forms, and the spec editors.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { foldStates } from "@crewhaus/control-records";
import { commandsLedgerOf } from "@crewhaus/control-service";
import { applyGradersEdits } from "@crewhaus/eval-grader";
import { createEnvScrubber } from "@crewhaus/harness-supervisor";
import { gradersRevision } from "@crewhaus/quality-service";
import { diffSpecYaml } from "@crewhaus/spec-patch";
import { specRev } from "@crewhaus/spec-patch/commit";
import { type V1Home, v1Home } from "./__test__/v1-home";
import { UNBOUNDED_CHECKS, newlyMaskedSpan } from "./builders";
import { type TextScrubber, homeAnswer, maskSpecYaml, servedText } from "./mask";
import {
  type MarkHit,
  type PlacedString,
  addedMark,
  commentsOf,
  markIn,
  marksOverHidden,
  parsedTree,
  placeOfHit,
  shownTexts,
  walkPlaced,
} from "./masked-values";
import { maskedPlaceholderPaths } from "./spec-edit";

/** A value with a credential's shape, made of parts: never a real one. */
const token = (n = 0): string =>
  ["gh", "p_", "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3x", String(10 + (n % 90))].join("");

/** A document as block YAML, its strings and names quoted. */
function yamlOf(value: unknown, pad = ""): string {
  if (Array.isArray(value)) {
    const items = value.map((item) => `${pad}-\n${yamlOf(item, `${pad}  `)}`);
    return items.join("");
  }
  if (typeof value === "object" && value !== null) {
    const rows = Object.entries(value).map(([key, inner]) => {
      const name = /^\w+$/.test(key) ? key : JSON.stringify(key);
      return typeof inner === "object" && inner !== null
        ? `${pad}${name}:\n${yamlOf(inner, `${pad}  `)}`
        : `${pad}${name}: ${JSON.stringify(inner)}\n`;
    });
    return rows.join("");
  }
  return `${pad}${JSON.stringify(value)}\n`;
}

describe("a mark that was added to a text", () => {
  const scrubHost: TextScrubber = (text) => text.replaceAll("acme.internal", "«ACME_HOST»");
  const redacted = ["[redac", "ted]"].join("");

  test("is any of the three, where the stored text holds it less often", () => {
    for (const mark of ["***", redacted, "«BOT_TOKEN»"]) {
      expect(addedMark(`a ${mark} b`, "a b")).toBe(mark);
      expect(addedMark(`a ${mark} b ${mark}`, `a ${mark} b`)).toBe(mark);
      expect(addedMark(`${mark} moved, and a word`, `a ${mark} b`)).toBeUndefined();
      expect(addedMark("a b", `a ${mark} b`)).toBeUndefined();
    }
  });

  test("one kind does not stand for another", () => {
    expect(addedMark(`a ${redacted}`, "a ***")).toBe(redacted);
  });

  test("a word in guillemets is a quotation, unless Home shows that one of the item", () => {
    const shown = shownTexts(["deploy to acme.internal"], scrubHost);
    expect(addedMark("le «Fram»", "le bateau", shown)).toBeUndefined();
    expect(addedMark("deploy to «ACME_HOST» now", "deploy to acme.internal", shown)).toBe(
      "«ACME_HOST»",
    );
    // The other two have one meaning wherever they stand.
    expect(addedMark(`a ${redacted}`, "a", shown)).toBe(redacted);
    expect(addedMark("a ***", "a", shown)).toBe("***");
  });

  test("an item's own quotation is no mark of Home's, however often it is written", () => {
    for (const stored of ["le «Fram»", "le «Fram» près de acme.internal"]) {
      const shown = shownTexts([stored, "«Fram»"], scrubHost);
      expect([stored, addedMark(`«Fram», ${stored}, «Fram»`, stored, shown)]).toEqual([
        stored,
        undefined,
      ]);
    }
  });

  test("a variable whose name holds a space is a mark, and a quotation with one is text", () => {
    const scrubLine: TextScrubber = (text) => text.replaceAll("acme.internal", "«MY HOST»");
    const shown = shownTexts(["deploy to acme.internal"], scrubLine);
    expect(addedMark("deploy to «MY HOST» now", "deploy to acme.internal", shown)).toBe(
      "«MY HOST»",
    );
    expect(addedMark("« bonjour » et «le Fram»", "bonjour", shown)).toBeUndefined();
  });

  test("a mark of Home's is one also where the item holds the same word itself", () => {
    for (const stored of [
      "«ACME_HOST» is acme.internal",
      // What is hidden holds the word, so Home shows it no more often than it is stored.
      `{"password": "«ACME_HOST»", "host": "acme.internal"}`,
      "https://u:«ACME_HOST»@x.example, then acme.internal",
      "«acme.internal»",
    ]) {
      const shown = shownTexts([stored], scrubHost);
      expect([stored, shown.hides, [...shown.names]]).toEqual([stored, true, ["«ACME_HOST»"]]);
      for (const view of servedText(stored, scrubHost)) {
        expect(addedMark(`${view} «ACME_HOST»`, stored, shown)).toBeDefined();
      }
    }
    expect(shownTexts(["le «Fram»", "plain"], scrubHost)).toEqual({
      hides: false,
      names: new Set(),
    });
  });
});

/** Every string of `incoming` as the walk places it over `stored`. */
function placed(stored: string, incoming: string): PlacedString[] {
  const out: PlacedString[] = [];
  walkPlaced(parsedTree(stored)?.tree, parsedTree(incoming)?.tree, (at) => {
    out.push(at);
    return true;
  });
  return out;
}
const valueAt = (all: readonly PlacedString[], path: string) =>
  all.find((at) => at.kind === "value" && at.path.join(".") === path);

describe("where a string stands", () => {
  test("a list item with an id, else a name, is known by it; one with neither by its index", () => {
    const stored = [
      "a:",
      "  - { id: one, text: first }",
      "  - { id: two, text: second }",
      "b:",
      "  - { name: x, text: third }",
      "c: [p, q]",
      "",
    ].join("\n");
    const incoming = [
      "a:",
      "  - { id: two, text: S }",
      "  - { id: one, text: F }",
      "  - { id: new, text: N }",
      "b:",
      "  - { name: y, text: T }",
      "c: [Q, P, R]",
      "",
    ].join("\n");
    const all = placed(stored, incoming);
    const was = (path: string) => {
      const at = valueAt(all, path);
      return [at?.stored, at?.byName];
    };
    expect(was("a.0.text")).toEqual(["second", true]);
    expect(was("a.1.text")).toEqual(["first", true]);
    expect(was("a.2.text")).toEqual([undefined, true]);
    expect(was("b.0.text")).toEqual([undefined, true]);
    expect([was("c.0"), was("c.1"), was("c.2")]).toEqual([
      ["p", false],
      ["q", false],
      [undefined, false],
    ]);
  });

  test("items with one name pair off in order while both lists hold equally many, else match nothing", () => {
    const list = (...texts: string[]): string =>
      `a:\n${texts.map((t) => `  - { id: x, t: ${t} }\n`).join("")}`;
    const found = (stored: string, incoming: string) =>
      placed(stored, incoming)
        .filter((at) => at.kind === "value" && at.path.at(-1) === "t")
        .map((at) => [at.stored, at.byName]);
    expect(found(list("one", "two"), list("One", "Two"))).toEqual([
      ["one", false],
      ["two", false],
    ]);
    expect(found(list("one", "two"), list("two"))).toEqual([[undefined, true]]);
    expect(found(list("one"), list("one", "two"))).toEqual([
      [undefined, false],
      [undefined, false],
    ]);
    // An item is counted under its name too, when it is known by its id.
    const mixed = "a: [{ id: q, name: n, t: one }, { name: n, t: two }]\n";
    expect(found(mixed, mixed)).toEqual([
      ["one", true],
      ["two", false],
    ]);
  });

  test("own keys only, a key that names a prototype included", () => {
    const stored = 'a: { "__proto__": { t: held }, constructor: { t: kept } }\n';
    const all = placed(stored, stored);
    expect(valueAt(all, "a.__proto__.t")?.stored).toBe("held");
    const none = placed("a: {}\n", stored).filter(
      (at) => at.kind === "key" && at.path.length === 2,
    );
    expect(none.map((at) => [at.text, at.stored])).toEqual([
      ["constructor", undefined],
      ["__proto__", undefined],
    ]);
  });

  /** How often anything is set down on a list while `work` runs: what is put aside to be read later. */
  function putAside(work: () => void): number {
    const push = Array.prototype.push;
    let count = 0;
    Array.prototype.push = function counted(this: unknown[], ...items: unknown[]) {
      count += items.length;
      return push.apply(this, items);
    };
    try {
      work();
    } finally {
      Array.prototype.push = push;
    }
    return count;
  }

  test("a document too large or too deep is asked about before any of it is walked, on either side", () => {
    const LIMIT = 200_000;
    const long = { list: Array.from({ length: 1_000_000 }, () => "***") };
    let deep: unknown = "***";
    for (let i = 0; i < 100_000; i += 1) deep = { a: deep };
    const plain = { a: "***" };
    for (const [what, stored, sent] of [
      ["long, sent", plain, long],
      ["long, stored", long, plain],
      ["deep, sent", plain, deep],
      ["deep, stored", deep, plain],
    ] as const) {
      let visits = 0;
      let whole = true;
      const aside = putAside(() => {
        whole = walkPlaced(stored, sent, () => {
          visits += 1;
          return true;
        });
      });
      expect([what, whole, visits, aside < LIMIT]).toEqual([what, false, 0, true]);
    }
    // A large file of settings is walked to its end, and nothing is set down twice.
    const settings = {
      rows: Array.from({ length: 20_000 }, (_, i) => ({ id: `r${i}`, title: `t ${i}` })),
    };
    let visits = 0;
    const aside = putAside(() => {
      expect(
        walkPlaced(settings, settings, (at) => {
          visits += 1;
          return at.stored === at.text;
        }),
      ).toBe(true);
    });
    // One key at the top, and two keys and two values in each row.
    expect(visits).toBe(1 + 20_000 * 4);
    expect(aside).toBeLessThan(LIMIT);
  }, 20_000); // makes a list of a million entries

  test("such checks are refused, sent or stored, and a large ordinary file is saved", () => {
    const nested = (depth: number) => `a: ${"[".repeat(depth)}x${"]".repeat(depth)}\n`;
    expect(newlyMaskedSpan("a: x\n", nested(100))).toBe(UNBOUNDED_CHECKS);
    expect(newlyMaskedSpan(nested(100), "a: x\n")).toBe(UNBOUNDED_CHECKS);
    // One entry more than a document may hold.
    const long = `a: [${"x, ".repeat(200_000)}x]\n`;
    expect(newlyMaskedSpan("a: x\n", long)).toBe(UNBOUNDED_CHECKS);
    const rows = Array.from({ length: 3_000 }, (_, i) => ({
      id: `r${i}`,
      title: `never *** ${i}`,
    }));
    const stored = yamlOf({ criteria: rows });
    const edited = yamlOf({
      criteria: rows.map((row, i) => (i === 7 ? { ...row, title: "never say *** 7" } : row)),
    });
    expect(newlyMaskedSpan(stored, edited)).toBeNull();
  }, 30_000); // parses a list of two hundred thousand entries

  test("a document that unfolds past reading is not walked", () => {
    // Nine levels of ten references each: a few hundred bytes, a billion nodes.
    const levels = Array.from({ length: 9 }, (_, i) =>
      i === 0
        ? "l0: &l0 [x, x, x, x, x, x, x, x, x, x]"
        : `l${i}: &l${i} [${Array.from({ length: 10 }, () => `*l${i - 1}`).join(", ")}]`,
    );
    const unfolding = `${levels.join("\n")}\n`;
    // Built as shared references: the text's own reader stops at such a document sooner.
    let node: unknown = ["x"];
    for (let i = 0; i < 9; i += 1) node = Array.from({ length: 10 }, () => node);
    let seen = 0;
    const whole = walkPlaced(node, node, () => {
      seen += 1;
      return true;
    });
    expect([whole, seen]).toEqual([false, 0]);
    // Whichever of the two stops it, such a file is never saved over one that can be read.
    const readable = parsedTree(unfolding) !== undefined;
    expect(newlyMaskedSpan("a: b\n", unfolding) !== null).toBe(readable);
  });
});

describe("what is refused, and what is saved", () => {
  const steps = (...all: ReadonlyArray<readonly [string, string]>): string =>
    yamlOf({ name: "w", steps: all.map(([name, instructions]) => ({ name, instructions })) });
  const refused = (stored: string, sent: string, scrub?: TextScrubber): string[] =>
    marksOverHidden(stored, sent, scrub).map((hit) => `${hit.kind} ${hit.path.join(".")}`);
  const USE = `Use ${token()} nicely`;

  test("a hidden value that is gone takes every new text with a mark along, wherever it stands", () => {
    const list = (...items: string[]) => yamlOf({ list: items });
    const checks = (...rows: ReadonlyArray<readonly [string, string]>) =>
      yamlOf({ criteria: rows.map(([id, title]) => ({ id, title })) });
    const own = "Never say *** aloud";
    const call = `Call it with ${token(1)} each time`;
    for (const [what, stored, sent, where] of [
      [
        "a renamed step, its words edited",
        steps(["fetch", USE]),
        steps(["get", "Use *** very nicely"]),
        "value steps.0.instructions",
      ],
      [
        "a list that moved up, its words edited",
        list("first", USE),
        list("Use *** very nicely"),
        "value list.0",
      ],
      [
        "a renamed key, its words edited",
        yamlOf({ note: USE }),
        yamlOf({ hint: "Use *** very nicely" }),
        "value hint",
      ],
      ["a key", yamlOf({ [`k ${token()}`]: 1 }), yamlOf({ "the k ***": 1 }), "key the k ***"],
      [
        "a comment, its words edited",
        `# key ${token()} here\nn: 1\n`,
        "# the key *** here\nn: 1\n",
        "comment ",
      ],
      [
        "a comment's value, written into a setting",
        `# key ${token()}\na: "*** first"\n`,
        'a: "the key is ***"\n',
        "value a",
      ],
      [
        "one text put into another",
        checks(["own", own], ["call", call]),
        checks(["own", "Call it with *** each time"]),
        "value criteria.0.title",
      ],
      [
        "two ids exchanged",
        checks(["own", own], ["call", call]),
        checks(["call", own], ["own", "Call it with *** each time"]),
        "value criteria.0.title",
      ],
      [
        "an own mark where the hidden value stood",
        checks(["own", own], ["call", call]),
        checks(["call", own]),
        "value criteria.0.title",
      ],
      [
        "a second copy of an own mark",
        yamlOf({ a: own, b: call }),
        yamlOf({ a: own, c: own }),
        "value c",
      ],
      [
        "beside an own mark in one text",
        yamlOf({ a: `*** and ${token()}` }),
        yamlOf({ a: "and ***" }),
        "value a",
      ],
    ] as const) {
      expect([what, refused(stored, sent)[0]]).toEqual([what, where]);
      expect([what, newlyMaskedSpan(stored, sent)]).not.toEqual([what, null]);
    }
  });

  test("a text that is just what a hidden one is shown as is never new, though nothing is gone", () => {
    const stored = yamlOf({ a: USE, b: "plain" });
    expect(refused(stored, yamlOf({ a: USE, b: "Use *** nicely" }))).toEqual(["value b"]);
    expect(refused(stored, yamlOf({ a: USE, b: "Say ***please***" }))).toEqual([]);
  });

  test("whatever hides a value, the file as Home shows it is not written back", () => {
    const opaque = ["Zx81kQp0Lm27Vb93", "Nc45Rt67Yh12Gf38Dw0A"].join("");
    const split = [token().slice(0, 9), token().slice(9)].join("\u200B");
    const known = createEnvScrubber({ SUPPORT_LINE: "AcmeSupportLine42" });
    const edit = (text: string): string =>
      text.replace("word: x", "word: y").replace('word: "x"', 'word: "y"');
    const escaped = `{"note": "${["\\u0067", token().slice(1)].join("")}"}`;
    for (const [what, stored] of [
      ["its shape", yamlOf({ a: USE, word: "x" })],
      ["the name it stands under", yamlOf({ m: { "access token": opaque }, word: "x" })],
      ["the same, under other names", yamlOf({ m: { tokens: opaque, keys: opaque }, word: "x" })],
      ["no quotes around it", `m:\n  tokens: ${opaque}\nl:\n- ${token()}\nword: x\n`],
      [
        "the line in front of it",
        'word: x\ntools:\n- "mcp__vault__read-secret"\n- "mcp__vault__list_every_item_of_one_folder"\n',
      ],
      ["a number", `m:\n  tokens: ${"8".repeat(40)}\nword: x\n`],
      ["characters nobody sees in it", yamlOf({ a: `Use ${split} to call.`, word: "x" })],
      ["an escape in a JSON text", yamlOf({ a: escaped, word: "x" })],
      ["an environment that holds it", yamlOf({ a: "Call AcmeSupportLine42", word: "x" })],
      ["a comment", `# key ${token()}\nword: x\n`],
      ["a file cut short", `a: ${token()}\nword: x\nb: [\n`],
    ] as const) {
      let differ = 0;
      const tree = parsedTree(stored)?.tree;
      const asText = String(homeAnswer(maskSpecYaml(stored), known));
      const asTree = tree === undefined ? stored : yamlOf(homeAnswer(tree, known));
      for (const shown of [asText, asTree]) {
        if (markIn(shown) === undefined) continue;
        differ += 1;
        const sent = edit(shown).replace("b: [\n", "");
        expect([what, sent === shown]).toEqual([what, false]);
        expect([what, refused(stored, sent, known).length > 0, sent]).toEqual([what, true, sent]);
      }
      expect([what, differ > 0]).toEqual([what, true]);
      // The same edit made on the file itself is saved.
      expect([what, refused(stored, edit(stored), known)]).toEqual([what, []]);
    }
  });

  test("a list item that may have moved up is told from what is gone", () => {
    const list = (...items: string[]) => yamlOf({ list: items });
    // Either of the two may be the one that is left.
    expect(refused(list("***", token()), list("***"))).toEqual(["value list.0"]);
    expect(refused(`# ***\nn: 1\n# ${token()}\n`, "n: 1\n# ***\n")).toEqual(["comment "]);
    // The one in front was taken out, and the author's own moved up.
    expect(refused(list(USE, "x *** y"), list("x *** y"))).toEqual([]);
    expect(refused(yamlOf({ a: "***", b: token() }), yamlOf({ a: "***" }))).toEqual([]);
  });

  test("an author's own marks stay, where they are and where they move to", () => {
    const own = ["Never *** aloud", "Call «SUPPORT_LINE» kindly", "See [redacted]"] as const;
    const stored = steps(["a", own[0]], ["b", own[1]], ["c", own[2]], ["d", USE]);
    expect(refused(stored, stored)).toEqual([]);
    const moved = steps(["d", USE], ["x", own[2]], ["y", own[1]], ["z", own[0]]);
    expect(refused(stored, moved)).toEqual([]);
    expect(refused(stored, steps(["a", own[0]], ["b", own[1]], ["c", own[2]]))).toEqual([]);
    expect(refused(yamlOf({ l: [own[1], "z"] }), yamlOf({ l: ["z", own[1]] }))).toEqual([]);
    // Two steps of one name, and an edit elsewhere.
    for (const other of ["Say hello first.", "Then stop.", USE]) {
      const twins = steps(["draft", own[1]], ["draft", other]);
      expect(refused(twins, twins.replace('name: "w"', 'name: "v"'))).toEqual([]);
    }
  });

  test("*** is prose while no hidden value is missing", () => {
    const stored = yamlOf({ a: USE, b: "plain" });
    const prose = "Write ***bold*** words about **/***";
    expect(refused(stored, yamlOf({ a: USE, b: prose }))).toEqual([]);
    expect(refused(stored, `${stored}# ***bold***\n`)).toEqual([]);
    expect(refused("a: x\n", 'a: "***"\n')).toEqual([]);
    // Also beside a hidden value with no quotes around it.
    expect(refused(`a: ${token()}\nb: x\n`, `a: ${token()}\nb: ${prose}\n`)).toEqual([]);
    expect(refused(stored, yamlOf({ b: prose }))).toEqual(["value b"]);
    // The other two marks are never typed as prose.
    for (const mark of ["[redacted]", "«SUPPORT_LINE»"]) {
      expect(refused(stored, yamlOf({ a: USE, b: `see ${mark}` }))).toEqual(["value b"]);
      expect(refused(stored, `${stored}# ${mark}\n`)).toEqual(["comment "]);
    }
  });

  test("a file nobody can read as settings is hidden whole when Home hides any of it", () => {
    const sent = 'a: "***"\n';
    expect(refused(`a: [unclosed ${token()}\n`, sent)).toEqual(["value a"]);
    expect(refused("a: [unclosed ***\n", sent)).toEqual([]);
    // A mark where YAML takes it for something else is read all the same.
    expect(refused(yamlOf({ a: token() }), "a: ***\n")).toEqual(["value a"]);
    // A text that is not YAML is refused by whoever parses it.
    expect(refused("a: x\n", "a: [unclosed ***\n")).toEqual([]);
    expect(newlyMaskedSpan("", sent)).toBeNull();
  });

  test("a value that stands in two places is kept in both", () => {
    const stored = yamlOf({ a: USE, b: USE });
    expect(refused(stored, yamlOf({ a: "Use *** very nicely", b: USE }))).toEqual(["value a"]);
    expect(refused(stored, yamlOf({ a: USE, b: "Use *** very nicely" }))).toEqual(["value b"]);
    // Also where the save holds it as often as the file does, in a place of its own.
    const copied = yamlOf({ a: "Use *** very nicely", b: USE, c: USE });
    expect(refused(stored, copied)).toEqual(["value a"]);
    // Prose where it does not stand, and an edit beside both, are saved.
    const more = yamlOf({ a: USE, b: USE, c: "Write ***bold*** words" });
    expect(refused(stored, more)).toEqual([]);
    expect(refused(more, more.replace("bold", "plain"))).toEqual([]);
  });

  test("a hidden value in a list without names may move, and the list keeps it", () => {
    const H = USE;
    const bold = "Write ***bold*** words";
    const map = (text: string) => ({ text });
    for (const [what, stored, sent] of [
      ["an item in front, with prose", { l: [H, "p"] }, { l: [bold, H, "p"] }],
      ["an item in front", { l: [H, "p"], k: "x" }, { l: ["n", H, "p"], k: bold }],
      ["one taken out", { l: ["n", H, "p"], k: "x" }, { l: [H, "p"], k: bold }],
      ["another order", { l: ["n", H, "p"], k: "x" }, { l: ["p", "n", H], k: bold }],
      [
        "another order of maps",
        { l: [map("n"), map(H)], k: "x" },
        { l: [map(H), map("n")], k: bold },
      ],
    ] as const) {
      expect([what, refused(yamlOf(stored), yamlOf(sent))]).toEqual([what, []]);
    }
    // One the list holds less often is gone, wherever else the save puts a copy.
    for (const [what, stored, sent, at] of [
      ["a copy elsewhere", { l: [H, "p"], k: "x" }, { l: ["Use *** well", "p"], k: H }, "l.0"],
      ["one of two", { l: [H, H], k: "x" }, { l: [H, "Use *** well"], k: H }, "l.1"],
      ["in a map", { l: [map(H)], k: "x" }, { l: [map("Use *** well")], k: H }, "l.0.text"],
      ["the list under another name", { l: [H], k: "x" }, { m: [H], k: bold }, "k"],
    ] as const) {
      expect([what, refused(yamlOf(stored), yamlOf(sent))]).toEqual([what, [`value ${at}`]]);
    }
  });

  test("a variable whose name holds a space is a mark like any other", () => {
    const known = createEnvScrubber({ "MY LINE": "AcmeSupportLine42" });
    const stored = yamlOf({ a: "Call AcmeSupportLine42", b: "plain" });
    const shown = String(homeAnswer(maskSpecYaml(stored), known));
    expect(shown).toContain("«MY LINE»");
    expect(refused(stored, shown, known)).toEqual(["value a"]);
    expect(refused(stored, yamlOf({ a: "Dial «MY LINE» now", b: "plain" }), known)).toEqual([
      "value a",
    ]);
    // Typed as prose where nothing is hidden, it is saved.
    expect(refused("a: x\n", yamlOf({ a: "Call it «my name»" }), known)).toEqual([]);
    // In front of a value YAML would end it at the space: it is one mark there too. (A tag with
    // one is no YAML, so whoever parses the save refuses it.)
    for (const [own, seen] of [
      ["a: &AcmeSupportLine42 x\nb: y\n", "a: &«MY LINE» x\nb: y\n"],
      ["a: [&AcmeSupportLine42 x]\nb: y\n", "a: [&«MY LINE» x]\nb: y\n"],
    ] as const) {
      expect(String(homeAnswer(maskSpecYaml(own), known))).toBe(seen);
      const [hit] = marksOverHidden(own, seen, known);
      expect([hit?.kind, hit?.mark]).toEqual(["beside", "«MY LINE»"]);
      // An edit that keeps it, with marks of the author's own beside it, is saved.
      expect(refused(own, own.replace("b: y", 'b: "***bold***"'), known)).toEqual([]);
    }
  });

  test("a tag, an anchor or a directive is never saved as a mark", () => {
    const secret = token(8);
    for (const [what, stored, sent] of [
      ["a tag", `a: !${secret} x\n`, "a: !*** x\n"],
      ["an anchor", `a: &${secret} x\n`, "a: &*** x\n"],
      [
        "a directive",
        `%TAG !e! tag:${secret},2000:\n---\na: x\n`,
        "%TAG !e! tag:***,2000:\n---\na: x\n",
      ],
      ["a tag, where nothing was", "a: x\n", "a: !*** x\n"],
      ["a second copy of an own one", "a: &*** x\n", "a: &*** x\nb: &*** y\n"],
      // Too many spaces in a row: what stands beside its values is found plainly.
      ["a tag in a text read plainly", `a: !${secret} x\n`, `a: !*** x\n#${" ".repeat(300)}.\n`],
    ] as const) {
      const [hit] = marksOverHidden(stored, sent);
      expect([what, hit?.kind, hit?.mark, hit?.path]).toEqual([what, "beside", "***", []]);
      expect(placeOfHit(hit as MarkHit)).toBe("a tag or a name in front of a value");
    }
    // An author's own stays, with an edit beside it, and so does the file as it is.
    for (const own of [
      "a: !*** x\nb: y\n",
      "a: &*** x\nb: y\n",
      "%TAG !e! tag:***,2000:\n---\na: x\nb: y\n",
      `a: !${secret} x\nb: y\n`,
    ]) {
      expect([own, refused(own, own.replace("b: y", "b: z"))]).toEqual([own, []]);
    }
    // With nothing stored, only what is never typed is refused.
    expect(marksOverHidden(undefined, "a: !*** x\n")).toEqual([]);
    expect(marksOverHidden(undefined, "a: &«BOT_TOKEN» x\n").map((h) => h.kind)).toEqual([
      "beside",
    ]);
  });

  test("something hidden of which nobody can tell what it is shown as may be any mark", () => {
    // Shown, the file is no YAML any more: no part of it can be paired with what is shown.
    const scrub: TextScrubber = (text) => text.replaceAll("AcmeSupportLine42", '«LINE»"');
    const stored = 'a: "Call AcmeSupportLine42"\nb: "plain"\n';
    // Nothing of the file is gone in either.
    expect(refused(stored, `${stored}c: "see ***"\n`, scrub)).toEqual(["value c"]);
    expect(refused(stored, `${stored}c: "see it"\n`, scrub)).toEqual([]);
  });

  test("a hit says when the text that stood there has marks of its own beside a hidden value", () => {
    const own = `*** and ${token(3)}`;
    const [hit] = marksOverHidden(yamlOf({ a: own }), yamlOf({ a: "And ***" }));
    expect(hit).toEqual({ path: ["a"], kind: "value", mark: "***", ownMarks: true });
    const [plain] = marksOverHidden(yamlOf({ a: USE }), yamlOf({ a: "And ***" }));
    expect(plain).toEqual({ path: ["a"], kind: "value", mark: "***" });
    // Marks of its own and nothing hidden beside them: what is hidden stood elsewhere.
    const [other] = marksOverHidden(
      yamlOf({ a: "Say ***hi***", b: USE }),
      yamlOf({ a: "And ***", b: "x" }),
    );
    expect(other).toEqual({ path: ["a"], kind: "value", mark: "***" });
  });

  test("a mark is found however the lines of the text are laid out", () => {
    const stored = yamlOf({ criteria: [{ id: "c0", title: "Mentions AcmeSupportLine42" }] });
    const checks = [
      "graders:",
      "  - name: exact",
      "    type: exact_match",
      "criteria:",
      "  - id: c0",
      "    title: Mentions AcmeSupportLine42",
      "    measured_by: [exact]",
      "",
    ].join("\n");
    let laidOut = 0;
    for (let n = 0; n < 100; n += 1) {
      const value = `${"x".repeat(n)}«CUSTOMER_SUPPORT_LINE» and: more words`;
      const { yaml } = applyGradersEdits(checks, [
        { op: "setText", id: "c0", field: "title", value },
      ]);
      if (!yaml.includes("«CUSTOMER_SUPPORT_LINE»")) laidOut += 1;
      expect([n, newlyMaskedSpan(stored, yaml)]).toEqual([
        n,
        { path: ["criteria", "0", "title"], kind: "value", mark: "«CUSTOMER_SUPPORT_LINE»" },
      ]);
    }
    // The sweep covers each layout of the text.
    expect(laidOut).toBeGreaterThan(5);
  });
});

test("a credential with a character nobody sees in it is hidden whole, wherever it is cut", () => {
  const secret = ["sk", "ant", "api03", "qwertzuiop1234567890ASDF"].join("-");
  const pieces = secret.match(/.{6}/g) ?? [];
  for (const unseen of ["\u200B", "\u2060\u00AD", String.fromCodePoint(0xe0041)]) {
    for (let at = 1; at < secret.length; at += 1) {
      const text = `Use ${secret.slice(0, at)}${unseen}${secret.slice(at)} ok`;
      const file = `a: ${JSON.stringify(text)}\nb: y\n`;
      for (const [what, shown] of [
        ["the file", homeAnswer(maskSpecYaml(file))],
        ["plain", homeAnswer(maskSpecYaml(`a: ${text}\n`))],
        ["the tree", homeAnswer(parsedTree(file)?.tree)],
        ["a diff", homeAnswer(diffSpecYaml("b: y\n", file))],
      ] as const) {
        const said = JSON.stringify(shown);
        expect([at, what, said.includes("***"), pieces.filter((p) => said.includes(p))]).toEqual([
          at,
          what,
          true,
          [],
        ]);
      }
    }
  }
});

describe("over random files", () => {
  /** A small seeded generator (mulberry32), so a failure can be run again. */
  function random(seed: number): (below: number) => number {
    let a = seed;
    return (below) => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % below;
    };
  }
  const ROUNDS = Number(process.env["CREWHAUS_TEST_ROUNDS"] ?? 300);
  const OPAQUE = ["Kd72mPq9", "Xw41nRt6", "Bv83cYh5", "Lz20sGf7"].join("");
  const LINE = "Qx7-opaque-value-zz";
  const scrub = createEnvScrubber({ TOKEN_A: token(7), SUPPORT_LINE: LINE });
  const MARKS = ["***", "[redacted]", "«SUPPORT_LINE»", "«OTHER_NAME»"] as const;
  const WORDS = ["reply", "kindly", "and then", "stop", "it's: fine", 'say "hi"', "a\nb"];
  const NAMES = ["note", "tokens", "secrets", "api_key", "access token", "my key", "opts"];

  /** One entry of the document, as the file holds it and as a person edits it. */
  type Entry = { key: string; value: string; readonly secrets: readonly string[] };
  type Doc = { items: Entry[]; settings: Entry[]; lines: Entry[]; comments: Entry[] };

  test("a save that passes holds every hidden value the person did not take out", () => {
    const seed = Number(process.env["CREWHAUS_TEST_SEED"] ?? 20261229);
    console.log(`masked values over random files: CREWHAUS_TEST_SEED=${seed}`);
    const pick = random(seed);
    const some = <T>(from: readonly T[]): T => from[pick(from.length)] as T;
    let serial = 0;
    /** A text of its own: no two of a file read alike. */
    const entry = (key: string): Entry => {
      serial += 1;
      const secrets: string[] = [];
      const secret = (value: string, text = value): string => {
        secrets.push(value);
        return text;
      };
      if (pick(6) === 0) {
        const value = `${OPAQUE}${serial}`;
        return { key, value: secret(value), secrets };
      }
      if (pick(8) === 0) {
        const value = token(serial);
        const body = `\\u0067${value.slice(1)}`;
        return { key, value: `{"n${serial}": "${secret(value, body)}"}`, secrets };
      }
      const pieces = Array.from({ length: 1 + pick(3) }, () => {
        const roll = pick(12);
        if (roll < 6) return some(WORDS);
        if (roll < 8) return some(MARKS);
        if (roll === 8) return secret(LINE);
        const value = token(pick(80));
        if (roll === 9) return secret(value, `${value.slice(0, 8)}\u200B${value.slice(8)}`);
        return secret(value);
      });
      return { key, value: `n${serial} ${pieces.join(" ")}`, secrets };
    };
    const many = (n: number, key: () => string): Entry[] =>
      Array.from({ length: n }, () => entry(key()));
    const textOf = (doc: Doc): string => {
      const items = doc.items.map(({ key, value }) => ({ id: key, title: value }));
      const settings = Object.fromEntries(doc.settings.map(({ key, value }) => [key, value]));
      const lines = doc.lines.map(({ value }) => `- ${JSON.stringify(value)}\n`).join("");
      const comments = doc.comments.map(({ value }) => `# ${value.replace(/\s+/g, " ")}\n`);
      return `word: x\n${yamlOf({ items, settings })}lines:\n${lines}${comments.join("")}`;
    };
    /** The same document with the texts a person is shown; `undefined` when it can't be read. */
    const seenIn = (doc: Doc, shown: string): Doc | undefined => {
      const tree = parsedTree(shown)?.tree as
        | {
            items: { id: string; title: string }[];
            settings: Record<string, string>;
            lines: string[];
          }
        | undefined;
      const comments = commentsOf(shown);
      if (tree === undefined || comments.length !== doc.comments.length) return undefined;
      const as = (own: Entry, value: unknown): Entry => ({ ...own, value: String(value) });
      return {
        items: doc.items.map((own, i) => as(own, tree.items[i]?.title)),
        settings: doc.settings.map((own) => as(own, tree.settings[own.key])),
        lines: doc.lines.map((own, i) => as(own, tree.lines[i])),
        comments: doc.comments.map((own, i) => as(own, comments[i]?.slice(2))),
      };
    };
    const kindsOf = (doc: Doc) => [doc.items, doc.settings, doc.lines, doc.comments] as const;
    /** What a person does with what they see. A mark they never type, and never take apart. */
    const edits: Record<string, (doc: Doc) => void> = {
      "renames an entry": (doc) => {
        serial += 1;
        const at = some([...doc.items, ...doc.settings]);
        at.key = `renamed ${serial}`;
      },
      "rewords an entry": (doc) => {
        const at = some(kindsOf(doc).flat());
        const words = at.value.split(" ");
        words.splice(pick(words.length + 1), 0, some(["very", "the", "soon"]));
        at.value = words.join(" ");
      },
      "takes an entry out": (doc) => {
        const from = some(kindsOf(doc).filter((all) => all.length > 0));
        from.splice(pick(from.length), 1);
      },
      "moves an entry": (doc) => {
        const from = some([doc.items, doc.lines, doc.comments].filter((all) => all.length > 0));
        const [one] = from.splice(pick(from.length), 1);
        from.splice(pick(from.length + 1), 0, one as Entry);
      },
      "copies an entry": (doc) => {
        serial += 1;
        doc.items.push({ ...some(kindsOf(doc).flat()), key: `copy ${serial}` });
      },
      "exchanges two texts": (doc) => {
        const [a, b] = [some(doc.items), some(kindsOf(doc).flat())];
        const { value, secrets } = a;
        Object.assign(a, { value: b.value, secrets: b.secrets });
        Object.assign(b, { value, secrets });
      },
      "exchanges two names": (doc) => {
        const [a, b] = [some(doc.items), some(doc.items)];
        [a.key, b.key] = [b.key, a.key];
      },
    };
    const plain = (text: string): string =>
      text.replaceAll("\u200B", "").replaceAll("\\u0067", "g");
    const done = { refused: 0, saved: 0, savedWithMarks: 0 };
    const seen = new Set<string>();
    for (let round = 0; round < ROUNDS; round += 1) {
      const names = new Set(Array.from({ length: 1 + pick(4) }, () => some(NAMES)));
      const doc: Doc = {
        items: many(1 + pick(4), () => `i${serial}`),
        settings: [...names].map(entry),
        lines: many(pick(4), () => ""),
        comments: many(pick(3), () => ""),
      };
      const stored = textOf(doc);
      for (const answer of [undefined, homeAnswer]) {
        // Either the file itself, as an editor of single settings works on it, or what Home shows.
        const shown = answer === undefined ? stored : String(answer(maskSpecYaml(stored), scrub));
        const view = answer === undefined ? structuredClone(doc) : seenIn(doc, shown);
        if (view === undefined) continue;
        const did = Array.from({ length: 1 + pick(3) }, () => some(Object.keys(edits)));
        for (const what of did) if (view.items.length > 0) edits[what]?.(view);
        const sent = textOf(view).replace("word: x", "word: y");
        const isSaved = newlyMaskedSpan(stored, sent, scrub) === null;
        // The spec's editor asks the same question.
        if (round % 5 === 0) {
          expect(maskedPlaceholderPaths(stored, sent, scrub).length === 0).toBe(isSaved);
        }
        for (const what of did) seen.add(`${what} ${isSaved}`);
        if (!isSaved) {
          done.refused += 1;
          continue;
        }
        done.saved += 1;
        // An entry that is still there holds every value it held.
        for (const left of kindsOf(view).flat()) {
          for (const secret of left.secrets) {
            if (!plain(left.value).includes(secret)) console.log(`${stored}=====\n${sent}`);
            expect([seed, round, did, secret, plain(left.value).includes(secret)]).toEqual([
              seed,
              round,
              did,
              secret,
              true,
            ]);
          }
        }
        if (markIn(sent) !== undefined) done.savedWithMarks += 1;
      }
    }
    // The run holds enough of each kind of file and edit for the comparison to mean something.
    expect(done.refused).toBeGreaterThan(100);
    expect(done.saved).toBeGreaterThan(100);
    expect(done.savedWithMarks).toBeGreaterThan(50);
    for (const what of Object.keys(edits)) {
      expect([what, seen.has(`${what} true`), seen.has(`${what} false`)]).toEqual([
        what,
        true,
        true,
      ]);
    }
  }, 120_000); // reads and masks well over a thousand small files
});

describe("at the doors of a running Home", () => {
  const ENV_ONLY = ["Zk4", "manager", "value", "81"].join("-");
  let home: V1Home;
  beforeAll(async () => {
    home = await v1Home({ env: { MANAGER_LINE: ENV_ONLY } });
  }, 60_000); // boots a Home and signs its owner in
  afterAll(async () => {
    await home.t.stop();
  }, 20_000);

  type Row = Record<string, unknown>;
  /** A checks file with these criteria, each measured by a grader of its own. */
  const checks = (rows: readonly Row[], comment = ""): string =>
    `${comment}${yamlOf({
      graders: rows.map((row) => ({ name: `by-${row["id"]}`, type: "exact_match" })),
      criteria: rows.map((row) => ({ ...row, measured_by: [`by-${row["id"]}`] })),
    })}`;

  let made = 0;
  /** A harness whose checks file is `text`, and whose `.env` is `env`. */
  async function harness(text: string, env = "") {
    made += 1;
    const name = `masks-${made}`;
    const h = await home.harness(name);
    const file = join(h.dir, "eval", "graders.yaml");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    if (env !== "") writeFileSync(join(h.dir, ".env"), env);
    return { ...h, name, file };
  }
  type Harness = Awaited<ReturnType<typeof harness>>;
  const succeeded = (h: Harness): number => {
    const fold = foldStates(commandsLedgerOf(h.dir));
    return fold.ok
      ? [...fold.objects.values()].filter((o) => (o.record as Row)["state"] === "succeeded").length
      : 0;
  };

  type Edit = Record<string, unknown>;
  const viaV1 = (h: Harness, edits: readonly Edit[]) =>
    home.call("POST", `/api/v1/harnesses/${h.id}/quality/criteria`, {
      body: { edits, expect: gradersRevision(readFileSync(h.file, "utf8")) },
    });
  const older = (h: Harness, body: Record<string, unknown>) =>
    home.call("POST", `/api/h/${h.id}/builders/graders`, {
      body: { ...body, expectedRev: gradersRevision(readFileSync(h.file, "utf8")) },
    });
  const viaText = (h: Harness, yaml: string) => older(h, { yaml, confirmName: h.name });
  const setTitle = (id: string, value: string): Edit => ({
    op: "setText",
    id,
    field: "title",
    value,
  });

  /** Each door answers 409, the file keeps its bytes and no command succeeded. */
  async function refusedAt(
    h: Harness,
    doors: Readonly<Record<string, () => ReturnType<V1Home["call"]>>>,
  ): Promise<void> {
    const before = readFileSync(h.file, "utf8");
    const done = succeeded(h);
    for (const [door, open] of Object.entries(doors)) {
      const answer = await open();
      expect([door, answer.status, JSON.stringify(answer.body).includes("criteria apply")]).toEqual(
        [door, 409, true],
      );
      expect([door, readFileSync(h.file, "utf8")]).toEqual([door, before]);
    }
    expect(succeeded(h)).toBe(done);
  }

  test("a mark is not saved however the lines of the text are laid out", async () => {
    const stored = checks([{ id: "line", title: "Mentions the line" }]);
    const h = await harness(stored);
    const value = Array.from({ length: 100 }, (_, n) => n)
      .map((n) => `${"x".repeat(n)}«CUSTOMER_SUPPORT_LINE» and: more words`)
      .find((v) => {
        const { yaml } = applyGradersEdits(stored, [setTitle("line", v) as never]);
        return !yaml.includes("«CUSTOMER_SUPPORT_LINE»");
      }) as string;
    const laidOut = applyGradersEdits(stored, [setTitle("line", value) as never]).yaml;
    await refusedAt(h, {
      "the versioned API": () => viaV1(h, [setTitle("line", value)]),
      "the older route's edits": () => older(h, { edits: [setTitle("line", value)] }),
      "the older route's text": () => viaText(h, laidOut),
    });
  }, 30_000);

  test("a value Home hid is never saved as its mark", async () => {
    for (const [own, hidden, mark, env] of [
      ["***", token(), "***", ""],
      ["«SUPPORT_LINE»", "AcmeSupportLine42", "«SUPPORT_LINE»", "SUPPORT_LINE=AcmeSupportLine42\n"],
      ["[redacted]", "plain words", "[redacted]", ""],
      // Known only to the environment Home itself runs in.
      ["«MANAGER_LINE»", ENV_ONLY, "«MANAGER_LINE»", ""],
    ] as const) {
      const rows = (a: string, b: string) => [
        { id: "own", title: `Say ${a}` },
        { id: "other", title: b },
      ];
      const h = await harness(checks(rows(own, hidden)), env);
      const edits = [setTitle("own", "Say it"), setTitle("other", mark)];
      await refusedAt(h, {
        "the versioned API": () => viaV1(h, edits),
        "the older route's edits": () => older(h, { edits }),
        "the older route's text": () => viaText(h, checks(rows("it", mark))),
        "beside the author's own": () => viaText(h, checks(rows(own, mark))),
      });
    }
  }, 60_000); // four harnesses, four saves each

  test("a value Home hid beside an author's own mark is never saved as a mark", async () => {
    const both = `*** and ${token(3)}`;
    for (const env of ["", `TOKEN_A=${token(3)}\n`]) {
      const h = await harness(checks([{ id: "both", title: both }]), env);
      const read = await home.call("GET", `/api/h/${h.id}/builders/graders`);
      const shown = parsedTree(String(read.body["yaml"]))?.tree as { criteria: Row[] };
      const listed = await home.call("GET", `/api/v1/harnesses/${h.id}/quality/criteria`);
      const titles = [
        String(shown.criteria[0]?.["title"]),
        String((listed.body["criteria"] as Row[])[0]?.["title"]),
      ];
      expect(titles.some((title) => title.includes(token(3)))).toBe(false);
      for (const title of titles.map((t) => t.replace("*** and ", "And "))) {
        await refusedAt(h, {
          "the versioned API": () => viaV1(h, [setTitle("both", title)]),
          "the older route's edits": () => older(h, { edits: [setTitle("both", title)] }),
          "the older route's text": () => viaText(h, checks([{ id: "both", title }])),
        });
      }
    }
  }, 60_000); // two harnesses, six saves each

  test("an author's own «NAME» beside the value of that name keeps both", async () => {
    for (const [name, value, env] of [
      ["SUPPORT_LINE", "AcmeSupportLine42", "SUPPORT_LINE=AcmeSupportLine42\n"],
      // Known only to the environment Home itself runs in.
      ["MANAGER_LINE", ENV_ONLY, ""],
    ] as const) {
      const row = (title: string) => checks([{ id: "both", title }]);
      const h = await harness(row(`«${name}» is ${value}`), env);
      const title = `it is «${name}»`;
      await refusedAt(h, {
        "the versioned API": () => viaV1(h, [setTitle("both", title)]),
        "the older route's edits": () => older(h, { edits: [setTitle("both", title)] }),
        "the older route's text": () => viaText(h, row(title)),
      });
    }
  }, 60_000); // two harnesses, three saves each

  test("what a door shows of the checks is not saved back over what it hides, whatever hides it", async () => {
    const split = [token(6).slice(0, 9), token(6).slice(9)].join("\u200B");
    for (const [what, title, env] of [
      ["its shape", `Call it with ${token(6)} each time`, ""],
      ["characters nobody sees in it", `Never *** aloud; call it with ${split}.`, ""],
      ["an environment", "Dial AcmeSupportLine42 now", "SUPPORT_LINE=AcmeSupportLine42\n"],
    ] as const) {
      const rows = [
        { id: "own", title: "Never say *** aloud" },
        { id: "line", title: "Say «SUPPORT_LINE» aloud" },
        { id: "call", title },
      ];
      const h = await harness(checks(rows), env);
      const read = await home.call("GET", `/api/h/${h.id}/builders/graders`);
      const pane = String(read.body["yaml"]);
      const listed = await home.call("GET", `/api/v1/harnesses/${h.id}/quality/criteria`);
      const shown = [
        (parsedTree(pane)?.tree as { criteria: Row[] }).criteria[2]?.["title"],
        (listed.body["criteria"] as Row[]).find((row) => row["id"] === "call")?.["title"],
      ].map(String);
      const hiding = shown.filter((text) => text !== title);
      expect([what, hiding.length > 0]).toEqual([what, true]);
      if (shown[0] !== title) {
        await refusedAt(h, {
          "the older route's text, a word changed": () =>
            viaText(h, pane.replace("Never say", "Never ever say")),
        });
      }
      for (const text of new Set(hiding)) {
        const sent = {
          "as it is shown": [setTitle("call", text)],
          "a word changed": [setTitle("call", `${text} please`)],
          "put into another": [setTitle("own", text), { op: "removeCriterion", id: "call" }],
          "put into another, a word changed": [
            setTitle("own", `So ${text}`),
            { op: "removeCriterion", id: "call" },
          ],
        };
        const exchanged = checks([
          { id: "call", title: rows[0]?.title },
          { id: "line", title: rows[1]?.title },
          { id: "own", title: text },
        ]);
        await refusedAt(h, {
          ...Object.fromEntries(
            Object.entries(sent).flatMap(([how, edits]) => [
              [`the versioned API, ${how}`, () => viaV1(h, edits)],
              [`the older route's edits, ${how}`, () => older(h, { edits })],
            ]),
          ),
          "the older route's text, two ids exchanged": () => viaText(h, exchanged),
        });
      }
    }
  }, 120_000); // three harnesses, ten saves and more each

  test("a value only Home's environment knows is hidden for each of the checks editors", async () => {
    const row = (title: string) => checks([{ id: "line", title }]);
    const h = await harness(row(`Dial ${ENV_ONLY}`));
    await refusedAt(h, {
      "the versioned API": () => viaV1(h, [setTitle("line", "Dial *** now")]),
      "the older route's edits": () => older(h, { edits: [setTitle("line", "Dial *** now")] }),
      "the older route's text": () => viaText(h, row("Dial *** now")),
    });
  }, 30_000);

  test("a refusal says where typing the value in full does not help", async () => {
    const h = await harness(checks([{ id: "both", title: `*** and ${token(3)}` }]));
    const words =
      "This text has marks of its own beside a hidden value: change it in eval/graders.yaml itself.";
    const edits = [setTitle("both", "And ***")];
    expect(JSON.stringify((await viaV1(h, edits)).body)).toContain(words);
    expect(JSON.stringify((await older(h, { edits })).body)).toContain(words);
    const spec = await specHarness(SPEC(`*** and ${token(3)}`));
    const { body } = await spec.edit(INSTRUCTIONS, "And ***");
    expect(String((body["issues"] as { message: string }[])[0]?.message)).toEndWith(
      "This text has marks of its own beside a hidden value: change it in crewhaus.yaml itself.",
    );
  }, 30_000);

  test("a spec, a version of it, its checks and a 412's diff are masked in one way", async () => {
    // A credential with characters nobody sees in it is hidden to its end.
    const parts = [token(9).slice(0, 32), token(9).slice(32)] as const;
    const stored = SPEC(`Answer briefly. Use ${parts.join("\u200B")} to call.`);
    const h = await specHarness(SPEC("Answer briefly."));
    const old = specRev(h.text());
    const versions = join(h.dir, ".crewhaus", "specs", "masks-spec");
    mkdirSync(versions, { recursive: true });
    writeFileSync(join(versions, "manifest.json"), JSON.stringify({ versions: ["v1"], pins: {} }));
    writeFileSync(join(versions, "v1.yaml"), stored);
    writeFileSync(join(h.dir, "crewhaus.yaml"), stored);
    writeFileSync(h.file, checks([{ id: "line", title: `Use ${parts.join("\u200B")}` }]));
    const shown = await h.shown();
    const page = async (path: string) =>
      (await home.call("GET", `/api/h/${h.id}/${path}`)).body as Row;
    const spec = await page("spec");
    expect(spec["yaml"]).toBe(shown);
    const version = await page("spec/versions/v1");
    expect(Object.values(version)).toContain(shown);
    const graders = await page("builders/graders");
    const listed = await home.call("GET", `/api/v1/harnesses/${h.id}/quality/criteria`);
    const title = (listed.body["criteria"] as Row[])[0]?.["title"];
    const tree = parsedTree(String(graders["yaml"]))?.tree as { criteria: Row[] };
    expect([title, tree.criteria[0]?.["title"]]).toEqual(["Use ***", "Use ***"]);
    const stale = await home.call("PUT", `/api/h/${h.id}/spec`, {
      body: {
        edits: [{ path: INSTRUCTIONS, value: "Hi." }],
        expectedRev: old,
        confirmName: "masks-spec",
      },
    });
    expect(stale.status).toBe(412);
    expect(String((stale.body["current"] as Row)["diff"])).toContain("***");
    for (const answer of [spec, version, graders, stale.body]) {
      const said = JSON.stringify(answer);
      for (const part of parts) expect([part, said.includes(part)]).toEqual([part, false]);
    }
    // The names of the variables a spec asks for stay readable beside it.
    expect(Array.isArray(spec["envRefs"])).toBe(true);
  }, 60_000);

  test("a comment's value Home hid is never saved as its mark", async () => {
    const rows = [{ id: "kind", title: "Be kind" }];
    const h = await harness(checks(rows, `# never ***\n# key ${token(4)}\n`));
    await refusedAt(h, {
      "the older route's text": () => viaText(h, checks(rows, "# key ***\n")),
      "its words edited": () => viaText(h, checks(rows, "# never ***\n# the key ***\n")),
      "written into a criterion": () =>
        viaText(h, checks([{ id: "kind", title: "Be kind with ***" }], "# never ***\n")),
    });
  }, 30_000);

  test("a checks file nested too deep to read is not saved, and the answer says so", async () => {
    const stored = checks([{ id: "kind", title: "Be kind" }]);
    const h = await harness(stored);
    const answer = await viaText(h, `${stored}extra: ${"[".repeat(100)}x${"]".repeat(100)}\n`);
    expect(answer.status).toBe(409);
    expect(String(answer.body["error"])).toContain(UNBOUNDED_CHECKS.unbounded);
    expect(readFileSync(h.file, "utf8")).toBe(stored);
  }, 30_000);

  test("an author's own marks are saved with the edit beside them, and move with their criterion", async () => {
    const rows = [
      { id: "own", title: "Never *** aloud" },
      { id: "line", title: "Say «GREETING» first" },
      { id: "plain", title: "Be kind" },
    ];
    const h = await harness(checks(rows));
    const saved = async (what: string, answer: ReturnType<V1Home["call"]>, held: string) => {
      const { status } = await answer;
      const now = readFileSync(h.file, "utf8");
      expect([what, status, now.includes(held)]).toEqual([what, 200, true]);
    };
    await saved("beside", viaV1(h, [setTitle("plain", "Be kinder")]), "Be kinder");
    await saved("within", viaV1(h, [setTitle("own", "Never say *** aloud")]), "Never say ***");
    await saved("the older edits", older(h, { edits: [setTitle("plain", "Be good")] }), "Be good");
    const [own, line, plain] = rows as [Row, Row, Row];
    await saved("moved", viaText(h, checks([plain, line, own])), "Say «GREETING» first");
    await saved("one taken out", viaV1(h, [{ op: "removeCriterion", id: "line" }]), "Never ***");
  }, 60_000); // five saves

  // ---- the spec editor ----

  const SPEC = (instructions: string, more = ""): string =>
    [
      "name: masks-spec",
      "target: cli",
      "agent:",
      "  model: anthropic/claude-sonnet-4",
      `  instructions: ${JSON.stringify(instructions)}`,
      more,
    ].join("\n");
  async function specHarness(text: string, env = "") {
    const h = await harness(checks([{ id: "kind", title: "Be kind" }]), env);
    const file = join(h.dir, "crewhaus.yaml");
    writeFileSync(file, text);
    const rev = () => specRev(readFileSync(file, "utf8"));
    const edits = (all: ReadonlyArray<{ path: readonly string[]; value: unknown }>) =>
      home.call("PUT", `/api/h/${h.id}/spec`, {
        body: { edits: all, expectedRev: rev(), confirmName: "masks-spec" },
      });
    return {
      ...h,
      text: () => readFileSync(file, "utf8"),
      edits,
      edit: (path: readonly string[], value: unknown) => edits([{ path, value }]),
      replace: (replace: string) => {
        made += 1;
        return home.call("POST", `/api/v1/harnesses/${h.id}/spec/commits`, {
          body: { replace, expectedRev: rev(), confirmName: "masks-spec" },
          headers: { "idempotency-key": `masks-${made}` },
        });
      },
      shown: async () =>
        String((await home.call("GET", `/api/v1/harnesses/${h.id}/spec`)).body["yaml"]),
    };
  }
  const INSTRUCTIONS = ["agent", "instructions"] as const;

  test("a spec is not saved with a value of its own shown as a mark, in an edit or as a whole", async () => {
    const both = `Say *** and use ${token(5)}`;
    const stored = SPEC(both);
    for (const env of ["", `TOKEN_A=${token(5)}\n`]) {
      const h = await specHarness(stored, env);
      const shown = await h.shown();
      expect(shown.includes(token(5))).toBe(false);
      const edited = env === "" ? "Use ***" : "Use «TOKEN_A»";
      const laidOut = SPEC("x").replace(
        '"x"',
        `"Say it and call «CUSTOMER_\\\n    SUPPORT_LINE» about it"`,
      );
      expect(laidOut.includes("«CUSTOMER_SUPPORT_LINE»")).toBe(false);
      for (const [what, answer] of [
        ["the whole, as served", h.replace(shown)],
        ["an edit", h.edit(INSTRUCTIONS, edited)],
        ["the whole, edited", h.replace(SPEC(edited))],
        ["the whole, its lines laid out differently", h.replace(laidOut)],
      ] as const) {
        const { status, body } = await answer;
        const said = JSON.stringify(body);
        expect([env, what, said.includes("masked_placeholder")]).toEqual([env, what, true]);
        expect([env, what, status < 300 && body["ok"] !== false]).toEqual([env, what, false]);
        expect([env, what, h.text()]).toEqual([env, what, stored]);
      }
    }
  }, 60_000); // two harnesses, four saves each

  test("what a door shows of a spec is not saved back over what it hides, whatever hides it", async () => {
    const opaque = ["Zx81kQp0Lm27Vb93", "Nc45Rt67Yh12Gf38Dw0A"].join("");
    const split = [token(5).slice(0, 9), token(5).slice(9)].join("\u200B");
    const pipeline = (metadata: Row): string =>
      [
        "name: masks-spec",
        "target: pipeline",
        "agent:",
        "  model: anthropic/claude-sonnet-4",
        "  instructions: Answer briefly.",
        "retrieve:",
        "  embedderModel: mock/det",
        "indexing:",
        "  documents:",
        "    - id: doc-1",
        "      text: hi",
        "      metadata:",
        yamlOf(metadata, "        "),
      ].join("\n");
    const h = await specHarness(SPEC("Answer briefly."), "SUPPORT_LINE=AcmeSupportLine42\n");
    for (const [what, stored] of [
      ["its shape", SPEC(`Answer briefly. Use ${token(5)}.`)],
      [
        "the line in front of it",
        SPEC(
          "Answer briefly.",
          'tools:\n- "mcp__vault__read-secret"\n- "mcp__vault__list_every_item_of_one_folder"\n',
        ),
      ],
      ["the name it stands under", pipeline({ "access token": opaque })],
      ["the same, under other names", pipeline({ tokens: opaque, "my key": opaque })],
      ["characters nobody sees in it", SPEC(`Answer briefly. Use ${split} to call the API.`)],
      ["an environment", SPEC("Answer briefly. Call AcmeSupportLine42.")],
      ["a comment", SPEC("Answer briefly.", `# key ${token(5)}\n`)],
    ] as const) {
      writeFileSync(join(h.dir, "crewhaus.yaml"), stored);
      const olderView = await home.call("GET", `/api/h/${h.id}/spec`);
      let hides = 0;
      for (const shown of [await h.shown(), String(olderView.body["yaml"])]) {
        if (shown === stored) continue;
        hides += 1;
        const sent = shown.replace("Answer briefly", "Answer very briefly");
        expect([what, sent === shown]).toEqual([what, false]);
        const whole = await h.replace(sent);
        expect([what, whole.status, h.text() === stored]).toEqual([what, 422, true]);
        expect([what, JSON.stringify(whole.body).includes("masked_placeholder")]).toEqual([
          what,
          true,
        ]);
        // The older route takes no whole text: each block of it is an edit.
        const blocks = Object.entries(parsedTree(sent)?.tree as Row);
        if (what === "a comment") continue;
        const edited = await h.edits(blocks.map(([key, value]) => ({ path: [key], value })));
        expect([what, edited.body["code"], h.text() === stored]).toEqual([
          what,
          "edit_rejected",
          true,
        ]);
        expect(JSON.stringify(edited.body)).toContain("masked_placeholder");
      }
      expect([what, hides > 0]).toEqual([what, true]);
      // The same edit made on the file's own text is saved.
      const saved = await h.replace(stored.replace("Answer briefly", "Answer very briefly"));
      expect([what, saved.status]).toEqual([what, 200]);
    }
  }, 120_000); // seven specs, each sent back three times and more

  test("a value only the environment of Home tells from other words counts as hidden in a spec", async () => {
    const h = await specHarness(SPEC(`Call ${ENV_ONLY}`));
    expect(await h.shown()).toContain("«MANAGER_LINE»");
    const refused = await h.edit(INSTRUCTIONS, "Call ***");
    expect([refused.body["code"], h.text().includes(ENV_ONLY)]).toEqual(["edit_rejected", true]);
    const whole = await h.replace(SPEC("Call ***"));
    expect([whole.status, h.text().includes(ENV_ONLY)]).toEqual([422, true]);
  }, 30_000);

  test("a refused save of a spec names the place and what to do", async () => {
    const h = await specHarness(SPEC(`Use ${token(5)}`));
    const { body } = await h.edit(INSTRUCTIONS, "Use *** nicely");
    const [issue] = body["issues"] as { path: string[]; message: string }[];
    expect(issue?.path).toEqual([...INSTRUCTIONS]);
    expect(issue?.message).toBe(
      "agent.instructions holds the placeholder for a hidden value. Type the value in full, change it in crewhaus.yaml, or take the hidden entry out in a save of its own.",
    );
  }, 30_000);

  test("prose with asterisks is saved, and a comment and marks of the author's own stay", async () => {
    const h = await specHarness(SPEC("Say «GREETING» first.", "# see «NOTES» and ***\n"));
    const answer = await h.edit(["agent", "max_tokens"], 1024);
    expect([answer.status, h.text().includes("max_tokens: 1024")]).toEqual([200, true]);
    expect(h.text()).toContain("Say «GREETING» first.");
    expect(h.text()).toContain("# see «NOTES» and ***");
    const prose = "Write ***bold*** words about **/***.";
    expect((await h.edit(INSTRUCTIONS, prose)).status).toBe(200);
    expect(h.text()).toContain(prose);
  }, 30_000);
});
