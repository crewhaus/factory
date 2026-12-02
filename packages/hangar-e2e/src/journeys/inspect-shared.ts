/**
 * What the run inspector's journeys share: opening a run's inspector at a tab, waiting
 * for a tab's content, moving by keyboard to a control, and reading Home's versioned API
 * with this tab's own session. Not a journey itself.
 */
import type { Page } from "playwright";
import { settle } from "../settle";
import { waitFor } from "./a11y-states";

/** The inspector's heading on either width. */
export const INSPECTOR_HEADING = "aside.inspector h2, dialog.inspector-full[open] h2";

/** Open `ref` (`<scope>/<kind>/<id>`) in the inspector, at `tab` when given, and wait for it. */
export async function openInspector(page: Page, ref: string, tab?: string): Promise<void> {
  const hash = `#/i/${ref}${tab !== undefined ? `?inspect-tab=${encodeURIComponent(tab)}` : ""}`;
  await page.evaluate((h) => {
    globalThis.location.hash = h;
  }, hash);
  await waitFor(page, INSPECTOR_HEADING, `the inspector for ${ref}`);
  // The link is replaced by the object's own page: that is the address that settles.
  await settle(page, await page.evaluate(() => globalThis.location.hash));
}

/** Choose a tab of the open inspector by its label, and wait for `ready` in its panel. */
export async function chooseTab(page: Page, label: string, ready: string): Promise<void> {
  await page.locator('[role="tab"]', { hasText: label }).first().click();
  await waitFor(page, `[role="tabpanel"] ${ready}`, `the ${label} tab`);
  await settle(page, label);
}

/**
 * Press Tab until `selector` has focus, at most `limit` times. Answers how many
 * presses it took; throws when it never got there.
 */
export async function tabTo(page: Page, selector: string, limit = 400): Promise<number> {
  for (let presses = 0; presses <= limit; presses += 1) {
    const here = await page.evaluate(
      (sel) => document.activeElement?.matches(sel) === true,
      selector,
    );
    if (here) return presses;
    await page.keyboard.press("Tab");
  }
  throw new Error(`Tab never reached ${selector} in ${limit} presses`);
}

/** Call one operation of Home's versioned API with this tab's session. */
export async function v1Read(
  page: Page,
  path: string,
): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  return page.evaluate(async (p) => {
    const session = sessionStorage.getItem("hangar.session");
    const res = await fetch(p, {
      headers: {
        "CrewHaus-Protocol": "crewhaus.hangar.v1",
        ...(session ? { authorization: `Bearer ${session}` } : {}),
      },
    });
    return {
      status: res.status,
      body: (await res.json().catch(() => ({}))) as Record<string, unknown>,
    };
  }, path);
}

/** The visible text of the open inspector's tab panel. */
export async function panelText(page: Page): Promise<string> {
  return page.locator('[role="tabpanel"]').first().innerText();
}
