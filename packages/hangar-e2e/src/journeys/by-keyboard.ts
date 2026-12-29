/**
 * Working a screen the way someone with no pointer does: Tab to a control, see that it has
 * focus, and press its key. Nothing here clicks, fills or focuses for them, so a control
 * Tab never reaches, or one whose focus can't be seen, fails the journey that uses it.
 * `keysOnly` holds the whole journey to that: the page itself reports any other step.
 */
import type { Locator, Page } from "playwright";
import { focusObscuredFinding } from "../a11y/focus-obscured";
import { countTabStops, focusedFinding } from "../a11y/keyboard";

export type KeysOnly = {
  /** Fail, naming each one, if a step was made that keys alone don't make. */
  assertKeysOnly(): Promise<void>;
};

/**
 * Watch this page, in every document it loads from now on, for a step someone with no
 * pointer could not have made: anything a pointer does, an event a script made up, a
 * control that took focus with neither Tab nor the page's own answer to a key, and a field
 * that changed with no key typed into it. It is told from what the page sees, so it holds
 * whichever call or helper made the step. Call it once, before the first step.
 */
export async function keysOnly(page: Page): Promise<KeysOnly> {
  const steps: string[] = [];
  await page.exposeBinding("__e2eReportStep", (_source, step: string) => {
    steps.push(step);
  });
  await page.addInitScript(watchSteps);
  await page.evaluate(watchSteps);
  return {
    assertKeysOnly: async () => {
      // A round trip to the page: every report it made before is in by then.
      const watched = await page.evaluate(
        () => (globalThis as unknown as { __e2eWatchesSteps?: boolean }).__e2eWatchesSteps,
      );
      if (watched !== true) throw new Error("the page was not watched for steps no key makes");
      if (steps.length > 0) {
        throw new Error(`steps no key makes:\n  ${[...new Set(steps)].join("\n  ")}`);
      }
    },
  };
}

/** Runs in the page: reads nothing from this module. */
function watchSteps(): void {
  const page = globalThis as unknown as {
    __e2eWatchesSteps?: boolean;
    __e2eReportStep(step: string): void;
  };
  if (page.__e2eWatchesSteps === true) return;
  page.__e2eWatchesSteps = true;
  const CONTROL =
    'a[href], button, input, select, textarea, summary, [contenteditable], [tabindex]:not([tabindex="-1"])';
  const report = (event: Event, why: string): void => {
    const at = event.target instanceof Element ? event.target : document.documentElement;
    const words = (at.getAttribute("aria-label") ?? at.textContent ?? "").trim().slice(0, 40);
    page.__e2eReportStep(`${event.type} on <${at.tagName.toLowerCase()}> “${words}”: ${why}`);
  };
  // What the last trusted key still explains. Each is used up by the event it explains.
  let tabbed = false;
  let acted = false;
  let typed = false;
  // The page moves focus by calling `focus()`; a tool does so from a world of its own.
  let pageMoves = false;
  const moveFocus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function focus(this: HTMLElement, options?: FocusOptions): void {
    pageMoves = true;
    try {
      moveFocus.call(this, options);
    } finally {
      pageMoves = false;
    }
  };
  // The page closes a dialog, and the browser puts focus back where it was opened from.
  const closeDialog = HTMLDialogElement.prototype.close;
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement, value?: string) {
    pageMoves = true;
    try {
      closeDialog.call(this, value);
    } finally {
      pageMoves = false;
    }
  };
  // A check that takes focus off a control and puts it back has moved it nowhere.
  let last: EventTarget | null = null;
  const on = (type: string, listener: (event: Event) => void): void =>
    globalThis.addEventListener(type, listener, { capture: true, passive: true });

  for (const type of ["pointermove", "pointerdown", "mousedown", "touchstart"]) {
    on(type, (event) => report(event, "a pointer did it"));
  }
  on("click", (event) => {
    if (!event.isTrusted) report(event, "no key pressed it");
  });
  on("keydown", (event) => {
    if (!event.isTrusted) return report(event, "no one pressed the key");
    const { key } = event as KeyboardEvent;
    tabbed = key === "Tab";
    acted = key === "Enter" || key === " " || key === "Escape";
    typed = !tabbed;
  });
  on("focusin", (event) => {
    if (event.target === last) return;
    last = event.target;
    if (!(event.target instanceof Element) || !event.target.matches(CONTROL)) return;
    if (pageMoves ? !acted : !tabbed) report(event, "neither Tab nor the page moved focus here");
    if (pageMoves) acted = false;
    else tabbed = false;
  });
  on("input", (event) => {
    if (!event.isTrusted || !typed) report(event, "nothing was typed");
    typed = false;
  });
}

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
