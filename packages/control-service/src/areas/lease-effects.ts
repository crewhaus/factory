/**
 * What a command that ends GitHub access says of it, one effect per token: `done` only when
 * GitHub confirmed the token is over. Any other token is named with the time it stays valid
 * until, in the receipt and in the line a person reads.
 */
import type { ReceiptEffect } from "@crewhaus/control-contract";
import type { EndedLease, LeaseHome, LeasesEnded, SyncAnswer } from "@crewhaus/github-app";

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

/**
 * What a sync of a GitHub App did, whoever started it: whether it is all recorded, what
 * GitHub lists beyond what Home reads, and each token that was to end and stays valid.
 */
export function syncEffects(answer: SyncAnswer, ref: string): ReceiptEffect[] {
  return [
    { kind: "sync", ref, status: answer.problem === undefined ? "done" : "failed" },
    ...(answer.cut !== undefined
      ? [{ kind: "sync", ref, status: "failed" as const, note: answer.cut }]
      : []),
    ...leftEffects(answer.left),
  ];
}

/** Each token that stays valid though a command was to end it, why, and until when. */
export function leftEffects(left: readonly EndedLease[], kind = "lease"): ReceiptEffect[] {
  return left.map((t) => ({
    kind,
    ref: refOf(t),
    status: "failed" as const,
    observed: t.binding,
    note: `${
      t.why === undefined
        ? `GitHub did not confirm that ${t.binding}'s token is over.`
        : `Home did not end ${t.binding}'s token: ${t.why.replace(/\.$/, "")}.`
    } It is valid until ${t.until}.`,
  }));
}

/** What a succeeded command still has to say: the note of every effect that failed. */
export function unfinishedLines(effects: readonly ReceiptEffect[] | undefined): readonly string[] {
  return (effects ?? []).flatMap((e) =>
    e.status === "failed" && e.note !== undefined ? [e.note] : [],
  );
}

/** The effect that counts GitHub access a command leaves standing on another record. */
export const STANDS_KIND = "access";

/**
 * What an answer still has to say, whichever way the command ended: {@link unfinishedLines},
 * and what stands on another record. That is `stands`, by name, for the person who ran it. A
 * repeated command's answer has only the receipt's count.
 *
 * First consumers: `crewhaus repo`, here and with `--server`.
 */
export function openLines(
  effects: readonly ReceiptEffect[] | undefined,
  stands: unknown,
): readonly string[] {
  const named = Array.isArray(stands)
    ? stands.filter((s): s is string => typeof s === "string")
    : [];
  return named.length === 0
    ? unfinishedLines(effects)
    : [...unfinishedLines(effects?.filter((e) => e.kind !== STANDS_KIND)), ...named];
}
