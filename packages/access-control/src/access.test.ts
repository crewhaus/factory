/**
 * A name a person types: what `checkDisplayName` keeps and what it refuses, each refusal
 * asserted by its code. Characters are written as escapes so the test reads as what it holds.
 */
import { describe, expect, test } from "bun:test";
import { checkDisplayName } from "./access";

describe("checkDisplayName", () => {
  test("a plain name passes, trimmed", () => {
    expect(checkDisplayName("Ana")).toBe("Ana");
    expect(checkDisplayName("  Ana Lima ")).toBe("Ana Lima");
    expect(checkDisplayName("Zo\u00eb")).toBe("Zo\u00eb");
  });

  test("a name that begins with how a rule or the agreement is named is reserved", () => {
    for (const name of [
      "Delegation rule nightly",
      "delegation rule",
      "this harness\u2019s agreement",
      "This harness's agreement, because no one answered",
    ]) {
      expect(checkDisplayName(name)).toMatchObject({ ok: false, code: "invalid" });
    }
    // Spaces a page shows as one plain space never make a name read as one.
    for (const name of [
      "Delegation\u00a0rule nightly",
      "Delegation\u2009rule nightly",
      "Delegation\u3000rule nightly",
      "Delegation  rule nightly",
      "this harness\u2019s\u00a0agreement",
    ]) {
      expect(checkDisplayName(name)).toMatchObject({ ok: false, code: "invalid" });
    }
    // The words elsewhere in a name are fine.
    expect(checkDisplayName("Ana of the delegation rule team")).toBe(
      "Ana of the delegation rule team",
    );
  });

  test("a name holds one plain space at a time", () => {
    for (const name of ["Ana\u00a0Lima", "Ana\u2009Lima", "Ana\u3000Lima", "Ana  Lima"]) {
      expect(checkDisplayName(name)).toMatchObject({ ok: false, code: "invalid" });
    }
    expect(checkDisplayName("Ana Lima")).toBe("Ana Lima");
  });

  test("invisible, blank and direction-changing characters are refused", () => {
    for (const name of [
      "Ana\u200b",
      "\u2066Ana\u2069",
      "\u3164",
      "Ana\u3164",
      "\u2800",
      "Ana\u202eevil",
      "A\u00adna",
      "Ana\u061c",
      "A\ufeffna",
      "Ana\u115f",
      "Ana\uffa0",
    ]) {
      expect(checkDisplayName(name)).toMatchObject({ ok: false, code: "invalid" });
    }
  });
});
