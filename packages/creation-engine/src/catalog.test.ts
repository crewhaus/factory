import { describe, expect, test } from "bun:test";
import { findSunset } from "@crewhaus/cost-tracker/feed";
import { parseSpec } from "@crewhaus/spec";
import {
  type Answers,
  OUTCOMES,
  type OutcomeId,
  RESEARCH_TOOLS,
  answersToEdits,
  catalog,
  questionnaire,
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
    expect(RESEARCH_TOOLS).toEqual(["WebSearch", "WebFetch", "Read", "Write"]);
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

  test("a repository that is not owner/name and a budget that is not positive are left out", () => {
    const edits = answersToEdits("maintain-project", {
      ...ANSWERS["maintain-project"],
      repo: "not a repo",
      budget: "-3",
    });
    expect(edits.some((e) => e.path[0] === "repositories")).toBe(false);
    expect(edits.some((e) => e.path[0] === "budget")).toBe(false);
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
