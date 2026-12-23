import { describe, expect, test } from "bun:test";
import { findSunset } from "@crewhaus/cost-tracker/feed";
import { parseSpec } from "@crewhaus/spec";
import {
  AnswerError,
  type Answers,
  BUDGET_PROBLEM,
  CHECK_PROBLEM,
  OUTCOMES,
  type OutcomeId,
  RESEARCH_TOOLS,
  answersToEdits,
  catalog,
  missingAnswers,
  normalAnswer,
  questionnaire,
  readAnswer,
  shapeFor,
  specFromAnswers,
} from "./catalog";
import { DEFAULT_NEW_HARNESS_MODEL } from "./model";

type Doc = Record<string, unknown>;
const specOf = (yaml: string): Doc => parseSpec(yaml) as unknown as Doc;
const agentOf = (spec: Doc): Doc => spec["agent"] as Doc;
const laneNames = (spec: Doc): unknown =>
  Array.isArray(spec["schedule"])
    ? (spec["schedule"] as Doc[]).map((l) => l["name"])
    : spec["schedule"];

/** A full set of answers for each outcome, with a cadence where it takes one. */
const ANSWERS: Record<OutcomeId, Answers> = {
  "maintain-project": {
    name: "steward",
    purpose: "Keep the dependencies fresh.",
    repo: "acme/widgets",
    checks: "bun test",
    budget: "20",
  },
  "research-topic": { name: "scout", topic: "Solid-state batteries", cadence: "weekly" },
  "help-customers": { name: "helper", purpose: "Billing questions.", where: "slack" },
  "recurring-work": { name: "digest", task: "Summarise the week's issues.", cadence: "weekly" },
  "something-else": { name: "helper", purpose: "Answer questions." },
};

describe("the model a new harness starts on", () => {
  test("is one constant, and every shape seed names it", () => {
    expect(DEFAULT_NEW_HARNESS_MODEL).toBe("claude-opus-5");
    expect(catalog().model).toBe(DEFAULT_NEW_HARNESS_MODEL);
    for (const shape of catalog().shapes) {
      const spec = specOf(shape.seed);
      const model = (agentOf(spec)?.["model"] ?? spec["model"]) as string;
      expect(`${shape.id}:${model}`).toBe(`${shape.id}:${DEFAULT_NEW_HARNESS_MODEL}`);
      const bare = model.includes("/") ? (model.split("/").pop() as string) : model;
      expect(findSunset("anthropic", bare)).toBeUndefined();
    }
  });

  test("offers the five shapes, each a seed its own target accepts", () => {
    expect(catalog().shapes.map((s) => s.id)).toEqual([
      "cli",
      "channel",
      "workflow",
      "graph",
      "crew",
    ]);
    for (const shape of catalog().shapes) expect(specOf(shape.seed)["target"]).toBe(shape.target);
  });

  test("is frozen", () => {
    expect(Object.isFrozen(catalog())).toBe(true);
    expect(Object.isFrozen(catalog().outcomes[0])).toBe(true);
    expect(Object.isFrozen(catalog().outcomes[0]?.questionnaire)).toBe(true);
  });
});

describe("the shape rule", () => {
  test("every outcome that runs continuously makes a shape that takes a schedule, with its lanes", () => {
    const expected: Partial<Record<OutcomeId, readonly string[]>> = {
      "maintain-project": ["discover", "report"],
      "research-topic": ["research", "report"],
      "help-customers": ["digest"],
      "recurring-work": ["weekly"],
    };
    for (const outcome of OUTCOMES) {
      if (!outcome.runsContinuously) continue;
      const { yaml, shape } = specFromAnswers(outcome.id, ANSWERS[outcome.id]);
      expect(["channel", "managed", "batch"]).toContain(shape);
      const spec = specOf(yaml);
      expect(spec["target"]).toBe(shape);
      expect(laneNames(spec)).toEqual(expected[outcome.id] as string[]);
    }
  });

  test("research on a schedule is managed with the research tools; once, it is research with no schedule", () => {
    const scheduled = specOf(specFromAnswers("research-topic", ANSWERS["research-topic"]).yaml);
    expect(scheduled["target"]).toBe("managed");
    expect(agentOf(scheduled)["tools"]).toEqual([...RESEARCH_TOOLS]);
    expect(RESEARCH_TOOLS).toEqual(["webSearch", "webFetch", "read", "write"]);
    const tenants = scheduled["tenants"] as Doc[];
    expect(tenants.map((t) => t["id"])).toEqual(["default"]);

    const once = specOf(
      specFromAnswers("research-topic", { ...ANSWERS["research-topic"], cadence: "once" }).yaml,
    );
    expect(once["target"]).toBe("research");
    expect(once["schedule"]).toBeUndefined();
    expect(once["goal"]).toBe("Solid-state batteries");
  });

  test("recurring work weekly is managed with one named lane at the weekly cron", () => {
    const spec = specOf(specFromAnswers("recurring-work", ANSWERS["recurring-work"]).yaml);
    expect(spec["target"]).toBe("managed");
    expect(spec["schedule"]).toEqual([
      expect.objectContaining({ name: "weekly", kind: "cron", cron: "0 8 * * 1" }),
    ]);
  });

  test("help customers is a channel when Slack is picked, otherwise managed", () => {
    expect(shapeFor("help-customers", { where: "slack" })).toBe("channel");
    expect(shapeFor("help-customers", { where: "api" })).toBe("managed");
    expect(shapeFor("help-customers", { where: "unknown" })).toBe("managed");
  });

  test("something else is a terminal agent with no schedule", () => {
    const spec = specOf(specFromAnswers("something-else", ANSWERS["something-else"]).yaml);
    expect(spec["target"]).toBe("cli");
    expect(spec["schedule"]).toBeUndefined();
  });
});

