/**
 * Building, rehearsing and activating a harness from New harness: what each page says of the
 * build and its checks, that a rehearsal's cost is never a made-up one, that focus stays where
 * it was while Home works, and that a person's daily summary is a request of its own, which
 * keeps what they chose and never holds an activation back.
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
import { readFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
import {
  ACKNOWLEDGED,
  BUILD_COPY,
  CHECKS,
  HELD_BACK,
  REHEARSAL_WHY,
  TOLD_AT_ONCE,
  buildModel,
  costWords,
  gateRows,
  hostChoices,
  lastJob,
  rehearsalModel,
  summaryChoice,
  summaryPut,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/create-build.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderCreate } from "../assets/js/views/create.js";
import {
  type FakeNode,
  clearFakeDom,
  fakeBody,
  fakeDocument,
  installFakeDom,
  said,
  under,
} from "./__test__/fake-dom";
import { creationAssets } from "./embed/creation";

/** The contract's own source: the console package depends on nothing. */
const contract = (await import(
  join(import.meta.dir, "..", "..", "control-contract", "src", "index.ts")
)) as {
  OPERATIONS: readonly { id: string; method: string; path: string }[];
  ACTIVATION_ACKNOWLEDGEMENTS: readonly string[];
  REHEARSAL_HELD_BACK: readonly string[];
  REHEARSAL_REASONS: readonly string[];
};
const gates = (await import(
  join(import.meta.dir, "..", "..", "control-service", "src", "gates.ts")
)) as { CREATION_GATES: readonly string[] };

const HRN = "hrn_0123456789abcdef";
const DEP = "dep_01m76e6f05hp514w9j4v3qymka";
const RH = "rh_01m76e6f05hp514w9j4v3qymka";
const CTX = { id: HRN, dir: "/srv/a harness" };

type Row = Record<string, unknown>;
const step = (id: string, state: string, rest = {}) => ({ step: id, state, ...rest });
const build = (over: Row = {}) => ({ deployment: DEP, state: "prepared", stale: false, ...over });
const made = (over: Row = {}): Row => ({
  id: "crs_01m76e6f05hp514w9j4v3qymka",
  state: "generated",
  next: "build",
  harness: HRN,
  folder: "/srv/a harness",
  made: 3,
  removed: false,
  kept: [],
  problem: null,
  approval: null,
  busy: null,
  steps: [step("generate", "succeeded")],
  sources: [],
  questions: [],
  missing: [],
  claims: [],
  agreement: { rev: 1, rows: [], pending: [], checks: [], footer: "" },
  deployment: null,
  built: {
    build: null,
    rehearsal: null,
    rehearsable: true,
    runsContinuously: true,
    sandbox: false,
    example: { id: "rehearsal_01", text: "Tidy my notes." },
  },
  ...over,
});
const withBuild = (over: Row = {}, more: Row = {}): Row =>
  made({
    next: "rehearse",
    steps: [step("build", "succeeded")],
    ...more,
    built: { ...(made()["built"] as Row), build: build(), ...over },
  });

const line = (gate: string, result = "passed", more = {}) => ({ gate, result, ...more });
const ALL_PASSED = [...gates.CREATION_GATES].map((gate) => line(gate));

