/**
 * The one rule for the owner's moves on a harness's bars: a person who holds the security
 * edit permission on the harness, never a service credential or a scoped token, and never
 * outside a request. Its refusal names the permission, and tells a token it cannot do this.
 */
import { describe, expect, test } from "bun:test";
import type { Caller, CallerVerdict } from "./access";
import { type BarsAccess, barsRefusal, isPerson, mayMoveBars } from "./bars";
import { HttpError } from "./http";

const HARNESS = "hrn_00000000000000a1";

/** An authority for `via` that answers every permission with `allow`, and records each ask. */
function accessFor(
  via: Caller["via"],
  allow: boolean,
  asked: string[] = [],
): BarsAccess & { readonly asked: string[] } {
  return {
    asked,
    caller: { principal: "prn_00000000000000000000000001", actor: null, via },
    authorize: (permission, target): CallerVerdict => {
      asked.push(`${permission}@${target?.harness ?? "home"}`);
      return allow
        ? { allow: true, grant: "grt_test" }
        : { allow: false, needs: permission, role: "maintainer" };
    },
  };
}

describe("who may move a harness's bars", () => {
  test("a service credential and a scoped token never may, whatever they are granted", () => {
    for (const via of ["service", "scoped"] as const) {
      const access = accessFor(via, true);
      expect(`${via}: ${mayMoveBars(access, HARNESS)}`).toBe(`${via}: false`);
    }
  });

  test("a person may exactly while they hold the security edit permission on that harness", () => {
    for (const via of ["session", "personal", "bootstrap", "no-auth"] as const) {
      const holds = accessFor(via, true);
      expect(`${via}: ${mayMoveBars(holds, HARNESS)}`).toBe(`${via}: true`);
      expect(holds.asked).toEqual([`h.spec.edit.security@${HARNESS}`]);
      expect(`${via}: ${mayMoveBars(accessFor(via, false), HARNESS)}`).toBe(`${via}: false`);
    }
  });

  test("outside a request nobody may", () => {
    expect(mayMoveBars(undefined, HARNESS)).toBe(false);
  });
});

describe("whether a person is asking", () => {
  test("a service credential, a scoped token and nobody are not one, whatever they are granted", () => {
    expect((["service", "scoped"] as const).map((via) => isPerson(accessFor(via, true)))).toEqual([
      false,
      false,
    ]);
    expect(isPerson(undefined)).toBe(false);
    for (const via of ["session", "personal", "bootstrap", "no-auth"] as const) {
      expect(`${via}: ${isPerson(accessFor(via, false))}`).toBe(`${via}: true`);
    }
  });
});

describe("the refusal a route answers when the rule refuses", () => {
  test("a token hears that it cannot do this, with the permission named", () => {
    const refusal = barsRefusal(accessFor("service", true), HARNESS, {
      message: "Only an owner of this harness can loosen a protected criterion.",
      paths: ["criteria.dates"],
    });
    expect(refusal).toBeInstanceOf(HttpError);
    expect(refusal.status).toBe(403);
    expect(refusal.message).toBe("This token cannot do that.");
    expect(refusal.body).toEqual({
      code: "forbidden",
      reason: "permission",
      needs: "h.spec.edit.security",
      role: null,
      paths: ["criteria.dates"],
    });
  });

  test("a person without the permission hears the route's own words and their role", () => {
    const refusal = barsRefusal(accessFor("session", false), HARNESS, {
      message: "Only an owner of this harness can loosen a protected criterion.",
    });
    expect(refusal.message).toBe("Only an owner of this harness can loosen a protected criterion.");
    expect(refusal.body).toEqual({
      code: "forbidden",
      reason: "permission",
      needs: "h.spec.edit.security",
      role: "maintainer",
    });
  });

  test("a verdict about how the caller connected keeps its own reason", () => {
    const access: BarsAccess = {
      caller: { principal: "prn_00000000000000000000000001", actor: null, via: "session" },
      authorize: (permission) => ({
        allow: false,
        needs: permission,
        role: null,
        reason: "tab_only",
      }),
    };
    const refusal = barsRefusal(access, HARNESS, { message: "x" });
    expect(refusal.status).toBe(403);
    expect(refusal.body?.["reason"]).toBe("tab_only");
    expect(refusal.body?.["needs"]).toBe("h.spec.edit.security");
  });
});
