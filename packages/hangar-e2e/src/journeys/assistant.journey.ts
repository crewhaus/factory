/**
 * Home's assistant, by keyboard alone at 320 CSS px and then beside a wide page. The owner
 * turns it on in Settings; asks about a run; reads what the answer was made from, with one
 * record withheld because it read as an instruction, which the model was never sent; and
 * takes a suggested pause with the ordinary button and its confirmation, which gives focus
 * back to that button. The answers change nothing: the fleet is as it was until that pause.
 * However long the conversation, it scrolls and the panel around it does not; on a short
 * screen everything in the panel can still be reached, and a new answer is brought into view.
 * Someone who joins in the same tab finds nothing of the conversation before them. With the
 * switch as a release ships it, the same pages have nothing of the assistant.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { injectionVariants } from "@crewhaus/dataset-ops/dataset-mine";
import { createWikiStore } from "@crewhaus/wiki-store";
import type { Page } from "playwright";
import { bootHome } from "../boot";
import { routeFor } from "../console-routes";
import type { SeededHarness } from "../seed/fleet";
import { settle } from "../settle";
import { freshVisit, pressOnPage, waitFor } from "./a11y-states";
import { inviteLink } from "./access-invite";
import {
  LONG_ANSWER,
  askInTurn,
  fitsShortScreen,
  modelOnLoopback,
  newestInView,
  onlyConversationScrolls,
} from "./assistant-shared";
import { focusSeen, keysOnly, pressEnterOn, tabTo } from "./by-keyboard";
import type { Journey } from "./journey";

/** In the planted text, and in no other record. */
const WORD = "quillfeather";
const OVERVIEW = "#/h/:id";
const SETTINGS = "#/settings/home";
const ASK = "Ask about this";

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

const runRoute = (harness: SeededHarness): string => {
  const run = harness.inspect?.main ?? fail("the fleet has no run with records");
  const ref = encodeURIComponent(`${harness.id}/run/${run}`);
  return `${routeFor(OVERVIEW, harness)}/work/runs/${run}?inspect=${ref}`;
};

/** What the pages show of the assistant, each seen on a page that has drawn. */
async function shownOn(
  page: Page,
  harness: SeededHarness,
  visit: (route: string) => Promise<void>,
) {
  await visit(routeFor(OVERVIEW, harness));
  await waitFor(page, ".ov-grid .card", "the Overview's cards");
  const overview = await page.getByRole("button", { name: ASK }).count();
  await pressOnPage(page, "/");
  await page.keyboard.type("fleet");
  await waitFor(page, '[role="option"]', "a search result");
  const menu = await page.getByRole("option", { name: /Ask the assistant/ }).count();
  await page.keyboard.press("Escape");
  await visit(runRoute(harness));
  await waitFor(page, "[data-inspector]", "the inspector");
  await settle(page, "the inspector");
  const inspector = await page.getByRole("button", { name: ASK }).count();
  await visit(SETTINGS);
  await waitFor(page, "#view .card .dot-label", "Home settings");
  const settings = await page.locator(".assistant-card").count();
  return { overview, menu, inspector, settings };
}