describe("the checks", () => {
  test("each has a name and a sentence, and each thing an owner confirms has its words", () => {
    for (const gate of gates.CREATION_GATES) {
      const [row] = gateRows([line(gate)], CTX);
      expect([gate, row.name, row.passed, row.problems[0].say.length > 0]).toEqual([
        gate,
        CHECKS[gate],
        true,
        true,
      ]);
    }
    expect(Object.keys(ACKNOWLEDGED).sort()).toEqual(
      [...contract.ACTIVATION_ACKNOWLEDGEMENTS].sort(),
    );
    // Keys are looked at and never tried, so nothing says that they work.
    expect(gateRows([line("connections")], CTX)[0].problems[0].say).toBe("Keys are set.");
  });

  test("one that is not passed says each problem, with a command that runs from any folder", () => {
    const [failed, waiting] = gateRows(
      [
        line("connections", "failed", {
          say: "Two things.",
          findings: [
            { say: "Web is down.", verb: "crewhaus repo sync web" },
            { say: "No key.", verb: "crewhaus compile crewhaus.yaml --stage" },
          ],
        }),
        line("spend", "needs-owner", { say: "No limit.", ack: ["unbounded-spend"] }),
        { gate: "x", result: "else" },
        null,
      ],
      CTX,
    );
    expect(failed.problems).toEqual([
      { say: "Web is down.", command: `crewhaus repo sync web --harness ${HRN}` },
      { say: "No key.", command: "cd '/srv/a harness' && crewhaus compile crewhaus.yaml --stage" },
    ]);
    expect([waiting.word, waiting.ack]).toEqual(["Needs the owner", ["unbounded-spend"]]);
  });
});

describe("a rehearsal in words", () => {
  test("every reason and every kind of call held back has its own", () => {
    expect(Object.keys(REHEARSAL_WHY).sort()).toEqual([...contract.REHEARSAL_REASONS].sort());
    expect(Object.keys(HELD_BACK).sort()).toEqual([...contract.REHEARSAL_HELD_BACK].sort());
  });

  test("a cost that is not known is never $0, and a week is that many jobs", () => {
    expect(costWords({ usdMicros: null, unpriced: true }, 5)).toEqual({
      once: "Cost unknown: a model it used has no price here.",
      week: null,
    });
    expect(costWords({ usdMicros: null, unpriced: false }, 5).once).toBe("Cost unknown.");
    expect(costWords({ usdMicros: 25_000, unpriced: false }, 12)).toEqual({
      once: "This job cost $0.03.",
      week: "About $0.30 a week for 12 jobs.",
    });
    expect(costWords({ usdMicros: 750, unpriced: false }, 1)).toEqual({
      once: "This job cost $0.0008.",
      week: "About $0.0008 a week for 1 job.",
    });
    for (const jobs of [0, 1.5, Number.NaN]) {
      expect(costWords({ usdMicros: 1_000_000, unpriced: false }, jobs).week).toBeNull();
    }
  });

  test("what is withheld is said, and nothing is made up in its place", () => {
    const model = rehearsalModel({
      rehearsal: { id: RH, state: "failed", reason: "budget", code: "none", cost: null },
      notes: [],
      estimate: null,
      shown: null,
      note: "What it showed needs the permission to read this harness's content.",
    });
    expect([model.word, model.why, model.answer, model.diff, model.would]).toEqual([
      "Failed",
      REHEARSAL_WHY.budget,
      "",
      null,
      [],
    ]);
    expect(model.note).toContain("permission");
  });
});

describe("the build in words", () => {
  test("what starting it showed, or that nobody allowed it", () => {
    const words = (over: Row) => buildModel(withBuild({ build: build(over) })).check[1];
    expect([words({}), words({ startCheck: "passed" }), words({ startCheck: "failed" })]).toEqual([
      "Not checked: you haven't allowed running code",
      "Starts cleanly",
      "Does not start cleanly",
    ]);
    expect(buildModel(made()).check).toBeNull();
  });

  test("a build that failed says what its job said, and only this harness's newest one", () => {
    const job = (over: Row) => ({
      kind: "harness-build",
      harnessId: HRN,
      state: "failed",
      jobId: "job_1",
      enqueuedAt: "2026-12-01T10:00:00Z",
      error: "there is no tool called wriet",
      ...over,
    });
    const jobs = [
      job({}),
      job({ harnessId: "hrn_ffffffffffffffff", error: "another's", enqueuedAt: "2026-12-03" }),
      job({ kind: "eval", error: "an eval's", enqueuedAt: "2026-12-04" }),
    ];
    const failed = made({ steps: [step("build", "failed")] });
    expect(buildModel(failed, jobs).said).toBe("there is no tool called wriet");
    expect(lastJob([], HRN, "harness-build")).toBeNull();
    const fixed = made({ steps: [step("build", "succeeded")] });
    expect(buildModel(fixed, jobs).said).toBeNull();
  });
});

