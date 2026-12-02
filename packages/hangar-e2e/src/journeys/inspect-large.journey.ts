/**
 * A long run in the inspector: twenty thousand recorded events page backwards from the
 * newest, the line above the list says only the latest are shown, and its Download is
 * the masked record: a value the harness keeps in its environment, planted in a tool's
 * result, is not in the file. Focus is never dropped to the page: not when Summary's
 * View raw switches tabs, and not when the last Show earlier events goes.
 */
import { readFileSync } from "node:fs";
import { plantLargeRun } from "../seed/inspect";
import { settle } from "../settle";
import { waitFor } from "./a11y-states";
import { chooseTab, openInspector } from "./inspect-shared";
import type { Journey } from "./journey";

const EVENTS = 20_000;

export const inspectLarge: Journey = {
  id: "inspect-large",
  shard: "smoke",
  proves:
    "A run with twenty thousand events pages backwards with Show earlier events under a line that says only the latest are shown, and its Download holds the record with an environment value from a tool's result masked. View raw and the last Show earlier events, used from the keyboard, leave focus in the inspector.",
  run: async (scope) => {
    // Built from parts: a value only this harness's environment holds.
    const secret = ["LRG", "env", "Qx7m", "Wv3p", "Zt9k"].join("-");
    const fleet = await scope.fleet({
      seed: "inspect-large",
      shapes: ["cli"],
      envLines: [`LARGE_RUN_SECRET=${secret}`],
    });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("the fleet has no harness");
    const run = plantLargeRun(harness.dir, {
      seed: "inspect-large",
      now: Date.now(),
      events: EVENTS,
      resultText: `settings: token=${secret}`,
    });
    const session = await scope.session(scope.home(fleet));
    const { page } = session;
    const out: string[] = [];

    await openInspector(page, `${harness.id}/run/${run}`, "timeline");
    await waitFor(page, '[role="tabpanel"] .it-toggle', "the timeline's views");
    await page.getByRole("button", { name: "Everything recorded" }).click();
    await waitFor(page, '[role="tabpanel"] .it-toggle[aria-pressed="true"]', "everything recorded");
    await waitFor(page, '[role="tabpanel"] .it-entry', "the newest events");
    await settle(page, "everything recorded");
    const count = () => page.locator('[role="tabpanel"] .it-tree > .it-entry').count();
    const first = await count();
    const shown = () => page.locator('[role="tabpanel"] .it-shown').innerText();
    const said = async () =>
      Number(
        /^Showing the latest (\d+) events of this run\.$/.exec(await shown())?.[1] ?? Number.NaN,
      );
    const before = await said();
    if (Number.isNaN(before)) out.push(`the line above the list says "${await shown()}"`);
    for (let i = 0; i < 2; i += 1) {
      await page.getByRole("button", { name: "Show earlier events" }).click();
      await page.waitForFunction(
        (want) => document.querySelectorAll('[role="tabpanel"] .it-tree > .it-entry').length > want,
        first + i * 50,
        { timeout: 30_000 },
      );
    }
    const paged = await count();
    if (paged <= first) out.push(`Show earlier events added nothing (${first} → ${paged})`);
    // Every entry read is counted, nested ones too: the line grows by the two pages read.
    const after = await said();
    if (!(after > before && after >= paged)) {
      out.push(`after paging, the line says "${await shown()}" (it said ${before})`);
    }

    await chooseTab(page, "Summary", ".it-actions");
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 60_000 }),
      page.getByRole("button", { name: "Download", exact: true }).click(),
    ]);
    const path = await download.path();
    if (path === null) throw new Error("the download was not saved");
    const text = readFileSync(path, "utf8");
    const record = JSON.parse(text) as { run?: string; timeline?: Array<{ kind?: string }> };
    if (record.run !== run) out.push(`the download is of ${record.run}, not ${run}`);
    if (!(record.timeline ?? []).some((entry) => entry.kind === "tool")) {
      out.push("the download does not hold the tool call, so its masking was not checked");
    }
    if (text.includes(secret)) out.push("the environment value is in the download");

    // A button that switches tabs hands focus on before its tab's content goes.
    const focused = () =>
      page.evaluate(() => {
        const at = document.activeElement;
        return at === null || at === document.body
          ? "BODY"
          : `${at.tagName.toLowerCase()}${at.className ? `.${String(at.className).split(" ").join(".")}` : ""} ${at.textContent?.slice(0, 40) ?? ""}`;
      });
    await page.getByRole("button", { name: "View raw", exact: true }).focus();
    await page.keyboard.press("Enter");
    const onSwitch = await focused();
    if (onSwitch === "BODY") out.push("View raw dropped focus to the page as its tab switched");
    await waitFor(
      page,
      '[role="tab"][aria-selected="true"]:has-text("Raw records")',
      "the Raw tab",
    );
    await settle(page, "raw records");
    const onRaw = await focused();
    if (onRaw === "BODY") out.push("View raw left focus on the page once the Raw tab drew");

    // A shorter run, read to its start: the last Show earlier events hands focus to the list.
    const short = plantLargeRun(harness.dir, {
      seed: "inspect-large-short",
      now: Date.now(),
      events: 160,
      resultText: "settings: none",
    });
    await openInspector(page, `${harness.id}/run/${short}`, "timeline");
    await waitFor(page, '[role="tabpanel"] .it-toggle', "the short run's timeline");
    await page.getByRole("button", { name: "Everything recorded" }).click();
    await waitFor(page, '[role="tabpanel"] .it-toggle[aria-pressed="true"]', "everything recorded");
    await waitFor(page, '[role="tabpanel"] .it-entry', "the short run's newest events");
    await settle(page, "the short run");
    const earlier = page.locator('[role="tabpanel"] .it-earlier');
    let pages = 0;
    for (; pages < 20 && (await earlier.isVisible()); pages += 1) {
      const had = await count();
      await earlier.focus();
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        (want) =>
          document.querySelector('[role="tabpanel"] .it-earlier')?.hasAttribute("hidden") ===
            true || document.querySelectorAll('[role="tabpanel"] .it-entry').length > want,
        had,
        { timeout: 30_000 },
      );
      await settle(page, "an earlier page");
    }
    if (pages === 0) out.push("the short run had no earlier page, so the last one was not checked");
    else if (await earlier.isVisible()) out.push("the short run never reached its start");
    else {
      const inList = await page.evaluate(
        () => document.activeElement?.matches(".it-scroll, .it-entry") === true,
      );
      if (!inList) {
        out.push(`after the last Show earlier events, focus is on ${await focused()}`);
      }
    }
    session.assertClean();
    if (out.length > 0) throw new Error(`inspect, large:\n  ${out.join("\n  ")}`);
  },
};
