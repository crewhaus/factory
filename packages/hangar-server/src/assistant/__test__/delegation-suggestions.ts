/** Four suggestions about delegations, each with a path and a body its operation takes. */
import { mintId } from "@crewhaus/control-contract";

export function delegationSuggestions(harness: string): readonly {
  readonly operation: string;
  readonly params: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
  readonly reason: string;
}[] {
  const reason = "It would save time.";
  return [
    {
      operation: "delegations.enable",
      params: { h: harness },
      body: { action: "merge", consequencesDigest: "a".repeat(64), confirm: "alpha" },
      reason,
    },
    {
      operation: "delegations.propose",
      params: { h: harness },
      body: { action: "merge", terms: { days: 7 } },
      reason,
    },
    {
      operation: "delegations.pause",
      params: { h: harness, rule: mintId("rule") },
      body: {},
      reason,
    },
    {
      operation: "delegations.watches.keep",
      params: { h: harness, cmd: mintId("cmd") },
      body: {},
      reason,
    },
  ];
}
