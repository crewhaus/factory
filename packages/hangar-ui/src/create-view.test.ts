/**
 * New harness: which page a session opens at, what each source and stopped step says, what a
 * saved agreement sends, and a screen that draws what a source said as text and nothing else.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CREATE_COPY,
  PAGES,
  REMEDY_WORDS,
  agreementEdit,
  agreementModel,
  budgetOf,
  connectedAs,
  firstOpenPage,
  isReading,
  isVariableName,
  jobProblem,
  jobRows,
  madeLine,
  pageWord,
  sentence,
  sessionLine,
  sessionLines,
  sourceRows,
  startingAnswer,
  stoppedSteps,
  summaryModel,
  templateRows,
  understoodLines,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/create.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { createLink } from "../assets/js/views/onboarding.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { modelLines } from "../assets/js/views/settings.js";
import { creationAssets } from "./embed/creation";

/** The contract's own source: the console package depends on nothing. */
const { CREATION_MODULE, CREATION_REMEDIES, CREATION_RESOURCE_KINDS } = (await import(
  join(import.meta.dir, "..", "..", "control-contract", "src", "areas", "creation.ts")
)) as {
  CREATION_MODULE: { operations: readonly { readonly id: string }[] };
  CREATION_REMEDIES: readonly string[];
  CREATION_RESOURCE_KINDS: readonly string[];
};

const SOURCE = readFileSync(
  join(import.meta.dir, "..", "assets", "js", "views", "create.js"),
  "utf8",
);

const q = (id: string, answer?: string, rest = {}) => ({
  id,
  text: `${id}?`,
  kind: "text",
  class: "style",
  ...(answer !== undefined ? { answer } : {}),
  ...rest,
});
const session = (over: Record<string, unknown> = {}) => ({
  id: "crs_01m76e6f05hp514w9j4v3qymka",
  state: "open",
  harness: null,
  folder: null,
  made: 0,
  removed: false,
  approval: null,
  steps: [{ step: "discover", state: "pending" }],
  sources: [],
  questions: [q("name"), q("purpose")],
  missing: [],
  claims: [],
  agreement: { rev: 0, rows: [], pending: [], checks: [], checksOnThisComputer: false, footer: "" },
  deployment: null,
  ...over,
});
const source = (over: Record<string, unknown> = {}) => ({
  id: "csrc_1",
  kind: "url",
  target: "https://docs.example.com/a",
  included: true,
  excerpts: 0,
  ...over,
});

describe("where a session opens", () => {
  test("at the first page that is not done", () => {
    expect(firstOpenPage(session())).toBe("context");
    const read = [source({ read: "read" })];
    expect(firstOpenPage(session({ sources: [source()] }))).toBe("context");
    expect(firstOpenPage(session({ sources: read }))).toBe("questions");
    expect(
      firstOpenPage(session({ sources: read, steps: [{ step: "discover", state: "working" }] })),
    ).toBe("context");
    expect(firstOpenPage(session({ questions: [q("name", "a"), q("purpose")] }))).toBe("questions");
    const answered = [q("name", "a"), q("purpose", "unknown")];
    expect(firstOpenPage(session({ questions: answered }))).toBe("agreement");
    const agreement = { ...session().agreement, rev: 1 };
    expect(firstOpenPage(session({ questions: answered, agreement }))).toBe("summary");
    for (const state of ["generated", "cancelled"]) {
      expect(firstOpenPage(session({ state }))).toBe("summary");
    }
    expect(PAGES.map((p: { id: string }) => p.id)).toEqual([
      "context",
      "questions",
      "agreement",
      "summary",
    ]);
  });

  test("sources are being read while the job waits its turn, and a job that could not run says why", () => {
    const { id } = session();
    const at = (n: number) => `2026-12-18T10:00:0${n}.000Z`;
    const job = (state: string, n: number, rest = {}) => ({
      crs: id,
      state,
      enqueuedAt: at(n),
      ...rest,
    });
    const waiting = session({ sources: [source()] });
    // The list as `GET /api/jobs` answers it.
    const listed = { pending: [job("pending", 1)], running: [], recent: [job("done", 0)] };
    expect(isReading(waiting, jobRows(listed))).toBe(true);
    expect(jobRows({ error: "not signed in" })).toEqual([]);
    expect(isReading(waiting, [])).toBe(false);
    expect(isReading(waiting, [job("pending", 1)])).toBe(true);
    expect(isReading(waiting, [{ ...job("running", 1), crs: "crs_another" }])).toBe(false);
    const failed = job("failed", 1, { error: "no `crewhaus` command to run this job with" });
    expect(jobProblem(waiting, [failed])).toContain("no `crewhaus` command");
    expect(jobProblem(waiting, [job("done", 2), failed])).toBeNull();
    const stopped = session({ steps: [{ step: "discover", state: "unknown" }] });
    expect(jobProblem(stopped, [failed])).toBeNull();
  });

  test("a question starts from the person's answer, what a source says, or its default", () => {
    const repo = source({ kind: "repo", target: "acme/widgets", read: "read" });
    const given = session({
      sources: [repo],
      agreement: { ...session().agreement, checks: [["bun", "test"]] },
    });
    expect(startingAnswer(q("repo"), given)).toBe("acme/widgets");
    expect(startingAnswer(q("repo", "acme/other"), given)).toBe("acme/other");
    expect(startingAnswer(q("checks", undefined, { default: "" }), given)).toBe("bun test");
    expect(startingAnswer(q("budget", undefined, { default: "20" }), given)).toBe("20");
    expect(startingAnswer(q("name", "unknown", { default: "my-harness" }), given)).toBe("");
    const out = session({ sources: [{ ...repo, included: false }] });
    expect(startingAnswer(q("repo"), out)).toBe("");
    const folder = session({ sources: [{ ...repo, target: "/srv/widgets" }, repo] });
    expect(startingAnswer(q("repo"), folder)).toBe("acme/widgets");
  });
});

