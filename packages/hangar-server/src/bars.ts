/**
 * Who may make the owner's moves on a harness's bars: a pin over a protected criterion, a
 * loosening of one, a re-anchor. One rule, asked by every route that makes such a move, in
 * Home's versioned API and in its older editor alike: a person, never a service credential
 * or a scoped token, who holds the security edit permission on the harness. A typed name
 * only confirms a move this rule allowed; it never decides one.
 *
 * It imports only the request's authority and the refusal, so every writer can ask it.
 */
import {
  type CallerVerdict,
  type RequestAccess,
  TAB_ONLY_MESSAGE,
  permissionRefusal,
} from "./access";
import { HttpError } from "./http";

/** The permission a spec change on a security surface, or one that can raise spending, needs. */
export const SPEC_SECURITY_PERMISSION = "h.spec.edit.security";

/** The part of a request's authority the rule reads. */
export type BarsAccess = Pick<RequestAccess, "caller" | "authorize">;

/**
 * Whether a person is asking: never a service credential or a scoped token. Outside a
 * request (`access` undefined): no.
 *
 * First consumers: {@link mayMoveBars}, and the pin routes, where a baseline an agent's
 * tool cleared is replaced only by a person.
 */
export function isPerson(access: Pick<BarsAccess, "caller"> | undefined): boolean {
  if (access === undefined) return false;
  const { via } = access.caller;
  return via !== "service" && via !== "scoped";
}

/**
 * Whether this caller may make the owner's moves on `harness`'s bars: a person, never a
 * service credential or a scoped token, who holds the security edit permission there.
 * Outside a request (`access` undefined): never.
 *
 * First consumers: the Quality section's pin, criteria save, eval and re-anchor
 * operations, the older editor's pin, graders and judge calibration routes, and every spec
 * write that loosens a protected bar or replaces a spec nobody can read.
 */
export function mayMoveBars(access: BarsAccess | undefined, harness: string): boolean {
  if (access === undefined || !isPerson(access)) return false;
  return access.authorize(SPEC_SECURITY_PERMISSION, { harness }).allow;
}

/**
 * The 403 an older-editor route answers a caller {@link mayMoveBars} refused, decided
 * before anything is written: `forbidden`, `reason: "permission"`, naming the permission
 * and the role the caller's verdict gives. A token hears that it cannot do this; a person,
 * `message`. A refusal about how the caller connected keeps that verdict's own reason.
 *
 * First consumers: the older editor's graders and judge calibration routes, and the spec
 * writes.
 */
export function barsRefusal(
  access: BarsAccess | undefined,
  harness: string,
  options: { readonly message: string; readonly paths?: readonly string[] },
): HttpError {
  const verdict: CallerVerdict | undefined = access?.authorize(SPEC_SECURITY_PERMISSION, {
    harness,
  });
  const paths = options.paths !== undefined ? { paths: [...options.paths] } : {};
  if (verdict !== undefined && !verdict.allow && "reason" in verdict) {
    return new HttpError(403, TAB_ONLY_MESSAGE, {
      code: "forbidden",
      reason: verdict.reason,
      needs: SPEC_SECURITY_PERMISSION,
      role: verdict.role,
      ...paths,
    });
  }
  const role = verdict !== undefined && !verdict.allow ? verdict.role : null;
  const via = access?.caller.via;
  const message =
    access !== undefined && (via === "service" || via === "scoped")
      ? permissionRefusal(access.caller, SPEC_SECURITY_PERMISSION, role, "harness").message
      : options.message;
  return new HttpError(403, message, {
    code: "forbidden",
    reason: "permission",
    needs: SPEC_SECURITY_PERMISSION,
    role,
    ...paths,
  });
}
