/**
 * The words that tell a code host to skip its checks: which texts hold one, and that a text put
 * through {@link withoutSkipWords} never does. The words are built from parts, so no message of
 * this repository's own ever quotes one whole.
 */
import { describe, expect, test } from "bun:test";
import { skipsChecks, withoutSkipWords } from "./pulls";

const inside = (words: string) => `[${words}]`;
const FORMS = [
  "skip ci",
  "ci skip",
  "no ci",
  "skip actions",
  "actions skip",
  "skip-ci",
  "ci_skip",
  "no-ci",
  "skip azp",
  "skip appveyor",
  "netlify skip",
  "skip",
  "skipci",
  "ciskip",
  "noci",
].map(inside);
const starred = (stars: number) => ["*".repeat(stars), "NO", "_CI", "*".repeat(stars)].join("");
const NAME = ["skip", "checks"].join("-");

describe("what makes a code host skip its checks", () => {
  test("each form, in any capitalization and with any white space inside the brackets", () => {
    for (const form of FORMS) {
      for (const text of [
        form,
        form.toUpperCase(),
        `Fix the dates ${form}`,
        `Fix the dates\n\n${"A long line of words. ".repeat(500)}${form} and more\n`,
        form.replace(/[ _-]/, " \t\n "),
        form.replace("[", "[ ").replace("]", " ]"),
        `[a [b] ${form}]`,
        `[${form}`,
      ]) {
        expect([text.slice(0, 80), skipsChecks(text)]).toEqual([text.slice(0, 80), true]);
      }
    }
    for (const stars of [1, 3, 40]) {
      for (const text of [starred(stars), `Fix ${starred(stars).toLowerCase()} it`]) {
        expect([text, skipsChecks(text)]).toEqual([text, true]);
      }
    }
    for (const line of [`${NAME}: true`, `${NAME}:true`, `  ${NAME.toUpperCase()} :  True `]) {
      expect([line, skipsChecks(`Fix\n\n\n${line}`)]).toEqual([line, true]);
      expect([line, skipsChecks(`Fix\r\n${line}\r\nMore`)]).toEqual([line, true]);
    }
  });

  test("words that only look like one are not", () => {
    for (const text of [
      "",
      "skip ci",
      "(skip ci)",
      "[skipcity]",
      "[skipci runs]",
      "[skipped tests]",
      "[tests skipped]",
      "[no ci runs]",
      "[]",
      "[ - ]",
      "NO_CI",
      "**NO_CI",
      "**NO CI**",
      "[skip ci",
      "skip ci]",
      "[please skip ci]",
      `${NAME}: false`,
      `Say ${NAME}: true to skip them`,
    ]) {
      expect([text, skipsChecks(text)]).toEqual([text, false]);
    }
  });

  test("a text put through the filter is one line and holds none, whatever it was made of", () => {
    expect(withoutSkipWords(`Fix dates ${FORMS[0]}`)).toBe("Fix dates (skip ci)");
    expect(withoutSkipWords("  Fix\tthe\u0000 *dates*\n")).toBe("Fix the dates");
    expect(withoutSkipWords("Fix the dates")).toBe("Fix the dates");
    // Taking the star out brings the two halves together.
    expect(skipsChecks(withoutSkipWords(["skip-", "checks: true"].join("*")))).toBe(false);
    const parts = "[ ] * - : ( ) skip ci no actions checks true SKIP Ci skip- -checks"
      .split(" ")
      .concat([" ", "  ", "\n", "\n\n\n", "\r", "\t", "\u0000", "\u2028", "\u00a0", ...FORMS])
      .concat([NAME, `${NAME}: true`, starred(1), starred(3), "NO_CI", "_", "netlify", "azp"]);
    const seed = Math.floor(Math.random() * 2 ** 31);
    let state = seed;
    const next = (n: number) => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
      return (state >>> 8) % n;
    };
    let held = 0;
    for (let i = 0; i < 20_000; i += 1) {
      const text = Array.from({ length: 1 + next(9) }, () => parts[next(parts.length)]).join("");
      if (skipsChecks(text)) held += 1;
      const said = withoutSkipWords(text);
      if (skipsChecks(said) || /[\r\n[\]]/.test(said)) {
        throw new Error(`seed ${seed}: ${JSON.stringify(text)} became ${JSON.stringify(said)}`);
      }
    }
    // The mixes do hold the words, so the filter had something to do.
    expect([seed, held > 1000]).toEqual([seed, true]);
  }, 20_000);
});
