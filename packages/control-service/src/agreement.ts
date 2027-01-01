/**
 * The harness's active agreement (#514, #517): the decision policy the ACTIVE deployment's
 * record holds, copied there when the build was compiled. A saved spec is never lowered
 * here, so an edit allows nothing until a person activates it.
 */
import {
  type ActionDecisionRow,
  type OpenActionDecision,
  readDeployments,
} from "@crewhaus/control-records";
import type { IrDecisionPolicy } from "@crewhaus/ir";
import { levelFor } from "@crewhaus/permission-engine";
import { agreementOfRecord } from "@crewhaus/permission-engine/authority";

export type ActiveAgreement =
  | { readonly state: "none" }
  | { readonly state: "unreadable"; readonly reason: string }
  | {
      readonly state: "present";
      readonly policy: IrDecisionPolicy;
      readonly policyRevision: string;
      readonly deploymentId: string;
    };

/** The active deployment's decision policy, as its record holds it. Reads only. */
export function activeAgreement(harnessDir: string): ActiveAgreement {
  const read = readDeployments(harnessDir);
  if (read.state === "unreadable") return { state: "unreadable", reason: read.reason };
  if (read.state === "absent" || read.active === undefined) return { state: "none" };
  const agreement = agreementOfRecord(read.active);
  return agreement === undefined ? { state: "none" } : { state: "present", ...agreement };
}

/**
 * The deadline a `ship` decision (`dec_`) opens with under the active agreement: its own
 * class's level over the agreement's, field by field. `undefined` without an agreement.
 */
export function shipDecisionPolicy(harnessDir: string): OpenActionDecision["policy"] | undefined {
  const active = activeAgreement(harnessDir);
  if (active.state !== "present") return undefined;
  const level = levelFor(active.policy, "ship");
  if (level.deadlineMs === undefined && level.escalate === undefined) return undefined;
  return {
    ...(level.deadlineMs !== undefined ? { deadlineMs: level.deadlineMs } : {}),
    ...(level.ifUnanswered !== undefined ? { ifUnanswered: level.ifUnanswered } : {}),
    ...(level.escalate !== undefined
      ? { escalation: { afterMs: level.escalate.afterMs, toClass: level.escalate.toClass } }
      : {}),
    agreementRevision: active.policyRevision,
  };
}

/** The decision classes, lowest first. */
const CLASS_ORDER = ["operator", "maintainer", "owner"] as const;
type DecisionClassName = (typeof CLASS_ORDER)[number];

/** The higher of two decision classes; a value that is not a class reads as `owner`. */
export function higherClass(a: string, b: string): DecisionClassName {
  const rank = (c: string) => {
    const at = (CLASS_ORDER as readonly string[]).indexOf(c);
    return at < 0 ? CLASS_ORDER.length - 1 : at;
  };
  return CLASS_ORDER[Math.max(rank(a), rank(b))] as DecisionClassName;
}

/**
 * Who decides a `ship` decision under the active agreement: the class its `ship` row
 * raises it to (`ship.decided_by`), `maintainer` when it names none or there is no
 * agreement. A merge decision is decided at this class at least, whatever its row says.
 */
export function shipDecisionClass(harnessDir: string): "maintainer" | "owner" {
  const active = activeAgreement(harnessDir);
  if (active.state !== "present") return "maintainer";
  return active.policy.raises?.ship === "owner" ? "owner" : "maintainer";
}

/**
 * The class Home decides a decision at: a merge at the higher of its row's class and the one
 * Home holds for the action itself (the agreement's ship class, maintainer at least), so a
 * row's own class never lowers it; any other at its row's.
 */
export function decisionClassOf(
  harnessDir: string,
  row: Pick<ActionDecisionRow, "kind" | "requiredClass">,
): DecisionClassName {
  return row.kind === "merge"
    ? higherClass(row.requiredClass, shipDecisionClass(harnessDir))
    : row.requiredClass;
}
