/**
 * An observing criterion is recorded, not enforced: its row says "Observing", the
 * Quality header counts it, and the newest run's cases it graded have no verdict, each
 * reading "observing". Enforcing it from the criteria editor saves the checks file,
 * says so where focus lands, and every one of those places then says "Enforced".
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseGradersConfig } from "@crewhaus/eval-grader";
import type { Page } from "playwright";
import { routeFor } from "../console-routes";
import { freshVisit, waitFor } from "./a11y-states";
import type { Journey } from "./journey";
import { PLANTED_CRITERIA, PLANTED_HEADER, plantQuality } from "./planted-evals";

/** A run page's cases: its Samples table, not the lab's tables drawn below it. */
const SAMPLE_ROWS = '[role="region"][aria-label="Samples"] table tbody tr';

/** The words in one criterion's row of the Criteria table. */
async function criterionRow(page: Page, id: string): Promise<string> {
  const row = page.locator('section[aria-label="Criteria"] table tbody tr', {
    has: page.locator(`code:text-is("${id}")`),
  });
  await row.first().waitFor({ state: "visible", timeout: 10_000 });
  return await row.first().innerText();
}

/** The Quality header's criteria line. */
async function criteriaLine(page: Page): Promise<string> {
  await waitFor(page, ".quality-header .card-title + p", "the Quality header");
  return await page.locator(".quality-header").innerText();
}

export const qualityObserveEnforce: Journey = {
  id: "quality-observe-enforce",
  shard: "smoke",
  proves:
    "An observing criterion reads Observing in the Criteria table and is counted in the Quality header, the cases only it graded read observing with no verdict, and enforcing it from the editor saves the checks file, says so where focus lands, and turns every one of those into Enforced.",
  run: async (scope) => {
    const seed = "quality-observe-enforce";
    const fleet = await scope.fleet({ seed, shapes: ["cli"], rich: true });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("the fleet has no harness");
    const planted = await plantQuality(harness, { seed });
    const session = await scope.session(scope.home(fleet));
    const { page } = session;
    const out: string[] = [];
    const id = PLANTED_CRITERIA.observing;
    const criteria = routeFor("#/h/:id/quality/criteria", harness);
    const index = routeFor("#/h/:id/quality", harness);

    await session.visit(criteria);
    const before = await criterionRow(page, id);
    if (!before.includes("Observing") || before.includes("Enforced")) {
      out.push(`before enforcing, the criterion's row reads "${before}"`);
    }
    await session.visit(index);
    const header = await criteriaLine(page);
    if (!header.includes(PLANTED_HEADER.criteria)) {
      out.push(`the header does not say "${PLANTED_HEADER.criteria}": ${header}`);
    }

    await session.visit(`${routeFor("#/h/:id/quality/results", harness)}/${planted.newerRun}`);
    await waitFor(page, ".filter-bar", "the newest run's filters");
    await page.locator(".filter-bar button", { hasText: "no verdict" }).click();
    await waitFor(
      page,
      '.filter-bar button[aria-pressed="true"]:text-is("no verdict")',
      "the filter",
    );
    const rows = await page
      .locator(SAMPLE_ROWS)
      .evaluateAll((trs) =>
        trs.map((tr) => [...tr.querySelectorAll("td")].map((td) => td.innerText.trim())),
      );
    const shown = rows.map((cells) => cells[0] ?? "").sort();
    if (JSON.stringify(shown) !== JSON.stringify([...planted.observingCases].sort())) {
      out.push(`"no verdict" shows ${JSON.stringify(shown)}, not the observed cases`);
    }
    for (const cells of rows) {
      if (!/\bobserving\b/.test(cells[1] ?? "")) {
        out.push(`case ${cells[0]} reads "${cells[1]}", not observing`);
      }
    }

    await session.visit(criteria);
    await page.getByLabel("How do you want to change it?").selectOption("raw");
    await page
      .getByLabel("Raw criteria edits (JSON list)")
      .fill(JSON.stringify([{ op: "setMode", id, value: "enforce" }]));
    await page.getByRole("button", { name: "Save criteria" }).click();
    await waitFor(
      page,
      `.quality-save-result p:text-is("${PLANTED_HEADER.saved}")`,
      "the save's result",
    );
    const focused = await page.evaluate(
      () => document.activeElement?.matches(".quality-save-result") === true,
    );
    if (!focused) out.push("after the save, focus is not on its result");
    const after = await criterionRow(page, id);
    if (!after.includes("Enforced") || after.includes("Observing")) {
      out.push(`after enforcing, the criterion's row reads "${after}"`);
    }

    await freshVisit(session, index);
    const enforced = await criteriaLine(page);
    if (!enforced.includes(PLANTED_HEADER.criteriaEnforced)) {
      out.push(`the header does not say "${PLANTED_HEADER.criteriaEnforced}": ${enforced}`);
    }

    const { config } = parseGradersConfig(
      readFileSync(join(harness.dir, "eval", "graders.yaml"), "utf8"),
    );
    const mode = config.criteria?.find((c) => c.id === id)?.mode ?? "enforce";
    if (mode !== "enforce") out.push(`the checks file still has ${id} as ${mode}`);
    const saved = config.criteria?.find((c) => c.id === id);
    if (saved === undefined) out.push(`the checks file lost ${id}`);

    session.assertClean();
    if (out.length > 0) throw new Error(`quality, observe to enforce:\n  ${out.join("\n  ")}`);
  },
};
