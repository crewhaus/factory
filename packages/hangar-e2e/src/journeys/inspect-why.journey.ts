/**
 * "Why did this happen?" from Overview, by keyboard: a finished run's link, then its
 * Summary's "Why did this happen?", and the record shows what was asked, what the step
 * did, its checks and the rules in force. From the Timeline, a tool call's Why shows the
 * input it ran and the rule that allowed it, and Back returns focus to the button that
 * opened it. On a narrow screen the inspector fills the screen and names the run.
 */
import { routeFor } from "../console-routes";
import { MAIN_ASK, MAIN_FETCH_URL, MAIN_RULE } from "../seed/inspect";
import { settle } from "../settle";
import { waitFor } from "./a11y-states";
import { INSPECTOR_HEADING, chooseTab, openInspector, panelText, tabTo } from "./inspect-shared";
import type { Journey } from "./journey";

export const inspectWhy: Journey = {
  id: "inspect-why",
  shard: "smoke",
  proves:
    'From Overview a run and its "Why did this happen?" are reached by keyboard in at most three navigations, and the record shows what was asked, what the step did, its checks and the rules revision; a tool call\'s Why from the Timeline shows its input and the rule that allowed it, and Back returns focus to its button; at 320×640 the inspector is a dialog that covers the screen and names the run.',
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "inspect-why", shapes: ["cli"], inspect: true });
    const [harness] = fleet.harnesses;
    const run = harness?.inspectRunId;
    if (harness === undefined || run === undefined) throw new Error("the fleet has no inspect run");
    const home = scope.home(fleet);
    const session = await scope.session(home);
    const { page } = session;
    const out: string[] = [];

    await session.visit(routeFor("#/h/:id", harness));
    await page.evaluate(() => {
      const g = globalThis as unknown as { __hashchanges: number };
      g.__hashchanges = 0;
      globalThis.addEventListener("hashchange", () => {
        g.__hashchanges += 1;
      });
    });
    let activations = 0;
    // 1: the run's line in Recent outcomes.
    const runLink = `a[href="#/i/${harness.id}/run/${run}"]`;
    await waitFor(page, runLink, "the run in Recent outcomes");
    await page.locator("body").focus();
    await tabTo(page, runLink);
    await page.keyboard.press("Enter");
    activations += 1;
    await waitFor(page, `${INSPECTOR_HEADING}`, "the run's inspector");
    await waitFor(page, '[role="tabpanel"] .it-summary', "the run's Summary");
    // 2: its Summary's "Why did this happen?".
    const whyButton = ".it-actions button.btn-primary";
    await tabTo(page, whyButton, 80);
    await page.keyboard.press("Enter");
    activations += 1;
    await waitFor(page, '[role="tabpanel"] .it-why-section', "the run's Why");
    await settle(page, "why");
    const hashchanges = await page.evaluate(
      () => (globalThis as unknown as { __hashchanges: number }).__hashchanges,
    );
    if (activations + hashchanges > 3) {
      out.push(`${activations} activations and ${hashchanges} address changes, more than three`);
    }
    const hash = await page.evaluate(() => globalThis.location.hash);
    if (!hash.includes("inspect-tab=why") || !/inspect-at=answer%3A[0-9a-f]{16}/.test(hash)) {
      out.push(`the address does not say which step is explained: ${hash}`);
    }
    const focused = await page.evaluate(() => document.activeElement?.tagName ?? "");
    if (focused !== "H2") out.push(`focus is on ${focused}, not the inspector's heading`);
    const why = await panelText(page);
    for (const [what, text] of [
      ["what was asked", `It was asked: "${MAIN_ASK}"`],
      ["the answer check", "Answer check: passed"],
      ["its score", "Scored 0.82, bar 0.7"],
      ["the rules revision", "Spec revision a1b2c3d4e5f6"],
      ["the fixed note", "This shows the record, not the model's private reasoning."],
    ] as const) {
      if (!why.includes(text)) out.push(`the answer's Why lacks ${what} ("${text}")`);
    }
    for (const label of ["What started it", "What it used", "Rules in force", "Checks"]) {
      if (!why.includes(label)) out.push(`the Why has no "${label}" section`);
    }

    // Back to the summary returns focus to the button that opened Why.
    await page.getByRole("button", { name: "Back to the summary" }).click();
    await waitFor(page, '[role="tabpanel"] .it-summary', "the Summary again");
    await settle(page, "back");
    const back = await page.evaluate(
      () => (document.activeElement as HTMLElement | null)?.textContent ?? "",
    );
    if (back !== "Why did this happen?") out.push(`back on the Summary, focus is on "${back}"`);

    // From the Timeline: the tool call's Why shows its input and the rule that allowed it.
    await chooseTab(page, "Timeline", ".it-entry");
    const tool = page.locator(".it-entry", { hasText: "Used Fetch" }).first();
    const entryId = await tool.getAttribute("data-entry");
    await tool.locator(".it-why").first().click();
    await waitFor(page, '[role="tabpanel"] .it-why-section', "the tool call's Why");
    const toolWhy = await panelText(page);
    if (!toolWhy.includes(MAIN_FETCH_URL)) out.push("the tool call's Why does not show its input");
    if (!toolWhy.includes("Permission: allowed")) out.push("the tool call's Why lacks its check");
    if (!toolWhy.includes(MAIN_RULE)) out.push("the tool call's Why does not name its rule");
    await page.getByRole("button", { name: "Back to the timeline" }).click();
    await waitFor(page, '[role="tabpanel"] .it-entry', "the Timeline again");
    await settle(page, "back to the timeline");
    const returned = await page.evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      return {
        why: active?.classList.contains("it-why") === true,
        entry: active?.closest("li.it-entry")?.getAttribute("data-entry") ?? null,
      };
    });
    if (!returned.why || returned.entry !== entryId) {
      out.push(
        `back on the Timeline, focus is not on the tool call's Why: ${JSON.stringify(returned)}`,
      );
    }
    session.assertClean();

    // A narrow screen: a dialog that covers the screen, and its heading names the run.
    const narrow = await scope.session(home, { viewport: { width: 320, height: 640 } });
    await narrow.visit(routeFor("#/h/:id", harness));
    await openInspector(narrow.page, `${harness.id}/run/${run}`);
    await waitFor(narrow.page, "dialog.inspector-full[open]", "the full-screen inspector");
    const box = await narrow.page.evaluate(() => {
      const dialog = document.querySelector("dialog.inspector-full[open]") as HTMLElement;
      const r = dialog.getBoundingClientRect();
      return {
        rect: [r.left, r.top, r.width, r.height],
        view: [0, 0, globalThis.innerWidth, globalThis.innerHeight],
        heading: dialog.querySelector("h2")?.textContent ?? "",
        side: document.querySelector("dialog.inspector") !== null,
      };
    });
    if (box.rect.some((value, i) => Math.abs(value - (box.view[i] as number)) > 1)) {
      out.push(
        `the narrow inspector is ${JSON.stringify(box.rect)}, not the screen ${JSON.stringify(box.view)}`,
      );
    }
    // The kind and the id, in words: never a state word from the record.
    if (box.heading !== `Run ${run}`)
      out.push(`the narrow inspector's heading "${box.heading}" is not "Run ${run}"`);
    if (box.side) out.push("the narrow inspector still carries the side panel's class");
    narrow.assertClean();

    if (out.length > 0) throw new Error(`inspect, why:\n  ${out.join("\n  ")}`);
  },
};
