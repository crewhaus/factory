/**
 * A failing case is found from the harness's overview in three steps or fewer: Review
 * quality, then Results, then the newest run, whose cases list the failure with its
 * reason. The header on the way says the newest run had one failure.
 */
import { routeFor } from "../console-routes";
import { waitFor } from "./a11y-states";
import { countedNav } from "./counted-nav";
import type { Journey } from "./journey";
import { PLANTED_HEADER, plantQuality } from "./planted-evals";

/** The most navigations finding the failing case may take. */
const BUDGET = 3;

export const qualityFindProblem: Journey = {
  id: "quality-find-problem",
  shard: "smoke",
  proves:
    "From a harness's overview, a person reaches its newest run's failing case, with the reason it failed, in three navigations or fewer, and the Quality header on the way says that run had one failure.",
  run: async (scope) => {
    const seed = "quality-find-problem";
    const fleet = await scope.fleet({ seed, shapes: ["cli"], rich: true });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("the fleet has no harness");
    const planted = await plantQuality(harness, { seed });
    const session = await scope.session(scope.home(fleet));
    const { page } = session;
    const out: string[] = [];

    await session.visit(routeFor("#/h/:id", harness));
    const nav = countedNav(page);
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
    if (await toggle.isVisible()) await toggle.click();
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

    session.assertClean();
    if (out.length > 0) throw new Error(`quality, find the problem:\n  ${out.join("\n  ")}`);
  },
};
