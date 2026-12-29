/**
 * New harness: which page a session opens at, what each source and stopped step says, what a
 * saved agreement sends, and a screen that draws what a source said as text and nothing else.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
import {
  CREATE_COPY,
  PAGES,
  REMEDY_WORDS,
  afterReading,
  agreementEdit,
  agreementModel,
  answerTooLong,
  budgetOf,
  connectedAs,
  firstOpenPage,
  isReading,
  isRepository,
  isVariableName,
  jobProblem,
  jobRows,
  madeLine,
  pageWord,
  projectCommands,
  refusesInput,
  renderCreate,
  repositoryNamed,
  sentence,
  sessionLine,
  sessionLines,
  sourceRows,
  startingAnswer,
  stoppedSteps,
  stuckQuestion,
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

type Operation = {
  readonly id: string;
  readonly method: string;
  readonly path: string;
  readonly rawBody?: { readonly maxBytes: number };
};

/** The contract's own source: the console package depends on nothing. */
const { CREATION_MODULE, CREATION_REMEDIES, CREATION_RESOURCE_KINDS, CREATION_UPLOAD_MAX_BYTES } =
  (await import(
    join(import.meta.dir, "..", "..", "control-contract", "src", "areas", "creation.ts")
  )) as {
    CREATION_MODULE: { operations: readonly Operation[] };
    CREATION_UPLOAD_MAX_BYTES: number;
    CREATION_REMEDIES: readonly string[];
    CREATION_RESOURCE_KINDS: readonly string[];
  };

/** The engine Home answers with, from its source too: what a saved form does to a real plan. */
type Agreed = Record<string, unknown>;
const engineAt = (...path: string[]) =>
  import(join(import.meta.dir, "..", "..", "creation-engine", "src", ...path));
const { normalAnswer } = (await engineAt("catalog.ts")) as {
  normalAnswer: (question: string, text: string) => { value?: string; problem?: string };
};
const { planGeneration } = (await engineAt("plan.ts")) as {
  planGeneration: (root: string, crs: string, opts: { owner: boolean }) => { chosen: unknown };
};
const { sessionView } = (await engineAt("view.ts")) as {
  sessionView: (
    root: string,
    crs: string,
    viewer: object,
    opts: object,
  ) => Record<string, unknown> & { agreement: Agreed; sources: object[] };
};
const { openSession } = (await engineAt("session", "store.ts")) as {
  openSession: (opts: object) => { crs: string };
};
const { runCreationJob } = (await engineAt("session", "jobs.ts")) as {
  runCreationJob: (root: string, crs: string, job: string, deps: object) => Promise<unknown>;
};
const { addToTray, answerQuestion, editAgreement } = (await engineAt("session", "steps.ts")) as {
  addToTray: (root: string, crs: string, source: object, opts: object) => { id: string };
  answerQuestion: (root: string, crs: string, id: string, answer: object) => unknown;
  editAgreement: (root: string, crs: string, draft: Agreed, opts: object) => unknown;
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
  kept: [],
  problem: null,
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
      "build",
      "activate",
    ]);
  });

  test("a made one at its summary until its build was begun, then where it stopped", () => {
    const built = { build: null, rehearsal: null };
    const made = (over: object) => session({ state: "generated", built, ...over });
    const build = { deployment: "dep_1", state: "prepared", stale: false };
    for (const [over, page] of [
      [{ next: "build" }, "summary"],
      [{ next: "build", steps: [{ step: "build", state: "working" }] }, "build"],
      [{ next: "rehearse", built: { ...built, build } }, "build"],
      [{ next: "activate", built: { ...built, build } }, "activate"],
      [{ state: "ready", next: "build", built: { ...built, build } }, "build"],
      [{ state: "activated", next: null, built: { ...built, build } }, "activate"],
      [{ state: "activated", next: null, built: null }, "summary"],
      [{ state: "cancelled", next: null, built: { ...built, build } }, "summary"],
      [{ removed: true, next: null, built: { ...built, build } }, "summary"],
    ] as const) {
      expect([over, firstOpenPage(made(over))]).toEqual([over, page]);
    }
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
    const found = [
      { argv: ["npm", "test"], from: "project" },
      { argv: ["make", "check"], from: "you" },
    ];
    const given = session({
      sources: [repo],
      agreement: { ...session().agreement, checks: [["bun", "test"]], suggestedChecks: found },
    });
    expect(startingAnswer(q("repo"), given)).toBe("acme/widgets");
    expect(startingAnswer(q("repo", "acme/other"), given)).toBe("acme/other");
    // Which command has to pass is the person's to say: the project's is only offered.
    expect(startingAnswer(q("checks", undefined, { default: "" }), given)).toBe("");
    expect(projectCommands(given)).toEqual(["npm test"]);
    expect(projectCommands(session({ agreement: null }))).toEqual([]);
    expect(startingAnswer(q("budget", undefined, { default: "20" }), given)).toBe("20");
    expect(startingAnswer(q("name", "unknown", { default: "my-harness" }), given)).toBe("");
    const out = session({ sources: [{ ...repo, included: false }] });
    expect(startingAnswer(q("repo"), out)).toBe("");
    const folder = session({ sources: [{ ...repo, target: "/srv/widgets" }, repo] });
    expect(startingAnswer(q("repo"), folder)).toBe("acme/widgets");
  });
});

