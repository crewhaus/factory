/**
 * The journeys that work by keyboard alone: a call that clicks, fills or focuses for the
 * person would pass where Tab and Enter do not. The page itself reports such a step while
 * a journey runs (`keysOnly`, held to its plants by `a11y-self-test`); here each journey is
 * held to asking for that, and its source is read for the usual calls, a quick first look
 * with no browser.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const JOURNEYS = join(import.meta.dir, "..", "journeys");
const BY_KEYBOARD = [
  "by-keyboard.ts",
  "quality-find-problem.journey.ts",
  "quality-observe-enforce.journey.ts",
] as const;

/** Every locator or page call that presses, types, picks or focuses by itself. */
const POINTER_OR_SHORTCUT =
  /\.(click|dblclick|tap|hover|fill|clear|selectOption|selectText|check|uncheck|setChecked|setInputFiles|focus|press|type|pressSequentially|dispatchEvent|dragTo)\(/g;

/** Such calls in a source, but for the keyboard's own two. */
const shortcuts = (source: string): string[] =>
  source.replace(/\bpage\.keyboard\.(press|type)\(/g, "").match(POINTER_OR_SHORTCUT) ?? [];

describe("the journeys that work by keyboard alone", () => {
  test("press keys and nothing else", () => {
    const read = BY_KEYBOARD.map((file) => ({
      file,
      source: readFileSync(join(JOURNEYS, file), "utf8"),
    }));
    expect(read).toHaveLength(3);
    for (const { file, source } of read) {
      expect(`${file}: ${source.length > 500}`).toBe(`${file}: true`);
      expect({ file, shortcuts: shortcuts(source) }).toEqual({ file, shortcuts: [] });
    }
    const [helpers] = read;
    expect(helpers?.source).toContain('page.keyboard.press("Tab")');
  });

  test("have the page report any other step, from the first one to the end", () => {
    for (const file of BY_KEYBOARD.slice(1)) {
      const source = readFileSync(join(JOURNEYS, file), "utf8");
      const [opened, watched, visited, asserted] = [
        "await scope.session(",
        "const keys = await keysOnly(page);",
        "await session.visit(",
        "await keys.assertKeysOnly();",
      ].map((call) => source.indexOf(call));
      expect(opened).toBeGreaterThan(-1);
      expect(watched).toBeGreaterThan(opened ?? 0);
      expect(visited).toBeGreaterThan(watched ?? 0);
      expect(asserted).toBeGreaterThan(source.lastIndexOf("pressEnterOn("));
    }
  });

  test("the first look catches each usual call", () => {
    for (const call of [
      "await link.click();",
      'await page.locator("a").press("Enter");',
      'await field.fill("x");',
      'await select.selectOption("raw");',
      "await field.focus();",
    ]) {
      expect(`${call} ${shortcuts(call).length}`).toBe(`${call} 1`);
    }
    expect(shortcuts('await page.keyboard.press("Tab");')).toEqual([]);
  });

  test("the counted steps are followed by keyboard too: a click is what they do unasked", () => {
    const source = readFileSync(join(JOURNEYS, "quality-find-problem.journey.ts"), "utf8");
    expect(source.match(/countedNav\(/g)).toHaveLength(1);
    expect(source).toContain('countedNav(page, { by: "keyboard" })');
  });
});
