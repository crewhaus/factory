/**
 * An eval sample's conversation opens in the inspector, and its answer's Why shows the
 * proof check's outcome and the proof bundle's hash, with a link to the proof view
 * where the console has one and, where it has none, words that say so.
 */
import { PROOF_BUNDLE_HASH } from "../seed/inspect";
import { waitFor } from "./a11y-states";
import { openInspector, panelText } from "./inspect-shared";
import type { Journey } from "./journey";

export const inspectEvalProof: Journey = {
  id: "inspect-eval-proof",
  shard: "smoke",
  proves:
    "An eval sample's conversation opens in the inspector and lists its run; that run's answer's Why shows the proof check's outcome and bundle hash, and where proof is shown.",
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "inspect-eval", shapes: ["cli"], inspect: true });
    const [harness] = fleet.harnesses;
    const seeded = harness?.inspect;
    if (harness === undefined || seeded === undefined)
      throw new Error("the fleet has no inspect run");
    const session = await scope.session(scope.home(fleet));
    const { page } = session;
    const out: string[] = [];

    await openInspector(page, `${harness.id}/session/${seeded.evalSession}`);
    await waitFor(page, '[role="tabpanel"] .it-summary', "the eval sample's summary");
    const summary = await panelText(page);
    if (!summary.includes("An eval sample")) out.push(`the sample's summary says: ${summary}`);
    const link = page.locator(`[role="tabpanel"] a[href="#/i/${harness.id}/run/${seeded.eval}"]`);
    if ((await link.count()) === 0) out.push("the sample's conversation does not list its run");

    await openInspector(page, `${harness.id}/run/${seeded.eval}`);
    await page.evaluate(
      ({ h, run, span }) => {
        globalThis.location.hash = `#/h/${h}/work/runs/${run}?inspect=${encodeURIComponent(`${h}/run/${run}`)}&inspect-tab=why&inspect-at=${encodeURIComponent(`answer:${span}`)}`;
      },
      { h: harness.id, run: seeded.eval, span: seeded.evalAnswerSpan },
    );
    await waitFor(page, '[role="tabpanel"] .it-check', "the answer's checks");
    const why = await panelText(page);
    if (!why.includes("Proof check: grounded"))
      out.push("the Why does not show the proof check's outcome");
    if (!why.includes(PROOF_BUNDLE_HASH)) out.push("the Why does not show the proof bundle's hash");
    const proofLink = await page.locator('[role="tabpanel"] a', { hasText: "Open proof" }).count();
    const noView = why.includes("Home has no proof view yet");
    if (proofLink === 0 && !noView)
      out.push("the proof check says nothing of where proof is shown");
    session.assertClean();
    if (out.length > 0) throw new Error(`inspect, eval proof:\n  ${out.join("\n  ")}`);
  },
};
