/**
 * The one re-check every head runs before a command dispatched from its receipt runs: at
 * submit, in recovery, when its job starts, and in the revocation sweep.
 */
import { COMMAND_KINDS, type CommandReceipt, isId } from "@crewhaus/control-contract";
import type { ControlDeps } from "./wire";

/**
 * What a re-check of a receipt answers: it may still run (`allowed`), it may not
 * (`refused`), or that could not be decided (`undecided`).
 */
export type ActorVerdict = "allowed" | "refused" | "undecided";

/**
 * Whether a receipt names a credential or a sign-in session: a command dispatched from it
 * is checked against exactly that, and runs only when that check answers yes.
 */
export function isCredentialed(receipt: CommandReceipt): boolean {
  return receipt.credentialRef !== undefined || receipt.sessionRef !== undefined;
}

export type VerdictDeps = {
  readonly authorizeActor?: ControlDeps["authorizeActor"];
  readonly permissionOf?: (kind: string) => string | undefined;
  /** The Home's owner principal, when the access records name one. */
  readonly ownerOf: () => string | undefined;
};

/**
 * Whether a receipt's command may still run, decided in this order:
 *
 * | Case | Verdict |
 * |---|---|
 * | the actor is not a principal | refused when the receipt names a credential or session, else allowed |
 * | no permission resolves for its kind | refused when credentialed, else allowed |
 * | the permission is `public` or `authenticated` | allowed |
 * | the head has no `authorizeActor` | refused when credentialed, else allowed |
 * | the Home's owner, on a receipt that names no credential or session | allowed |
 * | `authorizeActor` answers `undefined`, or throws | undecided |
 * | otherwise | its answer |
 *
 * A permission given as `needed` is asked in place of the kind's: one more permission the
 * command's submit needed.
 *
 * First consumers: the dispatch, recovery and job-start re-checks, and the revocation sweep.
 */
export function receiptVerdict(
  receipt: CommandReceipt,
  needed: string | undefined,
  deps: VerdictDeps,
): ActorVerdict {
  const credentialed = isCredentialed(receipt);
  if (!isId("prn", receipt.actor)) return credentialed ? "refused" : "allowed";
  const permission =
    needed ??
    (COMMAND_KINDS as Readonly<Record<string, { permission: string }>>)[receipt.kind]?.permission ??
    deps.permissionOf?.(receipt.kind);
  if (permission === undefined) return credentialed ? "refused" : "allowed";
  if (permission === "public" || permission === "authenticated") return "allowed";
  const authorizeActor = deps.authorizeActor;
  if (authorizeActor === undefined) return credentialed ? "refused" : "allowed";
  if (!credentialed && deps.ownerOf() === receipt.actor) return "allowed";
  let answer: boolean | undefined;
  try {
    answer =
      receipt.sessionRef !== undefined
        ? authorizeActor(
            receipt.actor,
            permission,
            receipt.target,
            receipt.credentialRef,
            receipt.sessionRef,
          )
        : receipt.credentialRef !== undefined
          ? authorizeActor(receipt.actor, permission, receipt.target, receipt.credentialRef)
          : authorizeActor(receipt.actor, permission, receipt.target);
  } catch {
    answer = undefined;
  }
  if (answer === undefined) return "undecided";
  return answer ? "allowed" : "refused";
}