describe("the questionnaire and its edits", () => {
  test("are deterministic and need no environment", () => {
    const saved = { ...process.env };
    try {
      for (const key of Object.keys(process.env)) delete process.env[key];
      const a = answersToEdits("maintain-project", ANSWERS["maintain-project"]);
      const b = answersToEdits("maintain-project", ANSWERS["maintain-project"]);
      expect(a).toEqual(b);
      expect(specFromAnswers("maintain-project", ANSWERS["maintain-project"]).yaml).toBe(
        specFromAnswers("maintain-project", ANSWERS["maintain-project"]).yaml,
      );
    } finally {
      Object.assign(process.env, saved);
    }
  });

  test("ask only what is still open, in order", () => {
    expect(questionnaire("research-topic", {}).map((q) => q.id)).toEqual([
      "name",
      "topic",
      "cadence",
      "budget",
    ]);
    expect(questionnaire("research-topic", { name: "x", topic: "y" }).map((q) => q.id)).toEqual([
      "cadence",
      "budget",
    ]);
  });

  test("an answer the spec cannot hold names its question, and is never left out", () => {
    for (const [question, answer] of [
      ["name", "steward!"],
      ["purpose", "x".repeat(501)],
      ["repo", "not a repo"],
      ["checks", "npm test && x"],
      ["local-checks", "maybe"],
      ["budget", "-3"],
    ] as const) {
      const answers = { ...ANSWERS["maintain-project"], [question]: answer };
      let thrown: unknown;
      try {
        answersToEdits("maintain-project", answers);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AnswerError);
      expect((thrown as AnswerError).question).toBe(question);
    }
  });

  test("an answer is written in the form the spec takes, however it was typed", () => {
    const spec = specOf(
      specFromAnswers("maintain-project", {
        ...ANSWERS["maintain-project"],
        name: " My Harness ",
        repo: "https://github.com/acme/widgets.git",
        budget: "$50",
      }).yaml,
    );
    expect(spec["name"]).toBe("My Harness");
    expect((spec["budget"] as Doc)["usd"]).toBe(50);
    expect(((spec["repositories"] as Doc)["project"] as Doc)["repo"]).toBe("acme/widgets");
  });

  test("only no answer at all is missing: I don't know yet is an answer, and so is what was found", () => {
    const missing = (answers: Answers, found?: readonly string[]) =>
      missingAnswers("maintain-project", answers, found).map((q) => q.id);
    expect(missing({})).toEqual(["purpose", "repo"]);
    expect(missing({}, ["repo"])).toEqual(["purpose"]);
    expect(missing({ purpose: "unknown", repo: "unknown" })).toEqual([]);
  });

  test("a project without a confirmed check requires the acceptance check only, and still parses", () => {
    const spec = specOf(
      specFromAnswers("maintain-project", { ...ANSWERS["maintain-project"], checks: "" }).yaml,
    );
    const binding = (spec["repositories"] as Doc)["project"] as Doc;
    expect(binding["checks"]).toBeUndefined();
    expect((binding["pull_requests"] as Doc)["require"]).toEqual(["acceptance"]);
  });
});

