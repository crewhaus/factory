/**
 * Who may act on a change record over Home's versioned API: a live check, an adoption
 * and a rollback each need a class (maintainer, or owner on a protected change), and
 * the authenticated caller holds it only through the same records the decision service
 * reads.
 *
 * - A service credential or a scoped token never decides: an agent's tool reaching Home
 *   authenticates as one of those.
 * - The caller's principal is the one the decision service resolves for the request.
 * - Who may decide is read through Home's own approver reader: a listed member decides by
 *   their class, the list's owner decides everything, and a list that cannot be read
 *   decides nothing. Where no list exists, only Home's owner decides. This is control
 *   service's `mayDecideAtClass`, the rule the job adapter decides by again, for the same
 *   person, before the job that carries the act out starts.
 *
 * A refusal answers 403 `{reason: "decider", needs: <class>}` before anything is
 * recorded or started.
 */
import { homeRootOf, mayDecideAtClass } from "@crewhaus/control-service";
import type { HangarHarnessEntry } from "@crewhaus/harness-registry";
import { APPROVERS_UNSYNCED, homeListInPlace } from "../home-approvers";
import type { V1Context } from "./context";
import { actorOf } from "./decisions";
import { V1Error } from "./errors";

/** The classes a quality act can need. */
export type QualityDecideClass = "maintainer" | "owner";

/** Whether the caller may act at `requiredClass` on this harness, by Home's records. */
export function mayDecideOverV1(
  ctx: V1Context,
  dir: string,
  requiredClass: QualityDecideClass,
): boolean {
  const via = ctx.access.caller.via;
  if (via === "service" || via === "scoped") return false;
  return mayDecideAtClass({
    read: ctx.deps.control.approvers(dir),
    who: ctx.deps.control.decisions.principalOf(actorOf(ctx), dir),
    requiredClass,
    now: ctx.deps.now(),
    homeRoot: homeRootOf(ctx.deps.hangarRoot),
    homeOwner: () => {
      const read = ctx.deps.home.signIn.snapshot();
      return read.state === "present" ? read.snapshot.owner : undefined;
    },
  });
}

/**
 * Refuse, before anything is recorded, a caller who may not act at `requiredClass`, or
 * a governed harness whose own list of who may decide is not in place.
 */
export function requireDecider(
  ctx: V1Context,
  entry: HangarHarnessEntry,
  dir: string,
  requiredClass: QualityDecideClass,
): void {
  if (!mayDecideOverV1(ctx, dir, requiredClass)) {
    throw new V1Error({
      status: 403,
      code: "forbidden",
      reason: "decider",
      needs: requiredClass,
      message:
        requiredClass === "owner"
          ? "Only the owner of this harness can do this: the change touches a protected part."
          : "Only a maintainer or the owner of this harness can do this.",
    });
  }
  if (!homeListInPlace(ctx.deps, entry, dir)) {
    throw new V1Error({
      status: 409,
      code: "conflict",
      reason: APPROVERS_UNSYNCED.reason,
      message: APPROVERS_UNSYNCED.message,
      remedy: APPROVERS_UNSYNCED.remedy,
      verb: APPROVERS_UNSYNCED.verb,
    });
  }
}
