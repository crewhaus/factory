/**
 * Raising a used-up spending limit by keyboard alone, at 320 CSS px: Tab reaches the
 * raise on the Overview, Enter opens it, the amount is typed and a reason chosen from
 * the keyboard, Enter on the submit raises it, and then focus lands on the card's
 * heading and the console says what happened once, politely.
 */
import type { Page } from "playwright";
import { routeFor } from "../console-routes";
import { settle } from "../settle";
import { a11yFleet, freshVisit, waitFor } from "./a11y-states";
import type { Journey } from "./journey";

const SUMMARY = "details.budget-raise-wrap > summary";
/** The sentence a raise of $5.00 says, up to the renewal day. */
const RAISED = "Raised by $5.00 for this month.";

const fail = (what: string): never => {
  throw new Error(what);
};

async function activeMatches(page: Page, selector: string): Promise<boolean> {
  return await page.evaluate(
    (sel) => document.activeElement instanceof Element && document.activeElement.matches(sel),
    selector,
  );
}

/** Press Tab until focus is on `selector`, or fail naming it. */
async function tabTo(page: Page, selector: string, what: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (await activeMatches(page, selector)) return;
    await page.keyboard.press("Tab");
  }
  fail(`Tab never reached ${what}`);
}

/** Wait until a condition in the page holds, or fail naming it. */
async function until(page: Page, what: string, check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return;
    await page.waitForTimeout(25);
  }
  fail(`never happened: ${what}`);
}

export const budgetRaise: Journey = {
  id: "budget-raise",
  shard: "axe",
  proves:
    "A used-up spending limit can be raised by keyboard alone at 320 CSS px: Tab reaches the raise, Enter opens it and submits it, focus then lands on the spending limit's heading, and the raise is announced once, politely.",
  run: async (scope) => {
    const world = await a11yFleet(scope, "budget-raise");
    const { id } = world.harness;
    const session = await scope.session(world.home, {
      label: "budget-raise",
      viewport: { width: 320, height: 800 },
      expectedStatuses: world.expectedStatuses,
    });
    const { page } = session;
    await freshVisit(session, routeFor("#/h/:id", world.harness));
    await waitFor(page, SUMMARY, "the raise for a used-up limit");
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());

    await tabTo(page, SUMMARY, "the raise's disclosure");
    await page.keyboard.press("Enter");
    await waitFor(page, "details.budget-raise-wrap[open] form.budget-raise", "the raise form");

    const prefix = `#budget-raise-${id.replace(/[^A-Za-z0-9_-]/g, "")}`;
    await tabTo(page, `${prefix}-usd`, "the amount");
    await page.keyboard.type("5");
    await tabTo(page, `${prefix}-reason`, "the reason");
    // Type-ahead on a focused select picks the option that starts with the letter.
    await page.keyboard.type("S");
    const reason = await page.locator(`${prefix}-reason`).inputValue();
    if (reason !== "other") fail(`the keyboard chose the reason ${reason}, not "other"`);

    // Count every time the polite region comes to say the raise: once is the rule.
    await page.evaluate((words) => {
      const region = document.querySelector('[data-live="polite"]');
      const counted = globalThis as unknown as { __raisedSaid: number };
      counted.__raisedSaid = 0;
      if (region === null) return;
      let saying = false;
      new MutationObserver(() => {
        const now = (region.textContent ?? "").includes(words);
        if (now && !saying) counted.__raisedSaid += 1;
        saying = now;
      }).observe(region, { childList: true, characterData: true, subtree: true });
    }, RAISED);

    await tabTo(page, 'form.budget-raise button[type="submit"]', "the raise's submit");
    await page.keyboard.press("Enter");

    await until(page, "focus on the spending limit's heading", () =>
      activeMatches(page, `[id="budget-${id}"]`),
    );
    const region = page.locator('[data-live="polite"]');
    await until(page, "the raise said politely", async () =>
      ((await region.textContent()) ?? "").includes(RAISED),
    );
    await settle(page, "the redrawn spending limit");
    const said = await page.evaluate(
      () => (globalThis as unknown as { __raisedSaid: number }).__raisedSaid,
    );
    if (said !== 1) fail(`the raise was announced ${said} times, not once`);
    const text = (await region.textContent()) ?? "";
    if (text.split(RAISED).length - 1 !== 1) fail(`the polite region says: ${text}`);
    if (((await page.locator('[data-live="assertive"]').textContent()) ?? "").includes(RAISED)) {
      fail("the raise was said assertively");
    }
    // The sentence stays on the card, and the limit is no longer used up.
    await waitFor(page, ".budget-done", "the raise's sentence on the card");
    if ((await page.locator(SUMMARY).count()) !== 0) fail("the limit still reads used up");
    session.assertClean();
  },
};
