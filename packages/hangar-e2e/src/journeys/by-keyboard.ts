/**
 * Working a screen the way someone with no pointer does: Tab to a control, see that it has
 * focus, and press its key. Nothing here clicks, fills or focuses for them, so a control
 * Tab never reaches, or one whose focus can't be seen, fails the journey that uses it.
 */
import type { Locator, Page } from "playwright";
import { focusObscuredFinding } from "../a11y/focus-obscured";
import { countTabStops, focusedFinding } from "../a11y/keyboard";

/** What holds focus now, in the words a failure names it by. */
async function holder(page: Page): Promise<string> {
  return await page.evaluate(() => {
    const active = document.activeElement;
    if (active === null || active === document.body) return "nothing on the page";
    const words = (active.getAttribute("aria-label") ?? active.textContent ?? "").trim();
    return `<${active.tagName.toLowerCase()}> “${words.slice(0, 40)}”`;
  });
}

/** Fail unless `target` holds focus and its focus can be seen, with nothing fixed over it. */
export async function focusSeen(page: Page, target: Locator, what: string): Promise<void> {
  if (!(await target.first().evaluate((node) => node === document.activeElement))) {
    throw new Error(`${what} does not hold focus; ${await holder(page)} does`);
  }
  for (const finding of [await focusedFinding(page), await focusObscuredFinding(page)]) {
    if (finding !== undefined) throw new Error(`${what}: ${finding.rule}: ${finding.detail}`);
  }
}

/**
 * Tab until `target` holds focus, then check that its focus can be seen. Tab may leave the
 * page and come round once; past that, the control can't be reached.
 */
export async function tabTo(page: Page, target: Locator, what: string): Promise<void> {
  await target.first().waitFor({ state: "visible", timeout: 10_000 });
  const held = () => target.first().evaluate((node) => node === document.activeElement);
  const most = (await countTabStops(page)) * 2 + 4;
  let presses = 0;
  while (!(await held())) {
    if (presses >= most) {
      throw new Error(
        `${presses} presses of Tab never reached ${what}; ${await holder(page)} holds focus`,
      );
    }
    await page.keyboard.press("Tab");
    presses += 1;
  }
  await focusSeen(page, target, what);
}

/** Tab to a link or a button and press Enter on it. */
export async function pressEnterOn(page: Page, target: Locator, what: string): Promise<void> {
  await tabTo(page, target, what);
  await page.keyboard.press("Enter");
}

/**
 * Tab to a closed select and type the start of an option's words, which picks it. An arrow
 * key would open the system's own list on a Mac.
 */
export async function pickByTyping(
  page: Page,
  select: Locator,
  words: string,
  value: string,
  what: string,
): Promise<void> {
  await tabTo(page, select, what);
  await page.keyboard.type(words);
  const picked = await select.first().inputValue();
  if (picked !== value)
    throw new Error(`typing "${words}" on ${what} picked ${picked}, not ${value}`);
}