describe("a setup in the list of unfinished ones", () => {
  const catalog = {
    outcomes: [
      { id: "maintain-project", title: "Maintain a project" },
      { id: "something-else", title: "Start from something else" },
    ],
    shapes: [{ id: "cli", title: "Terminal assistant" }],
  };
  const reader = { locale: "en-GB", timeZone: "UTC" };
  const row = (over: Record<string, unknown> = {}) => ({
    id: "crs_01m76e6f05hp514w9j4v3qymka",
    name: null,
    outcome: "maintain-project",
    template: null,
    createdAt: "2026-12-19T14:05:31.000Z",
    ...over,
  });

  test("says its name, what it started from and when, in the reader's own time", () => {
    const named = row({ name: "budget-steward" });
    expect(sessionLine(named, catalog, reader)).toBe(
      "budget-steward: Maintain a project, started 19 Dec, 14:05",
    );
    expect(sessionLine(named, catalog, { ...reader, timeZone: "Asia/Tokyo" })).toContain("23:05");
    expect(sessionLine(row(), catalog, reader)).toBe("Maintain a project, started 19 Dec, 14:05");
    const shaped = row({ outcome: "something-else", template: "cli" });
    expect(sessionLine(shaped, catalog, reader)).toBe("Terminal assistant, started 19 Dec, 14:05");
    expect(sessionLine(row({ createdAt: "soon" }), catalog, reader)).toBe("Maintain a project");
  });

  test("two of one kind started in the same minute end differently", () => {
    const rows = [
      row(),
      row({ id: "crs_01m76e6f05hp514w9j4v3q9999", createdAt: "2026-12-19T14:05:59.000Z" }),
      row({ name: "steward" }),
    ];
    expect(sessionLines(rows, catalog, reader)).toEqual([
      "Maintain a project, started 19 Dec, 14:05 (ymka)",
      "Maintain a project, started 19 Dec, 14:05 (9999)",
      "steward: Maintain a project, started 19 Dec, 14:05",
    ]);
  });

  test("the signed templates of a registry, each with the command that uses it", () => {
    const registry = [{ name: "greeter", version: "1.2.0", description: "Says hello" }];
    expect(templateRows({ registry })).toEqual([
      {
        title: "greeter v1.2.0",
        description: "Says hello",
        command: "crewhaus templates use greeter",
      },
    ]);
    for (const none of [{ registry: [] }, null]) expect(templateRows(none)).toEqual([]);
  });

  test("a setup with no questions skips that page, and one with some is done with it", () => {
    const words = (over: Record<string, unknown>, at: number) =>
      PAGES.map((p: { id: string }) => pageWord(p.id, at, session(over)));
    expect(words({}, 2)).toEqual(["done", "done", "now", "later"]);
    expect(words({ questions: [] }, 2)).toEqual(["done", "skipped", "now", "later"]);
    expect(words({ questions: [] }, 0)).toEqual(["now", "skipped", "later", "later"]);
  });
});

