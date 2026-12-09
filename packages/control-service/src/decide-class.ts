/**
 * Whether a person may act at a decision class on a harness: the one rule Home applies
 * when a check with live confirmation, an adoption or a rollback is asked for, and again
 * when the job that carries it out starts.
 *
 * - Nobody, or a service principal, never decides.
 * - A list of who may decide that is present decides by its members, now; the list's owner
 *   always may. A list another Home wrote (its `accessRoot` is not this Home's) decides
 *   nothing here.
 * - Where no list exists, only Home's owner decides.
 * - A list that cannot be read decides nothing.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { memberMayDecide } from "@crewhaus/control-contract";
import type { ApproverRead } from "@crewhaus/control-records";
import type { ApprovalPrincipal } from "@crewhaus/session-store";

/** The classes a change record's acts can need of the person who asks. */
export type ChangeDecideClass = "maintainer" | "owner";

/** Whether `value` is one of the {@link ChangeDecideClass} classes. */
export function isChangeDecideClass(value: unknown): value is ChangeDecideClass {
  return value === "maintainer" || value === "owner";
}

export type DecideAtClassInput = {
  /** Who may decide on the harness, as Home's approver reader answers it now. */
  readonly read: ApproverRead;
  /** The person, as the decision service resolves them. */
  readonly who: ApprovalPrincipal;
  readonly requiredClass: ChangeDecideClass;
  readonly now: number;
  /** This Home's root, as a real path: the only root whose list decides here. */
  readonly homeRoot: string;
  /** Home's owner principal, asked only where no list exists. */
  readonly homeOwner: () => string | undefined;
};

/**
 * Whether `who` may act at `requiredClass`, by the rule above.
 *
 * First consumers: Home's quality operations (`mayDecideOverV1`), before they queue a job,
 * and the job adapter, before that job starts.
 */
export function mayDecideAtClass(input: DecideAtClassInput): boolean {
  const { read, who } = input;
  if (who.service === true || who.principal === undefined) return false;
  if (!isChangeDecideClass(input.requiredClass)) return false;
  if (read.state === "present") {
    if (read.projection.accessRoot !== input.homeRoot) return false;
    return memberMayDecide(read.projection, who.principal, input.requiredClass, input.now);
  }
  if (read.state === "absent") {
    const owner = input.homeOwner();
    return owner !== undefined && owner === who.principal;
  }
  return false;
}

/** A Home root as the approver lists name it: its real path, or the path resolved. */
export function homeRootOf(hangarRoot: string): string {
  try {
    return realpathSync(hangarRoot);
  } catch {
    return resolve(hangarRoot);
  }
}
