/**
 * Every part the inspector cannot show says why, and what helps: a run whose trace log
 * cleanup removed, a conversation from before run records, a run whose transcript was
 * removed, a run whose process stopped mid-step, and a run recorded with records off.
 */
import { waitFor } from "./a11y-states";
import { openInspector, panelText } from "./inspect-shared";
import type { Journey } from "./journey";

export const inspectGaps: Journey = {
  id: "inspect-gaps",
  shard: "smoke",
  proves:
    "A pruned run, a conversation from before CrewHaus 0.9.0, a run whose transcript was removed, a run stopped mid-step and a run recorded with records off each show their gap in words, with what helps where the record names it.",
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "inspect-gaps", shapes: ["cli"], inspect: true });
    const [harness] = fleet.harnesses;
    const seeded = harness?.inspect;
    if (harness === undefined || seeded === undefined)
      throw new Error("the fleet has no inspect run");
    const session = await scope.session(scope.home(fleet));
    const { page } = session;
    const out: string[] = [];
    const cases: ReadonlyArray<readonly [string, string, readonly string[]]> = [
      [`${harness.id}/run/${seeded.pruned}`, "a pruned run", ["Removed by log cleanup."]],
      [
        `${harness.id}/session/${seeded.legacySession}`,
        "a conversation from before 0.9.0",
        ["Recorded before CrewHaus 0.9.0: no context or decision records.", "crewhaus compile"],
      ],
      [
        `${harness.id}/run/${seeded.evicted}`,
        "a removed transcript",
        ["This run's transcript was removed. Only a summary is left."],
      ],
      [
        `${harness.id}/run/${seeded.killed}`,
        "a run stopped mid-step",
        ["Missing: the process stopped before this step finished.", "Interrupted"],
      ],
      [
        `${harness.id}/run/${seeded.recordsOff}`,
        "records turned off",
        ["Detailed records are turned off for this harness.", "CREWHAUS_RUN_STAMPS"],
      ],
    ];
    for (const [ref, what, want] of cases) {
      await openInspector(page, ref);
      await waitFor(page, '[role="tabpanel"] .it-summary', `the summary of ${what}`);
      const text = await panelText(page);
      for (const words of want)
        if (!text.includes(words)) out.push(`${what} does not say "${words}"`);
      if (/\bundefined\b|\bnull\b/.test(text)) out.push(`${what} shows a missing value as a word`);
    }
    session.assertClean();
    if (out.length > 0) throw new Error(`inspect, gaps:\n  ${out.join("\n  ")}`);
  },
};
