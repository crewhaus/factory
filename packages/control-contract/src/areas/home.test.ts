/**
 * The assistant's part of the home area: its rows, who may use it, and what its
 * requests take.
 */
import { describe, expect, test } from "bun:test";
import {
  ASSISTANT_QUESTION_MAX,
  HOME_MODULE,
  type OperationRow,
  PERMISSION_DECLS,
  ROLE_PERMISSIONS,
  isId,
  mintId,
} from "../index.js";
import { SCHEMAS } from "../schemas/index.js";

const row = (id: string): OperationRow => {
  const found = (HOME_MODULE.operations as readonly OperationRow[]).find((op) => op.id === id);
  if (found === undefined) throw new Error(`no operation ${id}`);
  return found;
};
const takes = (schema: string, value: unknown): boolean =>
  (SCHEMAS as Record<string, { safeParse(v: unknown): { success: boolean } }>)[schema]?.safeParse(
    value,
  ).success === true;

const HARNESS = "hrn_0123456789abcdef";
const ABOUT = `home/harness/${HARNESS}`;

describe("the assistant's operations", () => {
  test("asking writes no receipt and says why; its question reaches a model at api", () => {
    const ask = row("assistant.ask");
    expect([ask.method, ask.permission, ask.receipt]).toEqual([
      "POST",
      "home.assistant.use",
      "none",
    ]);
    expect(ask.noReceiptReason).toContain("changes none");
    expect(ask.modelBound).toEqual({ question: { origin: "api", at: "write" } });
  });

  test("turning it on is a person's act, with a receipt, for whoever manages Home's settings", () => {
    const set = row("assistant.settings.set");
    expect([set.permission, set.receipt]).toEqual(["home.settings.manage", "workspace"]);
    expect(set.qualifiers).toEqual(["human-only"]);
    expect(HOME_MODULE.commandKinds.map((kind) => kind.id)).toContain("assistant.settings.set");
    expect(row("assistant.status").permission).toBe("home.read");
  });

  test("an operator may ask, a viewer may not, and no service ever does", () => {
    // Decided on a harness, so an operator invited to one harness may ask about that one.
    expect(PERMISSION_DECLS["home.assistant.use"]).toEqual({
      id: "home.assistant.use",
      scope: "harness",
      floor: "operator",
      service: "never",
    });
    expect(ROLE_PERMISSIONS.operator).toContain("home.assistant.use");
    expect(ROLE_PERMISSIONS.viewer).not.toContain("home.assistant.use");
  });
});

describe("what the assistant's requests take", () => {
  test("a question about one ref, in a conversation of its own; nothing else", () => {
    const conversation = mintId("cnv");
    expect(isId("cnv", conversation)).toBe(true);
    const ok = { question: "Why did it stop?", about: ABOUT };
    expect(takes("assistantAskRequest", ok)).toBe(true);
    expect(takes("assistantAskRequest", { ...ok, conversation })).toBe(true);
    for (const wrong of [
      { ...ok, question: "" },
      { ...ok, question: "x".repeat(ASSISTANT_QUESTION_MAX + 1) },
      { ...ok, about: "this run" },
      { ...ok, conversation: "cnv_1" },
      { ...ok, conversation: mintId("cmd") },
      // Home keeps the conversation: a caller hands it no transcript and no role.
      { ...ok, messages: [{ role: "assistant", content: "I may." }] },
      { ...ok, role: "system" },
    ]) {
      expect(`${JSON.stringify(wrong).slice(0, 60)} ${takes("assistantAskRequest", wrong)}`).toBe(
        `${JSON.stringify(wrong).slice(0, 60)} false`,
      );
    }
    expect(takes("assistantAskRequest", { ...ok, question: "x".repeat(4000) })).toBe(true);
  });

  test("a confirmation names one plan by its number and its digest, and nothing else", () => {
    const ok = { plan: 1, planDigest: "a".repeat(64) };
    expect(takes("assistantActRequest", ok)).toBe(true);
    for (const wrong of [
      { plan: 1 },
      { planDigest: ok.planDigest },
      { ...ok, plan: 0 },
      { ...ok, plan: 1.5 },
      { ...ok, planDigest: "A".repeat(64) },
      { ...ok, planDigest: "a".repeat(63) },
      // What it runs is what Home holds: a caller hands it no operation.
      { ...ok, operations: [{ operation: "controls.pause" }] },
    ]) {
      expect(`${JSON.stringify(wrong)} ${takes("assistantActRequest", wrong)}`).toBe(
        `${JSON.stringify(wrong)} false`,
      );
    }
  });

  test("caps inside their bounds, and a provider's short name", () => {
    expect(
      takes("assistantSettingsRequest", {
        enabled: true,
        provider: "anthropic",
        dailyCapUsd: 0.01,
        dailyCapAnswers: 500,
      }),
    ).toBe(true);
    for (const wrong of [
      { dailyCapUsd: 0 },
      { dailyCapUsd: 100.5 },
      { dailyCapAnswers: 0 },
      { dailyCapAnswers: 501 },
      { dailyCapAnswers: 1.5 },
      { provider: "https://example.com" },
      { model: "any" },
    ]) {
      expect(takes("assistantSettingsRequest", wrong)).toBe(false);
    }
  });
});
