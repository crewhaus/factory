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
  callWords,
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
import { CREATE_COPY, renderCreate } from "../assets/js/views/create.js";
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
const build = (over: Row = {}) => ({
  deployment: DEP,
  state: "prepared",
  stale: false,
  byLastStep: true,
  ...over,
});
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
    triedSinceBuild: true,
    rehearsable: true,
    runsContinuously: true,
    sandbox: false,
    example: { id: "rehearsal_01", text: "Tidy my notes." },
    start: null,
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

  test("a call is a sentence a newcomer reads, and its tool's name is never in it", () => {
    const says = (tool: string, input?: unknown) =>
      callWords({ tool, preview: typeof input === "string" ? input : JSON.stringify(input) });
    expect(says("WorkspacePublish", { title: "Round it" })).toBe("Open a pull request: Round it");
    expect(says("Bash", { command: "rm -r old\necho done" })).toBe("Run a command: rm -r old");
    expect(says("Write", { path: "x".repeat(200) })).toBe(`Write a file: ${"x".repeat(100)}…`);
    // Cut in the middle when it was kept, and one with nothing to say on what.
    expect(says("WorkspacePublish", '{"title":"Rou')).toBe("Open a pull request");
    expect(says("WorkspaceCheck", {})).toBe("Run the project's checks");
    for (const tool of ["ChatPost", "constructor"]) expect(says(tool, {})).toBe("Use a tool");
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
    expect(buildModel(failed, jobs).end).toBe(
      `${BUILD_COPY.notBuilt} there is no tool called wriet`,
    );
    expect(lastJob([], HRN, "harness-build")).toBeNull();
    const fixed = made({ steps: [step("build", "succeeded")] });
    expect(buildModel(fixed, jobs).end).toBeNull();
  });

  test("how a build ended is said of the build that is there: red, an earlier one, or not known", () => {
    const end = (state: string, over: Row | null) =>
      buildModel(
        over === null
          ? made({ steps: [step("build", state)] })
          : withBuild({ build: build(over) }, { steps: [step("build", state)] }),
      ).end;
    expect(end("failed", null)).toBe(BUILD_COPY.notBuilt);
    expect(end("failed", { startCheck: "failed" })).toBe(BUILD_COPY.builtRed);
    expect(end("failed", { startCheck: "failed", byLastStep: false })).toBe(BUILD_COPY.notRebuilt);
    expect(end("failed", { byLastStep: false })).toBe(BUILD_COPY.notRebuilt);
    for (const over of [null, {}]) expect(end("unknown", over)).toBe(BUILD_COPY.buildUnknown);
    expect(end("succeeded", {})).toBeNull();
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
  const tick = (id: string) => {
    find(id).checked = true;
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
      // A press while it works sends nothing, on either button, and says that it waits.
      const before = sentAs("creation.build").length;
      for (const id of ["create-rehearse", "create-build"]) {
        said.length = 0;
        await press(id);
        expect([id, focused(), said.at(-1)]).toEqual([id, id, CREATE_COPY.wait]);
      }
      expect(sentAs("creation.build")).toHaveLength(before);
      expect(sentAs("creation.rehearse")).toEqual([]);
      work.resolve();
      await settled();
      expect([focused(), find("create-at-work"), said.at(-1)]).toEqual([
        "create-build",
        null,
        BUILD_COPY.built,
      ]);
      expect(sentAs("creation.build")).toHaveLength(before);
    });

    /** The page of a build while a step on it is at work, and what ends that. */
    async function atWork(name: "build" | "rehearse", from: Row = {}) {
      await open(withBuild(from, { steps: [step(name, "working")] }));
      return async (session: Row) => {
        held = session;
        await settled();
      };
    }

    test("a build that does not start, a rebuild that was not made and one nobody knows of are said as they are", async () => {
      for (const [state, over, says] of [
        ["failed", { startCheck: "failed" }, BUILD_COPY.builtRed],
        ["failed", { byLastStep: false }, BUILD_COPY.notRebuilt],
        ["unknown", { byLastStep: false }, BUILD_COPY.buildUnknown],
      ] as const) {
        const ends = await atWork("build");
        await ends(withBuild({ build: build(over) }, { steps: [step("build", state)] }));
        expect([find("create-build-end").textContent, said.at(-1)]).toEqual([says, says]);
        expect(page()).not.toContain(BUILD_COPY.notBuilt);
      }
    });

    test("a rehearsal that left no record says so on the page, in its job's words or what it needs", async () => {
      jobs = [
        {
          kind: "harness-rehearse",
          harnessId: HRN,
          state: "failed",
          error: "Another rehearsal is still running here.",
        },
      ];
      const why = `${BUILD_COPY.notRehearsed} Another rehearsal is still running here.`;
      for (const before of [null, { id: RH, state: "completed", byLastStep: false }]) {
        const ends = await atWork("rehearse");
        await ends(withBuild({ rehearsal: before }, { steps: [step("rehearse", "failed")] }));
        expect([find("create-rehearse-end").textContent, said.at(-1)]).toEqual([why, why]);
      }
      // A build made since has not been tried: what the earlier one ran into is not said of it.
      const since = { triedSinceBuild: false };
      await open(withBuild(since, { steps: [step("rehearse", "failed")] }));
      expect(find("create-rehearse-end")).toBeNull();
      jobs = [];
      const ends = await atWork("rehearse");
      const remedy = { remedy: "set-model-credential" };
      await ends(withBuild({}, { steps: [step("rehearse", "needs-user-action", remedy)] }));
      expect(find("create-rehearse-end").textContent).toBe(
        `${BUILD_COPY.notRehearsed} Set a model key, then try again.`,
      );
    });

    test("focus and an open fold stay where a person is when the work ends", async () => {
      const ends = await atWork("build");
      const fold = () =>
        under(fakeBody).find((n) => n.tag === "details" && n.textContent.startsWith("Technical"));
      const summary = () => fold()?.firstChild as FakeNode;
      (fold() as FakeNode).open = true;
      summary().focus();
      const was = summary();
      await ends(withBuild({}, { steps: [step("build", "succeeded")] }));
      expect(summary()).not.toBe(was);
      expect([fakeDocument.activeElement === summary(), fold()?.open]).toEqual([true, true]);
    });

    test("Home that does not answer is said once while it works, and taken back when it does", async () => {
      const ends = await atWork("build");
      on["creation.get"] = () => refused(503, "unavailable", "Home could not be reached.");
      await settled();
      const times = said.filter((words) => words.includes("Home could not be reached."));
      expect(times).toHaveLength(1);
      expect(page()).toContain("Home could not be reached.");
      expect(find("create-at-work").textContent).toBe(BUILD_COPY.building);
      on = {};
      await ends(withBuild({}, { steps: [step("build", "succeeded")] }));
      expect(said.at(-1)).toBe(BUILD_COPY.built);
      expect(under(fakeBody).some((n) => n.className === "reason" && !n.hidden)).toBe(false);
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
        { rehearsal: { id: RH, state: "completed", byLastStep: true } },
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
      // What it would have done leads with a sentence; the tool is one of the details.
      expect(page()).toContain("Open a pull request: Tidy.");
      const names = under(fakeBody).filter((n) => n.tag === "code" && n.textContent === "Bash");
      expect(names).toHaveLength(1);
      for (let at = names[0]; at !== undefined; at = at.parentNode as FakeNode) {
        if (at.tag === "details") break;
        expect(at.tag).not.toBe("li");
      }
    });

    test("only a rehearsal that completed can be corrected, and the jobs a week stay as typed", async () => {
      on["rehearsals.get"] = () =>
        ok({ ...SHOWN, rehearsal: { ...SHOWN.rehearsal, state: "failed" } });
      const failed = { id: RH, state: "failed", byLastStep: true };
      await open(withBuild({ rehearsal: failed }, { steps: [step("rehearse", "failed")] }));
      expect(find("create-rehearsal-title")).not.toBeNull();
      expect(find("create-wrong")).toBeNull();
      on["rehearsals.get"] = () => ok(SHOWN);
      await open(rehearsed());
      await press("create-back");
      find("create-rehearsal-jobs").value = "20";
      find("create-rehearsal-jobs").fire("input");
      await press("create-go");
      await press("create-back");
      expect(find("create-rehearsal-jobs").value).toBe("20");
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
      // Why nothing was sent stands beside the box, tied to it, until it is ticked.
      const box = find("create-ack-unbounded-spend");
      const error = find("create-ack-unbounded-spend-error");
      expect([error.textContent, error.hidden, box.attrs["aria-invalid"]]).toEqual([
        BUILD_COPY.confirm,
        false,
        "true",
      ]);
      expect(box.attrs["aria-describedby"]).toBe("create-ack-unbounded-spend-error");
      expect(find("create-checks").contains(error)).toBe(true);
      expect(page()).not.toContain("--ack");
      tick("create-ack-unbounded-spend");
      expect([error.hidden, box.attrs["aria-invalid"]]).toEqual([true, undefined]);
      expect(page()).toContain("--host here --ack unbounded-spend");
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
      tick("create-ack-unbounded-spend");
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
      tick("create-ack-unbounded-spend");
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
      expect(said.at(-1)).toBe(BUILD_COPY.checksRead);
    });

    const ABSENT = {
      id: "no-restart-after-reboot",
      text: "x",
      tone: "warn",
      verb: "crewhaus hangar install",
    };

    test("the service looked for again: what was found is said, focus has a place, and ticks stay for the build", async () => {
      const needs = [line("spend", "needs-owner", { say: "No limit.", ack: ["unbounded-spend"] })];
      let deployment = DEP;
      on["creation.gates"] = () => ok({ deployment, owner: true, gates: needs });
      on["harnesses.availability"] = () => ok({ statements: [ABSENT] });
      await open(ready());
      tick("create-ack-unbounded-spend");
      pick("create-host-service");
      expect(page()).toContain("--host service --ack unbounded-spend");
      await press("create-look-service");
      expect([said.at(-1), focused()]).toEqual([BUILD_COPY.serviceNotYet, "create-look-service"]);
      expect(find("create-ack-unbounded-spend").checked).toBe(true);
      on["harnesses.availability"] = () => refused(503, "unavailable", "Not now.");
      await press("create-look-service");
      expect([said.at(-1), focused()]).toEqual([BUILD_COPY.serviceUnknown, "create-look-service"]);
      on["harnesses.availability"] = () => ok({ statements: [] });
      await press("create-look-service");
      expect([said.at(-1), focused()]).toEqual([BUILD_COPY.serviceHere, "create-host-service"]);
      expect(find("create-look-service")).toBeNull();
      expect(find("create-ack-unbounded-spend").checked).toBe(true);
      // Another build is there by the next look: nobody confirmed that one.
      on["harnesses.availability"] = () => ok({ statements: [ABSENT] });
      await open(ready());
      tick("create-ack-unbounded-spend");
      pick("create-host-service");
      deployment = "dep_01m76e6f05hp514w9j4v3qymkb";
      await press("create-look-service");
      expect(find("create-ack-unbounded-spend").checked).toBe(false);
    });

    test("a server is explained and nothing is sent; a missing service has its command", async () => {
      on["harnesses.availability"] = () => ok({ statements: [ABSENT] });
      await open(ready());
      pick("create-host-server");
      expect([find("create-activate").hidden, find("create-server").hidden]).toEqual([true, false]);
      expect(page()).not.toContain("crewhaus create activate");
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

    test("the start after an installation is said as it ended, with its command, and never made up", async () => {
      const message = "It is activated, and could not be started (refused: not allowed).";
      const verb = `crewhaus daemon start ${HRN}`;
      for (const [start, says, command] of [
        [{ state: "not-started", message, verb }, message, verb],
        [{ state: "starting" }, BUILD_COPY.starting, ""],
        [null, BUILD_COPY.startUnknown, ""],
      ] as const) {
        await open(ready());
        const work = Promise.withResolvers<void>();
        const at = (state: string, kept: object | null) =>
          ready(
            { build: build({ state: "active" }), start: kept },
            { state: "activated", next: null, steps: [step("activate", state)] },
          );
        on["creation.activate"] = () => {
          held = at("working", null);
          void work.promise.then(() => {
            held = at("succeeded", start);
          });
          return ok({ start: { state: "installing" } });
        };
        await press("create-activate");
        work.resolve();
        await settled();
        expect([find("create-start-says").textContent, said.at(-1)]).toEqual([says, says]);
        expect(page().includes("crewhaus daemon start")).toBe(command !== "");
      }
    });
  });
});
