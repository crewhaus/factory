/**
 * What a command that ends GitHub access says of it, one effect per token: `done` only when
 * GitHub confirmed the token is over. Any other token is named with the time it stays valid
 * until, in the receipt and in the line a person reads.
 */
import type { ReceiptEffect } from "@crewhaus/control-contract";
import type { EndedLease, LeaseHome, LeasesEnded } from "@crewhaus/github-app";

/** How a head lends GitHub and Home's secret store to a command that ends access. */
export type GithubAccessPorts = Pick<LeaseHome, "secrets" | "ports">;

/** A head that lends neither: no token can be shown to GitHub, so none is called over. */
export const NO_GITHUB: GithubAccessPorts = {
  secrets: () => Promise.reject(new Error("This head does not open Home's secret store.")),
  ports: {},
};

const refOf = (t: EndedLease): string => `home/harness/${t.harness}`;

/** One effect per token a command was to end, under `kind`. */
export function leaseEffects(
  over: LeasesEnded & { readonly problem?: string },
  kind = "lease",
): ReceiptEffect[] {
  return [
    ...over.ended.map(
      (t): ReceiptEffect => ({ kind, ref: refOf(t), status: "done", observed: t.binding }),
    ),
    ...leftEffects(over.left, kind),
    ...(over.problem !== undefined
      ? [{ kind, status: "failed" as const, note: over.problem }]
      : []),
  ];
}

/** The tokens GitHub did not confirm are over, each with how long it stays valid. */
export function leftEffects(left: readonly EndedLease[], kind = "lease"): ReceiptEffect[] {
  return left.map((t) => ({
    kind,
    ref: refOf(t),
    status: "failed" as const,
    observed: t.binding,
    note: `GitHub did not confirm that ${t.binding}'s token is over. It is valid until ${t.until}.`,
  }));
}

/** What a succeeded command still has to say: the note of every effect that failed. */
export function unfinishedLines(effects: readonly ReceiptEffect[] | undefined): readonly string[] {
  return (effects ?? []).flatMap((e) =>
    e.status === "failed" && e.note !== undefined ? [e.note] : [],
  );
}
