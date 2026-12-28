/**
 * Counting the navigations a person makes: each link followed to another address, with a
 * pointer or by keyboard, counts once, a redirect it lands on included. A visit or a reload a journey
 * makes is not a person's step and never counts.
 */
import type { Locator, Page } from "playwright";
import { settle } from "../settle";
import { pressEnterOn } from "./by-keyboard";

export type CountedNav = {
  /** How many navigations have been followed. */
  readonly count: number;
  /**
   * Follow `target`, wait for the address to move and the screen to settle, count one,
   * and fail unless the console landed on `expected`.
   */
  follow(target: Locator, expected: string): Promise<void>;
};

/** `by` is how each link is followed: a click, or Tab to it and Enter. */
export function countedNav(
  page: Page,
  { by = "pointer" }: { readonly by?: "pointer" | "keyboard" } = {},
): CountedNav {
  let count = 0;
  return {
    get count() {
      return count;
    },
    follow: async (target, expected) => {
      const before = await page.evaluate(() => globalThis.location.hash);
      if (by === "keyboard") await pressEnterOn(page, target, `the link to ${expected}`);
      else await target.first().click();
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
