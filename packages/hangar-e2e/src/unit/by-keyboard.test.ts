/**
 * The journeys that work by keyboard alone say so in their source: a call that clicks,
 * fills or focuses for the person would pass where Tab and Enter do not.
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

  test("the guard catches each way round", () => {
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
