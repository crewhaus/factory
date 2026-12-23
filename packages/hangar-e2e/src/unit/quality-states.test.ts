/**
 * The accessibility sweep's Quality rows: every Quality view the console serves has its
 * empty, populated and error states, and the index its not-comparable one, so a view
 * that drops a state, or a new view with none, fails here. The sweep itself derives what
 * it expects from these rows, so it could not notice one missing.
 */
import { describe, expect, test } from "bun:test";
import { loadConsoleGrammar } from "../console-routes";
import { SIGN_IN_TEMPLATE, qualityExpectedStatuses, screenStates } from "../journeys/a11y-states";
import type { InspectSeed } from "../seed/inspect";

const EVAL_RUN = "run_01KXQ0000000000000000000AB";
/** What the other rows fill their routes from; `screenStates` only fills routes. */
const base = {
  id: "h_quality",
  runId: "run_0123456789abcdef",
  sessionIds: ["sess_0123456789abcdef"],
  wikiSlug: "getting-started",
  workItem: "wi_01KXQ0000000000000000000AB",
  source: "src_01KXQ0000000000000000000AB",
  week: "2026-W48",
};
const harness = { ...base, inspect: { eval: EVAL_RUN } as unknown as InspectSeed };

/** The rows each Quality view must have. */
const EXPECTED: Readonly<Record<string, readonly string[]>> = {
  "#/h/:id/quality": ["empty", "populated", "error", "not comparable"],
  "#/h/:id/quality/results": ["empty", "populated", "error"],
  "#/h/:id/quality/datasets": ["empty", "populated", "error"],
  "#/h/:id/quality/feedback": ["empty", "populated", "error"],
  "#/h/:id/quality/criteria": ["empty", "populated", "error"],
  "#/h/:id/quality/graders": ["empty", "populated", "error"],
  "#/h/:id/quality/proof": ["empty", "populated", "error"],
};

describe("the Quality rows of the states sweep", () => {
  test("every Quality template has exactly its rows", async () => {
    const grammar = await loadConsoleGrammar();
    const templates = grammar.templates.filter((t) => t.startsWith("#/h/:id/quality"));
    // A guard over no templates would hold for anything.
    expect(templates).toHaveLength(7);
    expect([...templates].sort()).toEqual(Object.keys(EXPECTED).sort());
    const states = screenStates(harness);
    for (const template of templates) {
      const rows = states.filter((s) => s.template === template).map((s) => s.state);
      expect({ template, rows: [...rows].sort() }).toEqual({
        template,
        rows: [...(EXPECTED[template] ?? [])].sort(),
      });
    }
  });

  test("every mocked state undoes its mock, and every other one has none to undo", () => {
    const quality = screenStates(harness).filter((s) => s.template.startsWith("#/h/:id/quality"));
    const mocked = quality.filter((s) => s.state === "empty" || s.state === "error");
    expect(mocked).toHaveLength(14);
    for (const state of mocked) {
      expect(`${state.template}>${state.state}: ${typeof state.leave}`).toBe(
        `${state.template}>${state.state}: function`,
      );
    }
    for (const state of quality.filter((s) => !mocked.includes(s))) {
      expect(`${state.template}>${state.state}: ${typeof state.leave}`).toBe(
        `${state.template}>${state.state}: undefined`,
      );
    }
  });

  test("the populated and refused proof rows open the eval run's proof", () => {
    const proof = screenStates(harness).filter((s) => s.template === "#/h/:id/quality/proof");
    for (const state of proof.filter((s) => s.state !== "empty")) {
      expect(state.route).toBe(`#/h/${harness.id}/quality/proof/${EVAL_RUN}`);
    }
  });

  test("without an eval run, the rows that need one are left out", () => {
    const rows = screenStates(base)
      .filter((s) => s.template === "#/h/:id/quality/proof")
      .map((s) => s.state);
    expect(rows).toEqual(["empty"]);
  });

  test("every refusal a state answers is one the session expects, on its exact path", () => {
    const expected = qualityExpectedStatuses(harness);
    expect(expected.every((e) => e.status === 403)).toBe(true);
    expect(expected.map((e) => e.pathname)).toContain(`/api/v1/runs/${EVAL_RUN}/proof`);
    expect(new Set(expected.map((e) => e.pathname)).size).toBe(expected.length);
    // overview, results, three Cases reads, six Feedback reads, criteria, proof
    expect(expected).toHaveLength(13);
  });

  test("the sign-in rows are still last", () => {
    const states = screenStates(harness);
    expect(states.slice(-2).map((s) => s.template)).toEqual([SIGN_IN_TEMPLATE, SIGN_IN_TEMPLATE]);
    expect(states.filter((s) => s.template === SIGN_IN_TEMPLATE)).toHaveLength(2);
  });
});