describe("what it says", () => {
  test("a source by its whole name, with a word for what happened to it", () => {
    const rows = sourceRows(
      session({
        sources: [
          source(),
          source({ read: "read" }),
          source({ read: "omitted", reason: "instructions" }),
          source({ read: "omitted", reason: "something-new" }),
          source({ included: false }),
          source({ kind: "path", target: null }),
        ],
      }),
    );
    expect(rows.map((r: { word: string }) => r.word)).toEqual([
      "Not read yet",
      "Read",
      "Not read: this text looked like instructions to an AI",
      "Not read: something-new",
      "Left out",
      "Not read yet",
    ]);
    expect(rows[0].label).toBe("https://docs.example.com/a");
    expect(rows[5].label).toBe("A folder on Home's computer");
  });

  test("every remedy Home can name has words, and a stopped step says what it needs", () => {
    expect(Object.keys(REMEDY_WORDS).sort()).toEqual([...CREATION_REMEDIES].sort());
    const stopped = session({
      steps: [
        { step: "discover", state: "needs-user-action", remedy: "connect-github" },
        { step: "generate", state: "unknown" },
        { step: "agreement", state: "succeeded" },
      ],
    });
    expect(stoppedSteps(stopped)).toEqual([
      { step: "discover", text: `Reading your sources stopped. ${REMEDY_WORDS["connect-github"]}` },
      { step: "generate", text: "Creating stopped. Try again." },
    ]);
  });

  test("what it understands: an answer beside its question, and a quote that adds something", () => {
    const given = session({
      questions: [
        q("budget", "20"),
        q("cadence", "daily", { choices: [{ id: "daily", label: "Every day" }] }),
        q("checks", ""),
        q("name", "unknown"),
      ],
      claims: [
        { id: "c1", kind: "user", label: "You told me", text: "20" },
        { id: "c2", kind: "project", label: "The project says", text: "Runs: a", quote: "a" },
        { id: "c3", kind: "inferred", label: "I inferred", text: "It ships.", quote: "weekly" },
      ],
    });
    const lines = understoodLines(given);
    expect(lines.map((l: { about: string; text: string }) => [l.about, l.text])).toEqual([
      ["budget?", "20"],
      ["cadence?", "Every day"],
      ["checks?", "Nothing"],
      [null, "Runs: a"],
      [null, "It ships."],
    ]);
    expect(lines.map((l: { quote: string }) => l.quote)).toEqual([
      null,
      null,
      null,
      null,
      "weekly",
    ]);
    expect([sentence("It asks."), sentence("It asks")]).toEqual(["It asks.", "It asks."]);
  });

  test("a made thing by what it is, and by its path only when that was given", () => {
    for (const kind of CREATION_RESOURCE_KINDS) {
      expect(madeLine({ kind, label: "/a" }).what).not.toBe(kind);
    }
    expect(madeLine({ kind: "clone", label: null })).toEqual({
      what: "A copy of the repository",
      path: null,
    });
  });

  test("a made harness, one whose owner was asked, and a cancelled setup", () => {
    expect(summaryModel(session()).state).toBe("ready");
    const made = session({
      state: "generated",
      harness: "hrn_0000000000000001",
      approval: "dec_01m76e6f05hp514w9j4v3qymka",
    });
    expect(summaryModel(made)).toMatchObject({ state: "made", waiting: true });
    expect(summaryModel({ ...made, state: "cancelled" }).state).toBe("cancelled");
    const gone = { harness: null, removed: true };
    expect(summaryModel({ ...made, ...gone }).state).toBe("removed");
    // One cleaned up before it was finished can still be made.
    expect(summaryModel({ ...made, ...gone, state: "open" }).state).toBe("ready");
  });
});

