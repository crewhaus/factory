/**
 * The harness's active agreement (#514, #517): the decision policy the ACTIVE deployment's
 * record holds, copied there when the build was compiled. A saved spec is never lowered
 * here, so an edit allows nothing until a person activates it.
 */
import { type OpenActionDecision, readDeployments } from "@crewhaus/control-records";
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
