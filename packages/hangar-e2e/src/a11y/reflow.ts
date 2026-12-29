/** WCAG 1.4.10: at 320 CSS px, the page scrolls in one direction only. */
import type { Page } from "playwright";
import type { A11yFinding } from "./finding";

export const REFLOW_WIDTH = 320;

/** The text spacing WCAG 1.4.12 lets a reader set. */
const READERS_SPACING = Object.freeze({ letterSpacing: "0.12em", wordSpacing: "0.16em" });

/** How wide the page is, and how wide it is shown. */
const pageWidth = (page: Page) =>
  page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));

/** Report horizontal page scroll at 320 px. Leaves the viewport at that width. */
export async function reflowFinding(page: Page): Promise<A11yFinding | undefined> {
  const height = page.viewportSize()?.height ?? 720;
  await page.setViewportSize({ width: REFLOW_WIDTH, height });
  return widerThanShown(await pageWidth(page), "");
}

/**
 * {@link reflowFinding} with a reader's own text spacing, put back afterwards. Fonts differ in
 * width by less, so what passes this fits at 320 px whichever font a computer has.
 */
export async function spacedReflowFinding(page: Page): Promise<A11yFinding | undefined> {
  const plain = await reflowFinding(page);
  if (plain !== undefined) return plain;
  const spaced = await page.evaluateHandle((spacing) => {
    const all = [...document.querySelectorAll("body *")]
      .filter((node) => node instanceof HTMLElement)
      .map((node) => ({ node, was: node.getAttribute("style") }));
    for (const { node } of all) Object.assign(node.style, spacing);
    return all;
  }, READERS_SPACING);
  try {
    return widerThanShown(await pageWidth(page), ", with a reader's own text spacing");
  } finally {
    await spaced.evaluate((all) => {
      for (const { node, was } of all) {
        if (was === null) node.removeAttribute("style");
        else node.style.cssText = was;
      }
    });
    await spaced.dispose();
  }
}

function widerThanShown(
  { scrollWidth, clientWidth }: Awaited<ReturnType<typeof pageWidth>>,
  how: string,
): A11yFinding | undefined {
  if (scrollWidth <= clientWidth) return undefined;
  return {
    rule: "reflow",
    detail: `the page is ${scrollWidth} px wide in a ${clientWidth} px viewport${how}`,
  };
}
