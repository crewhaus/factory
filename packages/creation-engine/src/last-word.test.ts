/**
 * A question and the agreement can set the same thing. The last one said counts, in both
 * orders, and the question says what was agreed to in place of its answer.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectAgreement, requiredChecks } from "./agreement";
import { OUTCOMES, type OutcomeId, UNKNOWN } from "./catalog";
import { rowOfQuestion } from "./last-word";
import { planGeneration } from "./plan";
import { type AgreementDraft, readAgreement, readIntent } from "./session/drafts";
import { answerQuestion, editAgreement, editIntent } from "./session/steps";
import { openSession } from "./session/store";
import { type SessionViewer, sessionView } from "./view";

const ROOTS: string[] = [];
afterAll(() => {
  for (const dir of ROOTS) rmSync(dir, { recursive: true, force: true });
});

const ME: SessionViewer = { managesHome: true, managesRegistry: true, owner: true };

/** A session with every question it needs answered. */
function started(outcome: OutcomeId): { readonly root: string; readonly crs: string } {
  const root = join(realpathSync(mkdtempSync(join(tmpdir(), "creation-last-word-"))), "creation");
  ROOTS.push(join(root, ".."));
  const { crs } = openSession({ root, outcome, createdBy: null, from: "cli" });
  const given: Record<string, string> = {
    name: "steward",
    purpose: "First purpose.",
    task: "First task.",
    topic: "First topic.",
    repo: "acme/widgets",
  };
  for (const { id } of OUTCOMES.find((o) => o.id === outcome)?.questionnaire ?? []) {
    if (given[id] !== undefined) answerQuestion(root, crs, id, { answer: given[id] });
  }
  return { root, crs };
}

type Case = {
  readonly outcome: OutcomeId;
  readonly question: string;
  readonly first: string;
  readonly answer: string;
  readonly agree: AgreementDraft;
  /** What the spec holds with the answer, and with what was agreed. */
  readonly answered: unknown;
  readonly agreed: unknown;
  readonly read: (yaml: string) => unknown;
};

const row = (yaml: string, id: string) =>
  projectAgreement(yaml).find((r) => r.id === id)?.value as Record<string, unknown>;
const checksOf = (yaml: string) => requiredChecks(row(yaml, "checks"));
const cronOf = (yaml: string) => (row(yaml, "schedule") as unknown as { cron: string }[])[0]?.cron;
const bound = (...checks: string[][]) => ({
  project: {
    host: "github",
    repo: "acme/widgets",
    checks,
    pull_requests: { require: ["checks", "acceptance"] },
  },
});

const CASES: readonly Case[] = [
  {
    outcome: "maintain-project",
    question: "checks",
    first: "npm test",
    answer: "make check",
    agree: { checks: [["bun", "test"]] },
    answered: [["make", "check"]],
    agreed: [["bun", "test"]],
    read: checksOf,
  },
  {
    outcome: "maintain-project",
    question: "checks",
    first: "npm test",
    answer: "make check",
    agree: { rows: { checks: bound(["bun", "test"]) } },
    answered: [["make", "check"]],
    agreed: [["bun", "test"]],
    read: checksOf,
  },
  ...[{ checksOnThisComputer: true }, { rows: { "local-checks": "this-computer" } }].map(
    (agree): Case => ({
      outcome: "maintain-project",
      question: "local-checks",
      first: "yes",
      answer: "no",
      agree,
      answered: null,
      agreed: "this-computer",
      read: (yaml) => row(yaml, "local-checks"),
    }),
  ),
  {
    outcome: "something-else",
    question: "budget",
    first: "20",
    answer: "50",
    agree: { rows: { budget: 35 } },
    answered: 50,
    agreed: 35,
    read: (yaml) => row(yaml, "budget"),
  },
  ...(["purpose", "task", "topic"] as const).map(
    (question): Case => ({
      outcome: (
        { purpose: "something-else", task: "recurring-work", topic: "research-topic" } as const
      )[question],
      question,
      first: "First words.",
      answer: "Other words.",
      agree: { rows: { intent: { purpose: "Agreed words.", serves: ["everyone"] } } },
      answered: "Other words.",
      agreed: "Agreed words.",
      read: (yaml) => row(yaml, "intent")["purpose"],
    }),
  ),
  {
    outcome: "recurring-work",
    question: "cadence",
    first: "daily",
    answer: "weekly",
    agree: { rows: { schedule: [{ name: "run", kind: "cron", cron: "0 5 * * *" }] } },
    answered: "0 8 * * 1",
    agreed: "0 5 * * *",
    read: cronOf,
  },
  {
    outcome: "maintain-project",
    question: "repo",
    first: "acme/widgets",
    answer: "acme/gadgets",
    agree: {
      rows: {
        checks: bound(["bun", "test"]),
        publish: { policy: "auto", destinations: ["github:acme/widgets"] },
      },
    },
    answered: ["acme/gadgets", "bun test", ["github:acme/gadgets"]],
    agreed: ["acme/widgets", "bun test", ["github:acme/widgets"]],
    read: (yaml) => [
      (row(yaml, "checks")["project"] as Record<string, unknown>)["repo"],
      checksOf(yaml)
        .map((argv) => argv.join(" "))
        .join(),
      row(yaml, "publish")["destinations"],
    ],
  },
];

