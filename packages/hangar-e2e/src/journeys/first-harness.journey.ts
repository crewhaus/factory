/**
 * A person's first harness, from an empty Home to a harness at work, one leg at a time. Each
 * leg is a file of its own under `first-harness/`, and starts where the one before ended.
 */
import { bootstrapLeg } from "./first-harness/create";
import type { Journey } from "./journey";

export const firstHarness: Journey = {
  id: "first-harness",
  shard: "system",
  proves:
    "From an empty Home, a person picks what they want help with, connects a repository, answers the questions, agrees to what it may do and gets a registered harness in its own folder. Every page moves focus to its heading, is axe-clean and reflows at 320 px, and nothing is written to the repository.",
  run: async (scope) => {
    await bootstrapLeg(scope);

    // await buildAndRehearseLeg(scope);

    // await slackLeg(scope);

    // await guidanceLeg(scope);

    // await qualityLeg(scope);

    // await verificationLeg(scope);
  },
};
