/**
 * Results go stale when the spec changes after them: the planted harness starts fresh,
 * and a real save of its spec from the settings form makes the Quality header read
 * Stale, with the line that says why.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { routeFor } from "../console-routes";
import { SPEC_SAVE, editSpecInstructions, freshVisit, waitFor } from "./a11y-states";
import type { Journey } from "./journey";
import { PLANTED_HEADER, plantQuality } from "./planted-evals";

/** The header's health word (its first chip) and every line under its heading. */
async function header(page: Page): Promise<{ health: string; lines: string[] }> {
  await waitFor(page, ".quality-header .card-title + p", "the Quality header");
  const health = await page.locator(".quality-header > p .status-badge").first().innerText();
  const lines = await page
    .locator(".quality-header > p")
    .evaluateAll((ps) => ps.map((p) => (p as HTMLElement).innerText.trim()));
  return { health: health.trim(), lines };
}

export const qualityStale: Journey = {
  id: "quality-stale",
  shard: "smoke",
  proves:
    "A harness whose results are newer than its spec reads fresh, and saving its spec from the settings form makes the Quality header read Stale, with the line saying the spec changed after the run.",
  run: async (scope) => {
    const seed = "quality-stale";
    const fleet = await scope.fleet({ seed, shapes: ["cli"], rich: true });
    const [harness] = fleet.harnesses;
    if (harness === undefined) throw new Error("the fleet has no harness");
    await plantQuality(harness, { seed });
    const session = await scope.session(scope.home(fleet));
    const { page } = session;
    const out: string[] = [];
    const index = routeFor("#/h/:id/quality", harness);
    const why = (lines: readonly string[]): boolean =>
      lines.some((line) => PLANTED_HEADER.staleLine.test(line));

    await session.visit(index);
    const fresh = await header(page);
    // The fixture starts fresh, or this journey could not fail.
    if (fresh.health === "Stale" || why(fresh.lines)) {
      out.push(`before the save, the header reads ${JSON.stringify(fresh)}`);
    }
    if (!fresh.lines.some((line) => line.includes(PLANTED_HEADER.latest))) {
      out.push(`the header does not show the newest run: ${JSON.stringify(fresh.lines)}`);
    }

    const spec = join(harness.dir, "crewhaus.yaml");
    const savedBefore = statSync(spec).mtimeMs;
    await session.visit(routeFor("#/h/:id/setup/spec", harness));
    await editSpecInstructions(page);
    await page.locator(SPEC_SAVE).click();
    await page.waitForFunction(
      () => document.body.innerText.includes("It is not active until the harness is rebuilt."),
      undefined,
      { timeout: 10_000 },
    );
    if (statSync(spec).mtimeMs <= savedBefore) out.push("the save did not write the spec");

    await freshVisit(session, index);
    const after = await header(page);
    if (after.health !== "Stale") out.push(`after the save, the health word is "${after.health}"`);
    if (!why(after.lines)) {
      out.push(`after the save, no line says why it is stale: ${JSON.stringify(after.lines)}`);
    }

    session.assertClean();
    if (out.length > 0) throw new Error(`quality, stale:\n  ${out.join("\n  ")}`);
  },
};