describe("where it runs", () => {
  test("a service is offered where one is possible, with the command where it is missing", () => {
    const ids = (statements: Row[]) =>
      hostChoices({ statements }).choices.map((c: { id: string }) => c.id);
    expect(ids([])).toEqual(["here", "service", "server"]);
    const absent = { id: "no-restart-after-reboot", text: "x", verb: "crewhaus hangar install" };
    expect(hostChoices({ statements: [absent] }).install).toBe("crewhaus hangar install");
    expect(hostChoices({ statements: [] }).install).toBeNull();
    const windows = { id: "windows-unsupported", text: "Not on Windows yet." };
    expect(ids([windows])).toEqual(["here", "server"]);
    expect(hostChoices({ statements: [windows] }).unsupported).toBe("Not on Windows yet.");
  });
});

describe("the daily summary choice", () => {
  test("starts ticked only for someone who never set their notifications", () => {
    const got = (updatedAt: string | null) => summaryChoice({ ok: true, body: { updatedAt } });
    expect(got(null)).toEqual({ ticked: true, own: false });
    expect(got("2026-12-01")).toEqual({ ticked: false, own: true });
    expect(summaryChoice({ ok: false })).toEqual({ ticked: false, own: false });
  });

  test("keeps their other rules and the time of a summary they have, and sends nothing else", () => {
    const mine = {
      rules: [
        { kind: "weekly-report", enabled: false },
        { kind: "crash-looping", enabled: false },
      ],
      digest: { at: "17:30", timezone: "Asia/Tokyo" },
      quiet: { timezone: "UTC" },
      sinks: { email: "a@example.com" },
      mutedGroups: ["web"],
    };
    const put = summaryPut(mine, "Europe/Madrid");
    expect(Object.keys(put)).toEqual(["rules"]);
    expect(put.rules[0]).toEqual({ kind: "weekly-report", enabled: false });
    expect(put.rules.slice(1)).toEqual(
      TOLD_AT_ONCE.map((kind: string) => ({ kind, enabled: true })),
    );
    expect(TOLD_AT_ONCE).toHaveLength(8);
    expect(summaryPut({}, "Europe/Madrid").digest).toEqual({
      at: "09:00",
      timezone: "Europe/Madrid",
    });
    expect(summaryPut({ digest: null }, "UTC").digest).toEqual({ at: "09:00", timezone: "UTC" });
  });
});

test("the module is served, and builds no markup from a string", () => {
  const path = "/assets/js/views/create-build.js";
  const source = readFileSync(join(import.meta.dir, "..", path), "utf8");
  expect(creationAssets[path]?.body).toBe(source);
  for (const bad of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
    expect(source).not.toContain(bad);
  }
});

type Answer = { readonly status: number; readonly body: object };
type Sent = { readonly id: string; readonly params: Row; readonly body: Row };
const ok = (body: object = {}, status = 200): Answer => ({ status, body });
const refused = (status: number, reason: string, message: string, more = {}): Answer => ({
  status,
  body: { error: { code: "conflict", reason, message, ...more } },
});