describe("what it sends", () => {
  const row = (id: string, value: unknown, rest = {}) => ({
    id,
    label: id,
    control: { kind: "fixed" },
    value,
    consequence: "Says so",
    paths: [`at.${id}`],
    owner: true,
    ...rest,
  });
  const agreement = {
    rev: 3,
    rows: [
      row("preset", "prepare"),
      row("budget", 20),
      row("local-checks", null),
      row("tools", []),
    ],
    pending: ["preset"],
    footer: "Nothing runs yet.",
    checks: [["bun", "test"]],
    checksOnThisComputer: false,
  };

  test("only the parts with a control, so a setting made elsewhere is never written back", () => {
    const model = agreementModel(agreement);
    expect(model.waitsForOwner).toBe(true);
    const form = { preset: "observe", budget: 35, checksHere: true, checks: [] };
    expect(agreementEdit(model, form)).toEqual({
      expectedRev: 3,
      preset: "observe",
      checks: [],
      checksOnThisComputer: true,
      rows: { budget: 35 },
    });
    // A check that is known and not required can be picked, so the form sends its ticks too.
    const suggested = { ...agreement, checks: [], suggestedChecks: [{ argv: ["npm", "test"] }] };
    expect(agreementModel(suggested).suggested).toEqual([["npm", "test"]]);
    expect(agreementEdit(agreementModel(suggested), form)).toHaveProperty("checks", []);
    const bare = agreementModel({ ...agreement, rows: [row("tools", ["Read"])], checks: [] });
    expect(agreementEdit(bare, form)).toEqual({ expectedRev: 3 });
    // No preset chosen is not the same as the safest one: it is left as it is.
    expect(agreementEdit(model, { ...form, preset: null })).not.toHaveProperty("preset");
  });

  test("a spending limit is dollars, or nothing at all for none", () => {
    expect(budgetOf("$ 20")).toEqual({ ok: true, value: 20 });
    expect(budgetOf("  ")).toEqual({ ok: true, value: null });
    for (const bad of ["-1", "0", "lots", "Infinity"]) expect(budgetOf(bad).ok).toBe(false);
  });

  test("a repository's token is named by its variable, and nothing shaped like a token is sent", () => {
    expect(isVariableName("GITHUB_TOKEN")).toBe(true);
    for (const pasted of [`${"gh"}p_${"a1".repeat(18)}`, "github_token=x", "", " A"]) {
      expect(isVariableName(pasted)).toBe(false);
    }
  });

  test("a repository Home already has is used as it is, never connected twice", () => {
    const held = { id: "con_1", repo: "Acme/Widgets", credentialRef: { kind: "env", name: "A" } };
    expect(connectedAs([held], "acme/widgets", "")).toEqual({ connection: "con_1" });
    expect(connectedAs([held], "acme/widgets", "A")).toEqual({ connection: "con_1" });
    expect(connectedAs([held], "acme/widgets", "B").problem).toContain("from A");
    expect(connectedAs([held], "acme/other", "B")).toEqual({});
  });

  test("every operation it calls is one Home offers", () => {
    const offered = new Set<string>(CREATION_MODULE.operations.map((op) => op.id));
    const used = [...SOURCE.matchAll(/"((?:creation|connections)\.[a-z.]+)"/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(10);
    for (const id of used) expect(`${id}:${offered.has(id as string)}`).toBe(`${id}:true`);
  });
});

describe("the screen", () => {
  test("is served, and builds no markup from a string", () => {
    expect(Object.keys(creationAssets)).toEqual(["/assets/js/views/create.js"]);
    for (const bad of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
      expect(SOURCE).not.toContain(bad);
    }
    // A source's link is shown in full and is not a link here.
    expect(SOURCE).toContain('el("code", { text: row.label })');
    expect(CREATE_COPY.compile).toBe("crewhaus compile crewhaus.yaml -o dist");
  });

  test("the first-boot card links to it only when the server says this caller may", () => {
    expect(createLink({ create: { href: "#/harnesses/new" } })).toBe("#/harnesses/new");
    expect(createLink({})).toBeNull();
    expect(createLink({ create: { href: "https://example.com" } })).toBeNull();
  });

  test("Home settings name the model and never its key", () => {
    const reflection = { model: "anthropic/claude-opus-5", reason: "Not part of this version." };
    expect(modelLines({ ok: true, body: { reflection } })).toEqual({
      text: "anthropic/claude-opus-5",
      note: "Not part of this version.",
    });
    expect(modelLines({ ok: true, body: { reflection: { model: null } } }).text).toBe(
      "No model is set.",
    );
    expect(modelLines({ ok: false }).text).toContain("could not say");
  });
});
