/**
 * A long run in the inspector: twenty thousand recorded events page backwards from the
 * newest, the line above the list says only the latest are shown, and its Download is
 * the masked record: a value the harness keeps in its environment, planted in a tool's
 * result, is not in the file.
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
    "A run with twenty thousand events pages backwards with Show earlier events under a line that says only the latest are shown, and its Download holds the record with an environment value from a tool's result masked.",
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
    session.assertClean();
    if (out.length > 0) throw new Error(`inspect, large:\n  ${out.join("\n  ")}`);
  },
};
