/**
 * A question and the agreement can set the same thing. The last one said counts, in both
 * orders, and the question says what was agreed to in place of its answer.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { projectAgreement, requiredChecks } from "@crewhaus/control-service/agreement-view";
import { OUTCOMES, type OutcomeId, UNKNOWN } from "./catalog";
import { rowOfQuestion } from "./last-word";
import { planGeneration } from "./plan";
import { type AgreementDraft, readAgreement, readIntent } from "./session/drafts";
import { addToTray, answerQuestion, editAgreement, editIntent, leaveOut } from "./session/steps";
import { openSession, sessionPaths } from "./session/store";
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
      rows: {
        checks: {
          project: {
            ...agreed,
            base: "release",
            server: { api: "https://git.example.com" },
            pull_requests: limits,
          },
        },
      },
    });
    const project = () =>
      row(planGeneration(root, crs, { owner: true }).yaml, "checks")["project"] as Record<
        string,
        unknown
      >;
    answerQuestion(root, crs, "repo", { answer: "acme/gadgets" });
    expect(project()).toMatchObject({ repo: "acme/gadgets", pull_requests: limits });
    expect([project()["base"], project()["server"]]).toEqual([undefined, undefined]);
    // Not knowing yet, however often it is said, names none and keeps them for the next one.
    for (const _ of [1, 2]) {
      answerQuestion(root, crs, "repo", { unknown: true });
      expect(readAgreement(root, crs).value.rows?.checks).toBeUndefined();
      expect(row(planGeneration(root, crs, { owner: true }).yaml, "checks")).toBeNull();
    }
    answerQuestion(root, crs, "repo", { answer: "acme/things" });
    expect(project()).toMatchObject({ repo: "acme/things", pull_requests: limits });
    expect(checksOf(planGeneration(root, crs, { owner: true }).yaml)).toEqual([["bun", "test"]]);
    expect(readAgreement(root, crs).value.unplaced).toBeUndefined();
  });

  test("checks agreed to over an answer say nothing about the repository", () => {
    const { root, crs } = started("maintain-project");
    answerQuestion(root, crs, "checks", { answer: "npm test" });
    editAgreement(root, crs, { rows: { checks: bound(["bun", "test"]) } });
    const { questions } = sessionView(root, crs, ME, { model: null });
    const agreed = (id: string) => questions.find((q) => q.id === id)?.agreed;
    expect(typeof agreed("checks")).toBe("string");
    expect(agreed("repo")).toBeUndefined();
  });

  test("while no repository is named, what is agreed to is kept for the next one", () => {
    const at = (repo: string) => `github:${repo}`;
    const { root, crs } = started("maintain-project");
    editAgreement(root, crs, {
      rows: {
        checks: bound(["bun", "test"]),
        publish: { policy: "auto", destinations: [at("acme/widgets"), at("acme/docs")] },
      },
    });
    answerQuestion(root, crs, "repo", { unknown: true });
    editAgreement(root, crs, { checks: [["make", "check"]] });
    answerQuestion(root, crs, "repo", { answer: "acme/gadgets" });
    const { yaml } = planGeneration(root, crs, { owner: true });
    expect(row(yaml, "checks")["project"]).toMatchObject({
      repo: "acme/gadgets",
      pull_requests: { require: ["checks", "acceptance"] },
    });
    expect(checksOf(yaml)).toEqual([["make", "check"]]);
    expect(row(yaml, "publish")).toEqual({
      policy: "auto",
      destinations: [at("acme/gadgets"), at("acme/docs")],
    });
    // A place agreed to in between counts over the one that was kept.
    answerQuestion(root, crs, "repo", { unknown: true });
    editAgreement(root, crs, { rows: { publish: { policy: "ask" } } });
    answerQuestion(root, crs, "repo", { answer: "acme/widgets" });
    expect(row(planGeneration(root, crs, { owner: true }).yaml, "publish")).toEqual({
      policy: "ask",
    });
  });

  test("a repository added as a source takes what was agreed while none was named", () => {
    const { root, crs } = started("maintain-project");
    const limits = { require: ["checks", "acceptance"], max_files: 3 };
    editAgreement(root, crs, {
      rows: { checks: { project: { ...bound(["bun", "test"]).project, pull_requests: limits } } },
    });
    answerQuestion(root, crs, "repo", { unknown: true });
    addToTray(root, crs, {
      kind: "repo",
      connection: mintId("con"),
      binding: "gadgets",
      provider: "github",
      target: "acme/gadgets",
    });
    expect(row(planGeneration(root, crs, { owner: true }).yaml, "checks")["project"]).toMatchObject(
      { repo: "acme/gadgets", pull_requests: limits },
    );
  });

  /** A hosted repository, added to what the setup reads. */
  const hosted = (root: string, crs: string, repo: string) =>
    addToTray(root, crs, {
      kind: "repo",
      connection: mintId("con"),
      binding: repo.replace("/", "-"),
      provider: "github",
      target: repo,
    });
  const autoAt = (repo: string) => ({ policy: "auto", destinations: [`github:${repo}`] });
  const checksAt = (repo: string, ...checks: string[][]) => ({
    project: { host: "github", repo, checks },
  });
  /** Where the plan checks a pull request, and where it publishes on its own. */
  const places = (root: string, crs: string) => {
    const { yaml } = planGeneration(root, crs, { owner: true });
    const project = row(yaml, "checks")?.["project"] as { repo?: string } | undefined;
    return [project?.repo, row(yaml, "publish")?.["destinations"]];
  };

  test("what waits for the next repository goes on the one agreed to since, and moves with it", () => {
    const { root, crs } = started("maintain-project");
    editAgreement(root, crs, {
      preset: "operate",
      rows: { checks: bound(["bun", "test"]), publish: autoAt("acme/widgets") },
    });
    answerQuestion(root, crs, "repo", { unknown: true });
    editAgreement(root, crs, { rows: { checks: checksAt("acme/things", ["make", "check"]) } });
    answerQuestion(root, crs, "repo", { unknown: true });
    expect(readAgreement(root, crs).value.unplaced).toMatchObject({
      repo: "acme/things",
      publish: autoAt("acme/things"),
    });
    answerQuestion(root, crs, "repo", { answer: "acme/gadgets" });
    expect(places(root, crs)).toEqual(["acme/gadgets", ["github:acme/gadgets"]]);
    expect(checksOf(planGeneration(root, crs, { owner: true }).yaml)).toEqual([["make", "check"]]);
  });

  for (const [name, answered] of [
    ["not asked yet", false],
    ["not known yet", true],
  ] as const) {
    test(`a project named by its source alone moves with that source: the question ${name}`, () => {
      const root = join(realpathSync(mkdtempSync(join(tmpdir(), "creation-tray-"))), "creation");
      ROOTS.push(join(root, ".."));
      const { crs } = openSession({
        root,
        outcome: "maintain-project",
        createdBy: null,
        from: "cli",
      });
      if (answered) answerQuestion(root, crs, "repo", { unknown: true });
      const one = hosted(root, crs, "acme/one");
      editAgreement(root, crs, {
        preset: "operate",
        rows: { checks: checksAt("acme/one", ["bun", "test"]), publish: autoAt("acme/one") },
      });
      expect(places(root, crs)).toEqual(["acme/one", ["github:acme/one"]]);
      // With none named, no row names one, and what was agreed waits.
      leaveOut(root, crs, one.id);
      const waits = readAgreement(root, crs).value;
      expect([waits.rows?.checks, waits.rows?.publish]).toEqual([undefined, undefined]);
      expect(waits.unplaced).toMatchObject({ repo: "acme/one", publish: autoAt("acme/one") });
      const two = hosted(root, crs, "acme/two");
      expect(places(root, crs)).toEqual(["acme/two", ["github:acme/two"]]);
      expect(readAgreement(root, crs).value.unplaced).toBeUndefined();
      // A second one changes nothing until the first is left out, and then it is the project's.
      const { rev } = readAgreement(root, crs);
      hosted(root, crs, "acme/three");
      expect(readAgreement(root, crs).rev).toBe(rev);
      leaveOut(root, crs, two.id);
      expect(places(root, crs)).toEqual(["acme/three", ["github:acme/three"]]);
    });
  }

  test("an answer about the repository holds, whatever is added or left out", () => {
    const { root, crs } = started("maintain-project");
    editAgreement(root, crs, {
      preset: "operate",
      rows: { checks: bound(["bun", "test"]), publish: autoAt("acme/widgets") },
    });
    const { rev } = readAgreement(root, crs);
    const one = hosted(root, crs, "acme/one");
    leaveOut(root, crs, one.id);
    expect(readAgreement(root, crs).rev).toBe(rev);
    expect(places(root, crs)).toEqual(["acme/widgets", ["github:acme/widgets"]]);
  });

  test("a move takes the old server's allowance with it, and a binding for the new place stays whole", () => {
    const { root, crs } = started("maintain-project");
    const project = {
      ...bound(["bun", "test"]).project,
      server: { api: "https://git.example.com" },
      allow_private_target: true,
    };
    editAgreement(root, crs, { rows: { checks: { project } } });
    answerQuestion(root, crs, "repo", { answer: "acme/gadgets" });
    const held = () =>
      (readAgreement(root, crs).value.rows?.checks as Record<string, Record<string, unknown>>)[
        "project"
      ];
    expect(held()).toEqual({ ...bound(["bun", "test"]).project, repo: "acme/gadgets" });
    // Agreed for the repository that is named next: nothing of it changes, its branch neither.
    const next = { ...bound(["bun", "test"]).project, repo: "acme/things", base: "release" };
    editAgreement(root, crs, { rows: { checks: { project: next } } });
    answerQuestion(root, crs, "repo", { answer: "acme/things" });
    expect(held()).toEqual(next);
  });

  /** Two repositories, neither under the name a setup gives its own. */
  const two = {
    docs: { host: "github", repo: "acme/docs", checks: [["make", "docs"]] },
    web: { host: "github", repo: "acme/widgets", checks: [["bun", "test"]] },
  };

  test("with two repositories, the one the question is about is the one that moves", () => {
    const { root, crs } = started("maintain-project");
    editAgreement(root, crs, {
      rows: {
        checks: two,
        publish: { policy: "ask", destinations: ["github:acme/docs", "github:acme/widgets"] },
      },
    });
    answerQuestion(root, crs, "repo", { answer: "acme/gadgets" });
    const { yaml } = planGeneration(root, crs, { owner: true });
    expect(row(yaml, "checks")).toMatchObject({
      docs: { repo: "acme/docs", checks: [["make", "docs"]] },
      web: { repo: "acme/gadgets", checks: [["bun", "test"]] },
    });
    expect(row(yaml, "publish")["destinations"]).toEqual([
      "github:acme/docs",
      "github:acme/gadgets",
    ]);
  });

  test("moved to a repository another one is about, the project's takes its place, and moves on alone", () => {
    const { root, crs } = started("maintain-project");
    editAgreement(root, crs, { rows: { checks: two } });
    answerQuestion(root, crs, "repo", { answer: "acme/docs" });
    const checks = () => row(planGeneration(root, crs, { owner: true }).yaml, "checks");
    expect(checks()).toEqual({ web: { ...two.web, repo: "acme/docs" } });
    answerQuestion(root, crs, "repo", { answer: "acme/things" });
    expect(checks()).toEqual({ web: { ...two.web, repo: "acme/things" } });
  });

  test("with two repositories, a new check is the one's the setup is about", () => {
    const { root, crs } = started("maintain-project");
    editAgreement(root, crs, { rows: { checks: two } });
    const held = () => row(planGeneration(root, crs, { owner: true }).yaml, "checks");
    answerQuestion(root, crs, "checks", { answer: "npm test" });
    expect(held()["web"]).toMatchObject({ repo: "acme/widgets", checks: [["npm", "test"]] });
    editAgreement(root, crs, {
      checks: [
        ["make", "docs"],
        ["make", "check"],
      ],
    });
    expect(held()["web"]).toMatchObject({
      checks: [
        ["make", "docs"],
        ["make", "check"],
      ],
    });
  });

  test("a change that stops part way leaves what was agreed, never an older answer", () => {
    const planned = (root: string, crs: string, id: string) =>
      row(planGeneration(root, crs, { owner: true }).yaml, id) as unknown;
    const cases = [
      {
        outcome: "something-else",
        row: "budget",
        older: (root: string, crs: string) => answerQuestion(root, crs, "budget", { answer: "50" }),
        agree: { rows: { budget: 5 } },
        change: (root: string, crs: string) => answerQuestion(root, crs, "budget", { answer: "3" }),
        writes: ["answers"],
        agreed: 5,
        done: 3,
      },
      {
        outcome: "maintain-project",
        row: "local-checks",
        older: (root: string, crs: string) =>
          answerQuestion(root, crs, "local-checks", { answer: "yes" }),
        agree: { checksOnThisComputer: false },
        change: (root: string, crs: string) =>
          answerQuestion(root, crs, "local-checks", { answer: "no" }),
        writes: ["answers"],
        agreed: null,
        done: null,
      },
      {
        outcome: "something-else",
        row: "intent",
        older: (root: string, crs: string) => editIntent(root, crs, { purpose: "Older." }),
        agree: { rows: { intent: { purpose: "Agreed." } } },
        change: (root: string, crs: string) => editIntent(root, crs, { purpose: "Edited." }),
        writes: ["intent"],
        agreed: { purpose: "Agreed." },
        done: { purpose: "Edited." },
      },
      {
        outcome: "something-else",
        row: "intent",
        older: (root: string, crs: string) => editIntent(root, crs, { purpose: "Older." }),
        agree: { rows: { intent: { purpose: "Agreed." } } },
        change: (root: string, crs: string) =>
          answerQuestion(root, crs, "purpose", { answer: "Answered." }),
        writes: ["answers", "intent"],
        agreed: { purpose: "Agreed." },
        done: { purpose: "Answered." },
      },
    ] as const;
    for (const c of cases) {
      for (const stuck of [...c.writes, "agreement"]) {
        const { root, crs } = started(c.outcome);
        c.older(root, crs);
        editAgreement(root, crs, c.agree);
        expect([c.row, planned(root, crs, c.row)]).toEqual([c.row, c.agreed]);
        // The older draft cannot be kept, so this one is not written.
        const history = join(sessionPaths(root, crs).drafts, "history");
        const at = join(history, stuck);
        rmSync(at, { recursive: true, force: true });
        mkdirSync(history, { recursive: true });
        writeFileSync(at, "");
        expect(() => c.change(root, crs)).toThrow();
        expect([c.row, stuck, planned(root, crs, c.row)]).toEqual([c.row, stuck, c.agreed]);
        rmSync(at);
        c.change(root, crs);
        expect([c.row, stuck, planned(root, crs, c.row)]).toEqual([c.row, stuck, c.done]);
      }
    }
  });

  test("not knowing yet takes the agreed one back too", () => {
    const { root, crs } = started("maintain-project");
    answerQuestion(root, crs, "checks", { answer: "npm test" });
    editAgreement(root, crs, { checks: [["bun", "test"]] });
    answerQuestion(root, crs, "checks", { unknown: true });
    expect(checksOf(planGeneration(root, crs, { owner: true }).yaml)).toEqual([]);
    expect(UNKNOWN).toBe("unknown");
  });

  test("a purpose agreed to over an answer is the only one the harness is told", () => {
    for (const outcome of ["maintain-project", "something-else"] as const) {
      const { root, crs } = started(outcome);
      editAgreement(root, crs, { rows: { intent: { purpose: "Agreed words." } } });
      const { yaml, evals } = planGeneration(root, crs, { owner: true });
      expect(row(yaml, "intent")).toEqual({ purpose: "Agreed words." });
      expect([outcome, yaml.includes("First purpose.")]).toEqual([outcome, false]);
      expect(yaml.split("Agreed words.").length - 1).toBeGreaterThan(1);
      expect(evals.rehearsal.input).toBe("Agreed words.");
      // One no spec takes is still refused by its row's name.
      expect(() =>
        editAgreement(root, crs, { rows: { intent: { purpose: 5, serves: "all" } } }),
      ).toThrow(/^What it is for: |^[A-Z][a-z ]+: Say what it is for/);
    }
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
