/**
 * Counting the navigations a person makes: each click that moves the console to another
 * address counts once, a redirect it lands on included. A visit or a reload a journey
 * makes is not a person's step and never counts.
 */
import type { Locator, Page } from "playwright";
import { settle } from "../settle";

export type CountedNav = {
  /** How many navigations have been followed. */
  readonly count: number;
  /**
   * Click `target`, wait for the address to move and the screen to settle, count one,
   * and fail unless the console landed on `expected`.
   */
  follow(target: Locator, expected: string): Promise<void>;
};

export function countedNav(page: Page): CountedNav {
  let count = 0;
  return {
    get count() {
      return count;
    },
    follow: async (target, expected) => {
      const before = await page.evaluate(() => globalThis.location.hash);
      await target.first().click();
      await page.waitForFunction((was) => globalThis.location.hash !== was, before, {
        timeout: 10_000,
      });
      await settle(page, expected);
      count += 1;
      const landed = await page.evaluate(() => globalThis.location.hash);
      if (landed !== expected) {
        throw new Error(`navigation ${count} landed on ${landed}, not ${expected}`);
      }
    },
  };
}
