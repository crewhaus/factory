/**
 * The one re-check every head runs before a command dispatched from its receipt runs: at
 * submit, in recovery, when its job starts, and in the revocation sweep.
 */
import type { AccessSnapshot } from "@crewhaus/access-control";
import { COMMAND_KINDS, type CommandReceipt, isId } from "@crewhaus/control-contract";
import type { AuthorizeHow, ControlDeps } from "./wire";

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

export type VerdictDeps = AuthorizeHow & {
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
 * `at` and `unknownGroups` go to `authorizeActor` as they are given ({@link AuthorizeHow}).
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
  const { at, unknownGroups } = deps;
  let answer: boolean | undefined;
  try {
    answer =
      at !== undefined || unknownGroups !== undefined
        ? authorizeActor(
            receipt.actor,
            permission,
            receipt.target,
            receipt.credentialRef,
            receipt.sessionRef,
            {
              ...(at !== undefined ? { at } : {}),
              ...(unknownGroups !== undefined ? { unknownGroups } : {}),
            },
          )
        : receipt.sessionRef !== undefined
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

/**
 * When a command that may run now stops being allowed to by a date its access already
 * carries, though nobody changes anything: the end of the credential it names, of its
 * service's last live token, or of the grant it rests on. Each of those dates is asked
 * about in turn, with the check itself as of that time, and the first at which the command
 * may no longer run is the answer; `undefined` when none ends it. An ending whose check
 * cannot be decided counts for a receipt that names a credential or a session.
 *
 * First consumer: a managed run's queue limit, since its daemon can ask nothing itself.
 */
export function verdictEnds(
  receipt: CommandReceipt,
  needed: string | undefined,
  snapshot: AccessSnapshot,
  now: number,
  deps: Omit<VerdictDeps, "at">,
): number | undefined {
  const ends = [
    ...snapshot.tokens.filter((row) => row.principal === receipt.actor),
    ...snapshot.grants.filter((row) => row.principal === receipt.actor),
  ]
    .map((row) => (row.expiresAt === undefined ? Number.NaN : Date.parse(row.expiresAt)))
    .filter((ms) => ms > now)
    .sort((a, b) => a - b);
  return ends.find((at) => {
    const verdict = receiptVerdict(receipt, needed, { ...deps, at });
    return verdict === "refused" || (verdict === "undecided" && isCredentialed(receipt));
  });
}
