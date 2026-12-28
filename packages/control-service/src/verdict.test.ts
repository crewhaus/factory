/**
 * The re-check every head runs before a command dispatched from its receipt runs, row by
 * row: a receipt that names a credential or a session runs only on a yes.
 */
import { describe, expect, test } from "bun:test";
import type { CommandReceipt } from "@crewhaus/control-contract";
import { isCredentialKey } from "@crewhaus/spec-patch";
import { isCredentialed, receiptVerdict } from "./verdict";

const MEMBER = "prn_01jc0000000000000000000001";
const OWNER = "prn_01jc0000000000000000000002";
const CRD = "crd_01jc0000000000000000000001";

const RECEIPT: CommandReceipt = {
  id: "cmd_01jc00000000000000000000aa",
  v: 1,
  kind: "controls.stop",
  target: "home/harness/hrn_0123456789abcdef",
  actor: MEMBER,
  via: "home",
  fingerprint: "f",
  state: "accepted",
  acceptedAt: "2026-11-11T12:00:00.000Z",
  effects: [],
  retry: { retryable: true, safety: "idempotent" },
};
const withCredential = { ...RECEIPT, credentialRef: CRD };
const withSession = { ...RECEIPT, sessionRef: CRD };
const noOwner = { ownerOf: () => undefined };

describe("receiptVerdict", () => {
  test("a credential or a session makes a receipt credentialed", () => {
    expect([RECEIPT, withCredential, withSession].map(isCredentialed)).toEqual([false, true, true]);
  });

  test("an actor that is not a principal: refused only when credentialed", () => {
    const system = { ...RECEIPT, actor: "sys:ingress" };
    expect(receiptVerdict(system, undefined, noOwner)).toBe("allowed");
    expect(receiptVerdict({ ...system, credentialRef: CRD }, undefined, noOwner)).toBe("refused");
  });

  test("a kind no permission resolves for: refused only when credentialed", () => {
    const legacy = { ...RECEIPT, kind: "legacy.x" };
    const deps = { ...noOwner, authorizeActor: () => true };
    expect(receiptVerdict(legacy, undefined, deps)).toBe("allowed");
    expect(receiptVerdict({ ...legacy, credentialRef: CRD }, undefined, deps)).toBe("refused");
    expect(receiptVerdict({ ...legacy, sessionRef: CRD }, undefined, deps)).toBe("refused");
    // A head that names the permission asks about it.
    expect(
      receiptVerdict({ ...legacy, credentialRef: CRD }, undefined, {
        ...deps,
        permissionOf: () => "h.job.run",
      }),
    ).toBe("allowed");
  });

  test("public and authenticated permissions are allowed without asking", () => {
    let asked = 0;
    const deps = {
      ...noOwner,
      authorizeActor: () => {
        asked += 1;
        return false;
      },
    };
    expect(receiptVerdict(withCredential, "public", deps)).toBe("allowed");
    expect(receiptVerdict(withCredential, "authenticated", deps)).toBe("allowed");
    expect(asked).toBe(0);
  });

  test("a head with no authorizeActor refuses only a credentialed receipt", () => {
    expect(receiptVerdict(RECEIPT, undefined, noOwner)).toBe("allowed");
    expect(receiptVerdict(withCredential, undefined, noOwner)).toBe("refused");
    expect(receiptVerdict(withSession, undefined, noOwner)).toBe("refused");
  });

  test("the Home's owner passes unasked on a receipt with no credential, and is asked on one with", () => {
    const asked: unknown[][] = [];
    const deps = {
      ownerOf: () => OWNER,
      authorizeActor: (...args: unknown[]) => {
        asked.push(args);
        return false;
      },
    };
    expect(receiptVerdict({ ...RECEIPT, actor: OWNER }, undefined, deps)).toBe("allowed");
    expect(asked).toEqual([]);
    expect(receiptVerdict({ ...withCredential, actor: OWNER }, undefined, deps)).toBe("refused");
    expect(asked).toEqual([[OWNER, "h.control", RECEIPT.target, CRD]]);
  });

  test("an answer that is undefined, or a throw, is undecided; otherwise the answer stands", () => {
    expect(
      receiptVerdict(withCredential, undefined, { ...noOwner, authorizeActor: () => undefined }),
    ).toBe("undecided");
    expect(
      receiptVerdict(withCredential, undefined, {
        ...noOwner,
        authorizeActor: () => {
          throw new Error("records gone");
        },
      }),
    ).toBe("undecided");
    expect(
      receiptVerdict(withCredential, undefined, { ...noOwner, authorizeActor: () => true }),
    ).toBe("allowed");
  });

  test("the session goes to the check as its fifth answer", () => {
    const asked: unknown[][] = [];
    receiptVerdict(withSession, undefined, {
      ...noOwner,
      authorizeActor: (...args: unknown[]) => {
        asked.push(args);
        return true;
      },
    });
    expect(asked).toEqual([[MEMBER, "h.control", RECEIPT.target, undefined, CRD]]);
  });
});

test("the session a receipt names is never hidden by the masker: sessionRef holds no secret", () => {
  expect(isCredentialKey("sessionRef")).toBe(false);
  expect(isCredentialKey("bySession")).toBe(false);
  expect(isCredentialKey("credentialRef")).toBe(false);
});
