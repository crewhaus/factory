/**
 * Who may act on a change record over the API, by what Home's approver reader answers:
 * where no list exists only Home's owner decides, a list that cannot be read decides
 * nothing, a listed member decides by their class, and a service or scoped credential
 * never decides.
 */
import { describe, expect, test } from "bun:test";
import { mintId } from "@crewhaus/control-contract";
import type { ApproverRead } from "@crewhaus/control-records";
import type { V1Context } from "./context";
import { mayDecideOverV1 } from "./quality-decide";

const OWNER = mintId("prn");
const MIA = mintId("prn");

/** A context with just what the decision reads: the caller, its principal and the list. */
function ctxOf(caller: { principal: string; via: string }, read: ApproverRead): V1Context {
  return {
    access: { caller: { ...caller, actor: { principal: caller.principal } } },
    deps: {
      now: () => Date.parse("2026-12-01T00:00:00Z"),
      control: {
        approvers: () => read,
        decisions: {
          principalOf: (actor: { principal: string; service?: boolean }) => ({
            principal: actor.principal,
            ...(actor.service === true ? { service: true } : {}),
          }),
        },
      },
      home: {
        signIn: {
          snapshot: () => ({ state: "present", snapshot: { owner: OWNER } }),
        },
      },
    },
  } as unknown as V1Context;
}

const LIST: ListBody = {
  v: 1,
  epoch: 1,
  generatedAt: "2026-11-30T00:00:00Z",
  governedSince: "2026-11-01T00:00:00Z",
  harness: "hrn_0123456789abcdef",
  owner: OWNER,
  members: [{ principal: MIA, decide: "maintainer" }],
  links: [],
};
type ListBody = Record<string, unknown>;

describe("mayDecideOverV1", () => {
  test("with no list, only Home's owner decides, at any class", () => {
    const absent = { state: "absent" } as ApproverRead;
    expect(
      mayDecideOverV1(ctxOf({ principal: OWNER, via: "session" }, absent), "/h", "owner"),
    ).toBe(true);
    expect(
      mayDecideOverV1(ctxOf({ principal: MIA, via: "session" }, absent), "/h", "maintainer"),
    ).toBe(false);
    expect(mayDecideOverV1(ctxOf({ principal: MIA, via: "personal" }, absent), "/h", "owner")).toBe(
      false,
    );
  });

  test("a list that cannot be read decides nothing, not even for the owner", () => {
    const unreadable = { state: "unreadable", reason: "torn" } as ApproverRead;
    expect(
      mayDecideOverV1(ctxOf({ principal: OWNER, via: "session" }, unreadable), "/h", "maintainer"),
    ).toBe(false);
  });

  test("a listed member decides by their class", () => {
    const present = { state: "present", projection: LIST } as unknown as ApproverRead;
    const mia = ctxOf({ principal: MIA, via: "personal" }, present);
    expect(mayDecideOverV1(mia, "/h", "maintainer")).toBe(true);
    expect(mayDecideOverV1(mia, "/h", "owner")).toBe(false);
    expect(
      mayDecideOverV1(ctxOf({ principal: OWNER, via: "session" }, present), "/h", "owner"),
    ).toBe(true);
  });

  test("a service or scoped credential never decides, even one the list names", () => {
    const present = { state: "present", projection: LIST } as unknown as ApproverRead;
    for (const via of ["service", "scoped"]) {
      expect(mayDecideOverV1(ctxOf({ principal: MIA, via }, present), "/h", "maintainer")).toBe(
        false,
      );
    }
  });
});
