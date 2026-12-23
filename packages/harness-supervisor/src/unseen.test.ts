import { describe, expect, spyOn, test } from "bun:test";
import { UNSEEN_SOURCE, holdsUnseen, withoutUnseen } from "./unseen";

describe("the set a masker looks past", () => {
  test("no character a text is made of is asked about once for each time it stands there", () => {
    // How often a pattern is asked about a character, and that no replacement calls back.
    const asked = (text: string): number => {
      const ask = spyOn(RegExp.prototype, "test");
      const replace = spyOn(String.prototype, "replace");
      try {
        withoutUnseen(text);
        expect(replace.mock.calls.map(([, by]) => by)).toEqual([""]);
        return ask.mock.calls.length;
      } finally {
        ask.mockRestore();
        replace.mockRestore();
      }
    };
    for (const part of [
      "\u{1f600}",
      "\u{1f600}\ufe0f",
      "\u2764\ufe0f",
      "\u{1f468}\u200d\u{1f469}",
      "\u{10330}",
      "\u{1d110}",
      "a\ufe0f",
      "a\u200b",
      "\ud83d ",
    ]) {
      const few = asked(`${part.repeat(3)}\u200b`);
      expect([part, asked(`${part.repeat(3_000)}\u200b`)]).toEqual([part, few]);
    }
  });

  test("an invisible character between two letters is taken out", () => {
    for (const [name, mark] of [
      ["a combining grapheme joiner", "\u034f"],
      ["a zero-width space", "\u200b"],
      ["a soft hyphen", "\u00ad"],
      ["a bell", "\u0007"],
      ["a carriage return", "\r"],
      ["a tag character", "\u{e0041}"],
      ["a text selector", "\ufe00"],
      ["an emoji selector", "\ufe0f"],
      ["two emoji selectors", "\ufe0f\ufe0f"],
      ["half of a surrogate pair", "\ud83d"],
      ["a high half before a selector", "\ud83d\ufe0f"],
      ["a high half before a byte order mark", "\udb40\ufeff"],
      ["a musical format character", "\u{1d173}"],
      ["two halves with a bell between them", "\udb40\u0007\udc41"],
      ["those halves inside two more", "\udb40\udb40\u0007\udc41\udc41"],
    ] as const) {
      expect([name, withoutUnseen(`a${mark}b`), holdsUnseen(`a${mark}b`)]).toEqual([
        name,
        "ab",
        true,
      ]);
    }
  });

  test("newline, tab, an emoji's selector and a keycap's selector stay", () => {
    for (const text of [
      "a\nb",
      "a\tb",
      "\u2764\ufe0f",
      "\u{1f6e0}\ufe0f",
      "\u{1f3f3}\ufe0f",
      "a\u{1f5d1}\ufe0fb",
      "1\ufe0f\u20e3",
      "#\ufe0f\u20e3",
      "a\u{1f600}b",
      "\u{20000}",
      "plain",
    ]) {
      expect([text, withoutUnseen(text), holdsUnseen(text)]).toEqual([text, text, false]);
    }
    // Only the emoji's own selector is part of it.
    expect(withoutUnseen("\u2764\ufe0f\ufe0f")).toBe("\u2764\ufe0f");
    expect(withoutUnseen("\u{1f6e0}\ufe0f\ufe0f\u200b")).toBe("\u{1f6e0}\ufe0f");
    // A letter of any block, read together with what follows it by a pattern with the `u`
    // flag on Bun, is read alone here.
    for (const letter of ["\uf900", "\ufb01", "\uf800"]) {
      for (const mark of ["\ufe0f", "\ufeff", "\uffa0"]) {
        expect(withoutUnseen(`${letter}${mark}b`)).toBe(`${letter}b`);
      }
    }
    expect(withoutUnseen("\ufb40\ufc41")).toBe("\ufb40\ufc41");
    // What stood between an emoji and its selector, or a selector and its keycap, is out.
    expect(withoutUnseen("\u2764\u200b\ufe0f")).toBe("\u2764\ufe0f");
    expect(withoutUnseen("1\ufe0f\ud83d\u20e3")).toBe("1\ufe0f\u20e3");
    // A letter beyond U+FFFF is no emoji.
    expect(withoutUnseen("\u{20000}\ufe0f")).toBe("\u{20000}");
  });

  test("what is left after one pass holds none of the set", () => {
    const parts = ["a", "\u0007", "\ud83d", "\udee0", "\u{1f6e0}", "\u2764", "\ufe0f", "\u20e3"];
    let texts = [""];
    let checked = 0;
    for (let length = 1; length <= 5; length += 1) {
      texts = texts.flatMap((text) => parts.map((part) => text + part));
      for (const text of texts) {
        const left = withoutUnseen(text);
        if (withoutUnseen(left) !== left || holdsUnseen(left)) {
          throw new Error(`something is left in ${JSON.stringify(text)}`);
        }
        checked += 1;
      }
    }
    expect(checked).toBe(8 + 8 ** 2 + 8 ** 3 + 8 ** 4 + 8 ** 5);
  }, 20_000); // every text of up to five parts

  test("holdsUnseen answers the same each time it is asked about one text", () => {
    const text = "ab\u200b";
    expect([holdsUnseen(text), holdsUnseen(text), holdsUnseen(text)]).toEqual([true, true, true]);
  });

  test("the terminal's set keeps every selector from U+FE00 to U+FE0F, and the masker's set is that set, those selectors and the lone halves", () => {
    const terminal = new RegExp(UNSEEN_SOURCE, "u");
    const onlyMatching: number[] = [];
    let inTerminal = 0;
    for (let cp = 0; cp <= 0x10ffff; cp += 1) {
      const char = String.fromCodePoint(cp);
      const shown = terminal.test(char);
      const looked = withoutUnseen(char) === "";
      if (shown) inTerminal += 1;
      if (shown && !looked) throw new Error(`U+${cp.toString(16)} is not looked past`);
      if (!shown && looked) onlyMatching.push(cp);
      if (holdsUnseen(char) !== looked) throw new Error(`U+${cp.toString(16)} is read two ways`);
    }
    expect(inTerminal).toBeGreaterThan(100);
    expect(onlyMatching).toEqual([
      ...Array.from({ length: 0x800 }, (_, i) => 0xd800 + i),
      ...Array.from({ length: 16 }, (_, i) => 0xfe00 + i),
    ]);
  }, 20_000); // every code point, by each reading

  test("every emoji keeps its selector, and no other character has one", () => {
    const pictograph = /^\p{Extended_Pictographic}$/u;
    let emoji = 0;
    for (let cp = 0; cp <= 0x10ffff; cp += 1) {
      const char = String.fromCodePoint(cp);
      const kept = withoutUnseen(`${char}\ufe0f`).endsWith("\ufe0f");
      if (kept) emoji += 1;
      if (kept !== pictograph.test(char)) throw new Error(`U+${cp.toString(16)} is read wrong`);
    }
    expect(emoji).toBeGreaterThan(2_000);
  }, 20_000); // every code point
});
