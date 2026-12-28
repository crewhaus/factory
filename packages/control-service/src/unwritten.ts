/** What an act on a request or a decision answers while it can't be written down. */
import { type CasAnswer, namedFromInside } from "@crewhaus/control-records";
import { ApprovalsUnavailableError } from "@crewhaus/session-store";
import type { Settlement } from "./executor";
import { outcomeOf } from "./refusal";

/** The act was not done, or is claimed and not written yet: `reason` says which, and what can't be written. */
export type Unwritten = {
  readonly outcome: "unavailable";
  readonly record: null;
  readonly reason: string;
};

const unavailable = (reason: string): Unwritten => ({
  outcome: "unavailable",
  record: null,
  reason,
});

/** Nothing was changed by this act: `why` says what can't be written, or read. */
export const unwritten = (why: string): Unwritten =>
  unavailable(`this can't be written down now, so nothing was changed: ${why}`);

/** An answer of the approvals store, or {@link Unwritten}. */
export type OrUnwritten<A extends { readonly outcome: string }> = Omit<A, "outcome"> & {
  readonly outcome: A["outcome"] | "unavailable";
};

/**
 * `text`, with the files of each folder named by their place in it: a harness, and the root of its
 * sessions, which may be kept outside it.
 */
export const namedFromEither = (folders: readonly (string | undefined)[], text: string): string =>
  folders.reduce<string>((named, dir) => (dir ? namedFromInside(dir, named) : named), text);

/**
 * What `act` on the approvals store answers, or {@link Unwritten} while the store can't take it.
 * `within` are the folders whose files the reason names by their place.
 */
export async function orUnwritten<T>(
  within: readonly (string | undefined)[],
  act: () => Promise<T>,
): Promise<T | Unwritten> {
  try {
    return await act();
  } catch (err) {
    if (!(err instanceof ApprovalsUnavailableError)) throw err;
    return unwritten(namedFromEither(within, err.message));
  }
}

/**
 * What a decision answers that its ledger did not take. One that is claimed all the same stands and
 * is read as decided, whatever is asked next.
 */
export function notDecided(cas: Extract<CasAnswer, { readonly ok: false }>): Unwritten {
  if (cas.claimed === true) {
    return unavailable(
      `this is decided and that stands, but its line can't be written yet: ${cas.reason}`,
    );
  }
  return cas.unread === true
    ? unavailable(
        `what was decided on this before can't be read, so this was not done: ${cas.reason}`,
      )
    : unwritten(cas.reason);
}

/**
 * Whether this call spent a grant: its move was applied, or is claimed and only its line is
 * missing. The claim is this caller's alone, so it carries out what it spent the grant on.
 */
export const isSpent = (cas: CasAnswer): boolean => (cas.ok ? cas.applied : cas.claimed === true);

/**
 * How a command ends whose grant it did not spend: another spent it first, or it can't be written
 * down now. Then the effect of `kind`, which was not carried out, says so and names what can't be
 * written.
 */
export function notSpent(cas: CasAnswer, kind: string, ref: string): Settlement {
  if (cas.ok) return { state: "rejected", outcome: outcomeOf("already_decided") };
  const note = `nothing was done and the approval is not used up by this, since that can't be written down now: ${cas.reason}`;
  return {
    state: "rejected",
    outcome: outcomeOf("unavailable"),
    effects: [{ kind, ref, status: "failed", note }],
  };
}

/** What an act answers while the agreement's answer to an overdue decision can't be written. */
export const dueFirst = (why: string): Unwritten =>
  unavailable(
    `the agreed answer to this is due first and can't be written down now, so this was not done: ${why}`,
  );
