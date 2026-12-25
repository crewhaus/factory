/**
 * An observing criterion is recorded, not enforced: its row says "Observing" and how many
 * cases it would have failed, the Quality header counts it, and the newest run's cases it
 * graded have no verdict, each reading "observing", with the same words on its own page.
 * Enforcing it from the criteria editor saves the checks file and says so where focus
 * lands; the row then reads Enforced and the header counts 0 observing. The recorded case
 * still says what was recorded, and that the checks changed since. All by keyboard alone.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseGradersConfig } from "@crewhaus/eval-grader";
import type { Page } from "playwright";
import { routeFor } from "../console-routes";
import { settle } from "../settle";
import { freshVisit, waitFor } from "./a11y-states";
import { focusSeen, keysOnly, pickByTyping, pressEnterOn, tabTo } from "./by-keyboard";
import type { Journey } from "./journey";
import {
  PLANTED_CRITERIA,
  PLANTED_HEADER,
  PLANTED_OBSERVING_CASES,
  PLANTED_TITLES,
  plantQuality,
} from "./planted-evals";

const WOULD_HAVE_FAILED = "Recorded, not enforced. Would have failed.";
const CHECKS_CHANGED =
  "The checks changed since this run, so Home can't say which criterion each one measured. Run the checks again to see.";

/** A run page's cases: its Samples table, not the lab's tables drawn below it. */
const SAMPLE_ROWS = '[role="region"][aria-label="Samples"] table tbody tr';

/** The words in one criterion's row of the Criteria table, once it reads `state`. */
async function criterionRow(page: Page, id: string, state: string): Promise<string> {
  const row = page
    .locator('section[aria-label="Criteria"] table tbody tr', {
      has: page.locator(`code:text-is("${id}")`),
    })
    .first();
  await row.waitFor({ state: "visible", timeout: 10_000 });
  // The list is drawn again after a save: a row that never reads so says what it reads.
  await row
    .getByText(state, { exact: true })
    .waitFor({ state: "visible", timeout: 10_000 })
    .catch(() => undefined);
  return await row.innerText();
}

/** The words on the checks of a case's own page. */
async function caseChecks(page: Page): Promise<string> {
  await waitFor(page, ".check-list li", "the case's checks");
  return await page.locator(".card", { has: page.locator(".check-list") }).innerText();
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
    "An observing criterion reads Observing in the Criteria table, with how many cases it would have failed, and is counted in the Quality header; the cases only it graded read observing with no verdict and say it would have failed them; enforcing it from the editor saves the checks file and says so where focus lands, the row then reads Enforced and the header counts 0 observing, while the recorded case keeps its record and says the checks changed since; and all of it works by keyboard alone, with a focus that can be seen.",
  run: async (scope) => {
    const seed = "quality-observe-enforce";
    const fleet = await scope.fleet({ seed, shapes: ["cli"], rich: true });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("the fleet has no harness");
    const planted = await plantQuality(harness, { seed });
    const session = await scope.session(scope.home(fleet));
    const { page } = session;
    const keys = await keysOnly(page);
    const out: string[] = [];
    const id = PLANTED_CRITERIA.observing;
    const criteria = routeFor("#/h/:id/quality/criteria", harness);
    const index = routeFor("#/h/:id/quality", harness);

    await session.visit(criteria);
    const before = await criterionRow(page, id, "Observing");
    if (!before.includes("Observing") || before.includes("Enforced")) {
      out.push(`before enforcing, the criterion's row reads "${before}"`);
    }
    const failedCount = `Would have failed ${PLANTED_OBSERVING_CASES} of ${PLANTED_OBSERVING_CASES} cases.`;
    if (!before.includes(failedCount)) {
      out.push(`before enforcing, the criterion's row does not say "${failedCount}": "${before}"`);
    }
    await session.visit(index);
    const header = await criteriaLine(page);
    if (!header.includes(PLANTED_HEADER.criteria)) {
      out.push(`the header does not say "${PLANTED_HEADER.criteria}": ${header}`);
    }

    await session.visit(`${routeFor("#/h/:id/quality/results", harness)}/${planted.newerRun}`);
    await waitFor(page, ".filter-bar", "the newest run's filters");
    await pressEnterOn(
      page,
      page.locator(".filter-bar button", { hasText: "no verdict" }),
      "the no verdict filter",
    );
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

    // One observed case's own page: what it recorded, and what it would have done.
    await pressEnterOn(page, page.locator(`${SAMPLE_ROWS} a`), "an observed case's link");
    await settle(page, "an observed case");
    const observed = await caseChecks(page);
    const observedCase = await page.evaluate(() => globalThis.location.hash);
    for (const words of [WOULD_HAVE_FAILED, `Measures: ${PLANTED_TITLES.observing}`]) {
      if (!observed.includes(words)) {
        out.push(`the observed case does not say "${words}": ${JSON.stringify(observed)}`);
      }
    }

    await session.visit(criteria);
    const way = page.getByLabel("How do you want to change it?");
    await pickByTyping(page, way, "Edit", "raw", "the editor's way select");
    await tabTo(page, page.getByLabel("Raw criteria edits (JSON list)"), "the raw edits");
    await page.keyboard.type(JSON.stringify([{ op: "setMode", id, value: "enforce" }]));
    await pressEnterOn(page, page.getByRole("button", { name: "Save criteria" }), "Save criteria");
    await waitFor(
      page,
      `.quality-save-result p:text-is("${PLANTED_HEADER.saved}")`,
      "the save's result",
    );
    const result = page.locator(".quality-save-result");
    await focusSeen(page, result, "the save's result");
    const after = await criterionRow(page, id, "Enforced");
    if (!after.includes("Enforced") || /Observing|not enforced/.test(after)) {
      out.push(`after enforcing, the criterion's row reads "${after}"`);
    }
    // The list was drawn again in between: focus stayed on the result.
    await focusSeen(page, result, "the save's result, once the list is drawn again");

    await freshVisit(session, index);
    const enforced = await criteriaLine(page);
    if (!enforced.includes(PLANTED_HEADER.criteriaEnforced)) {
      out.push(`the header does not say "${PLANTED_HEADER.criteriaEnforced}": ${enforced}`);
    }

    // The recorded case keeps what it recorded; its criterion can't be told any more.
    await freshVisit(session, observedCase);
    const recorded = await caseChecks(page);
    for (const words of [WOULD_HAVE_FAILED, CHECKS_CHANGED]) {
      if (!recorded.includes(words)) {
        out.push(`the recorded case does not say "${words}": ${JSON.stringify(recorded)}`);
      }
    }
    if (recorded.includes("Measures:")) {
      out.push(`the recorded case still names a criterion: ${JSON.stringify(recorded)}`);
    }

    const { config } = parseGradersConfig(
      readFileSync(join(harness.dir, "eval", "graders.yaml"), "utf8"),
    );
    const mode = config.criteria?.find((c) => c.id === id)?.mode ?? "enforce";
    if (mode !== "enforce") out.push(`the checks file still has ${id} as ${mode}`);
    const saved = config.criteria?.find((c) => c.id === id);
    if (saved === undefined) out.push(`the checks file lost ${id}`);

    await keys.assertKeysOnly();
    session.assertClean();
    if (out.length > 0) throw new Error(`quality, observe to enforce:\n  ${out.join("\n  ")}`);
  },
};
