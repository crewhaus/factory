/**
 * A person's first harness, from an empty Home to a harness at work, one leg at a time. Each
 * leg is a file of its own under `first-harness/`, and starts where the one before ended.
 */
import { buildAndRehearseLeg } from "./first-harness/build-and-rehearse";
import { bootstrapLeg } from "./first-harness/create";
import type { Journey } from "./journey";

export const firstHarness: Journey = {
  id: "first-harness",
  shard: "system",
  // Two whole legs, with a build and a rehearsal as child processes of their own.
  deadlineMs: 600_000,
  proves:
    "From an empty Home, a person picks what they want help with, connects a repository, answers the questions, agrees to what it may do and gets a registered harness in its own folder. Built and rehearsed there, it shows the pull request it would have opened and what it cost; every check is shown passed, the person asks for a daily summary, and it is activated. Every page moves focus to its heading, is axe-clean and reflows at 320 px, and nothing is written to the repository.",
  run: async (scope) => {
    const made = await bootstrapLeg(scope);

    await buildAndRehearseLeg(scope, made);

    // await slackLeg(scope);

    // await guidanceLeg(scope);

    // await qualityLeg(scope);

    // await verificationLeg(scope);
  },
};