describe("the pages, used", () => {
  let restore: () => void;
  let wait: { mockRestore(): void };
  let held: Row;
  let on: Record<string, (sent: Sent) => Answer | Promise<Answer>> = {};
  let sent: Sent[] = [];
  let jobs: object[] = [];
  let shown: AbortController | undefined;

  const matched = (method: string, path: string) => {
    for (const op of contract.OPERATIONS) {
      const shape = op.path.replace(/\{(\w+)\}/g, "(?<$1>[^/]+)");
      const found = op.method === method ? new RegExp(`^${shape}$`).exec(path) : null;
      if (found !== null) return { id: op.id, params: { ...found.groups } };
    }
    throw new Error(`no operation answers ${method} ${path}`);
  };
  /** What Home answers where a test says nothing else: every check passes, nobody is told yet. */
  const DEFAULTS: Record<string, () => Answer> = {
    "creation.get": () => ok({ session: held }),
    "creation.gates": () => ok({ harness: HRN, deployment: DEP, owner: true, gates: ALL_PASSED }),
    "harnesses.availability": () => ok({ statements: [] }),
    "harnesses.capabilities": () => ok({ capabilities: {} }),
    "notifications.preferences.get": () => ok({ mine: {}, updatedAt: null, sinks: [] }),
    "notifications.preferences.put": () => ok({ receipt: {} }),
  };
  const home = async (path: string, init: RequestInit = {}): Promise<Response> => {
    if (path === "/api/v1") return Response.json({ operations: contract.OPERATIONS });
    if (path === "/api/jobs") return Response.json({ pending: [], running: [], recent: jobs });
    const { id, params } = matched(init.method ?? "GET", path);
    const one = { id, params, body: init.body ? JSON.parse(String(init.body)) : {} };
    if (id !== "creation.get") sent.push(one);
    const answer = (await (on[id] ?? DEFAULTS[id])?.(one)) ?? ok({}, 202);
    return Response.json(answer.body, { status: answer.status });
  };

  beforeAll(() => {
    restore = installFakeDom({
      fetch: home,
      window: { history: { state: null, replaceState: () => {} } },
    });
    const real = globalThis.setTimeout;
    // The page looks again after a while and speaks on a later task: here, both at once.
    wait = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) =>
      real(fn, 0)) as unknown as typeof setTimeout);
  });
  afterAll(() => {
    wait.mockRestore();
    restore();
  });
  beforeEach(() => {
    resetDiscovery();
    clearFakeDom();
    [on, sent, jobs] = [{}, [], []];
  });
  // A page left behind stops looking.
  afterEach(() => shown?.abort());

  const settled = async () => {
    for (let i = 0; i < 16; i += 1) {
      await new Promise((done) => setImmediate(done));
      await new Promise((done) => setTimeout(done, 0));
    }
  };
  async function open(session: Row) {
    shown?.abort();
    clearFakeDom();
    held = session;
    shown = new AbortController();
    const root = fakeDocument.createElement("main");
    fakeBody.appendChild(root);
    await renderCreate(root, { route: { query: { session: held["id"] } }, signal: shown.signal });
    await settled();
    said.length = 0;
    sent = [];
  }
  const find = (id: string) => fakeDocument.getElementById(id) as FakeNode;
  const title = () => under(fakeBody).find((n) => n.tag === "h2")?.textContent;
  const focused = () => fakeDocument.activeElement.id;
  const page = () => fakeBody.textContent;
  const press = async (id: string) => {
    find(id).focus();
    find(id).click();
    await settled();
  };
  const pick = (id: string) => {
    const group = under(fakeBody).filter((n) => n.attrs["name"] === find(id).attrs["name"]);
    for (const node of group) node.checked = node.id === id;
    find(id).fire("change");
  };
  const sentAs = (id: string) => sent.filter((s) => s.id === id).map((s) => s.body);

  describe("build and rehearse", () => {
    test("a made harness goes on from its summary, and a build runs its code only when that is ticked", async () => {
      await open(made());
      expect([title(), find("create-go").textContent]).toEqual([
        "Your harness is made",
        "Build and rehearse it",
      ]);
      await press("create-go");
      expect([title(), focused()]).toEqual(["Build and rehearse", "create-heading"]);
      expect(find("create-rehearse")).toBeNull();
      await press("create-build");
      expect(sentAs("creation.build")).toEqual([{}]);
      find("create-check-start").checked = true;
      find("create-check-start").fire("change");
      await press("create-build");
      expect(sentAs("creation.build")).toEqual([{}, { check: true }]);
    });

    test("while it works focus stays on the button, and how it ended is said politely", async () => {
      await open(withBuild());
      const work = Promise.withResolvers<void>();
      on["creation.build"] = () => {
        held = withBuild({}, { steps: [step("build", "working")] });
        void work.promise.then(() => {
          held = withBuild({}, { steps: [step("build", "succeeded")] });
        });
        return ok({ job: "job_1" }, 202);
      };
      await press("create-build");
      expect([focused(), find("create-build").attrs["aria-disabled"]]).toEqual([
        "create-build",
        "true",
      ]);
      expect(find("create-at-work").textContent).toBe(BUILD_COPY.building);
      // A press while it works sends nothing.
      const before = sentAs("creation.build").length;
      work.resolve();
      await settled();
      expect([focused(), find("create-at-work"), said.at(-1)]).toEqual([
        "create-build",
        null,
        BUILD_COPY.built,
      ]);
      expect(sentAs("creation.build")).toHaveLength(before);
    });

    test("a stale build asks for another, and offers no rehearsal of the old one", async () => {
      await open(withBuild({ build: build({ stale: true }) }, { next: "build" }));
      expect(page()).toContain(BUILD_COPY.stale);
      expect([find("create-rehearse"), find("create-go")]).toEqual([null, null]);
    });

    test("the job is the setup's own or typed, and code runs only when it is picked", async () => {
      await open(withBuild({ sandbox: true }));
      expect(page()).toContain("Tidy my notes.");
      expect(find("create-rehearse-text").parentNode?.hidden).toBe(true);
      await press("create-rehearse");
      expect(sentAs("creation.rehearse")).toEqual([{ case: "rehearsal_01" }]);
      pick("create-rehearse-job-text");
      expect(find("create-rehearse-text").parentNode?.hidden).toBe(false);
      await press("create-rehearse");
      expect(find("create-rehearse-text-error").textContent).toBe(BUILD_COPY.jobNeeded);
      find("create-rehearse-text").value = "Tidy the shed.";
      find("create-rehearse-text").fire("input");
      pick("create-rehearse-code-host");
      expect(page()).toContain(BUILD_COPY.hostSays);
      await press("create-rehearse");
      expect(sentAs("creation.rehearse").at(-1)).toEqual({ input: "Tidy the shed.", code: "host" });
    });

    test("no sandbox here, no such choice", async () => {
      await open(withBuild({ sandbox: false }));
      expect(find("create-rehearse-code-sandbox")).toBeNull();
      expect(find("create-rehearse-code-none").checked).toBe(true);
    });

    const SHOWN = {
      rehearsal: {
        id: RH,
        state: "completed",
        deployment: DEP,
        code: "none",
        cost: { usdMicros: 20_000, unpriced: false },
      },
      notes: ["Rehearsed as if you had accepted this work."],
      estimate: { jobsPerWeek: 5, from: "default", usdMicrosPerWeek: 100_000 },
      shown: {
        job: "Tidy my notes.",
        answer: "<b>Tidied</b>",
        effects: [{ tool: "WorkspacePublish", preview: '{"title":"Tidy"}', why: "external" }],
        asked: [{ tool: "Bash", preview: "rm -r old" }],
        sources: [{ tool: "Read", what: "notes.md" }],
        diff: "+ tidy\n",
      },
      note: null,
    };
    const rehearsed = () =>
      withBuild(
        { rehearsal: { id: RH, state: "completed" } },
        { state: "ready", next: "activate" },
      );

    test("what it showed is drawn as text, in its own scroll box, with a week the person can change", async () => {
      on["rehearsals.get"] = () => ok(SHOWN);
      await open(rehearsed());
      // It opens where it goes on; the page before shows the rehearsal.
      expect(title()).toBe("Activate");
      await press("create-back");
      expect(page()).toContain("<b>Tidied</b>");
      expect(page()).toContain(HELD_BACK.external);
      expect(under(fakeBody).some((n) => n.tag === "b")).toBe(false);
      const box = under(fakeBody).find((n) => n.className === "table-scroll");
      expect([box?.attrs["tabindex"], box?.textContent]).toEqual(["0", "+ tidy\n"]);
      expect(page()).toContain("About $0.10 a week for 5 jobs.");
      find("create-rehearsal-jobs").value = "20";
      find("create-rehearsal-jobs").fire("input");
      expect(page()).toContain("About $0.40 a week for 20 jobs.");
    });

    test("a corrected answer is kept as an example, and the other two ways are links", async () => {
      on["rehearsals.get"] = () => ok(SHOWN);
      await open(rehearsed());
      await press("create-back");
      await press("create-wrong");
      expect(focused()).toBe("create-expected");
      const links = under(fakeBody).flatMap((n) => (n.tag === "a" ? [n.attrs["href"]] : []));
      expect(links).toContain(`#/h/${HRN}/quality/criteria`);
      expect(links).toContain(`#/h/${HRN}/setup/spec`);
      await press("create-expected-save");
      expect(find("create-expected-error").textContent).toBe(BUILD_COPY.expectedNeeded);
      find("create-expected").value = "Leave the shed alone.";
      find("create-expected").fire("input");
      on["creation.corrections.add"] = () =>
        refused(409, "already_corrected", "Corrected already.");
      await press("create-expected-save");
      expect(find("create-expected-error").textContent).toBe("Corrected already.");
      on["creation.corrections.add"] = () => ok({ case: "corrected_1" });
      await press("create-expected-save");
      expect(sentAs("creation.corrections.add").at(-1)).toEqual({
        rh: RH,
        expected: "Leave the shed alone.",
      });
      expect(fakeDocument.activeElement.textContent).toBe(BUILD_COPY.corrected);
    });

    test("a harness that can't be rehearsed says so, and goes on", async () => {
      await open(withBuild({ rehearsable: false }, { next: "activate" }));
      await press("create-back");
      expect(page()).toContain(BUILD_COPY.noRehearsal);
      expect(find("create-rehearse")).toBeNull();
      await press("create-go");
      expect(title()).toBe("Activate");
    });
  });

  describe("activate", () => {
    const ready = (over: Row = {}, more: Row = {}) =>
      withBuild(
        { rehearsal: { id: RH, state: "completed" }, ...over },
        { state: "ready", next: "activate", ...more },
      );
    const activated = () => {
      held = ready({ build: build({ state: "active" }) }, { state: "activated", next: null });
      return ok({ deployment: {}, start: { state: "starting" } });
    };

    test("each check is a line, what is missing has its command, and the refusal is drawn again", async () => {
      const missing = [
        line("rehearsal", "not-run", { say: "This build was not rehearsed.", verb: "x" }),
        ...ALL_PASSED.slice(1),
      ];
      on["creation.gates"] = () => ok({ deployment: DEP, owner: true, gates: missing });
      await open(ready());
      expect(under(find("create-checks")).filter((n) => n.tag === "li")).toHaveLength(5);
      expect(page()).toContain("This build was not rehearsed.");
      on["creation.activate"] = () =>
        refused(409, "conflict", "Its keys are missing.", {
          details: { gates: [line("connections", "failed", { say: "No key is set." })] },
        });
      await press("create-activate");
      expect([title(), focused()]).toEqual(["Activate", "create-activate"]);
      expect(find("create-checks").textContent).toContain("No key is set.");
      expect(said.at(-1)).toContain("Its keys are missing.");
      expect(sentAs("notifications.preferences.put")).toEqual([]);
      // The way to rehearse it is on the line that asks for it.
      on["creation.gates"] = () => ok({ deployment: DEP, owner: true, gates: missing });
      await open(ready());
      await press("create-to-rehearse");
      expect(title()).toBe("Build and rehearse");
    });

    test("only the owner confirms what cannot be shown, one box each, and unticked", async () => {
      const needs = [line("spend", "needs-owner", { say: "No limit.", ack: ["unbounded-spend"] })];
      on["creation.gates"] = () => ok({ deployment: DEP, owner: false, gates: needs });
      await open(ready());
      expect(find("create-ack-unbounded-spend")).toBeNull();
      expect(page()).toContain(BUILD_COPY.ownerOnly);
      on["creation.gates"] = () => ok({ deployment: DEP, owner: true, gates: needs });
      await open(ready());
      expect(find("create-ack-unbounded-spend").checked).toBe(false);
      await press("create-activate");
      expect([sentAs("creation.activate"), focused()]).toEqual([[], "create-ack-unbounded-spend"]);
      find("create-ack-unbounded-spend").checked = true;
      on["creation.activate"] = activated;
      await press("create-activate");
      expect(sentAs("creation.activate")).toEqual([
        { deployment: DEP, host: "here", start: true, acknowledge: ["unbounded-spend"] },
      ]);
      expect([title(), focused()]).toEqual(["Your harness is activated", "create-heading"]);
    });

    test("another build finished meanwhile: its checks are drawn, no tick is kept, and the button asks again", async () => {
      const NEWER = "dep_01m76e6f05hp514w9j4v3qymkb";
      const needs = [line("spend", "needs-owner", { say: "No limit.", ack: ["unbounded-spend"] })];
      on["creation.gates"] = () => ok({ deployment: DEP, owner: true, gates: needs });
      await open(ready());
      expect(page()).toContain(`--deployment ${DEP}`);
      find("create-ack-unbounded-spend").checked = true;
      const says = "A newer build is there now. Look at its checks, then activate it.";
      const newer = [
        line("connections", "failed", { say: "No key is set." }),
        line("spend", "needs-owner", { say: "No limit here either.", ack: ["unbounded-spend"] }),
      ];
      on["creation.activate"] = () =>
        refused(409, "build_changed", says, {
          details: { deployment: NEWER, owner: true, gates: newer },
        });
      // Two presses at once: one request.
      find("create-activate").focus();
      find("create-activate").click();
      find("create-activate").click();
      await settled();
      expect(sentAs("creation.activate")).toHaveLength(1);
      expect([title(), focused(), said.at(-1)]).toEqual([
        "Activate",
        "create-activate",
        expect.stringContaining(says),
      ]);
      expect(find("create-checks").textContent).toContain("No key is set.");
      expect(find("create-ack-unbounded-spend").checked).toBe(false);
      expect(page()).toContain(`--deployment ${NEWER}`);
      expect(page()).not.toContain(DEP);
      expect(sentAs("notifications.preferences.put")).toEqual([]);
      // Pressed again, it asks for the owner's word again, and then names the newer build.
      await press("create-activate");
      expect([sentAs("creation.activate").length, focused()]).toEqual([
        1,
        "create-ack-unbounded-spend",
      ]);
      find("create-ack-unbounded-spend").checked = true;
      on["creation.activate"] = activated;
      await press("create-activate");
      expect(sentAs("creation.activate").at(-1)).toMatchObject({ deployment: NEWER });
    });

    test("checks that cannot be read are read again, and nothing is activated blind", async () => {
      on["creation.gates"] = () => refused(503, "unavailable", "Not now.");
      await open(ready());
      expect(find("create-activate")).toBeNull();
      expect(page()).toContain("Not now.");
      on["creation.gates"] = () => ok({ deployment: DEP, owner: true, gates: ALL_PASSED });
      await press("create-look");
      expect(find("create-activate").textContent).toBe("Activate it");
    });

    test("a server is explained and nothing is sent; a missing service has its command", async () => {
      on["harnesses.availability"] = () =>
        ok({
          statements: [
            {
              id: "no-restart-after-reboot",
              text: "x",
              tone: "warn",
              verb: "crewhaus hangar install",
            },
          ],
        });
      await open(ready());
      pick("create-host-server");
      expect([find("create-activate").hidden, find("create-server").hidden]).toEqual([true, false]);
      const links = under(find("create-server")).flatMap((n) => n.attrs["href"] ?? []);
      expect(links).toEqual(["#/harnesses"]);
      pick("create-host-service");
      expect([find("create-activate").hidden, find("create-service").hidden]).toEqual([
        false,
        false,
      ]);
      expect(find("create-service").textContent).toContain("crewhaus hangar install");
      pick("create-host-here");
      expect(find("create-service").hidden).toBe(true);
      expect(sent.map((s) => s.id)).not.toContain("creation.activate");
    });

    test("one that runs when it is asked is asked for no place", async () => {
      await open(ready({ runsContinuously: false }));
      expect(find("create-host-here")).toBeNull();
      on["creation.activate"] = activated;
      await press("create-activate");
      expect(sentAs("creation.activate")).toEqual([
        { deployment: DEP, host: "here", start: false },
      ]);
    });

    test("ticked, the summary is a request of its own after the activation; unticked, none is sent", async () => {
      on["creation.activate"] = activated;
      await open(ready());
      expect(find("create-summary").checked).toBe(true);
      await press("create-activate");
      const order = sent.map((s) => s.id);
      expect(order.indexOf("notifications.preferences.put")).toBeGreaterThan(
        order.indexOf("creation.activate"),
      );
      const [put] = sentAs("notifications.preferences.put");
      expect(Object.keys(put ?? {}).sort()).toEqual(["digest", "rules"]);
      expect(find("create-notice").textContent).toBe(BUILD_COPY.summarySaved);

      await open(ready());
      find("create-summary").checked = false;
      find("create-summary").fire("change");
      on["creation.activate"] = activated;
      await press("create-activate");
      expect(title()).toBe("Your harness is activated");
      expect(sentAs("notifications.preferences.put")).toEqual([]);
    });

    test("a refused or failed save says so, and the harness is activated all the same", async () => {
      for (const [op, status] of [
        ["notifications.preferences.put", 403],
        ["notifications.preferences.put", 500],
        ["notifications.preferences.get", 500],
      ] as const) {
        on = {};
        await open(ready());
        on["creation.activate"] = activated;
        on[op] = () => refused(status, "x", "Not now.");
        await press("create-activate");
        expect([op, status, title()]).toEqual([op, status, "Your harness is activated"]);
        expect(find("create-notice").textContent).toBe(`${BUILD_COPY.summaryNot} Not now.`);
      }
    });

    test("someone who set their notifications starts unticked, with a link to them", async () => {
      on["notifications.preferences.get"] = () => ok({ mine: {}, updatedAt: "2026-12-01" });
      await open(ready());
      expect(find("create-summary").checked).toBe(false);
      expect(find("create-summary").attrs["aria-describedby"]).toBe("create-summary-own");
      const links = under(find("create-summary-own")).flatMap((n) => n.attrs["href"] ?? []);
      expect(links).toEqual(["#/settings/notifications"]);
    });

    test("while its packages install the page says so; when they can't, it can be tried again", async () => {
      await open(ready());
      const work = Promise.withResolvers<void>();
      const at = (state: string, rest = {}) =>
        ready(
          { build: build({ state: "active" }) },
          { state: "activated", next: "activate", steps: [step("activate", state, rest)] },
        );
      on["creation.activate"] = () => {
        held = at("working");
        void work.promise.then(() => {
          held = at("needs-user-action", { remedy: "install-runtime-packages" });
        });
        return ok({ start: { state: "installing" } });
      };
      await press("create-activate");
      expect(find("create-start-says").textContent).toBe(BUILD_COPY.installing);
      const why = "The registry was not reached. In its folder, run: bun install --cwd dist";
      jobs = [{ kind: "harness-install", harnessId: HRN, state: "failed", error: why }];
      work.resolve();
      await settled();
      expect([find("create-start-says").textContent, said.at(-1)]).toEqual([
        `${BUILD_COPY.install} ${why}`,
        BUILD_COPY.install,
      ]);
      on["creation.activate"] = () => {
        held = at("succeeded");
        return ok({ start: { state: "starting" } });
      };
      await press("create-start-again");
      // The build that runs is named, not whichever is the newest.
      expect(sentAs("creation.activate").at(-1)).toMatchObject({ deployment: DEP });
      expect(find("create-start-says").textContent).toBe(BUILD_COPY.starting);
      expect(find("create-start-again")).toBeNull();
    });
  });
});
