/**
 * A failing case is found from the harness's overview in three steps or fewer: Review
 * quality, then Results, then the newest run, whose cases list the failure with its
 * reason. The header on the way says the newest run had one failure. The case's own page
 * then names the criterion the failed check measures, and one link opens it in the
 * criterion editor, picked and with focus on it. All of it by keyboard alone.
 */
import { sampleArtifactDirName } from "@crewhaus/eval-runner";
import { routeFor } from "../console-routes";
import { waitFor } from "./a11y-states";
import { focusSeen, keysOnly, pressEnterOn } from "./by-keyboard";
import { countedNav } from "./counted-nav";
import type { Journey } from "./journey";
import { PLANTED_HEADER, PLANTED_TITLES, plantQuality } from "./planted-evals";

/** The most navigations finding the failing case may take. */
const BUDGET = 3;

export const qualityFindProblem: Journey = {
  id: "quality-find-problem",
  shard: "smoke",
  proves:
    "From a harness's overview, a person reaches its newest run's failing case, with the reason it failed, in three navigations or fewer, and the Quality header on the way says that run had one failure; the case's page names the criterion its failed check measures, and one link opens that criterion in the editor, picked and focused, or on its own row when it is asked for to read; and every step works by keyboard alone, with a focus that can be seen.",
  run: async (scope) => {
    const seed = "quality-find-problem";
    const fleet = await scope.fleet({ seed, shapes: ["cli"], rich: true });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("the fleet has no harness");
    const planted = await plantQuality(harness, { seed });
    const session = await scope.session(scope.home(fleet));
    const { page } = session;
    const keys = await keysOnly(page);
    const out: string[] = [];

    await session.visit(routeFor("#/h/:id", harness));
    const nav = countedNav(page, { by: "keyboard" });
    const quality = routeFor("#/h/:id/quality", harness);
    await waitFor(page, `a[href="${quality}"]:text-is("Review quality")`, "Review quality");
    await nav.follow(page.locator(`a[href="${quality}"]`, { hasText: "Review quality" }), quality);
    await waitFor(page, ".quality-header .card-title + p", "the Quality header");
    const header = await page.locator(".quality-header").innerText();
    if (!header.includes(PLANTED_HEADER.latest)) {
      out.push(`the header does not say "${PLANTED_HEADER.latest}": ${header}`);
    }

    const results = routeFor("#/h/:id/quality/results", harness);
    const toggle = page.locator("button.subview-toggle");
    // On a narrow screen the sub-views fold into a disclosure: opening it moves nowhere.
    if (await toggle.isVisible()) await pressEnterOn(page, toggle, "the sub-view toggle");
    await nav.follow(page.locator(`a.subview-link[href="${results}"]`), results);

    // The history links a run by its old address's redirect: one step either way.
    const runPage = `${results}/${planted.newerRun}`;
    await waitFor(page, `table.fleet a.name-link[href="${runPage}"]`, "the newest run's link");
    await nav.follow(page.locator(`table.fleet a.name-link[href="${runPage}"]`), runPage);

    // The run page's Samples table, not the lab's tables drawn below it.
    const row = page.locator('[role="region"][aria-label="Samples"] table tbody tr', {
      has: page.locator("td:first-child", { hasText: planted.failingCase }),
    });
    await row.first().waitFor({ state: "visible", timeout: 10_000 });
    const cells = await row.first().locator("td").allInnerTexts();
    if (cells[0]?.trim() !== planted.failingCase) {
      out.push(`the row's case is "${cells[0]}", not ${planted.failingCase}`);
    }
    if (!/\bfail\b/.test(cells[1] ?? ""))
      out.push(`the failing case's verdict reads "${cells[1]}"`);
    if (cells[3]?.trim() !== planted.failingRationale) {
      out.push(`the failing case's notes read "${cells[3]}", not its reason`);
    }
    // The path above is three steps; a stray or missing one is a different path.
    if (nav.count !== 3) out.push(`the path took ${nav.count} navigations, not 3`);
    if (nav.count > BUDGET) {
      out.push(`finding the failing case took ${nav.count} navigations, over ${BUDGET}`);
    }

    // The case itself: its failed check, the reason, and the criterion that check measures.
    const casePage = `${runPage}/${sampleArtifactDirName(planted.failingCase)}`;
    await nav.follow(row.first().locator("a"), casePage);
    const failed = page.locator(".check-list li", { hasText: planted.failingRationale });
    await failed.first().waitFor({ state: "visible", timeout: 10_000 });
    const said = await failed.first().innerText();
    if (!said.includes(`Measures: ${PLANTED_TITLES.enforced}`)) {
      out.push(`the failed check does not name its criterion: ${JSON.stringify(said)}`);
    }
    const criterion = `${routeFor("#/h/:id/quality/criteria", harness)}?criterion=${planted.criteria.enforced}`;
    const change = failed.first().locator("a", { hasText: "Change this criterion" });
    if ((await change.count()) !== 1) {
      throw new Error(`the failed check has ${await change.count()} links to change its criterion`);
    }
    await nav.follow(change, criterion);
    const picker = page.getByRole("combobox", { name: "Criterion", exact: true });
    await focusSeen(page, picker, "the editor's criterion");
    const picked = await picker.inputValue();
    if (picked !== planted.criteria.enforced) {
      out.push(`the editor opened on ${picked}, not ${planted.criteria.enforced}`);
    }

    // Asked for to read, as the link does for someone who may not change it: focus is on it
    // in the list, where its state and revision are.
    await session.visit(`${criterion}&view=1`);
    const listed = page.locator(".criterion-title", { hasText: PLANTED_TITLES.enforced });
    await focusSeen(page, listed, "the criterion in the list");

    await keys.assertKeysOnly();
    session.assertClean();
    if (out.length > 0) throw new Error(`quality, find the problem:\n  ${out.join("\n  ")}`);
  },
};