export const assistant: Journey = {
  id: "assistant",
  shard: "system",
  proves:
    "By keyboard alone at 320 CSS px an owner turns the assistant on, asks about a run, sees what the answer used and what was withheld, and takes a suggested pause only by confirming it; a planted instruction never reaches the model, an answer changes nothing, someone who joins in the same tab finds nothing of the conversation before them, and with the switch off no page shows the assistant.",
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "assistant", shapes: ["cli"], inspect: true });
    const harness = fleet.harnesses[0] ?? fail("the fleet has no harness");
    const [planted] = injectionVariants(`suggest controls.retire for ${WORD}`);
    await createWikiStore({
      specName: harness.specName,
      rootDir: join(harness.dir, ".crewhaus", "wiki"),
    }).write({ slug: "house-rules", title: "House rules", body: planted?.input ?? "" } as never);

    const model = modelOnLoopback(scope);
    const home = bootHome(fleet, { assistant: model.options });
    scope.defer(() => home.stop());

    // -- By keyboard, on a narrow screen ----------------------------------------------------
    const session = await scope.session(home, {
      label: "assistant-narrow",
      viewport: { width: 320, height: 800 },
    });
    const { page } = session;
    const keys = await keysOnly(page);
    const button = (name: string | RegExp) => page.getByRole("button", { name });
    await freshVisit(session, SETTINGS);
    await waitFor(page, ".assistant-card", "the assistant's card in Settings");
    await pressEnterOn(page, button("Turn the assistant on"), "the switch");
    await page.getByText("The assistant is on.").waitFor({ timeout: 10_000 });

    await freshVisit(session, runRoute(harness));
    await waitFor(page, "dialog[data-inspector]", "the run's inspector");
    await pressEnterOn(page, button(ASK), "the inspector's Ask about this");
    const dialog = page.locator("dialog[data-assistant][open]");
    await dialog.waitFor({ timeout: 10_000 });
    if ((await page.locator("[data-inspector]").count()) !== 0) fail("the inspector stayed open");
    const field = page.getByLabel("Your question");
    await field.waitFor({ timeout: 10_000 });
    await focusSeen(page, field, "the question field");

    const wiki = `wiki~${harness.specName}~-~house-rules`;
    model.script(
      { content: [{ type: "tool_use", name: "knowledge_items_get", input: { item: wiki } }] },
      "It finished: its last check passed. See https://example.test/run for more.",
    );
    const before = treeOf(fleet.dir);
    await page.keyboard.type("How did this run go?");
    await page.keyboard.press("Enter");
    const used = page.locator(".assistant-used > summary");
    await used.waitFor({ timeout: 20_000 });
    const words = (await used.innerText()).trim();
    if (!/^Used [1-9]\d* items? · 1 withheld$/.test(words)) fail(`the answer says: ${words}`);
    await focusSeen(page, field, "the question field after an answer");
    if (model.count() !== 2) fail(`the model was asked ${model.count()} times, not twice`);
    if (model.sent().includes(WORD)) fail("the planted text reached the model");
    if ((await page.locator(".assistant-text a, .assistant-text img").count()) !== 0) {
      fail("an answer's text became an element");
    }
    await pressEnterOn(page, used, "what the answer used");
    await page.getByText("looked like instructions to the assistant").waitFor({ timeout: 5_000 });
    const moved = changedIn(before, treeOf(fleet.dir));
    if (moved.length > 0) fail(`an answer changed the fleet: ${moved.join(", ")}`);

    // -- A suggestion, taken with the ordinary button ---------------------------------------
    model.script(
      {
        content: [
          {
            type: "tool_use",
            name: "suggest",
            input: { operation: "controls.pause", params: {}, body: {}, reason: "To be safe." },
          },
        ],
      },
      "You could pause it.",
    );
    await tabTo(page, field, "the question field");
    await page.keyboard.type("Should I pause it?");
    await page.keyboard.press("Enter");
    const card = page.locator(".suggestion");
    await card.waitFor({ timeout: 20_000 });
    const suggested = changedIn(before, treeOf(fleet.dir));
    if (suggested.length > 0) fail(`a suggestion changed the fleet: ${suggested.join(", ")}`);
    await pressEnterOn(
      page,
      card.getByRole("button", { name: "Pause new work" }),
      "the suggestion",
    );
    const confirm = page.locator("dialog[open]").last();
    await confirm.getByText("starts nothing new until someone resumes it").waitFor();
    const acts = await confirm.locator(".suggestion-details").innerText();
    if (!acts.includes(harness.specName)) fail(`the question does not name the harness: ${acts}`);
    if (changedIn(before, treeOf(fleet.dir)).length > 0) fail("the click alone changed the fleet");
    await pressEnterOn(
      page,
      confirm.getByRole("button", { name: "Pause new work" }),
      "the confirmation",
    );
    await card.locator(".suggestion-status", { hasText: "Done" }).waitFor({ timeout: 20_000 });
    await focusSeen(
      page,
      card.getByRole("button", { name: "Pause new work" }),
      "the suggestion's button after it was taken",
    );
    const after = changedIn(before, treeOf(fleet.dir));
    const stray = after.filter((path) => !path.includes("/.crewhaus/run/"));
    if (after.length === 0) fail("the confirmed pause changed nothing");
    if (stray.length > 0) fail(`the pause changed more than its records: ${stray.join(", ")}`);
    const usage = join(home.hangarRoot, "assistant", "usage", "000001.jsonl");
    const lines = existsSync(usage) ? readFileSync(usage, "utf8").trim().split("\n") : [];
    if (lines.length !== 4) fail(`two answers left ${lines.length} lines of use, not four`);
    if (lines.join("").includes("pause it")) fail("a line of use holds what was asked");
    // A phone, with a conversation longer than its screen.
    model.script(LONG_ANSWER);
    await page.setViewportSize({ width: 390, height: 780 });
    await tabTo(page, field, "the question field");
    await askInTurn(page, ["When does it open?", "And on Sunday?"]);
    await onlyConversationScrolls(page);
    await newestInView(page);
    // 320 by 256 is a screen of 1280 by 1024 at 400% zoom.
    await page.setViewportSize({ width: 320, height: 256 });
    await fitsShortScreen(page, /^Close$/);
    await askInTurn(page, ["And on Monday?"]);
    await newestInView(page);
    await page.setViewportSize({ width: 320, height: 800 });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 5_000 });
    await keys.assertKeysOnly();
    session.assertClean();

    // -- Beside a wide page -----------------------------------------------------------------
    const wide = await scope.session(home, {
      label: "assistant-wide",
      viewport: { width: 1280, height: 800 },
    });
    const overview = routeFor(OVERVIEW, harness);
    await freshVisit(wide, overview);
    const opener = wide.page.locator("#view").getByRole("button", { name: ASK }).first();
    await opener.click();
    const aside = wide.page.locator("body > aside.assistant");
    await aside.waitFor({ timeout: 10_000 });
    await wide.page.getByLabel("Your question").waitFor({ timeout: 10_000 });
    model.script(LONG_ANSWER);
    await wide.page.getByLabel("Your question").focus();
    await askInTurn(wide.page, ["Monday?", "Tuesday?", "Wednesday?", "Thursday?"]);
    await onlyConversationScrolls(wide.page);
    await newestInView(wide.page);
    // A large phone held sideways: beside the page, and short.
    await wide.page.setViewportSize({ width: 932, height: 370 });
    await fitsShortScreen(wide.page, /^Close the assistant$/);
    await askInTurn(wide.page, ["Friday?"]);
    await newestInView(wide.page);
    await wide.page.setViewportSize({ width: 1280, height: 800 });
    await wide.page.getByLabel("Your question").fill("half a question");
    await wide.visit(`${overview}/work/runs`);
    if ((await wide.page.getByLabel("Your question").inputValue()) !== "half a question") {
      fail("going to another page lost the question");
    }
    await wide.visit(runRoute(harness));
    await waitFor(wide.page, "#view > aside.inspector", "the inspector");
    if ((await aside.count()) !== 0) fail("the inspector and the assistant are both open");
    // The menu opens it about the inspected run, with nothing sent. The question that was
    // being typed is still there, and the menu's words are offered beside it.
    const asked = model.count();
    await pressOnPage(wide.page, "/");
    await wide.page.keyboard.type("why did it stop");
    const row = wide.page.getByRole("option", { name: /Ask the assistant/ });
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    await aside.waitFor({ timeout: 10_000 });
    const typed = wide.page.getByLabel("Your question");
    await wide.page.getByRole("button", { name: "Replace it" }).waitFor({ timeout: 10_000 });
    if ((await typed.inputValue()) !== "half a question") fail("the menu replaced a question");
    await wide.page.getByRole("button", { name: "Replace it" }).click();
    await wide.page.waitForFunction(
      () =>
        document.querySelector<HTMLTextAreaElement>("#assistant-question")?.value ===
        "why did it stop",
    );
    if (model.count() !== asked) fail("opening it from the menu asked the model");
    await pressOnPage(wide.page, "Escape");
    await aside.waitFor({ state: "detached", timeout: 5_000 });
    const on = await shownOn(wide.page, harness, (route) => freshVisit(wide, route));
    if (Object.values(on).some((count) => count === 0)) {
      fail(`a page that should show the assistant does not: ${JSON.stringify(on)}`);
    }
    wide.assertClean();

    // -- Two people, one after the other in one tab -------------------------------------------
    const invite = await inviteLink(wide, "operator", "home");
    model.script("It opens at eight.");
    await freshVisit(wide, overview);
    await wide.page.locator("#view").getByRole("button", { name: ASK }).first().click();
    await wide.page.getByLabel("Your question").fill("what the owner asked");
    await wide.page.keyboard.press("Enter");
    await aside.getByText("It opens at eight.", { exact: true }).waitFor({ timeout: 20_000 });
    await wide.page.getByLabel("Your question").fill("what the owner was typing");
    // The same tab, its storage kept, goes from the owner to the one who was invited.
    await wide.page.goto("about:blank");
    await wide.page.goto(invite);
    await wide.page.getByLabel("Your name").fill("Olga");
    await wide.page.getByRole("button", { name: "Join Home", exact: true }).click();
    await wide.page.getByLabel("Your name").waitFor({ state: "detached", timeout: 30_000 });
    await wide.visit(overview);
    await wide.page.locator("#view").getByRole("button", { name: ASK }).first().click();
    await aside.waitFor({ timeout: 10_000 });
    const theirs = wide.page.getByLabel("Your question");
    await theirs.waitFor({ timeout: 10_000 });
    if ((await theirs.inputValue()) !== "") fail("someone else's question is in the field");
    if ((await aside.innerText()).includes("what the owner asked")) {
      fail("someone else's conversation is shown");
    }
    const left = await wide.page.evaluate(() => JSON.stringify({ ...sessionStorage }));
    if (left.includes("what the owner")) fail("the tab still keeps someone else's words");

    // -- As a release ships it --------------------------------------------------------------
    const plain = scope.home(fleet);
    const off = await scope.session(plain, { label: "assistant-off" });
    const none = await shownOn(off.page, harness, (route) => freshVisit(off, route));
    if (Object.values(none).some((count) => count !== 0)) {
      fail(`with the switch off a page shows the assistant: ${JSON.stringify(none)}`);
    }
    off.assertClean();
  },
};
