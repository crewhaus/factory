/**
 * The accessibility sweep's Quality rows: every Quality view the console serves has its
 * empty, populated and error states, and the index its not-comparable one, so a view
 * that drops a state, or a new view with none, fails here. The sweep itself derives what
 * it expects from these rows, so it could not notice one missing.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TOURED_TEMPLATES } from "../a11y/gate";
import { loadConsoleGrammar, routeFor } from "../console-routes";
import {
  SIGN_IN_TEMPLATE,
  fleetExpectedStatuses,
  qualityExpectedStatuses,
  screenStates,
  touredScreens,
} from "../journeys/a11y-states";
import { axeStates, sweptStates } from "../journeys/axe-states.journey";
import { knowledgeStates } from "../journeys/knowledge-states";
import type { InspectSeed } from "../seed/inspect";
import type { KnowledgeSeed } from "../seed/knowledge";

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
  "#/h/:id/quality/results": ["empty", "populated", "populated: a failing case", "error"],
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

  test("the sweep's own words claim no more than its rows: only the index is ever not comparable", () => {
    const comparable = Object.entries(EXPECTED).filter(([, rows]) =>
      rows.includes("not comparable"),
    );
    expect(comparable.map(([template]) => template)).toEqual(["#/h/:id/quality"]);
    expect(axeStates.proves).not.toContain("refused and not comparable");
    expect(axeStates.proves).toContain("and the Quality index not comparable");
  });

  test("only the sweep that mocks the refusals excuses them: the fleet's own statuses hold no 403", () => {
    const own = fleetExpectedStatuses(harness.id);
    expect(own.map((e) => e.status)).toEqual([409, 412, 401]);
    // The fleet answers exactly those: adding the mocked refusals back to it, for every
    // journey over it, would excuse a real one.
    const source = readFileSync(join(import.meta.dir, "..", "journeys", "a11y-states.ts"), "utf8");
    const from = source.indexOf("export async function a11yFleet(");
    expect(from).toBeGreaterThan(-1);
    const body = source.slice(from, source.indexOf("\n}\n", from));
    expect(body).toContain("expectedStatuses: fleetExpectedStatuses(harness.id)");
    expect(body).not.toContain("qualityExpectedStatuses");
  });

  test("the sign-in rows are last of all the sweep goes through: they sign its tab out", () => {
    const states = sweptStates(harness);
    expect(states.slice(-2).map((s) => s.template)).toEqual([SIGN_IN_TEMPLATE, SIGN_IN_TEMPLATE]);
    expect(states.filter((s) => s.template === SIGN_IN_TEMPLATE)).toHaveLength(2);
  });
});

describe("the toured screens", () => {
  const planted = { newerRun: "run_00000000000000a1", failingCase: "case-1" };
  test("are the toured templates, the eval run's proof and a failing case, each waiting for its content", () => {
    const screens = touredScreens({ harness, planted });
    expect(screens.slice(0, -2).map((s) => [s.name, s.route])).toEqual(
      TOURED_TEMPLATES.map((template) => [template, routeFor(template, harness)]),
    );
    expect(screens.slice(-2)).toMatchObject([
      { route: `#/h/${harness.id}/quality/proof/${EVAL_RUN}`, ready: "ol.proof-claims > li" },
      {
        route: `#/h/${harness.id}/quality/results/${planted.newerRun}/case-1`,
        ready: '.check-list a[href*="?criterion="]',
      },
    ]);
  });

  test("a harness with no eval run is refused, never toured without its proof", () => {
    expect(() => touredScreens({ harness: base, planted })).toThrow("eval run");
  });
});

describe("the Knowledge rows of the states sweep", () => {
  const knowledge = {
    fact: "facts~bot~-~mem_0123456789abcdef",
    article: "wiki~bot~-~billing-faq",
    factText: "A fact",
  } as unknown as KnowledgeSeed;

  test("each view of an item, each change before it is made, and each list with nothing in it", () => {
    const states = knowledgeStates({ ...base, knowledge });
    expect(states.map((s) => s.state)).toEqual([
      "what an item says",
      "why it believes it",
      "where it was used",
      "an article's history",
      "technical",
      "a correction with its reason missing",
      "what a clear would move",
      "a dry run of a deletion",
      "filtered to nothing",
      "results",
      "no result",
      "what each key reaches",
    ]);
    const swept = new Set(sweptStates({ ...harness, knowledge }).map((s) => s.state));
    for (const { state } of states) expect([state, swept.has(state)]).toEqual([state, true]);
    // The sweep itself refuses a fleet without them, so no row can go missing unseen.
    expect(knowledgeStates(base)).toEqual([]);
    const source = readFileSync(
      join(import.meta.dir, "..", "journeys", "axe-states.journey.ts"),
      "utf8",
    );
    expect(source).toContain("if (world.harness.knowledge === undefined) throw");
  });
});