describe("a setup no harness can be made from", () => {
  const stuck = (over = {}) =>
    session({
      questions: [q("name", "steward"), q("repo", "nowhere"), q("budget", "20")],
      agreement: null,
      problem: { question: "repo", message: "Give the repository as owner/name." },
      ...over,
    });

  test("goes back to the question Home names, else to the last, once the others are answered", () => {
    const message = "Give the repository as owner/name.";
    expect(stuckQuestion(stuck())).toEqual({ at: 1, message });
    expect(firstOpenPage(stuck())).toBe("questions");
    const unnamed = { question: null, message: "These settings do not make a working harness." };
    expect(stuckQuestion(stuck({ problem: unnamed }))).toEqual({ at: 2, message: unnamed.message });
    // A question with no answer comes before what nobody is named for.
    const open = [q("name", "steward"), q("repo", "nowhere"), q("budget")];
    expect(stuckQuestion(stuck({ questions: open, problem: unnamed }))).toBeNull();
    expect(stuckQuestion(stuck({ questions: open }))).toEqual({ at: 1, message });
    expect(stuckQuestion(stuck({ questions: [] }))).toBeNull();
    expect(stuckQuestion(stuck({ state: "cancelled" }))).toBeNull();
    expect(stuckQuestion(session())).toBeNull();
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
    expect(words({}, 2)).toEqual(["done", "done", "now", "later", "later", "later"]);
    expect(words({ questions: [] }, 2)).toEqual([
      "done",
      "skipped",
      "now",
      "later",
      "later",
      "later",
    ]);
    expect(words({ questions: [] }, 0)).toEqual([
      "now",
      "skipped",
      "later",
      "later",
      "later",
      "later",
    ]);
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
      agreement: { ...session().agreement, pending: ["publish"] },
    });
    expect(summaryModel(made)).toMatchObject({ state: "made", request: made.approval });
    // Once the owner answered, nobody is waited for.
    expect(summaryModel({ ...made, agreement: session().agreement }).request).toBeNull();
    expect(summaryModel({ ...made, made: 3 }).removable).toBe(true);
    expect(summaryModel(made).removable).toBe(false);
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

  const form = { preset: "observe", budget: 35, checksHere: true, checks: [] as string[][] };
  const drawn = { preset: "prepare", budget: 20, checksHere: false, checks: [["bun", "test"]] };

  test("only what was changed, so a setting made elsewhere is never written back", () => {
    const model = agreementModel(agreement);
    expect(model.waitsForOwner).toBe(true);
    expect(agreementEdit(model, form)).toEqual({
      expectedRev: 3,
      preset: "observe",
      checks: [],
      checksOnThisComputer: true,
      rows: { budget: 35 },
    });
    expect(agreementEdit(model, drawn)).toBeNull();
    for (const [change, sent] of [
      [{ preset: "operate" }, { preset: "operate" }],
      [{ budget: null }, { rows: { budget: null } }],
      [{ checks: [] }, { checks: [] }],
      [{ checksHere: true }, { checksOnThisComputer: true }],
    ]) {
      expect(agreementEdit(model, { ...drawn, ...change })).toEqual({ expectedRev: 3, ...sent });
    }
    const bare = agreementModel({ ...agreement, rows: [row("tools", ["Read"])] });
    expect(agreementEdit(bare, { ...form, checks: drawn.checks })).toBeNull();
    // No preset chosen is not the same as the safest one: it is left as it is.
    expect(agreementEdit(model, { ...form, preset: null })).not.toHaveProperty("preset");
  });

  test("a first agreement is sent as it stands, with the preset that is shown", () => {
    const model = agreementModel({ ...agreement, rev: 0 });
    expect(agreementEdit(model, drawn)).toEqual({ expectedRev: 0, preset: "prepare" });
  });

  test("a check that is known and not required names where it is from, and is sent once picked", () => {
    const model = agreementModel(
      {
        ...agreement,
        suggestedChecks: [
          { argv: ["npm", "test"], from: "project", source: "csrc_1" },
          { argv: ["npm", "run", "lint"], from: "project" },
          { argv: ["make", "check"], from: "you" },
        ],
      },
      [source({ kind: "repo", target: "acme/widgets" })],
    );
    expect(model.suggested).toEqual([
      { argv: ["npm", "test"], from: "From acme/widgets." },
      { argv: ["npm", "run", "lint"], from: "From the project." },
      { argv: ["make", "check"], from: "You named this one before." },
    ]);
    const checks = [["bun", "test"], model.suggested[0].argv];
    expect(agreementEdit(model, { ...drawn, checks })).toEqual({ expectedRev: 3, checks });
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

  test("a repository pasted as its address or its clone link is its owner/name, as Home reads it", () => {
    for (const typed of [
      "https://github.com/acme/budget-app",
      "http://www.github.com/acme/budget-app.git",
      "github.com/acme/budget-app/tree/main?tab=readme",
      "git@github.com:acme/budget-app.git",
      "acme/budget-app",
    ]) {
      expect(repositoryNamed(typed)).toBe("acme/budget-app");
      expect(normalAnswer("repo", typed)).toEqual({ value: "acme/budget-app" });
    }
    // Anything else goes as it was typed, and Home says what is wrong with it.
    expect(repositoryNamed("https://gitlab.com/a/b")).toBe("https://gitlab.com/a/b");
  });

  test("a repository Home already has is used as it is, never connected twice", () => {
    const held = { id: "con_1", repo: "Acme/Widgets", credentialRef: { kind: "env", name: "A" } };
    expect(connectedAs([held], "acme/widgets", "")).toEqual({ connection: "con_1" });
    expect(connectedAs([held], "acme/widgets", "A")).toEqual({ connection: "con_1" });
    expect(connectedAs([held], "acme/widgets", "B").problem).toContain("from A");
    expect(connectedAs([held], "acme/other", "B")).toEqual({});
  });

  test("a repository's name is the one on GitHub's own server, whichever was added last", () => {
    const env = { kind: "env", name: "A" };
    const own = { id: "con_own", repo: "acme/widgets", credentialRef: env };
    const other = { ...own, id: "con_other", server: "https://ghe.example.com" };
    for (const items of [
      [own, other],
      [other, own],
    ]) {
      expect(connectedAs(items, "acme/widgets", "A")).toEqual({ connection: "con_own" });
    }
    // The only one there is, so Home says why a setup cannot use it, whatever was typed.
    for (const variable of ["", "A", "B"]) {
      expect(connectedAs([other], "acme/widgets", variable)).toEqual({ connection: "con_other" });
    }
  });

  test("a repository a GitHub App reaches is never one to disconnect: Home says why it is not read", () => {
    const credentialRef = { kind: "installation", connection: "con_2", repoId: 7 };
    const byApp = { id: "con_app", repo: "acme/widgets", credentialRef };
    for (const variable of ["", "GITHUB_TOKEN"]) {
      expect(connectedAs([byApp], "acme/widgets", variable)).toEqual({ connection: "con_app" });
      const other = { ...byApp, id: "con_other", server: "https://ghe.example.com" };
      expect(connectedAs([other, byApp], "acme/widgets", variable)).toEqual({
        connection: "con_app",
      });
    }
    const env = { id: "con_env", repo: "acme/widgets", credentialRef: { kind: "env", name: "A" } };
    expect(connectedAs([byApp, env], "acme/widgets", "A")).toEqual({ connection: "con_env" });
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
    expect(Object.keys(creationAssets)).toContain("/assets/js/views/create.js");
    for (const bad of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
      expect(SOURCE).not.toContain(bad);
    }
    // A source's link is shown in full and is not a link here.
    expect(SOURCE).toContain('el("code", { text: row.label })');
  });

  test("the first-boot card links to it only when the server says this caller may", () => {
    expect(createLink({ create: { href: "#/harnesses/new" } })).toBe("#/harnesses/new");
    expect(createLink({})).toBeNull();
    expect(createLink({ create: { href: "https://example.com" } })).toBeNull();
  });

  test("the files field names every kind of document Home has a reader for", async () => {
    const { PROJECT_PARSERS } = (await import(
      join(import.meta.dir, "..", "..", "tool-project", "src", "repo-discovery", "parsers.ts")
    )) as { PROJECT_PARSERS: ReadonlyMap<string, unknown> };
    expect(PROJECT_PARSERS.size).toBeGreaterThan(0);
    for (const ext of PROJECT_PARSERS.keys()) {
      expect(CREATE_COPY.picked.toLowerCase()).toContain(ext === ".pdf" ? "pdf" : ext);
    }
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

// ---------------------------------------------------------------------------
// The screen itself, over just enough DOM to follow focus and what is said
// ---------------------------------------------------------------------------

/** A node that knows where focus is, and loses it as a browser does when it is taken away. */
class FakeNode {
  readonly children: FakeNode[] = [];
  readonly attrs: Record<string, string> = {};
  readonly listeners: Record<string, Array<(event: unknown) => unknown>> = {};
  readonly dataset: Record<string, string> = {};
  readonly style = { setProperty: (): void => undefined };
  className = "";
  ownText = "";
  value = "";
  checked = false;
  hidden = false;
  files: FakeFile[] = [];
  parentNode: FakeNode | null = null;
  constructor(readonly tag: string) {}
  get id(): string {
    return this.attrs["id"] ?? "";
  }
  set id(value: string) {
    this.attrs["id"] = value;
  }
  contains(node: FakeNode): boolean {
    for (let at: FakeNode | null = node; at !== null; at = at.parentNode) {
      if (at === this) return true;
    }
    return false;
  }
  get isConnected(): boolean {
    return fakeBody.contains(this);
  }
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    for (const child of [...this.children]) this.removeChild(child);
    this.ownText = value;
    if (this.attrs["data-live"] !== undefined && value !== "") writes.push(value);
  }
  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  get tagName(): string {
    return this.tag.toUpperCase();
  }
  querySelectorAll(tagName: string): readonly FakeNode[] {
    return under(this).filter((n) => n.tag === tagName);
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
    if (name === "checked") this.checked = true;
    if (name === "hidden") this.hidden = true;
    if (name === "value") this.value = value;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  removeAttribute(name: string): void {
    delete this.attrs[name];
  }
  addEventListener(name: string, fn: (event: unknown) => unknown): void {
    this.listeners[name] = [...(this.listeners[name] ?? []), fn];
  }
  appendChild(child: FakeNode): FakeNode {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child: FakeNode): void {
    const on = fakeDocument.activeElement;
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = null;
    if (child.contains(on)) fakeDocument.activeElement = fakeBody;
  }
  replaceWith(next: FakeNode): void {
    const parent = this.parentNode as FakeNode;
    const at = parent.children.indexOf(this);
    parent.removeChild(this);
    parent.children.splice(at, 0, next);
    next.parentNode = parent;
  }
  focus(): void {
    if (!this.isConnected) return;
    fakeDocument.activeElement = this;
    focuses.push(this.id);
  }
  fire(name: string, event: object = {}): void {
    const given = { preventDefault: () => {}, stopPropagation: () => {}, ...event };
    for (const fn of this.listeners[name] ?? []) void fn(given);
  }
  click(): void {
    this.fire("click");
  }
}

type FakeFile = { readonly name: string; readonly size: number };
const fakeBody = new FakeNode("body");
/** Every text a live region was given, one for each time: the same words twice are two. */
let writes: string[] = [];
/** Every control that was given focus, in order: a page that is drawn twice gives it twice. */
let focuses: string[] = [];
/** Every node under `node`, in document order. */
const under = (node: FakeNode): FakeNode[] =>
  node.children.flatMap((child) => [child, ...under(child)]);
const fakeDocument = {
  activeElement: fakeBody as FakeNode,
  body: fakeBody,
  createElement: (tag: string) => new FakeNode(tag),
  createTextNode: (value: string) => {
    const node = new FakeNode("#text");
    node.ownText = value;
    return node;
  },
  getElementById: (id: string) => under(fakeBody).find((n) => n.id === id) ?? null,
  querySelectorAll: (): FakeNode[] => [],
};

type Answer = { readonly status: number; readonly body: object };
type Sent = {
  readonly id: string;
  readonly params: Record<string, string>;
  readonly body: Record<string, unknown>;
  readonly file?: FakeFile;
};
const ok = (body: object = {}): Answer => ({ status: 200, body });
const refused = (status: number, reason: string, message: string, details = {}): Answer => ({
  status,
  body: { error: { code: status === 409 ? "conflict" : "invalid", reason, message, details } },
});

describe("the screen, used", () => {
  const g = globalThis as Record<string, unknown>;
  const names = ["document", "Node", "fetch", "window"] as const;
  const before = Object.fromEntries(names.map((name) => [name, g[name]]));
  /** The session Home keeps, the jobs it lists, and what it answers to one command. */
  let held: ReturnType<typeof session>;
  let jobs: object[] = [];
  let [looks, lookFails, jobsFail] = [0, false, false];
  /** What Home calls a look at the session that fails. */
  let lost = "unavailable";
  let catalog: object = {};
  let on: Record<string, (sent: Sent) => Answer | Promise<Answer>> = {};
  let sent: Sent[] = [];
  /** What each live region was told, in order. */
  let said: { polite: string[]; assertive: string[] };
  let wait: { mockRestore(): void };

  const table = CREATION_MODULE.operations.map(({ id, method, path, rawBody }) => ({
    id,
    method,
    path,
    ...(rawBody !== undefined ? { rawBody } : {}),
  }));
  const matched = (method: string, path: string) => {
    for (const op of table) {
      const shape = op.path.replace(/\{(\w+)\}/g, "(?<$1>[^/]+)");
      const found = op.method === method ? new RegExp(`^${shape}$`).exec(path) : null;
      if (found !== null) return { id: op.id, params: { ...found.groups } };
    }
    throw new Error(`no operation answers ${method} ${path}`);
  };

  const home = async (path: string, init: RequestInit = {}): Promise<Response> => {
    if (path === "/api/v1") return Response.json({ operations: table });
    if (path === "/api/jobs") {
      if (jobsFail) return Response.json({ error: "no" }, { status: 503 });
      return Response.json({ pending: jobs, running: [], recent: [] });
    }
    const { id, params } = matched(init.method ?? "GET", path);
    if (id === "creation.get") {
      looks += 1;
      const error = { code: lost, message: "Home could not be reached." };
      const status = lost === "not_found" ? 404 : 503;
      return lookFails ? Response.json({ error }, { status }) : Response.json({ session: held });
    }
    if (id === "connections.list" && on[id] === undefined) return Response.json({ items: [] });
    if (id === "creation.catalog") return Response.json(catalog);
    if (id === "creation.list") return Response.json({ items: [] });
    const body = init.body as unknown;
    const one: Sent = {
      id,
      params,
      body: typeof body === "string" ? JSON.parse(body) : {},
      ...(typeof body === "object" && body !== null ? { file: body as FakeFile } : {}),
    };
    sent.push(one);
    const answer = (await on[id]?.(one)) ?? ok();
    return Response.json(answer.body, { status: answer.status });
  };

  beforeAll(() => {
    g["document"] = fakeDocument;
    g["Node"] = FakeNode;
    g["fetch"] = home;
    g["window"] = { history: { state: null, replaceState: () => {} } };
    const real = globalThis.setTimeout;
    // The page looks again after a while and speaks on a later task: here, both at once.
    wait = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) =>
      real(fn, 0)) as unknown as typeof setTimeout);
  });
  afterAll(() => {
    wait.mockRestore();
    // Taken off the page, the live regions are made anew for whoever speaks next.
    fakeBody.textContent = "";
    for (const name of names) {
      if (before[name] === undefined) Reflect.deleteProperty(g, name);
      else g[name] = before[name];
    }
  });
  let shown: AbortController | undefined;
  beforeEach(() => {
    resetDiscovery();
    fakeBody.textContent = "";
    fakeDocument.activeElement = fakeBody;
    held = session();
    [jobs, on, sent, said] = [[], {}, [], { polite: [], assertive: [] }];
    [looks, lookFails, jobsFail, catalog] = [0, false, false, { outcomes: [], shapes: [] }];
    [lost, writes] = ["unavailable", []];
  });
  // A page left behind stops looking.
  afterEach(() => shown?.abort());

  /** Let every answer arrive and everything waiting to be said be said. */
  const settled = async () => {
    for (let i = 0; i < 12; i += 1) {
      await new Promise((done) => setImmediate(done));
      await new Promise((done) => setTimeout(done, 0));
      for (const which of ["polite", "assertive"] as const) {
        const region = under(fakeBody).find((n) => n.attrs["data-live"] === which);
        const now = region?.textContent ?? "";
        if (now !== "" && now !== said[which].at(-1)) said[which].push(now);
      }
    }
  };
  async function open(over: Record<string, unknown> = {}) {
    held = session(over);
    shown = new AbortController();
    const root = new FakeNode("main");
    fakeBody.appendChild(root);
    await renderCreate(root, { route: { query: { session: held.id } }, signal: shown.signal });
    await settled();
    said = { polite: [], assertive: [] };
    writes = [];
  }
  const find = (id: string) => fakeDocument.getElementById(id) as FakeNode;
  const title = () => under(fakeBody).find((n) => n.tag === "h2")?.textContent;
  const focused = () => fakeDocument.activeElement.id;
  const problem = () => under(fakeBody).find((n) => n.className === "reason") as FakeNode;
  const type = (id: string, text: string) => {
    find(id).value = text;
    find(id).fire("input");
  };
  const press = async (id: string) => {
    find(id).focus();
    find(id).click();
    await settled();
  };
  const enter = async (id: string) => {
    find(id).focus();
    find(id).fire("keydown", { key: "Enter" });
    await settled();
  };
  /** The control is marked, described by its message, in focus, and the message was said. */
  const refusedAt = (id: string, message: string) => {
    const error = find(`${id}-error`);
    expect({ shown: !error.hidden, text: error.textContent }).toEqual({
      shown: true,
      text: message,
    });
    expect(find(id).attrs["aria-describedby"]?.split(" ")).toContain(`${id}-error`);
    expect(said.assertive.at(-1)).toBe(message);
  };
  const read = (over = {}) => source({ read: "read", ...over });

  describe("a refusal is said where it belongs", () => {
    const fields = [
      {
        id: "create-link",
        button: "create-add-link",
        op: "creation.sources.add",
        typed: "not a link",
      },
      {
        id: "create-folder",
        button: "create-add-folder",
        op: "creation.sources.add",
        typed: "notes",
      },
      {
        id: "create-repo",
        button: "create-add-repo",
        op: "connections.repositories.add",
        typed: "acme/nothing",
      },
      { id: "create-variable", button: "create-add-repo", op: null, typed: "not a name" },
      { id: "create-q-name", button: "create-save", op: "creation.answer", typed: "A B" },
    ];
    for (const { id, button, op, typed } of fields) {
      for (const how of ["Enter", "the button"]) {
        test(`${id}, by ${how}`, async () => {
          await open(id === "create-q-name" ? { sources: [read()] } : {});
          const message =
            op === null ? "Give the variable's name, not what it holds." : "Not that.";
          if (op !== null) on[op] = () => refused(400, "session_invalid", message);
          if (id === "create-variable") type("create-repo", "acme/budget-app");
          type(id, typed);
          await (how === "Enter" ? enter(id) : press(button));
          refusedAt(id, message);
          expect(find(id).attrs["aria-invalid"]).toBe("true");
          expect(focused()).toBe(id);
          expect(said.assertive).toEqual([message]);
          expect(sent.map((s) => s.id)).toEqual(op === null ? [] : [op]);
          expect(problem().hidden).toBe(true);
        });
      }
    }

    test("one that is not about what was typed goes to the page, and the field stays as it was", async () => {
      await open();
      const busy = "This setup is busy: reading the sources. Try again when it is done.";
      on["creation.sources.add"] = () => refused(409, "session_busy", busy);
      type("create-link", "https://example.com/");
      await enter("create-link");
      expect(problem().textContent).toBe(`${CREATE_COPY.unreadable}${busy}`);
      expect(find("create-link").attrs["aria-invalid"]).toBeUndefined();
      expect(find("create-link").value).toBe("https://example.com/");
      expect(refusesInput({ status: 503, error: {} })).toBe(false);
      expect(refusesInput({ status: 422, error: { reason: "invalid" } })).toBe(true);
    });

    test("a choice not made is said at the choices, with focus on the first", async () => {
      const choices = [
        { id: "daily", label: "Every day" },
        { id: "weekly", label: "Every week" },
      ];
      await open({
        sources: [read()],
        questions: [q("cadence", undefined, { kind: "choice", choices })],
      });
      await press("create-save");
      refusedAt("create-q-cadence", "Pick one of the choices.");
      expect(find("create-q-cadence").tag).toBe("fieldset");
      expect(focused()).toBe("create-q-cadence-daily");
      expect(sent).toEqual([]);
      // What Home refuses of a choice is said there too, with focus on the one picked.
      on["creation.answer"] = () => refused(400, "session_invalid", "Not that one.");
      const picked = find("create-q-cadence-weekly");
      picked.checked = true;
      picked.fire("change");
      await press("create-save");
      expect(find("create-q-cadence-error").textContent).toBe("Not that one.");
      expect(focused()).toBe("create-q-cadence-weekly");
    });

    test("a spending limit Home refuses is said at the limit", async () => {
      const rows = [{ id: "budget", label: "Spending limit", value: 20, control: {}, paths: [] }];
      const agreement = { ...held.agreement, rows };
      await open({ questions: [q("name", "a")], sources: [read()], agreement });
      expect(title()).toBe("What it may do");
      on["creation.agreement.edit"] = () =>
        refused(400, "session_invalid", "Spending limit: too much.", { field: "budget" });
      type("create-budget", "2000000");
      await press("create-save");
      refusedAt("create-budget", "Spending limit: too much.");
    });
  });

  describe("what was typed stays until it is saved", () => {
    test("a link outlives another add, a source left out and the end of reading", async () => {
      await open({ sources: [source()] });
      type("create-link", "https://example.com/later");
      type("create-folder", "/srv/notes");
      on["connections.repositories.add"] = () => ok({ connection: "con_1" });
      type("create-repo", "acme/budget-app");
      type("create-variable", "BUDGET_HOST");
      await press("create-add-repo");
      expect(sent.map((s) => s.id)).toEqual([
        "connections.repositories.add",
        "creation.sources.add",
      ]);
      expect([find("create-repo").value, find("create-variable").value]).toEqual(["", ""]);
      expect(find("create-link").value).toBe("https://example.com/later");
      await press("create-leave-csrc_1");
      expect(find("create-link").value).toBe("https://example.com/later");
      held = session({ sources: [source()], steps: [{ step: "discover", state: "working" }] });
      await press("create-add-folder");
      expect(find("create-working").textContent).toContain("Working");
      held = session({
        sources: [source()],
        steps: [{ step: "discover", state: "needs-user-action", remedy: "connect-github" }],
      });
      await settled();
      expect(find("create-link").value).toBe("https://example.com/later");
      // Adding the link clears the link, and nothing else.
      type("create-repo", "acme/other");
      await press("create-add-link");
      expect([find("create-link").value, find("create-repo").value]).toEqual(["", "acme/other"]);
    });

    test("an answer outlives Back and Go on, and is forgotten once it is saved", async () => {
      await open({ sources: [read()] });
      type("create-q-name", "my-steward");
      await press("create-back");
      expect(title()).toBe("What it works from");
      await press("create-go");
      expect(find("create-q-name").value).toBe("my-steward");
      on["creation.answer"] = () => {
        held = session({ sources: [read()], questions: [q("name", "steward"), q("purpose")] });
        return ok();
      };
      await press("create-save");
      expect(find("create-q-purpose").tag).toBe("textarea");
      await press("create-back");
      expect(find("create-q-name").value).toBe("steward");
    });

    test("what was typed while a request was on its way is not taken for saved", async () => {
      await open();
      const { promise, resolve } = Promise.withResolvers<Answer>();
      on["creation.sources.add"] = () => promise;
      type("create-link", "https://example.com/a");
      await press("create-add-link");
      type("create-link", "https://example.com/b");
      resolve(ok());
      await settled();
      expect(find("create-link").value).toBe("https://example.com/b");
    });

    test("the folder and the settings not saved yet outlive a page back", async () => {
      const agreement = {
        ...held.agreement,
        rev: 1,
        rows: [
          { id: "preset", label: "How much", value: "prepare", control: {}, paths: [] },
          { id: "budget", label: "Spending limit", value: 20, control: {}, paths: [] },
        ],
        suggestedChecks: [{ argv: ["npm", "test"] }],
      };
      const given = { questions: [q("name", "a")], sources: [read()], agreement };
      await open(given);
      type("create-dir", "/srv/new");
      await press("create-back");
      type("create-budget", "35");
      const box = find("create-check-0");
      box.checked = true;
      box.fire("change");
      await press("create-back");
      await press("create-save");
      expect([find("create-budget").value, find("create-check-0").checked]).toEqual(["35", true]);
      // A limit changed in an answer since is the one shown.
      const rows = [agreement.rows[0], { ...agreement.rows[1], value: 50 }];
      held = session({ ...given, agreement: { ...agreement, rows } });
      await press("create-back");
      await press("create-save");
      expect(find("create-budget").value).toBe("50");
      await press("create-save");
      expect(find("create-dir").value).toBe("/srv/new");
    });

    for (const [id, sentence] of [
      ["create-repo", "Add this repository, or clear it, to go on."],
      ["create-variable", "Add a repository with this variable, or clear it, to go on."],
      ["create-link", "Add this link, or clear it, to go on."],
      ["create-folder", "Add this folder, or clear it, to go on."],
    ] as const) {
      test(`${id}: what was typed and not added keeps the person there`, async () => {
        for (const sources of [[source()], []]) {
          await open({ sources });
          type(id, "something");
          await press("create-go");
          refusedAt(id, sentence);
          expect(focused()).toBe(id);
          expect(title()).toBe("What it works from");
          expect(sent).toEqual([]);
          fakeBody.textContent = "";
        }
      });
    }
  });

  describe("someone who went on while a command runs", () => {
    /** Press `id`, go on to `next` and type there; then Home answers. */
    const wentOn = async (id: string, op: string, next: string, answer: Answer) => {
      const { promise, resolve } = Promise.withResolvers<Answer>();
      on[op] = () => promise;
      await press(id);
      find(next).focus();
      type(next, "typed meanwhile");
      resolve(answer);
      await settled();
    };

    test("keeps their field and what they type when a link is added", async () => {
      await open();
      type("create-link", "https://example.com/a");
      await wentOn("create-add-link", "creation.sources.add", "create-repo", ok());
      expect([focused(), find("create-repo").value]).toEqual(["create-repo", "typed meanwhile"]);
      expect(find("create-link").value).toBe("");
      expect(said.polite.at(-1)).toBe("Added. What it works from.");
    });

    test("hears why a setup cannot use the repository, and nothing is connected again", async () => {
      await open();
      const says = "A setup cannot read a repository connected through the GitHub App yet.";
      const credentialRef = { kind: "installation", connection: "con_2", repoId: 7 };
      on["connections.list"] = () =>
        ok({ items: [{ id: "con_app", repo: "acme/budget-app", credentialRef }] });
      on["creation.sources.add"] = () => refused(400, "session_invalid", says);
      type("create-repo", "acme/budget-app");
      type("create-variable", "GITHUB_TOKEN");
      await press("create-add-repo");
      expect(sent.map((s) => [s.id, s.body])).toEqual([
        ["connections.list", {}],
        ["creation.sources.add", { connection: "con_app" }],
      ]);
      expect(find("create-repo-error").textContent).toContain(says);
      expect(fakeBody.textContent).not.toContain("crewhaus repo remove");
    });

    for (const [what, page, id, op, next, answer, says] of [
      [
        "a repository is refused",
        {},
        "create-add-repo",
        "connections.repositories.add",
        "create-link",
        refused(409, "repository_taken", "Home has that one already."),
        "Home has that one already.",
      ],
      [
        "what can be removed is listed",
        "started",
        "create-undo",
        "creation.cleanup",
        "create-dir",
        ok({ dryRun: true, removed: [{ id: "clone.1", kind: "clone", label: "/x" }], kept: [] }),
        "Made for this setup",
      ],
      [
        "nothing is left to remove",
        "started",
        "create-undo",
        "creation.cleanup",
        "create-dir",
        ok({ dryRun: true, removed: [], kept: [] }),
        "There is nothing left to remove.",
      ],
      [
        "a generate is refused",
        "started",
        "create-it",
        "creation.generate",
        "create-dir",
        refused(422, "invalid", "No such shape."),
        "Not done: No such shape.",
      ],
      [
        "a source is left out",
        { sources: [source()] },
        "create-leave-csrc_1",
        "creation.sources.exclude",
        "create-link",
        ok(),
        "Left out. What it works from.",
      ],
      [
        "the variable is not the one Home reads the token from",
        {},
        "create-add-repo",
        "connections.list",
        "create-link",
        ok({
          items: [
            { id: "con_1", repo: "acme/budget-app", credentialRef: { kind: "env", name: "OTHER" } },
          ],
        }),
        "Home already reads this repository's token from OTHER. Leave this empty to use it.",
      ],
      [
        "Home names no connection",
        {},
        "create-add-repo",
        "connections.repositories.add",
        "create-link",
        ok(),
        "That repository could not be connected.",
      ],
    ] as const) {
      test(`keeps their field and hears it when ${what}`, async () => {
        const started = {
          sources: [read()],
          questions: [q("name", "a")],
          agreement: { ...held.agreement, rev: 1 },
          folder: "/srv/a",
          made: 1,
        };
        await open(page === "started" ? started : page);
        if (id === "create-add-repo") type("create-repo", "acme/budget-app");
        if (op === "connections.list") type("create-variable", "GITHUB_TOKEN");
        await wentOn(id, op, next, answer);
        expect([focused(), find(next).value]).toEqual([next, "typed meanwhile"]);
        expect([...said.polite, ...said.assertive]).toContain(says);
      });
    }

    test("keeps it when a source is left out, and when files are added", async () => {
      await open({ sources: [source()] });
      await wentOn("create-leave-csrc_1", "creation.sources.exclude", "create-link", ok());
      expect([focused(), find("create-link").value]).toEqual(["create-link", "typed meanwhile"]);
      const { promise, resolve } = Promise.withResolvers<Answer>();
      on["creation.uploads.add"] = () => promise;
      find("create-files").focus();
      find("create-files").files = [{ name: "a.md", size: 10 }];
      find("create-files").fire("change");
      await settled();
      find("create-folder").focus();
      resolve(refused(400, "session_invalid", "That is not text."));
      await settled();
      expect(focused()).toBe("create-folder");
      expect(find("create-files-error").textContent).toContain("That is not text.");
      expect(said.assertive.at(-1)).toContain("That is not text.");
    });

    test("keeps it, and hears that the files were added", async () => {
      await open();
      const { promise, resolve } = Promise.withResolvers<Answer>();
      on["creation.uploads.add"] = () => promise;
      find("create-files").focus();
      find("create-files").files = [{ name: "a.md", size: 10 }];
      find("create-files").fire("change");
      await settled();
      find("create-link").focus();
      type("create-link", "typed meanwhile");
      resolve(ok());
      await settled();
      expect([focused(), find("create-link").value]).toEqual(["create-link", "typed meanwhile"]);
      expect(said.polite.at(-1)).toBe("Added. What it works from.");
    });

    test("keeps their place, and hears which question stands in the way", async () => {
      const message = "Give the repository as owner/name.";
      const answers = [q("name", "a"), q("repo", "nowhere")];
      await open({ sources: [read()], questions: [q("name"), q("repo", "nowhere")] });
      on["creation.answer"] = async () => {
        find("create-cancel").focus();
        const problem = { question: "repo", message };
        held = session({ sources: [read()], questions: answers, agreement: null, problem });
        return ok();
      };
      type("create-q-name", "a");
      await press("create-save");
      expect(find("create-q-repo-error").textContent).toBe(message);
      expect(focused()).toBe("create-cancel");
      expect(said.assertive).toEqual([message]);
    });

    test("keeps their place, and hears that the sources are being read", async () => {
      await open({ sources: [source()] });
      on["creation.discover"] = () => {
        find("create-cancel").focus();
        held = session({ sources: [source()], steps: [{ step: "discover", state: "working" }] });
        return ok();
      };
      await press("create-go");
      expect([title(), focused()]).toEqual(["What it works from", "create-cancel"]);
      expect(find("create-working")).not.toBeNull();
      expect(said.polite.at(-1)).toBe("Working: reading your sources");
      expect(writes.filter((text) => text === "Working: reading your sources")).toHaveLength(1);
    });

    test("keeps it when Home refuses what was sent, which is said at its own field", async () => {
      await open();
      type("create-link", "not a link");
      const no = refused(400, "session_invalid", "That is not a link.");
      await wentOn("create-add-link", "creation.sources.add", "create-repo", no);
      expect(focused()).toBe("create-repo");
      expect(find("create-link-error").textContent).toBe("That is not a link.");
      expect(said.assertive).toEqual(["That is not a link."]);
    });

    test("goes to the heading when their control is not on the next page", async () => {
      await open({ sources: [read()] });
      await wentOn("create-save", "creation.answer", "create-q-name", ok());
      held = session({ sources: [read()], questions: [q("name", "a"), q("purpose")] });
      await press("create-save");
      find("create-q-purpose").focus();
      const all = { questions: [q("name", "a"), q("purpose", "b")], sources: [read()] };
      on["creation.answer"] = () => {
        find("create-unknown").focus();
        held = session(all);
        return ok();
      };
      await press("create-save");
      expect([title(), focused()]).toEqual(["What it may do", "create-heading"]);
    });

    test("is not moved from a control outside the page", async () => {
      await open();
      const nav = new FakeNode("a");
      nav.id = "nav-home";
      fakeBody.appendChild(nav);
      on["creation.sources.add"] = () => {
        nav.focus();
        return ok();
      };
      type("create-link", "https://example.com/a");
      await press("create-add-link");
      expect(focused()).toBe("nav-home");
    });
  });

  describe("what cannot be sent is said at its field", () => {
    test("a repository that is no owner/name", async () => {
      for (const typed of ["acme", "https://gitlab.com/a/b", "acme/a b"]) {
        fakeBody.textContent = "";
        await open();
        type("create-repo", typed);
        await press("create-add-repo");
        refusedAt("create-repo", "Give the repository as owner/name, like acme/budget-app.");
        expect([sent, find("create-repo").value]).toEqual([[], typed]);
      }
      expect(["acme/app", "a/.github"].map(isRepository)).toEqual([true, true]);
    });

    test("an answer longer than Home takes, whole and before it is sent", async () => {
      const purpose = { sources: [read()], questions: [q("purpose")] };
      await open(purpose);
      type("create-q-purpose", "a".repeat(501));
      await press("create-save");
      refusedAt("create-q-purpose", "Keep it to 500 characters.");
      expect([sent, find("create-q-purpose").value.length]).toEqual([[], 501]);
      // The page and Home agree on where the limit is, and on its words.
      for (const id of ["purpose", "topic", "task"]) {
        for (const n of [500, 501]) {
          const home = normalAnswer(id, "a".repeat(n)).problem ?? null;
          expect(answerTooLong(id, "a".repeat(n))).toBe(home);
        }
      }
      expect(answerTooLong("name", "a".repeat(2001))).toBe("Keep it to 2000 characters.");
    });

    test("what Home cannot take at all is said in plain words", async () => {
      await open();
      on["creation.sources.add"] = () =>
        refused(400, "body_invalid", "The request body is not what this operation takes.");
      type("create-link", `https://example.com/${"a".repeat(3000)}`);
      await press("create-add-link");
      refusedAt("create-link", CREATE_COPY.notTaken);
    });
  });

  test("each question says its place first, once, and what was agreed over its answer", async () => {
    const agreed = "Asks before it publishes anything";
    const questions = [q("name", "a"), q("repo", "acme/app", { agreed }), q("purpose")];
    await open({ sources: [read()], questions });
    await press("create-back");
    const page = under(fakeBody).find((n) => n.className === "create-page") as FakeNode;
    expect(page.children.slice(0, 2).map((n) => n.textContent)).toEqual([
      "A few questions",
      "Question 2 of 3",
    ]);
    expect(page.textContent).toContain(`Now set on the agreement page: ${agreed}.`);
    expect(said.polite).toEqual(["Question 2 of 3. A few questions."]);
    await press("create-back");
    expect(page.textContent).not.toContain("Now set on the agreement page");
  });

  test("an agreement saved over a later one is not sent again: what is there now is drawn", async () => {
    const at = (rev: number, value: number) => ({
      ...session().agreement,
      rev,
      rows: [{ id: "budget", label: "Spending limit", value, control: {}, paths: [] }],
    });
    const given = { questions: [q("name", "a")], sources: [read()] };
    await open({ ...given, agreement: at(0, 20) });
    on["creation.agreement.edit"] = () => {
      held = session({ ...given, agreement: at(2, 50) });
      return refused(409, "session_conflict", "The agreement changed (it is at revision 2).");
    };
    type("create-budget", "35");
    await press("create-save");
    expect([title(), find("create-budget").value]).toEqual(["What it may do", "50"]);
    expect(problem().textContent).toBe(`${CREATE_COPY.unreadable}${CREATE_COPY.changed}`);
    expect(said.assertive).toEqual([`${CREATE_COPY.unreadable}${CREATE_COPY.changed}`]);
    on["creation.agreement.edit"] = () => ok();
    type("create-budget", "35");
    await press("create-save");
    expect(sent.at(-1)?.body).toMatchObject({ expectedRev: 2, rows: { budget: 35 } });
  });

  test("an agreement refused because the setup ended meanwhile shows that, with nothing to check again", async () => {
    const rows = [{ id: "budget", label: "Spending limit", value: 20, control: {}, paths: [] }];
    const agreement = { ...held.agreement, rows };
    const stuck = {
      questions: [q("name", "nowhere")],
      sources: [read()],
      agreement: null,
      problem: { question: "name", message: "Not that name." },
    };
    for (const [now, shows] of [
      [{ state: "cancelled" }, CREATE_COPY.cancelled],
      [stuck, "A few questions"],
    ] as const) {
      fakeBody.textContent = "";
      await open({ questions: [q("name", "a")], sources: [read()], agreement });
      on["creation.agreement.edit"] = () => {
        held = session(now);
        return refused(409, "session_conflict", "The agreement changed.");
      };
      type("create-budget", "35");
      await press("create-save");
      expect(title()).toBe(shows);
      expect([problem().hidden, problem().textContent]).toEqual([true, ""]);
      expect(writes.join(" ")).not.toContain(CREATE_COPY.changed);
    }
  });

  test("a registry that offers nothing says why, under its own heading", async () => {
    for (const registryReason of ["The registry could not be read.", null]) {
      fakeBody.textContent = "";
      catalog = { outcomes: [], shapes: [], registry: [], registryReason };
      shown = new AbortController();
      const root = new FakeNode("main");
      fakeBody.appendChild(root);
      await renderCreate(root, { route: { query: {} }, signal: shown.signal });
      const part = under(fakeBody).find((n) => n.attrs["aria-label"] === CREATE_COPY.templates);
      expect(part?.textContent).toBe(
        registryReason === null ? undefined : `${CREATE_COPY.templates}${registryReason}`,
      );
    }
  });

  describe("creating", () => {
    const ready = () => ({
      sources: [read()],
      questions: [q("name", "a")],
      agreement: { ...held.agreement, rev: 1 },
    });
    const made = () =>
      session({
        ...ready(),
        state: "generated",
        harness: "hrn_0000000000000001",
        folder: "/srv/a",
      });

    test("a folder that cannot be used is said at the folder, and not once the page is left", async () => {
      await open(ready());
      const message = "Give the harness folder's full path.";
      on["creation.generate"] = () => refused(400, "session_invalid", message, { field: "dir" });
      type("create-dir", "made/here");
      await press("create-it");
      refusedAt("create-dir", message);
      expect(said.assertive).toEqual([message]);
      expect([focused(), problem().hidden]).toEqual(["create-dir", true]);
      // Any other refusal is the page's, and is gone with the page.
      on["creation.generate"] = () => refused(422, "invalid", "No such shape.");
      await press("create-it");
      expect(problem().textContent).toBe(`${CREATE_COPY.unreadable}No such shape.`);
      expect(find("create-dir").attrs["aria-invalid"]).toBeUndefined();
      expect(focused()).toBe("create-it");
      await press("create-back");
      expect([title(), problem().hidden]).toEqual(["What it may do", true]);
    });

    test("one refused after it started shows the way out of its folder, with the refusal still there", async () => {
      await open(ready());
      expect(find("create-undo")).toBeNull();
      on["creation.generate"] = () => {
        held = session({
          ...ready(),
          folder: "/srv/a",
          steps: [{ step: "generate", state: "needs-user-action", remedy: "resolve-conflict" }],
        });
        return refused(409, "spec_exists", "crewhaus.yaml was changed.");
      };
      await press("create-it");
      expect(find("create-undo").textContent).toBe(CREATE_COPY.elsewhere);
      expect(problem().textContent).toBe(`${CREATE_COPY.unreadable}crewhaus.yaml was changed.`);
      expect(focused()).toBe("create-it");
      const why = `${CREATE_COPY.unreadable}crewhaus.yaml was changed.`;
      expect(writes.filter((text) => text === why)).toHaveLength(1);
      // And what stopped is on the page, with its way to try again.
      expect(find("create-retry-generate").parentNode?.textContent).toContain(
        REMEDY_WORDS["resolve-conflict"],
      );
    });

    const startedAt = (over = {}) =>
      session({
        ...ready(),
        folder: "/srv/a",
        steps: [{ step: "generate", state: "needs-user-action", remedy: "resolve-conflict" }],
        ...over,
      });

    test("a refusal leaves what is open, typed and in focus on the page as it is", async () => {
      await open(ready());
      const { promise, resolve } = Promise.withResolvers<Answer>();
      on["creation.generate"] = () => promise;
      await press("create-it");
      await press("create-cancel");
      expect(focused()).toBe("create-keep-going");
      const [heading, group] = [find("create-heading"), find("create-cancelling")];
      held = startedAt();
      resolve(refused(409, "spec_exists", "crewhaus.yaml was changed."));
      await settled();
      expect([find("create-heading"), find("create-cancelling")]).toEqual([heading, group]);
      expect(focused()).toBe("create-keep-going");
      expect(find("create-undo").textContent).toBe(CREATE_COPY.elsewhere);
      expect(under(fakeBody).filter((n) => n.id === "create-retry-generate")).toHaveLength(1);
    });

    test("a refusal keeps the list of what would be removed, with the name typed in it", async () => {
      await open({ ...startedAt({ made: 1 }) });
      const spec = { id: "spec-file.1", kind: "spec-file", label: "/srv/a/x", confirmName: "a" };
      on["creation.cleanup"] = () => ok({ dryRun: true, removed: [spec], kept: [] });
      await press("create-undo");
      const { promise, resolve } = Promise.withResolvers<Answer>();
      on["creation.generate"] = () => promise;
      await press("create-it");
      find("create-confirm").focus();
      type("create-confirm", "a");
      resolve(refused(409, "spec_exists", "crewhaus.yaml was changed."));
      await settled();
      expect([focused(), find("create-confirm").value]).toEqual(["create-confirm", "a"]);
      expect(find("create-undo").textContent).toBe(CREATE_COPY.undo);
      expect(under(fakeBody).filter((n) => n.id === "create-undo")).toHaveLength(1);
      expect(under(fakeBody).filter((n) => n.id === "create-retry-generate")).toHaveLength(1);
    });

    test("one refused after all of it was made turns to the harness, and says nothing failed", async () => {
      await open(ready());
      on["creation.generate"] = () => {
        held = made();
        return refused(503, "not_written", "The receipt could not be kept.");
      };
      await press("create-it");
      expect([title(), focused()]).toEqual(["Your harness is made", "create-heading"]);
      expect([problem().hidden, said.polite.at(-1)]).toEqual([true, "Your harness is made"]);
    });

    test("one refused for an answer goes back to that question, and never draws the page without an agreement", async () => {
      await open(ready());
      on["creation.generate"] = () => {
        const problem = { question: "name", message: "Not that name." };
        held = session({ ...ready(), agreement: null, problem });
        return refused(422, "invalid", "Not that name.");
      };
      await press("create-it");
      expect([title(), find("create-it")]).toEqual(["A few questions", null]);
      expect(find("create-q-name-error").textContent).toBe("Not that name.");
    });

    test("a card that says something else keeps focus where it was, or gives it to the page's button", async () => {
      const failed = (remedy: string, state = "needs-user-action") => ({
        folder: "/srv/a",
        steps: [{ step: "generate", state, remedy }],
      });
      for (const [after, focus] of [
        [failed("fix-spec"), "create-retry-generate"],
        [{ steps: [] }, "create-it"],
      ] as const) {
        fakeBody.textContent = "";
        await open({ ...ready(), ...failed("resolve-conflict") });
        const { promise, resolve } = Promise.withResolvers<Answer>();
        on["creation.generate"] = () => promise;
        await press("create-it");
        const card = find("create-retry-generate");
        card.focus();
        held = session({ ...ready(), ...after });
        resolve(refused(409, "spec_exists", "crewhaus.yaml was changed."));
        await settled();
        expect(card.isConnected).toBe(false);
        expect(focused()).toBe(focus);
      }
    });

    test("the way out is named for what the setup has now, and offers what fits it", async () => {
      await open({ ...startedAt() });
      const undoIt = find("create-undo");
      expect(undoIt.textContent).toBe(CREATE_COPY.elsewhere);
      on["creation.generate"] = () => {
        held = startedAt({ made: 1 });
        return refused(409, "spec_exists", "crewhaus.yaml was changed.");
      };
      await press("create-it");
      // The same button, now that something of the setup's can be removed.
      expect([find("create-undo") === undoIt, undoIt.textContent]).toEqual([
        true,
        CREATE_COPY.undo,
      ]);
      const kept = [{ kind: "harness-dir", label: "/srv/a", kept: "it holds files" }];
      on["creation.cleanup"] = () => ok({ dryRun: true, removed: [], kept });
      await press("create-undo");
      expect(find("create-leave").textContent).toBe(CREATE_COPY.leave);
      // Once the setup has started nowhere, there is nothing to leave there.
      on["creation.generate"] = () => {
        held = startedAt({ made: 1, folder: null, steps: [] });
        return refused(409, "spec_exists", "crewhaus.yaml was changed.");
      };
      await press("create-it");
      await press("create-undo");
      expect(find("create-leave")).toBeNull();
    });

    test("two presses send one request; the button says it is at work and keeps focus", async () => {
      await open(ready());
      const { promise, resolve } = Promise.withResolvers<Answer>();
      on["creation.generate"] = () => promise;
      await press("create-it");
      find("create-it").click();
      find("create-back").click();
      await enter("create-dir");
      find("create-it").focus();
      await settled();
      expect(find("create-it").attrs["aria-disabled"]).toBe("true");
      expect([focused(), title()]).toEqual(["create-it", "Check and create"]);
      // A second press is the same press; another button's is told to wait.
      expect(said.polite).toEqual(["Creating your harness.", CREATE_COPY.wait]);
      held = made();
      resolve(ok());
      await settled();
      expect(sent.map((s) => s.id)).toEqual(["creation.generate"]);
      expect([title(), focused()]).toEqual(["Your harness is made", "create-heading"]);
    });

    test("a harness made somewhere else shows as made, with nothing not done", async () => {
      await open(ready());
      on["creation.generate"] = () => {
        held = made();
        return refused(409, "session_illegal", "This session already generated its harness.");
      };
      await press("create-it");
      expect([title(), problem().hidden, problem().textContent]).toEqual([
        "Your harness is made",
        true,
        "",
      ]);
      expect(said.assertive).toEqual([]);
    });

    test("saving says so", async () => {
      await open({ sources: [read()] });
      on["creation.answer"] = async () => {
        await settled();
        return refused(400, "session_invalid", "No.");
      };
      await press("create-save");
      await settled();
      expect(said.polite).toEqual(["Saving."]);
    });
  });

  describe("while sources are read", () => {
    const working = () =>
      session({ sources: [source()], steps: [{ step: "discover", state: "working" }] });
    const done = () => session({ sources: [read()] });
    const readThese = async () => {
      await open({ sources: [source()] });
      on["creation.discover"] = () => {
        held = working();
        return ok();
      };
      await press("create-go");
      expect(focused()).toBe("create-working");
      expect(find("create-working").attrs["tabindex"]).toBe("-1");
      said = { polite: [], assertive: [] };
    };

    test("someone still at that line goes on to the questions, told once", async () => {
      await readThese();
      held = done();
      await settled();
      expect([title(), focused()]).toEqual(["A few questions", "create-heading"]);
      expect(said.polite).toEqual(["Your sources are read. Question 1 of 2. A few questions."]);
    });

    test("so does someone with focus nowhere", async () => {
      await readThese();
      fakeDocument.activeElement = fakeBody;
      held = done();
      await settled();
      expect([title(), focused()]).toEqual(["A few questions", "create-heading"]);
      expect(said.polite).toEqual(["Your sources are read. Question 1 of 2. A few questions."]);
    });

    test("a look that fails is said once, and the page goes on when one succeeds", async () => {
      await readThese();
      lookFails = true;
      await settled();
      expect(problem().textContent).toBe("Not done: Home could not be reached.");
      expect(said.assertive).toEqual(["Not done: Home could not be reached."]);
      expect([title(), focused()]).toEqual(["What it works from", "create-working"]);
      const failed = looks;
      await settled();
      expect(looks).toBeGreaterThan(failed);
      expect(said.assertive).toHaveLength(1);
      // Home answers again while it still reads: what was said of the failure goes.
      lookFails = false;
      await settled();
      expect([problem().hidden, title()]).toEqual([true, "What it works from"]);
      held = done();
      await settled();
      expect([title(), focused()]).toEqual(["A few questions", "create-heading"]);
    });

    test("the look right after the press may fail too, and what Home took is still followed", async () => {
      await open({ sources: [source()] });
      on["creation.discover"] = () => {
        held = working();
        lookFails = true;
        return ok();
      };
      await press("create-go");
      expect([title(), focused()]).toEqual(["What it works from", "create-working"]);
      [lookFails, held] = [false, done()];
      await settled();
      expect(title()).toBe("A few questions");
    });

    test("a look at the jobs that fails does not say that reading stopped", async () => {
      const waits = session({ sources: [source()] });
      jobs = [{ crs: waits.id, state: "pending", kind: "creation.discover" }];
      await open(waits);
      expect(find("create-working")).not.toBeNull();
      jobsFail = true;
      await settled();
      expect([title(), said.polite]).toEqual(["What it works from", []]);
      expect(find("create-working")).not.toBeNull();
    });

    test("a setup that ended meanwhile shows its last page, and says only its title", async () => {
      for (const at of ["create-working", "create-cancel"]) {
        fakeBody.textContent = "";
        await readThese();
        find(at).focus();
        held = session({ sources: [source()], state: "cancelled" });
        await settled();
        expect([title(), focused()]).toEqual([CREATE_COPY.cancelled, "create-heading"]);
        expect(said.polite).toEqual([CREATE_COPY.cancelled]);
      }
      // Someone outside the page is told, and stays where they are.
      fakeBody.textContent = "";
      await readThese();
      const nav = new FakeNode("a");
      nav.id = "nav-home";
      fakeBody.appendChild(nav);
      nav.focus();
      held = session({ sources: [source()], state: "cancelled" });
      await settled();
      expect([title(), focused()]).toEqual([CREATE_COPY.cancelled, "nav-home"]);
      expect(said.polite).toEqual([CREATE_COPY.cancelled]);
    });

    test("sources of which some were not read are not called read", async () => {
      await readThese();
      held = session({
        sources: [read(), source({ id: "csrc_2", read: "omitted", reason: "unreadable" })],
      });
      await settled();
      expect(said.polite).toEqual([
        "Some of your sources were not read. Question 1 of 2. A few questions.",
      ]);
      // One the person left out is not missed.
      const left = session({ sources: [read(), source({ id: "csrc_2", included: false })] });
      expect(afterReading(left).said).toBe("Your sources are read.");
    });

    test("someone elsewhere keeps their place, is told once, and goes on when they like", async () => {
      await readThese();
      find("create-cancel").focus();
      held = done();
      await settled();
      expect([title(), focused()]).toEqual(["What it works from", "create-cancel"]);
      expect(said.polite).toEqual(["Your sources are read."]);
      expect(find("create-working")).toBeNull();
      expect(find("create-go").textContent).toBe("Go on");
      await press("create-go");
      expect([title(), focused()]).toEqual(["A few questions", "create-heading"]);
    });

    test("a source that could not be read leads back to the sources", () => {
      const stopped = session({
        sources: [read()],
        steps: [{ step: "discover", state: "needs-user-action", remedy: "connect-github" }],
      });
      expect(afterReading(stopped)).toEqual({
        page: "context",
        said: "Reading stopped.",
        button: "See what stopped",
      });
      expect(afterReading(done())).toMatchObject({ page: "questions", button: "Go on" });
    });
  });

  describe("an answer no harness can be made from", () => {
    const message = "Give the repository as owner/name, like acme/budget-app.";
    const answers = (repo: string) => [q("name", "steward"), q("repo", repo), q("budget", "20")];
    const stuck = (problem: object = { question: "repo", message }) => ({
      sources: [read()],
      questions: answers("nowhere"),
      agreement: null,
      problem,
    });

    test("a refused answer keeps the question, and what is wrong is at its field", async () => {
      await open({ sources: [read()], questions: [q("name", "steward"), q("repo")] });
      on["creation.answer"] = () => refused(400, "session_invalid", message, { field: "repo" });
      type("create-q-repo", "https://gitlab.com/a/b");
      await press("create-save");
      refusedAt("create-q-repo", message);
      expect([title(), focused()]).toEqual(["A few questions", "create-q-repo"]);
    });

    test("a fresh load opens the question Home names, with why, and an answer that works goes on", async () => {
      await open(stuck());
      expect(title()).toBe("A few questions");
      expect(find("create-q-repo").value).toBe("nowhere");
      expect(find("create-q-repo-error").textContent).toBe(message);
      expect(find("create-q-repo").attrs["aria-describedby"]).toContain("create-q-repo-error");
      expect(focused()).toBe("create-q-repo");
      on["creation.answer"] = () => {
        held = session({ sources: [read()], questions: answers("acme/budget-app") });
        return ok();
      };
      type("create-q-repo", "https://github.com/acme/budget-app");
      await press("create-save");
      expect(title()).toBe("What it may do");
      // The field shows the answer as it was kept.
      await press("create-back");
      await press("create-back");
      expect(find("create-q-repo").value).toBe("acme/budget-app");
    });

    test("with no question named, the last one says it, and Back goes on from there", async () => {
      await open(stuck({ question: null, message: "These settings do not make a harness." }));
      expect(find("create-q-budget-error").textContent).toBe(
        "These settings do not make a harness.",
      );
      await press("create-back");
      expect(find("create-q-repo").value).toBe("nowhere");
    });

    test("a plan that fails while the last page is open leads Back to the question", async () => {
      const agreement = { ...session().agreement, rev: 1 };
      await open({ ...stuck(), agreement, problem: null });
      expect(title()).toBe("Check and create");
      held = session(stuck());
      await press("create-back");
      refusedAt("create-q-repo", message);
    });

    test("a setup that ended while a question was answered shows its last page, by either button", async () => {
      for (const button of ["create-save", "create-use-mine"]) {
        fakeBody.textContent = "";
        const agreed = { ...q("name", "steward"), agreed: "Named helper." };
        await open({ sources: [read()], questions: [agreed, q("budget")] });
        await press("create-back");
        on["creation.answer"] = () => {
          held = session({ state: "cancelled" });
          return ok();
        };
        if (find("create-q-name") === null) await press("create-back");
        type("create-q-name", "other");
        await press(button);
        expect([button, title(), focused()]).toEqual([
          button,
          CREATE_COPY.cancelled,
          "create-heading",
        ]);
      }
    });

    test("the last page is never drawn without an agreement, with or without questions", async () => {
      await open(stuck());
      expect(find("create-it")).toBeNull();
      fakeBody.textContent = "";
      await open({ questions: [], sources: [read()], agreement: null });
      expect([title(), find("create-it")]).toEqual(["What it may do", null]);
      const links = under(fakeBody).filter((n) => n.tag === "a");
      expect(links.map((n) => n.attrs["href"])).toEqual(["#/harnesses/new"]);
    });
  });

  describe("the agreement, over the engine", () => {
    const FOLDERS: string[] = [];
    const scratch = () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "create-view-")));
      FOLDERS.push(dir);
      return dir;
    };
    afterAll(() => {
      for (const dir of FOLDERS) rmSync(dir, { recursive: true, force: true });
    });
    const viewer = { managesHome: true, managesRegistry: true, owner: true };

    /** A setup whose project has `vitest run` as its test script, answered as given. */
    const project = async (given: Record<string, string>) => {
      const [root, folder] = [join(scratch(), "creation"), scratch()];
      const pkg = { name: "widgets", scripts: { test: "vitest run" } };
      writeFileSync(join(folder, "package.json"), JSON.stringify(pkg));
      const { crs } = openSession({
        root,
        outcome: "maintain-project",
        createdBy: null,
        from: "home",
      });
      addToTray(root, crs, { kind: "path", path: folder }, {});
      await runCreationJob(root, crs, "discover", {
        env: {},
        by: "sys:creation",
        mayReadFolders: true,
      });
      const answers = { name: "steward", purpose: "Keep it.", repo: "acme/widgets", ...given };
      for (const [id, text] of Object.entries(answers))
        answerQuestion(root, crs, id, { answer: text });
      const now = () => sessionView(root, crs, viewer, { model: null });
      const chosen = () => JSON.stringify(planGeneration(root, crs, { owner: true }).chosen);
      on["creation.agreement.edit"] = ({ body: { expectedRev, ...draft } }) => {
        editAgreement(root, crs, draft, { expectedRev });
        held = now() as never;
        return ok();
      };
      on["creation.answer"] = ({ params: { q: id }, body }) => {
        answerQuestion(root, crs, id as string, body);
        held = now() as never;
        return ok();
      };
      return { root, crs, now, chosen, shown: () => open(now()) };
    };
    const all = { "local-checks": "no", budget: "20" };
    const boxes = () =>
      under(fakeBody)
        .filter((n) => /^create-check-\d+$/.test(n.id))
        .map((n) => {
          const label = under(fakeBody).find((l) => l.attrs["for"] === n.id);
          return [label?.textContent, n.checked];
        });

    for (const [what, given, drawn, edit] of [
      [
        "a typed command that is not the project's",
        { ...all, checks: "npm test" },
        [
          ["npm test", true],
          ["vitest run", false],
        ],
        undefined,
      ],
      ["an empty answer", { ...all, checks: "" }, [["vitest run", false]], undefined],
      [
        "checks on this computer",
        { ...all, checks: "npm test", "local-checks": "yes" },
        [
          ["npm test", true],
          ["vitest run", false],
        ],
        undefined,
      ],
      [
        "a saved agreement",
        { ...all, checks: "npm test", "local-checks": "yes" },
        [
          ["npm test", false],
          ["vitest run", false],
        ],
        { checks: [], preset: "observe", rows: { budget: 35 } },
      ],
    ] as const) {
      test(`opened and saved untouched, ${what} stays as it was`, async () => {
        const setup = await project(given);
        if (edit !== undefined) editAgreement(setup.root, setup.crs, { ...edit }, {});
        const before = setup.chosen();
        await setup.shown();
        if (edit !== undefined) await press("create-back");
        expect(title()).toBe("What it may do");
        expect(boxes()).toEqual(drawn as never);
        await press("create-save");
        expect(title()).toBe("Check and create");
        expect(setup.chosen()).toBe(before);
        // A first agreement is saved; after it, an untouched page sends nothing.
        const first = { expectedRev: 0, preset: "prepare" };
        expect(sent.map((s) => s.body)).toEqual(edit === undefined ? [first] : []);
        await press("create-back");
        await press("create-save");
        expect(sent).toHaveLength(edit === undefined ? 1 : 0);
        expect(setup.chosen()).toBe(before);
      }, 20_000);
    }

    test("a check left out can be picked again, and names where it came from", async () => {
      const setup = await project({ ...all, checks: "npm test" });
      const before = setup.chosen();
      await setup.shown();
      const tick = (id: string, checked: boolean) => {
        find(id).checked = checked;
        find(id).fire("change");
      };
      tick("create-check-0", false);
      await press("create-save");
      expect(setup.now().agreement["checks"]).toEqual([]);
      await press("create-back");
      expect(boxes()).toEqual([
        ["npm test", false],
        ["vitest run", false],
      ]);
      expect(find("create-check-0-says").textContent).toBe("You named this one before.");
      expect(find("create-check-1-says").textContent).toMatch(/^From .+\.$/);
      expect(find("create-check-1").attrs["aria-describedby"]).toBe("create-check-1-says");
      tick("create-check-0", true);
      await press("create-save");
      expect(setup.now().agreement["checks"]).toEqual([["npm", "test"]]);
      expect(setup.chosen()).toBe(before);
    }, 20_000);

    test("the checks question starts empty, and the project's command is a button that fills it", async () => {
      const setup = await project({});
      await setup.shown();
      expect(find("create-q-checks").value).toBe("");
      expect(find("create-use-0").textContent).toBe("Use vitest run");
      await press("create-use-0");
      expect([find("create-q-checks").value, focused()]).toEqual(["vitest run", "create-q-checks"]);
      expect(sent).toEqual([]);
      await press("create-save");
      expect(sent[0]?.body).toEqual({ text: "vitest run" });
      expect(setup.now().agreement["checks"]).toEqual([["vitest", "run"]]);
    }, 20_000);

    test("a setting's raw form is under Technical details; checks with nothing to tick are said", async () => {
      const rows = [
        {
          id: "schedule",
          label: "When it runs",
          control: {},
          value: {},
          consequence: "Every day at 08:00 UTC",
          details: ["daily: 0 8 * * *"],
          paths: ["schedule"],
        },
        {
          id: "checks",
          label: "Checks before a pull request",
          control: { kind: "list" },
          value: null,
          consequence: "No repository yet",
          details: [],
          paths: ["repositories"],
        },
      ];
      const agreement = { ...session().agreement, rows };
      await open({ questions: [q("name", "a")], sources: [read()], agreement });
      const part = (tag: string, name: string) =>
        under(fakeBody).find((n) => n.tag === tag && n.textContent.startsWith(name))?.textContent;
      expect(part("details", "Technical details")).toContain(
        "When it runs: scheduledaily: 0 8 * * *",
      );
      const rest = under(fakeBody).find(
        (n) => n.attrs["aria-label"] === "The rest of the agreement",
      );
      expect(rest?.textContent).toContain("Checks before a pull request: No repository yet.");
      expect(rest?.textContent).not.toContain("0 8 * * *");
    });
  });

  describe("the way out", () => {
    test("one press asks and sends nothing; Keep going and Escape give the button back", async () => {
      await open({ sources: [read()] });
      await press("create-cancel");
      expect(sent).toEqual([]);
      expect(find("create-cancel")).toBeNull();
      const group = find("create-cancelling");
      expect(find(group.attrs["aria-labelledby"] as string).textContent).toBe(
        "Cancel this setup? Your answers can't be picked up again.",
      );
      expect(focused()).toBe("create-keep-going");
      await press("create-keep-going");
      expect([focused(), find("create-cancelling")]).toEqual(["create-cancel", null]);
      await press("create-cancel");
      find("create-cancelling").fire("keydown", { key: "Escape" });
      expect([focused(), find("create-cancelling")]).toEqual(["create-cancel", null]);
      expect([sent, title()]).toEqual([[], "A few questions"]);
    });

    for (const made of [0, 2]) {
      test(`a cancelled setup that made ${made} things has no steps and starts a new one`, async () => {
        await open({ sources: [read()] });
        on["creation.cancel"] = () => {
          held = session({ state: "cancelled", made });
          return ok();
        };
        await press("create-cancel");
        await press("create-cancel-setup");
        expect(sent.map((s) => s.id)).toEqual(["creation.cancel"]);
        expect([title(), focused()]).toEqual(["This setup was cancelled", "create-heading"]);
        const steps = under(fakeBody).find((n) => n.attrs["aria-label"] === "Steps");
        expect(steps?.hidden).toBe(true);
        const again = under(fakeBody).find((n) => n.textContent === "Start a new harness");
        expect(again).toBeDefined();
        expect(find("create-undo") !== null).toBe(made > 0);
      });
    }

    test("while sources are read it says that it is stopping, and a refusal asks again", async () => {
      await open({ sources: [source()], steps: [{ step: "discover", state: "working" }] });
      const { promise, resolve } = Promise.withResolvers<Answer>();
      on["creation.cancel"] = () => promise;
      await press("create-cancel");
      await press("create-cancel-setup");
      expect(find("create-cancel-ask").textContent).toBe("Stopping…");
      expect(said.polite).toEqual(["Stopping…"]);
      // It is on its way: going back now would say something that is not so.
      await press("create-keep-going");
      expect(find("create-cancelling")).not.toBeNull();
      resolve(refused(503, "session_unavailable", "Try again."));
      await settled();
      expect(find("create-cancel-ask").textContent).toContain("Cancel this setup?");
      expect(problem().textContent).toContain("Try again.");
    });
  });

  test("a way out pressed while something is being saved waits for it, then cancels", async () => {
    await open({ sources: [read()] });
    const { promise, resolve } = Promise.withResolvers<Answer>();
    on["creation.answer"] = () => promise;
    on["creation.cancel"] = () => {
      held = session({ state: "cancelled" });
      return ok();
    };
    await press("create-save");
    await press("create-cancel");
    await press("create-cancel-setup");
    await press("create-cancel-setup");
    expect(sent.map((s) => s.id)).toEqual(["creation.answer"]);
    expect(find("create-cancel-ask").textContent).toBe("Stopping…");
    expect(said.polite.at(-1)).toBe("Stopping…");
    held = session({ sources: [read()], questions: [q("name", "a"), q("purpose")] });
    resolve(ok());
    await settled();
    expect(sent.map((s) => s.id)).toEqual(["creation.answer", "creation.cancel"]);
    expect([title(), focused()]).toEqual([CREATE_COPY.cancelled, "create-heading"]);
  });

  test("a way out pressed while the harness is being made leaves it made, with its removal", async () => {
    const ready = { sources: [read()], questions: [q("name", "a")] };
    const agreement = { ...held.agreement, rev: 1 };
    await open({ ...ready, agreement });
    const { promise, resolve } = Promise.withResolvers<Answer>();
    on["creation.generate"] = () => promise;
    await press("create-it");
    await press("create-cancel");
    await press("create-cancel-setup");
    focuses = [];
    held = session({
      ...ready,
      agreement,
      state: "generated",
      harness: "hrn_0000000000000001",
      folder: "/srv/a",
      made: 2,
    });
    resolve(ok());
    await settled();
    expect(sent.map((s) => s.id)).toEqual(["creation.generate"]);
    expect(title()).toBe("Your harness is made");
    expect(find("create-undo").textContent).toBe(CREATE_COPY.undo);
    expect(focused()).toBe("create-heading");
    // Drawn and said once: by what made it, and not again by the way out that waited for it.
    expect(focuses.filter((id) => id === "create-heading")).toHaveLength(1);
    expect(writes.filter((text) => text === "Your harness is made")).toHaveLength(1);
  });

  test("a way out pressed on a setup that ended somewhere else shows how it ended, once", async () => {
    await open({ sources: [read()] });
    await press("create-cancel");
    held = session({ state: "cancelled" });
    await press("create-cancel-setup");
    expect(sent).toEqual([]);
    expect([title(), focused()]).toEqual([CREATE_COPY.cancelled, "create-heading"]);
    expect(writes).toEqual([CREATE_COPY.cancelled]);
  });

  describe("a setup that cannot be read", () => {
    const opened = async () => {
      lookFails = true;
      await open();
    };

    test("says what Home said and can be cancelled from here, though it still cannot be read", async () => {
      await opened();
      expect([title(), problem().textContent]).toEqual([
        CREATE_COPY.cannotShow,
        `${CREATE_COPY.unreadable}Home could not be reached.`,
      ]);
      expect(fakeBody.textContent).toContain(`crewhaus create cancel ${held.id}`);
      await press("create-cancel");
      on["creation.cancel"] = () => refused(503, "session_unavailable", "Not now.");
      await press("create-cancel-setup");
      expect([title(), problem().textContent]).toEqual([
        CREATE_COPY.cannotShow,
        `${CREATE_COPY.unreadable}Not now.`,
      ]);
      on["creation.cancel"] = () => ok();
      await press("create-cancel-setup");
      expect(sent.map((s) => [s.id, s.params["crs"]])).toEqual([
        ["creation.cancel", held.id],
        ["creation.cancel", held.id],
      ]);
      expect([title(), focused(), problem().hidden]).toEqual([
        CREATE_COPY.cancelled,
        "create-heading",
        true,
      ]);
    });

    test("is looked at again when asked, and opens where it was once it can be", async () => {
      await opened();
      await press("create-look-again");
      expect([title(), focused()]).toEqual([CREATE_COPY.cannotShow, "create-look-again"]);
      lookFails = false;
      await press("create-look-again");
      expect([title(), focused(), problem().hidden]).toEqual([
        "What it works from",
        "create-heading",
        true,
      ]);
    });

    test("one that is not there leads to the start, with nothing to cancel", async () => {
      lost = "not_found";
      await opened();
      expect([title(), find("create-cancel")]).toEqual([CREATE_COPY.start, null]);
      expect(problem().hidden).toBe(false);
    });
  });

  describe("going past an answer that is saved", () => {
    const agreed = "Asks before it publishes anything";
    const pick = { kind: "choice", choices: [{ id: "daily", label: "Daily" }] };
    const given = {
      sources: [read()],
      questions: [
        q("repo", "acme/app", { agreed }),
        q("cadence", "daily", { ...pick, agreed }),
        q("topic", "unknown"),
      ],
    };
    const back = async () => {
      await open({ ...given, agreement: { ...held.agreement, rev: 1 } });
      await press("create-back");
      for (const _ of given.questions) await press("create-back");
    };

    test("sends nothing, so what was agreed since stays", async () => {
      await back();
      expect(find("create-q-repo").value).toBe("acme/app");
      for (const _ of given.questions) await press("create-save");
      expect([title(), sent]).toEqual(["What it may do", []]);
    });

    test("sends the same one when the person gives it again", async () => {
      await back();
      type("create-q-repo", "acme/app");
      await press("create-save");
      find("create-q-cadence-daily").click();
      await press("create-save");
      await press("create-unknown");
      expect(sent.map((s) => [s.params["q"], s.body])).toEqual([
        ["repo", { text: "acme/app" }],
        ["cadence", { choice: "daily" }],
        ["topic", { unknown: true }],
      ]);
    });
  });

  describe("an answer the agreement has replaced", () => {
    const agreed = "Runs the checks on Home's computer";
    const yesNo = { kind: "confirm" };
    const pick = { kind: "choice", choices: [{ id: "daily", label: "Daily" }] };
    /** The person comes back to a question that shows what is set now in place of its answer. */
    const backTo = async (question: ReturnType<typeof q>) => {
      const rest = { sources: [read()], agreement: { ...held.agreement, rev: 1 } };
      await open({ ...rest, questions: [q("name", "a"), { ...question, agreed }] });
      await press("create-back");
      await press("create-back");
      on["creation.answer"] = () => {
        held = session({ ...rest, questions: [q("name", "a"), question] });
        return ok();
      };
    };

    for (const [what, question, body] of [
      ["No to the checks here", q("local-checks", "no", yesNo), { choice: "no" }],
      ["a spending limit", q("budget", "20"), { text: "20" }],
      ["a repository", q("repo", "acme/app"), { text: "acme/app" }],
      ["what it is for", q("purpose", "Keep notes."), { text: "Keep notes." }],
      ["no checks", q("checks", ""), { text: "" }],
      ["when it runs", q("cadence", "daily", pick), { choice: "daily" }],
      ["not knowing yet", q("repo", "unknown"), { unknown: true }],
      ["not knowing yet, picked", q("cadence", "unknown", pick), { unknown: true }],
    ] as const) {
      test(`${what}: one press sets it again, and the line about the other is gone`, async () => {
        await backTo(question);
        const line = find("create-agreed");
        expect(line.textContent).toBe(`Now set on the agreement page: ${agreed}.`);
        const use = find("create-use-mine");
        // Beside the line it answers, a button like any other, and named with it.
        expect([use.tag, use.attrs["type"], use.textContent]).toEqual([
          "button",
          "button",
          "Use my answer instead",
        ]);
        expect(use.parentNode).toBe(line.parentNode as FakeNode);
        expect(use.attrs["aria-describedby"]).toBe("create-agreed");
        await press("create-use-mine");
        expect(sent.map((s) => [s.id, s.params["q"], s.body])).toEqual([
          ["creation.answer", question.id, body],
        ]);
        expect([title(), find("create-agreed"), find("create-use-mine")]).toEqual([
          "A few questions",
          null,
          null,
        ]);
        expect(focused()).toBe("create-heading");
        expect(said.polite.at(-1)).toBe(
          "Your answer is set now. Question 2 of 2. A few questions.",
        );
        // Going on from there has nothing more to send.
        await press("create-save");
        expect([title(), sent.length]).toEqual(["What it may do", 1]);
      });
    }

    test("what the field shows is what is sent, and a refusal is said there with the line still up", async () => {
      await backTo(q("budget", "20"));
      type("create-q-budget", "lots");
      const no = refused(400, "session_invalid", "Give an amount in dollars, like 20.");
      on["creation.answer"] = () => no;
      await press("create-use-mine");
      refusedAt("create-q-budget", "Give an amount in dollars, like 20.");
      expect(sent.map((s) => s.body)).toEqual([{ text: "lots" }]);
      expect(find("create-agreed")).not.toBeNull();
    });

    test("a question with nothing agreed over it has no such button", async () => {
      await open({ sources: [read()], questions: [q("name", "a"), q("purpose")] });
      expect(find("create-use-mine")).toBeNull();
    });
  });

  describe("removing what it made", () => {
    const harness = "hrn_0000000000000001";
    const item = (kind: string, over = {}) => ({
      id: `${kind}.1`,
      kind,
      label: `/srv/steward/${kind}`,
      confirmName: "steward",
      ...over,
    });
    const generated = (over = {}) => ({
      state: "generated",
      harness,
      folder: "/srv/steward",
      made: 2,
      ...over,
    });
    const gone = (over = {}) =>
      session(generated({ harness: null, removed: true, made: 0, folder: null, ...over }));
    const listed = [item("spec-file"), item("harness-dir", { label: "/srv/steward" })];
    /** Press through to the removal, which Home answers with `kept`, leaving `after`. */
    const remove = async (after: ReturnType<typeof session>, kept: object[] = []) => {
      on["creation.cleanup"] = ({ body }) => {
        if (body["dryRun"] !== false) return ok({ dryRun: true, removed: listed, kept: [] });
        held = after;
        return ok({ dryRun: false, removed: listed, kept });
      };
      await press("create-undo");
      expect(
        under(fakeBody).some((n) => n.textContent === "Type steward to remove this harness."),
      ).toBe(true);
      type("create-confirm", "steward");
      await press("create-remove");
    };
    const link = (text: string) =>
      under(fakeBody).find((n) => n.tag === "a" && n.textContent === text);
    const text = () => fakeBody.textContent;

    test("everything removed: the page says so, with no way to open it, now and on a later visit", async () => {
      await open(generated());
      await remove(gone());
      const removed = () => {
        expect(title()).toBe("This harness was removed");
        expect([link("Open the harness"), find("create-undo")]).toEqual([undefined, null]);
        expect(find("create-go")).toBeNull();
        expect(link("Start a new harness")?.attrs["href"]).toBe("#/harnesses/new");
      };
      removed();
      expect(focused()).toBe("create-heading");
      expect(said.polite.at(-1)).toBe("This harness was removed");
      fakeBody.textContent = "";
      await open(gone());
      removed();
    });

    test("only its folder left: where it is and why, now and later, and nothing more to remove", async () => {
      const why = "it holds this harness's history";
      const folder = item("harness-dir", { label: "/srv/steward", kept: why });
      const after = gone({ folder: "/srv/steward", kept: [folder] });
      await open(generated());
      await remove(after, [folder]);
      for (const again of [false, true]) {
        if (again) {
          fakeBody.textContent = "";
          await open(after);
        }
        expect(title()).toBe("This harness was removed");
        expect(text()).toContain(`Its folder: /srv/steward (${why})`);
        expect(find("create-undo")).toBeNull();
      }
    });

    test("a spec someone edited keeps the harness, which still opens", async () => {
      const kept = item("spec-file", { kept: "it was edited after the session wrote it" });
      await open(generated());
      await remove(session(generated({ made: 0 })), [kept]);
      expect(title()).toBe("Your harness is made");
      expect(fakeDocument.activeElement.textContent).toBe("Removed, except for:");
      expect(said.polite.at(-1)).toBe("Removed, except for:");
      expect(text()).toContain("(it was edited after the session wrote it)");
      expect(link("Open the harness")).toBeDefined();
      expect(find("create-undo")).toBeNull();
    });

    for (const started of [false, true]) {
      test(`a harness Home keeps as it is offers nothing but why${started ? ", also when it was only started" : ""}`, async () => {
        const why = "End it first: crewhaus repo unbind app --harness hrn_0123456789abcdef";
        const kept = [item("registry-entry", { kept: why })];
        const ready = {
          questions: [q("name", "a")],
          sources: [read()],
          agreement: { ...session().agreement, rev: 1 },
          folder: "/srv/steward",
          made: 2,
        };
        await open(started ? ready : generated());
        on["creation.cleanup"] = () => ok({ dryRun: true, blocked: true, removed: [], kept });
        await press("create-undo");
        expect(fakeDocument.activeElement.textContent).toBe(CREATE_COPY.blocked);
        expect(said.polite.at(-1)).toBe(CREATE_COPY.blocked);
        expect(text()).toContain(`(${why})`);
        expect([find("create-remove"), find("create-leave")]).toEqual([null, null]);
      });
    }

    describe("a harness that was started and has to stay", () => {
      const why = "it was edited after the session wrote it";
      const kept = [item("spec-file", { kept: why })];
      const stopped = (over = {}) => ({
        questions: [q("name", "a")],
        sources: [read()],
        agreement: { ...session().agreement, rev: 1 },
        steps: [{ step: "generate", state: "needs-user-action", remedy: "resolve-conflict" }],
        folder: "/srv/steward",
        ...over,
      });
      for (const [who, over] of [
        ["its folder named", {}],
        ["who may not see folders", { folder: null, note: "Folders are not shown." }],
      ] as const) {
        test(`is left where it is, for another folder: ${who}`, async () => {
          await open(stopped(over));
          expect(title()).toBe("Check and create");
          expect(find("create-undo").textContent).toBe("Use another folder…");
          on["creation.cleanup"] = ({ body }) => {
            if (body["dryRun"] === false)
              held = session(stopped({ folder: null, steps: [], kept }));
            return ok({ dryRun: body["dryRun"], removed: [], kept });
          };
          await press("create-undo");
          expect(fakeDocument.activeElement.textContent).toBe("These stay where they are");
          expect(text()).toContain(`(${why})`);
          await press("create-leave");
          expect(sent.map((s) => s.body)).toEqual([{ dryRun: true }, { dryRun: false }]);
          expect(title()).toBe("Check and create");
          expect(fakeDocument.activeElement.textContent).toBe(CREATE_COPY.left);
          expect(said.polite.at(-1)).toBe(CREATE_COPY.left);
          expect(find("create-undo")).toBeNull();
        });
      }

      test("and what can go is offered on the same page, while nothing started offers neither", async () => {
        await open(stopped({ made: 2 }));
        expect(find("create-undo").textContent).toBe("Remove what it made…");
        fakeBody.textContent = "";
        // Files that were added are no harness yet.
        await open(stopped({ folder: null, steps: [], made: 1 }));
        expect(find("create-undo")).toBeNull();
      });
    });

    test("what the owner did not approve is named, made or removed", async () => {
      const rows = [{ id: "publish", label: "Publishing", paths: [] }];
      const agreement = { ...session().agreement, rows, notApproved: ["publish", "budget"] };
      for (const over of [{}, { harness: null, removed: true, made: 0 }]) {
        fakeBody.textContent = "";
        await open(generated({ agreement, ...over }));
        expect(text()).toContain("The owner did not approve: Publishing; Spending limit.");
      }
    });

    test("a wrong name is refused at its field; someone who may not remove it reads why", async () => {
      await open(generated());
      on["creation.cleanup"] = ({ body }) =>
        body["dryRun"] === false
          ? refused(403, "session_forbidden", "Only this harness's owner can remove it.")
          : ok({ dryRun: true, removed: listed, kept: [] });
      await press("create-undo");
      type("create-confirm", "stewart");
      await press("create-remove");
      refusedAt("create-confirm", "That is not the folder's name.");
      expect(sent).toHaveLength(1);
      type("create-confirm", "steward");
      await enter("create-confirm");
      expect(sent[1]?.body).toEqual({
        dryRun: false,
        resources: ["spec-file.1", "harness-dir.1"],
        confirmName: "steward",
      });
      expect(problem().textContent).toContain("Only this harness's owner can remove it.");
      expect(title()).toBe("Your harness is made");
    });

    test("who may not see folders types the name they know, and Home judges it", async () => {
      await open(generated({ folder: null }));
      on["creation.cleanup"] = ({ body }) =>
        body["dryRun"] === false
          ? refused(400, "session_invalid", "Type the folder's name.")
          : ok({ dryRun: true, removed: [{ id: "spec-file.1", kind: "spec-file", label: null }] });
      await press("create-undo");
      await press("create-remove");
      refusedAt("create-confirm", "That is not the folder's name.");
      type("create-confirm", "mine");
      await press("create-remove");
      refusedAt("create-confirm", "Type the folder's name.");
    });

    test("nothing left is said once, with focus on it", async () => {
      await open(generated());
      on["creation.cleanup"] = () => ok({ dryRun: true, removed: [], kept: [] });
      await press("create-undo");
      expect(fakeDocument.activeElement.textContent).toBe("There is nothing left to remove.");
      expect(said.polite).toEqual(["There is nothing left to remove."]);
    });

    test("the owner's request is linked to while it waits, and a harness with nothing to remove has no button", async () => {
      const approval = "dec_01m76e6f05hp514w9j4v3qymka";
      const agreement = { ...session().agreement, pending: ["publish"] };
      await open(generated({ approval, agreement, made: 0 }));
      expect(link("See the request")?.attrs["href"]).toBe(`#/i/${harness}/decision/${approval}`);
      expect(find("create-undo")).toBeNull();
    });
  });

  describe("adding files", () => {
    const pick = async (files: FakeFile[]) => {
      find("create-files").focus();
      find("create-files").files = files;
      find("create-files").fire("change");
      await settled();
    };
    const small = (name: string) => ({ name, size: 10 });

    test("those that fit are added, and each other one is named with its reason", async () => {
      await open();
      expect(find("create-files-hint").textContent).toContain(
        "Files are added as soon as you pick them.",
      );
      on["creation.uploads.add"] = ({ file }) => {
        if (file?.name === "c.bin") return refused(400, "session_invalid", "That is not text.");
        held = session({ sources: [source({ id: "csrc_2", kind: "upload", target: file?.name })] });
        return ok();
      };
      await pick([
        small("a.md"),
        { name: "big.md", size: CREATION_UPLOAD_MAX_BYTES + 1 },
        small("c.bin"),
        small("d.md"),
      ]);
      expect(sent.map((s) => s.file?.name)).toEqual(["a.md", "c.bin", "d.md"]);
      expect(find("create-leave-csrc_2").attrs["aria-label"]).toBe("Leave out d.md");
      refusedAt(
        "create-files",
        "big.md is too large. A file can be up to 10 MB. c.bin was not added. That is not text.",
      );
      expect(focused()).toBe("create-files");
      expect(CREATION_UPLOAD_MAX_BYTES).toBe(10 * 1024 * 1024);
    });

    test("a redraw that takes the field away puts focus on the new page's heading", async () => {
      await open();
      on["creation.uploads.add"] = () => {
        held = session({ state: "cancelled" });
        return refused(400, "session_invalid", "That is not text.");
      };
      await pick([small("c.bin")]);
      expect([title(), focused()]).toEqual([CREATE_COPY.cancelled, "create-heading"]);
    });

    test("when Home takes none, the rest are not sent and the message says so", async () => {
      await open();
      on["creation.uploads.add"] = () => refused(503, "session_unavailable", "Try again.");
      await pick([small("a.md"), small("b.md")]);
      expect(sent).toHaveLength(1);
      refusedAt("create-files", "a.md and the files after it were not added. Try again.");
    });

    test("files picked while something is being saved are refused, never dropped unsaid", async () => {
      await open();
      on["creation.sources.add"] = () => new Promise<Answer>(() => {});
      type("create-link", "https://example.com/a");
      await press("create-add-link");
      await pick([small("a.md")]);
      refusedAt("create-files", CREATE_COPY.stillSaving);
      expect(sent.map((s) => s.id)).toEqual(["creation.sources.add"]);
    });
  });
});
