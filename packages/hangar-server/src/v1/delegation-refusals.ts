/**
 * What a refused change to a delegation rule answers, for a harness's own rules and for
 * Home's rules for the assistant alike: its status, its code, and how its receipt ends.
 */
import { type DelegationRefusal, type Settlement, outcomeOf } from "@crewhaus/control-service";
import { V1Error } from "./errors";

const STATUS: Readonly<Record<DelegationRefusal["code"], readonly [number, string]>> = {
  forbidden: [403, "forbidden"],
  invalid: [422, "invalid"],
  unsupported: [501, "unsupported"],
  "not-allowed": [409, "conflict"],
  "precondition-failed": [412, "precondition_failed"],
  "not-found": [404, "not_found"],
  conflict: [409, "conflict"],
  "already-decided": [409, "already_decided"],
  unavailable: [503, "unavailable"],
};

/** How a command ends that the control service refused. */
export const SETTLE: Readonly<Record<DelegationRefusal["code"], Settlement>> = {
  forbidden: { state: "rejected", outcome: outcomeOf("forbidden") },
  invalid: { state: "rejected", outcome: outcomeOf("invalid") },
  unsupported: { state: "rejected", outcome: outcomeOf("unsupported") },
  "not-allowed": { state: "rejected", outcome: outcomeOf("conflict") },
  "precondition-failed": { state: "rejected", outcome: outcomeOf("precondition_failed") },
  "not-found": { state: "rejected", outcome: outcomeOf("not_found") },
  conflict: { state: "rejected", outcome: outcomeOf("conflict") },
  "already-decided": { state: "rejected", outcome: outcomeOf("already_decided") },
  unavailable: { state: "failed", outcome: outcomeOf("unavailable") },
};

/** A refusal as the API answers it: a page that changed goes with it, whole. */
export function refusalError(
  refusal: DelegationRefusal,
  extra: Record<string, unknown> = {},
): V1Error {
  const [status, code] = STATUS[refusal.code];
  return new V1Error({
    status,
    code,
    reason:
      refusal.code === "forbidden" && refusal.needs === "h.standing-rule.manage"
        ? "owner_only"
        : refusal.code.replace(/-/g, "_"),
    message: refusal.reason,
    ...(refusal.needs !== undefined ? { needs: refusal.needs } : {}),
    details: {
      ...extra,
      ...(refusal.page !== undefined
        ? {
            page: refusal.page,
            ...(refusal.page.consequencesDigest !== undefined
              ? { consequencesDigest: refusal.page.consequencesDigest }
              : {}),
          }
        : {}),
    },
  });
}