describe("an answer as a person types it", () => {
  const NAME = "Use letters, digits, spaces, dots, dashes or underscores, like my-helper.";
  const REPO = "Give the repository as owner/name, like acme/budget-app.";
  const LONG = "Keep it to 500 characters.";
  const EMPTY = "Write a few words, or choose I don't know yet.";
  const value = (v: string) => ({ value: v });
  const problem = (p: string) => ({ problem: p });

  test.each([
    ["budget", "$50", value("50")],
    ["budget", "50", value("50")],
    ["budget", " $ 20 ", value("20")],
    ["budget", "12.50", value("12.5")],
    ["budget", "lots", problem(BUDGET_PROBLEM)],
    ["budget", "", problem(BUDGET_PROBLEM)],
    ["budget", "20 dollars", problem(BUDGET_PROBLEM)],
    ["budget", "0", problem(BUDGET_PROBLEM)],
    ["budget", "-3", problem(BUDGET_PROBLEM)],
    ["budget", "1e3", problem(BUDGET_PROBLEM)],
    ["budget", "1.234", problem(BUDGET_PROBLEM)],
    ["repo", "acme/widgets", value("acme/widgets")],
    ["repo", "github.com/acme/widgets", value("acme/widgets")],
    ["repo", "http://github.com/acme/widgets/", value("acme/widgets")],
    ["repo", "https://www.github.com/acme/widgets.git", value("acme/widgets")],
    ["repo", "https://github.com/acme/widgets/tree/main/src?tab=a#readme", value("acme/widgets")],
    ["repo", "git@github.com:acme/widgets.git", value("acme/widgets")],
    ["repo", "acme/site.github.io", value("acme/site.github.io")],
    ["repo", "acme", problem(REPO)],
    ["repo", "", problem(REPO)],
    ["repo", "acme/..", problem(REPO)],
    ["repo", "https://example.com/acme/widgets", problem(REPO)],
    ["repo", "https://github.com.example.com/acme/widgets", problem(REPO)],
    ["repo", "https://github.com/acme", problem(REPO)],
    ["name", "My Harness", value("My Harness")],
    ["name", "  team: helper_2.0 ", value("team: helper_2.0")],
    ["name", "My Harness!", problem(NAME)],
    ["name", "", problem(NAME)],
    ["name", "---", problem(NAME)],
    ["name", "a".repeat(80), value("a".repeat(80))],
    ["name", "a".repeat(81), problem(NAME)],
    ["purpose", " Keep it fresh. ", value("Keep it fresh.")],
    ["purpose", "x".repeat(500), value("x".repeat(500))],
    ["purpose", "x".repeat(501), problem(LONG)],
    ["topic", "x".repeat(501), problem(LONG)],
    ["task", "x".repeat(501), problem(LONG)],
    ["purpose", "  ", problem(EMPTY)],
    ["checks", "", value("")],
    ["checks", "npm test", value("npm test")],
    ["checks", "./scripts/check.sh --all", value("./scripts/check.sh --all")],
    ["checks", "npm test && x", problem(CHECK_PROBLEM)],
    ["checks", "npm test -- 'a b'", problem(CHECK_PROBLEM)],
    ["checks", "npm test\nrm x", problem(CHECK_PROBLEM)],
    ["checks", "echo $(id)", problem(CHECK_PROBLEM)],
    ["checks", "bash -c test", problem(CHECK_PROBLEM)],
    ["checks", "/usr/bin/make", problem(CHECK_PROBLEM)],
  ] as const)("%s: %j", (question, text, expected) => {
    expect(normalAnswer(question, text) as unknown).toEqual(expected);
  });

  test("the name question shows the rule a name is held to", () => {
    expect(questionnaire("something-else", {}).find((q) => q.id === "name")?.hint).toBe(NAME);
  });

  test("words are read by the kind of question they answer", () => {
    const of = (id: string) => {
      const q = OUTCOMES.flatMap((o) => o.questionnaire).find((x) => x.id === id);
      if (q === undefined) throw new Error(id);
      return q;
    };
    expect(readAnswer(of("cadence"), "weekly")).toEqual({ value: "weekly" });
    expect(readAnswer(of("cadence"), "yearly")).toHaveProperty("problem");
    expect(readAnswer(of("local-checks"), "yes")).toEqual({ value: "yes" });
    expect(readAnswer(of("local-checks"), "sure")).toHaveProperty("problem");
    expect(readAnswer(of("budget"), "$50")).toEqual({ value: "50" });
    expect(readAnswer(of("budget"), "unknown")).toEqual({ value: "unknown" });
  });
});
