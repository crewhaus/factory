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
  firstOpenPage,
  sourceRows,
  startingAnswer,
  stoppedSteps,
  summaryModel,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/create.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { createLink } from "../assets/js/views/onboarding.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { modelLines } from "../assets/js/views/settings.js";
import { creationAssets } from "./embed/creation";

/** The contract's own source: the console package depends on nothing. */
const { CREATION_MODULE, CREATION_REMEDIES } = (await import(
  join(import.meta.dir, "..", "..", "control-contract", "src", "areas", "creation.ts")
)) as {
  CREATION_MODULE: { operations: readonly { readonly id: string }[] };
  CREATION_REMEDIES: readonly string[];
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
      { step: "discover", text: "Reading your sources stopped. Connect GitHub, then try again." },
      { step: "generate", text: "Creating stopped. Try again." },
    ]);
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
