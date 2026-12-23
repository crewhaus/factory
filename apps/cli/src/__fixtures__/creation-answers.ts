/**
 * What a person types after `crewhaus create answer <session> <question>`, one for every
 * question any outcome asks, and what the session keeps for it. The same words are kept the
 * same way in a terminal on Home's computer and against a remote Home.
 */
export const CREATION_WORDS: Readonly<
  Record<string, { readonly words: readonly string[]; readonly kept: string }>
> = {
  name: { words: ["My", "Harness"], kept: "My Harness" },
  purpose: { words: ["Keep the dependencies fresh."], kept: "Keep the dependencies fresh." },
  topic: {
    words: ["Solid-state batteries; what's new?"],
    kept: "Solid-state batteries; what's new?",
  },
  task: { words: ["Summarise", "the", "week."], kept: "Summarise the week." },
  repo: { words: ["https://github.com/acme/widgets.git"], kept: "acme/widgets" },
  checks: { words: ["npm", "test"], kept: "npm test" },
  "local-checks": { words: ["yes"], kept: "yes" },
  budget: { words: ["$50"], kept: "50" },
  cadence: { words: ["weekly"], kept: "weekly" },
  where: { words: ["slack"], kept: "slack" },
};
