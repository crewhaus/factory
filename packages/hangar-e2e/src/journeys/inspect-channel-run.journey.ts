/** A channel run's summary says what started it in the server's own words. */
import { waitFor } from "./a11y-states";
import { openInspector, panelText } from "./inspect-shared";
import type { Journey } from "./journey";

export const inspectChannelRun: Journey = {
  id: "inspect-channel-run",
  shard: "smoke",
  proves:
    'A run a Slack message started shows "Started by a slack message" exactly as the server words it.',
  run: async (scope) => {
    const fleet = await scope.fleet({ seed: "inspect-channel", shapes: ["cli"], inspect: true });
    const [harness] = fleet.harnesses;
    const seeded = harness?.inspect;
    if (harness === undefined || seeded === undefined)
      throw new Error("the fleet has no inspect run");
    const session = await scope.session(scope.home(fleet));
    await openInspector(session.page, `${harness.id}/run/${seeded.channel}`);
    await waitFor(session.page, '[role="tabpanel"] .it-summary', "the channel run's summary");
    // The words exactly as the record gives them: never recased by the view.
    const lines = (await panelText(session.page)).split("\n").map((line) => line.trim());
    if (!lines.includes("Started by a slack message")) {
      throw new Error(
        `the channel run's summary does not say what started it:\n${lines.join("\n")}`,
      );
    }
    if (
      lines.some(
        (line) => /started by a slack message/i.test(line) && line !== "Started by a slack message",
      )
    ) {
      throw new Error("the server's words were changed");
    }
    session.assertClean();
  },
};
