/**
 * Correcting something a harness believes, by keyboard alone: from the Memory list to the
 * item, from why it believes it to the conversation it came from, and then a correction, which
 * puts another fact in its place and keeps the old one in the file with the reason.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { routeFor } from "../console-routes";
import { settle } from "../settle";
import { accessible, waitFor } from "./a11y-states";
import { pickByTyping, pressEnterOn, tabTo } from "./by-keyboard";
import { INSPECTOR_HEADING } from "./inspect-shared";
import type { Journey } from "./journey";
import { inDialog } from "./knowledge-states";

const NOW_TRUE = "Refunds over two hundred dollars need a second approval.";
const REASON = "The limit was lowered in May.";

export const knowledgeCorrect: Journey = {
  id: "knowledge-correct",
  shard: "smoke",
  proves:
    "By keyboard alone, a filter is in the address and the list stays as it is while an item opens over it; a fact's Why leads to the conversation it came from; a correction says what is missing before it is sent, puts a new fact in its place and is said aloud; the inspector then shows the new fact with focus on its heading, the old one says it was replaced and links the new; the fact file holds both, with the reason; no page has an axe violation or scrolls sideways at 320 px.",
  run: async (scope) => {
    const fleet = await scope.fleet({
      seed: "knowledge-correct",
      shapes: ["cli"],
      knowledge: true,
    });
    const [harness] = fleet.harnesses;
    const seed = harness?.knowledge;
    if (harness === undefined || seed === undefined) throw new Error("the fleet has no knowledge");
    const session = await scope.session(scope.home(fleet));
    const { page } = session;
    const out: string[] = [];
    const memory = routeFor("#/h/:id/knowledge/memory", harness);
    await session.visit(memory);
    await accessible(page, "the Memory list", out);

    // A filter goes in the address, and opening an item over the list does not draw it again.
    // One letter: a second one typed late would start a new search of the options.
    await pickByTyping(page, page.getByLabel("Type"), "F", "facts", "the type filter");
    await page.waitForFunction(() => globalThis.location.hash.endsWith("?type=facts"));
    await page.locator(".know-row", { hasText: "Article" }).first().waitFor({ state: "detached" });
    await page
      .locator(".know-row")
      .first()
      .evaluate((node) => {
        (node as unknown as { drawnOnce: boolean }).drawnOnce = true;
      });

    const row = page.locator(".know-row", { hasText: seed.factText }).locator("a").first();
    await pressEnterOn(page, row, "the fact's row");
    await waitFor(page, '[role="tabpanel"] .know-offers', "what the fact says");
    const heading = page.locator(INSPECTOR_HEADING).first();
    if ((await heading.innerText()) !== "Fact") out.push("the inspector is not named Fact");
    if (!(await heading.evaluate((node) => node === document.activeElement))) {
      out.push("the inspector's heading did not take focus");
    }
    await accessible(page, "the fact", out);
    const same = await page
      .locator(".know-row")
      .first()
      .evaluate((node) => (node as unknown as { drawnOnce?: boolean }).drawnOnce === true);
    if (!same) out.push("opening an item drew the filtered list again");

    // Why it believes it, and the conversation behind it.
    await tabTo(page, page.locator('[role="tab"][aria-selected="true"]'), "the inspector's tabs");
    await page.keyboard.press("ArrowRight");
    const talk = page.getByRole("link", { name: "Open the conversation" });
    await pressEnterOn(page, talk, "the conversation behind it");
    await page.waitForFunction(
      (id) => decodeURIComponent(globalThis.location.hash).includes(`/session/${id}`),
      harness.sessionIds[0] ?? "",
    );
    await waitFor(page, `${INSPECTOR_HEADING}:text("Conversation")`, "the conversation");
    await page.goBack();
    await waitFor(page, '[role="tabpanel"] .know-says', "the fact's Why again");

    // Correct it: what is missing is said, and then it is made.
    await tabTo(page, page.locator('[role="tab"][aria-selected="true"]'), "the tab Why");
    await page.keyboard.press("ArrowLeft");
    const correct = page.locator('[role="tabpanel"] button[data-focus^="correct-"]');
    await pressEnterOn(page, correct, "Correct…");
    const text = page.locator("dialog.know-dialog textarea");
    await text.waitFor();
    if (!(await text.evaluate((node) => node === document.activeElement))) {
      out.push("the correction does not start on what is true now");
    }
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type(NOW_TRUE);
    await pressEnterOn(page, inDialog(page, "Save the correction"), "Save, with no reason");
    await waitFor(page, "dialog.know-dialog .know-status", "what is missing");
    await accessible(page, "the correction with its reason missing", out);
    if ((await text.inputValue()) !== NOW_TRUE) out.push("the refusal lost what was typed");
    await tabTo(page, page.locator("dialog.know-dialog input"), "the reason");
    await page.keyboard.type(REASON);
    await pressEnterOn(page, inDialog(page, "Save the correction"), "Save the correction");

    // The new fact is what the inspector shows, and the reader is on its heading.
    await page.locator('[role="tabpanel"] .know-says', { hasText: NOW_TRUE }).waitFor();
    await page
      .locator("[data-live]", { hasText: "Correction saved." })
      .waitFor({ state: "attached" });
    if (!(await heading.evaluate((node) => node === document.activeElement))) {
      out.push("after the correction the reader is not on the item's heading");
    }
    await pressEnterOn(
      page,
      page.getByRole("link", { name: "Open the earlier one" }),
      "the earlier fact",
    );
    const replaced = page.getByRole("link", { name: "Open the one that replaced it" });
    await replaced.waitFor();
    await settle(page, "the earlier fact");
    const earlier = await page.locator('[role="tabpanel"]').innerText();
    for (const words of [seed.factText, "Replaced"]) {
      if (!earlier.includes(words)) out.push(`the earlier fact does not say "${words}"`);
    }
    await accessible(page, "the earlier fact", out);

    const file = join(harness.dir, ".crewhaus", "memories", `${harness.specName}.jsonl`);
    const kept = readFileSync(file, "utf8");
    for (const words of [seed.factText, NOW_TRUE, REASON]) {
      if (!kept.includes(words)) out.push(`the fact file does not hold "${words}"`);
    }
    session.assertClean();
    if (out.length > 0) throw new Error(`a correction:\n  ${out.join("\n  ")}`);
  },
};