describe("the last word", () => {
  for (const c of CASES) {
    const about = `${c.question} (${Object.keys(c.agree.rows ?? c.agree).join()})`;
    const now = (root: string, crs: string) =>
      c.read(planGeneration(root, crs, { owner: true }).yaml);

    for (const [what, first] of [
      ["another answer", c.first],
      ["the same answer again", c.answer],
    ] as const) {
      test(`${about}: ${what} given after the agreement counts`, () => {
        const { root, crs } = started(c.outcome);
        answerQuestion(root, crs, c.question, { answer: first });
        editAgreement(root, crs, c.agree);
        expect(now(root, crs)).toEqual(c.agreed);
        answerQuestion(root, crs, c.question, { answer: c.answer });
        expect(now(root, crs)).toEqual(c.answered);
        const said = sessionView(root, crs, ME, { model: null }).questions;
        expect(said.find((q) => q.id === c.question)?.agreed).toBeUndefined();
      });
    }

    test(`${about}: an agreement saved after the answer counts, and its question says so`, () => {
      const { root, crs } = started(c.outcome);
      answerQuestion(root, crs, c.question, { answer: c.answer });
      const asked = () =>
        sessionView(root, crs, ME, { model: null }).questions.find((q) => q.id === c.question);
      expect(asked()?.agreed).toBeUndefined();
      editAgreement(root, crs, c.agree);
      expect(now(root, crs)).toEqual(c.agreed);
      const words = projectAgreement(planGeneration(root, crs, { owner: true }).yaml).find(
        (r) => r.id === rowOfQuestion(c.question),
      )?.consequence;
      expect(asked()).toMatchObject({ answer: c.answer, agreed: words as string });
    });
  }

  test("every question either has the row it sets or is known to have none", () => {
    const ids = new Set(OUTCOMES.flatMap((o) => o.questionnaire.map((q) => q.id)));
    const none = [...ids].filter((id) => rowOfQuestion(id) === null);
    expect(none).toEqual(["name", "where"]);
  });

  test("what else was agreed stays: the other lines, the other checks to pick, who it publishes for", () => {
    const { root, crs } = started("maintain-project");
    editAgreement(root, crs, { preset: "operate", checks: [["bun", "test"]] });
    editAgreement(root, crs, { rows: { intent: { purpose: "Agreed.", serves: ["everyone"] } } });
    answerQuestion(root, crs, "checks", { answer: "make check" });
    answerQuestion(root, crs, "purpose", { answer: "Other words." });
    const plan = planGeneration(root, crs, { owner: true });
    expect(row(plan.yaml, "intent")).toEqual({ purpose: "Other words.", serves: ["everyone"] });
    expect(row(plan.yaml, "preset") as unknown).toBe("operate");
    expect(plan.checks.named).toContainEqual(["bun", "test"]);
    expect(plan.checks.required).toEqual([["make", "check"]]);
  });

  test("another repository moves where it publishes, and never whether it asks first", () => {
    const at = (repo: string) => `github:${repo}`;
    const [old, next] = [at("acme/widgets"), at("acme/gadgets")];
    for (const [agreed, after] of [
      [null, null],
      [{ policy: "ask" }, { policy: "ask" }],
      [
        { policy: "ask", destinations: [old] },
        { policy: "ask", destinations: [next] },
      ],
      [{ destinations: [old, at("acme/docs")] }, { destinations: [next, at("acme/docs")] }],
      [
        { policy: "auto", destinations: [old] },
        { policy: "auto", destinations: [next] },
      ],
    ] as const) {
      const { root, crs } = started("maintain-project");
      answerQuestion(root, crs, "checks", { answer: "bun test" });
      editAgreement(root, crs, { preset: "operate", rows: { publish: agreed } });
      const publish = () => row(planGeneration(root, crs, { owner: true }).yaml, "publish");
      const before = publish();
      // The same repository again moves nothing.
      answerQuestion(root, crs, "repo", { answer: "acme/widgets" });
      expect(publish()).toEqual(before);
      answerQuestion(root, crs, "repo", { answer: "acme/gadgets" });
      expect([agreed, publish() ?? null]).toEqual([agreed, after]);
      expect(readAgreement(root, crs).value.rows?.publish).toEqual(after);
    }
  });

  test("with the repository taken back, a place that asked first still asks", () => {
    for (const [agreed, after] of [
      [{ policy: "ask", destinations: ["github:acme/widgets"] }, { policy: "ask" }],
      [{ destinations: ["github:acme/widgets"] }, null],
      [{ policy: "auto", destinations: ["github:acme/widgets"] }, undefined],
    ] as const) {
      const { root, crs } = started("maintain-project");
      editAgreement(root, crs, { rows: { publish: agreed } });
      answerQuestion(root, crs, "repo", { unknown: true });
      expect([agreed, readAgreement(root, crs).value.rows?.publish]).toEqual([agreed, after]);
    }
  });

  test("another repository keeps the limits on a pull request, and leaves the old one's branch", () => {
    const { root, crs } = started("maintain-project");
    const agreed = bound(["bun", "test"]).project;
    const limits = { require: ["checks", "acceptance"], max_files: 3 };
    editAgreement(root, crs, {
      rows: { checks: { project: { ...agreed, base: "release", pull_requests: limits } } },
    });
    answerQuestion(root, crs, "repo", { answer: "acme/gadgets" });
    const { project } = row(planGeneration(root, crs, { owner: true }).yaml, "checks") as {
      project: Record<string, unknown>;
    };
    expect(project).toMatchObject({ repo: "acme/gadgets", pull_requests: limits });
    expect(project["base"]).toBeUndefined();
  });

  test("not knowing yet takes the agreed one back too", () => {
    const { root, crs } = started("maintain-project");
    answerQuestion(root, crs, "checks", { answer: "npm test" });
    editAgreement(root, crs, { checks: [["bun", "test"]] });
    answerQuestion(root, crs, "checks", { unknown: true });
    expect(checksOf(planGeneration(root, crs, { owner: true }).yaml)).toEqual([]);
    expect(UNKNOWN).toBe("unknown");
  });

  test("what it is for, changed on its own, counts over the agreement's line about it", () => {
    const { root, crs } = started("something-else");
    editAgreement(root, crs, { rows: { intent: { purpose: "Agreed.", serves: ["everyone"] } } });
    editIntent(root, crs, { purpose: "Edited." });
    const { yaml } = planGeneration(root, crs, { owner: true });
    expect(row(yaml, "intent")).toEqual({ purpose: "Edited.", serves: ["everyone"] });
  });

  test("an answer made from an older revision changes neither the answers nor the agreement", () => {
    const { root, crs } = started("something-else");
    editAgreement(root, crs, { rows: { budget: 35 } });
    const before = [readAgreement(root, crs), readIntent(root, crs)];
    expect(() => answerQuestion(root, crs, "budget", { answer: "50" }, { expectedRev: 1 })).toThrow(
      "changed",
    );
    expect([readAgreement(root, crs), readIntent(root, crs)]).toEqual(before);
  });
});
