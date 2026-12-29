/**
 * What the assistant carries out, by keyboard alone at 320 CSS px. The owner lets it pause one
 * harness, from the page Home makes of that and by typing Home's name; asks it to; reads the
 * plan, which changes nothing by being there; confirms it, and reads how it ended; turns the
 * rule off; and the next answer has no plan, whatever the model proposes.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { bootHome } from "../boot";
import { routeFor } from "../console-routes";
import { freshVisit, waitFor } from "./a11y-states";
import { modelOnLoopback, turnAssistantOn } from "./assistant-shared";
import { focusSeen, keysOnly, pressEnterOn, tabTo } from "./by-keyboard";
import type { Journey } from "./journey";

const SETTINGS = "#/settings/home";

const fail = (what: string): never => {
  throw new Error(what);
};

/** Every file under a folder with its bytes. */
function treeOf(dir: string, rel = ""): ReadonlyMap<string, string> {
  const files = new Map<string, string>();
  for (const name of readdirSync(join(dir, rel))) {
    const to = rel === "" ? name : `${rel}/${name}`;
    const at = statSync(join(dir, to));
    if (at.isDirectory()) for (const [k, v] of treeOf(dir, to)) files.set(k, v);
    else if (at.isFile()) files.set(to, readFileSync(join(dir, to), "base64"));
  }
  return files;
}
const changedIn = (before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>) =>
  [...new Set([...before.keys(), ...after.keys()])].filter(
    (path) => before.get(path) !== after.get(path),
  );

/** Nothing on the page is wider than the screen. */
async function fits(page: Page, what: string): Promise<void> {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  if (over > 0) fail(`${what} is ${over} px wider than the screen`);
}

export const assistantAct: Journey = {
  id: "assistant-act",
  shard: "system",
  proves:
    "By keyboard alone at 320 CSS px an owner lets the assistant pause one harness, reads the plan it proposes, which changes nothing until Do it is pressed, reads how it ended, and turns the rule off, after which no answer holds a plan.",
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "assistant-act", shapes: ["cli"] });
    const harness = fleet.harnesses[0] ?? fail("the fleet has no harness");
    const model = modelOnLoopback(scope);
    const home = bootHome(fleet, { assistant: { ...model.options, actReleased: true } });
    scope.defer(() => home.stop());
    await turnAssistantOn(home);

    const session = await scope.session(home, {
      label: "assistant-act",
      viewport: { width: 320, height: 800 },
    });
    const { page } = session;
    const keys = await keysOnly(page);
    const button = (name: string | RegExp) => page.getByRole("button", { name });

    // -- The owner's rule ---------------------------------------------------------------------
    await freshVisit(session, SETTINGS);
    await pressEnterOn(page, button("Let the assistant carry out actions"), "the rule's button");
    for (const box of [
      page.getByRole("checkbox", { name: "Pause new work" }),
      page.locator(".assistant-choices").last().getByRole("checkbox").first(),
    ]) {
      await tabTo(page, box, "a choice of the rule");
      await page.keyboard.press("Space");
      if (!(await box.isChecked())) fail("the Space key did not choose it");
    }
    await fits(page, "the rule's choices");
    await pressEnterOn(page, button("Review"), "Review");
    const name = page.getByLabel("Type Home to confirm");
    await tabTo(page, name, "the name to type");
    await page.getByText("What it may carry out").waitFor({ timeout: 10_000 });
    await fits(page, "the rule's page");
    await page.keyboard.type("Home");
    await pressEnterOn(page, button("Turn on"), "Turn on");
    await page.getByText("Turned on.").waitFor({ timeout: 10_000 });

    // -- A plan, confirmed --------------------------------------------------------------------
    /** Ask for the pause, with a model that proposes it, and wait for the answer. */
    const askForIt = async (): Promise<void> => {
      await freshVisit(session, routeFor("#/h/:id", harness));
      await pressEnterOn(page, button("Ask about this").first(), "Ask about this");
      const field = page.getByLabel("Your question");
      await field.waitFor({ timeout: 10_000 });
      const replies = page.locator("[data-assistant] .assistant-reply");
      const had = await replies.count();
      model.script(
        {
          content: [
            {
              type: "tool_use",
              name: "act",
              input: { operations: [{ operation: "controls.pause" }] },
            },
          ],
        },
        "That would pause it.",
      );
      await tabTo(page, field, "the question field");
      await page.keyboard.type("Please pause it.");
      await page.keyboard.press("Enter");
      await replies.nth(had).waitFor({ timeout: 20_000 });
    };
    const before = treeOf(fleet.dir);
    await askForIt();
    const plan = page.locator("[data-assistant] .plan");
    await plan.waitFor({ timeout: 10_000 });
    const words = await plan.innerText();
    for (const said of ["This will:", "Pause new work", harness.specName, "Do it", "Cancel"]) {
      if (!words.includes(said)) fail(`the plan does not say “${said}”: ${words}`);
    }
    const early = changedIn(before, treeOf(fleet.dir));
    if (early.length > 0) fail(`the plan alone changed the fleet: ${early.join(", ")}`);
    const go = plan.getByRole("button", { name: "Do it" });
    await pressEnterOn(page, go, "Do it");
    await plan
      .locator(".suggestion-status", { hasText: "Pause new work: done." })
      .waitFor({ timeout: 20_000 });
    await focusSeen(page, go, "Do it after the plan was carried out");
    const moved = changedIn(before, treeOf(fleet.dir));
    const stray = moved.filter((path) => !path.includes("/.crewhaus/run/"));
    if (moved.length === 0) fail("the confirmed plan changed nothing");
    if (stray.length > 0) fail(`the plan changed more than its records: ${stray.join(", ")}`);

    const panel = page.locator("[data-assistant]");
    await pressEnterOn(page, panel.getByRole("button", { name: "Close" }), "the panel's Close");
    await panel.waitFor({ state: "detached", timeout: 5_000 });

    // -- The rule turned off ------------------------------------------------------------------
    await freshVisit(session, SETTINGS);
    await page.getByText("Used once").waitFor({ timeout: 10_000 });
    await pressEnterOn(page, button(/^Turn off/), "Turn off");
    const question = page.locator("dialog[open]").last();
    await pressEnterOn(page, question.getByRole("button", { name: "Turn off" }), "the question");
    await page.getByText("Turned off.").waitFor({ timeout: 10_000 });
    await askForIt();
    const last = page.locator("[data-assistant] .assistant-reply").last();
    if ((await last.locator(".plan").count()) !== 0) fail("a plan without a rule");
    if (!model.sent().includes("There is no such tool.")) {
      fail("the model was not told that it has no such tool");
    }
    await keys.assertKeysOnly();
    session.assertClean();
  },
};
