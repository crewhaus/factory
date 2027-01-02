/**
 * One people check for everything a conversation holds: its transcript, inspections, raw
 * files, proofs, saved tool results, run detail, feeds, streams and the text a review quotes
 * are served, or withheld, together. A conversation that used private profile notes is kept
 * from every caller, and every conversation is when that can't be told; its runs' rows, ids
 * and states stay.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DomainChecker } from "@crewhaus/access-control";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import {
  CACHE_INDEX_DIR,
  PEOPLE_MARKER,
  _setIoTapForTest,
  append,
  appendCarriedRun,
  appendTouchedChildren,
  appendTouchedRow,
  projectionRel,
  readTouchedSessions,
  runStartersIn,
  runsLedger,
  subAgentsStartedBy,
} from "@crewhaus/control-records";
import {
  RUNS_PROJECTION,
  RUN_LINKS_MAX,
  type RunsState,
  projectOnce,
  recordRunSensitivity,
} from "@crewhaus/control-service";
import { entriesFromQuarantine } from "@crewhaus/feedback-distill";
import { appendRunLedger, patchRunLedger } from "@crewhaus/harness-supervisor";
import { IN_PROPORTION, growth } from "../../control-records/src/__test__/work";
import { bearer } from "./__test__/browser";
import { type V1Home, v1Home } from "./__test__/v1-home";
import { systemAccess } from "./access";
import { logLine } from "./fixture";
import {
  LIVE_MARKS_REFRESH_MS,
  type PeopleMarkDeps,
  executionMarksOf,
  forensicsShown,
  liveExecutionShown,
  peopleMarksOf,
  requestShownOf,
  sessionWithheld,
  sessionsShownOf,
} from "./people-marks";
import { reviewInbox } from "./review";
import { searchGate } from "./search-gate";
import { sessionOfFile, touchedOf } from "./sessions";
import { type RunFound, peopleWithheld, runsReadOf } from "./v1/runs";

const AT = "2026-11-20T00:00:00.000Z";
const CANARY = ["CANARY", "NOTE", "7731"].join("-");
const TRACE_KIND = ["canary", "note", "7731"].join("_");
const HRN = "hrn_0000000000000001";
const FILE_MODES = process.platform !== "win32" && process.getuid?.() !== 0;

type Harness = { readonly id: string; readonly dir: string };
type Planted = { readonly session: string; readonly run: string; readonly execution: string };

/** A people domain that releases every marked run while `allow` is set. */
let allow = false;
const people: DomainChecker = (request) =>
  allow && request.ref !== undefined
    ? { allow: true, grant: "test-people-rule" }
    : { allow: false, needs: request.permission, role: null };

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "people-one-check-"));
  dirs.push(dir);
  return dir;
};

function put(dir: string, rel: string, text: string): void {
  const path = join(dir, ".crewhaus", rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

function row(dir: string, id: string, state: string, more: Record<string, unknown> = {}): void {
  const written = append(runsLedger(dir), { id, state, at: AT, trigger: { kind: "api" }, ...more });
  if (!written.ok) throw new Error(written.reason);
}

async function touch(dir: string, session: string, run?: string, parent?: string): Promise<void> {
  const written = await appendTouchedRow(
    dir,
    {
      at: AT,
      session,
      ...(run !== undefined ? { run } : {}),
      ...(parent !== undefined ? { parent } : {}),
      grant: mintId("pgr"),
      rev: 1,
      slot: "asker",
      purpose: "communication",
      domains: ["work"],
      claims: 1,
    },
    { sessionRoot: join(dir, ".crewhaus", "sessions") },
  );
  expect(written).toBe(true);
}

async function mark(dir: string, run: string): Promise<void> {
  const peopleProjection = [`home/person/${mintId("psn")}`];
  expect(await recordRunSensitivity(dir, run, { peopleProjection })).toEqual({ ok: true });
}

const jsonl = (lines: readonly unknown[]): string =>
  lines.map((line) => `${JSON.stringify(line)}\n`).join("");

const bundle = {
  version: 1,
  level: "cited",
  verdict: "pass",
  bundleHash: `sha256:${"ab".repeat(32)}`,
  claims: [
    {
      text: `The claim says ${CANARY}.`,
      status: "met",
      best: "cited",
      bindings: [{ kind: "source", ref: "docs/a.md", excerpt: `The excerpt says ${CANARY}.` }],
    },
  ],
};

/** A conversation with everything one leaves: a log, a run, its trace, a saved result, a proof. */
function conversation(dir: string, spec: string, n: number): Planted {
  const [session, execution] = [`sess_00000000000000d${n}`, `run_00000000000000e${n}`];
  const run = mintRunId();
  put(
    dir,
    `sessions/${session}.jsonl`,
    jsonl([
      logLine("run_stamp", { run }, AT),
      ...[
        logLine("user_message", { content: `tell me about ${CANARY}` }, AT),
        logLine("assistant_message", { content: [{ type: "text", text: CANARY }] }, AT),
      ].map((line) => ({ ...(line as object), run })),
    ]),
  );
  appendRunLedger(dir, {
    runId: execution,
    kind: "daemon",
    argv: ["crewhaus", "daemon"],
    startedAt: AT,
    logFile: `logs/${execution}.log`,
  });
  put(
    dir,
    `sessions/${session}.json`,
    JSON.stringify({ id: session, name: "a talk", target: "cli", updatedAt: AT }),
  );
  put(dir, `run/logs/${execution}.log`, `${CANARY} in the prose\n`);
  put(
    dir,
    `run/logs/${execution}.events.jsonl`,
    jsonl([{ kind: TRACE_KIND, runId: run, timestamp: AT, note: CANARY }]),
  );
  put(dir, `tool-results/${run}/toolu_01.txt`, `${CANARY}\n`);
  put(dir, `proofs/${spec}/${session}/turn-1.json`, JSON.stringify(bundle));
  row(dir, run, "running", { session, execution });
  row(dir, run, "succeeded", { execution });
  return { session, run, execution };
}

let home: V1Home;
let clock = Date.now();
beforeAll(async () => {
  home = await v1Home({
    domains: { people },
    now: () => clock,
    streamTimings: { pollMs: 10, heartbeatMs: 60_000 },
  });
}, 60_000);
afterAll(() => home?.t.stop());

const get = async (path: string): Promise<{ status: number; text: string }> => {
  const res = await home.t.fetchRaw(path, { headers: bearer(home.session) });
  return { status: res.status, text: await res.text() };
};

/** What serves the words of a conversation, and whether its answer quotes them. */
const pathsOf = (h: Harness, { session, run }: Planted, spec: string) =>
  [
    [`/api/h/${h.id}/sessions/${session}`, true],
    [`/api/h/${h.id}/sessions/${session}?raw=1`, true],
    [`/api/v1/harnesses/${h.id}/sessions/${session}/inspect`, false],
    [`/api/v1/runs/${run}/inspect?harness=${h.id}`, false],
    [`/api/v1/runs/${run}/timeline?harness=${h.id}`, false],
    [`/api/v1/runs/${run}/raw?harness=${h.id}`, true],
    [`/api/v1/runs/${run}/export?harness=${h.id}`, false],
    [`/api/v1/runs/${run}/proof?harness=${h.id}`, true],
    [`/api/runs/${session}/proof?harness=${h.id}`, true],
    ...[
      `.crewhaus/sessions/${session}.jsonl`,
      `.crewhaus/proofs/${spec}/${session}/turn-1.json`,
      `.crewhaus/tool-results/${run}/toolu_01.txt`,
    ].map((rel) => [`/api/h/${h.id}/inspect/raw?path=${encodeURIComponent(rel)}`, true] as const),
  ] as const;

/** The frames of a stream that ends, or of what one sent before `until` held. */
async function framesOf(
  path: string,
  until: (text: string) => boolean = () => false,
): Promise<string> {
  const controller = new AbortController();
  const res = await fetch(`${home.t.base}${path}`, {
    headers: bearer(home.session),
    signal: controller.signal,
  });
  expect([path, res.status]).toEqual([path, 200]);
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (until(text)) break;
  }
  controller.abort();
  await reader.cancel().catch(() => undefined);
  return text;
}

describe("a conversation that used private profile notes", () => {
  const SPEC = "one-check";
  let h: Harness;
  let touched: Planted;
  let plain: Planted;
  beforeAll(async () => {
    h = await home.harness(SPEC, { specExtra: "provability:\n  level: cited" });
    touched = conversation(h.dir, SPEC, 1);
    plain = conversation(h.dir, SPEC, 2);
    await touch(h.dir, touched.session);
  }, 60_000);

  /** Every answer of a withheld conversation: refused with one reason, and nothing of its text. */
  async function expectWithheld(which: Planted): Promise<void> {
    for (const [path] of pathsOf(h, which, SPEC)) {
      const res = await get(path);
      expect([path, res.status, res.text.includes("people_withheld")]).toEqual([path, 403, true]);
      expect([path, res.text.includes(CANARY)]).toEqual([path, false]);
    }
    for (const tail of ["", "/events"]) {
      const path = `/api/h/${h.id}/runs/${which.execution}${tail}`;
      const res = await get(path);
      expect([path, res.status, res.text.includes('"hidden":["people"]')]).toEqual([
        path,
        200,
        true,
      ]);
      expect([path, res.text.includes(CANARY)]).toEqual([path, false]);
    }
  }

  async function expectRowsKept(which: Planted): Promise<void> {
    const one = await get(`/api/v1/runs/${which.run}?harness=${h.id}`);
    expect([one.status, one.text.includes("succeeded")]).toEqual([200, true]);
    const all = await get(`/api/v1/harnesses/${h.id}/runs`);
    expect([all.status, all.text.includes(which.run)]).toEqual([200, true]);
  }

  for (const released of [false, true]) {
    test(`is withheld everywhere, people released to the caller: ${released}`, async () => {
      allow = released;
      try {
        await expectWithheld(touched);
        await expectRowsKept(touched);
      } finally {
        allow = false;
      }
    }, 30_000);
  }

  test("leaves an untouched conversation of the same harness served", async () => {
    for (const [path, quotes] of pathsOf(h, plain, SPEC)) {
      const res = await get(path);
      expect([path, res.status]).toEqual([path, 200]);
      if (quotes) expect([path, res.text.includes(CANARY)]).toEqual([path, true]);
    }
    for (const tail of ["", "/events"]) {
      const res = await get(`/api/h/${h.id}/runs/${plain.execution}${tail}`);
      expect([tail, res.status, res.text.includes(CANARY)]).toEqual([tail, 200, true]);
      expect(res.text).not.toContain('"hidden"');
    }
  }, 30_000);

  test("sends its rows on the v1 streams, and its trace as the withheld gap", async () => {
    for (const id of [touched.run, touched.execution]) {
      for (const released of [false, true]) {
        allow = released;
        try {
          const text = await framesOf(`/api/v1/runs/${id}/events?harness=${h.id}`, (sent) =>
            sent.includes('"reason":"withheld"'),
          );
          expect([id, released, text.includes(TRACE_KIND)]).toEqual([id, released, false]);
          expect([id, released, text.includes('"hidden":["people"]')]).toEqual([
            id,
            released,
            true,
          ]);
          if (id === touched.run) expect(text).toContain("event: run.succeeded");
        } finally {
          allow = false;
        }
      }
    }
    for (const id of [plain.run, plain.execution]) {
      const path = `/api/v1/runs/${id}/events?harness=${h.id}`;
      const text = await framesOf(path, (sent) => sent.includes(TRACE_KIND));
      expect([id, text.includes(TRACE_KIND)]).toEqual([id, true]);
    }
  }, 30_000);

  test("is started again by no one, from its run or as a retry of it", async () => {
    for (const released of [false, true]) {
      allow = released;
      try {
        for (const [path, body] of [
          [`/api/v1/harnesses/${h.id}/runs`, { from: touched.run }],
          [`/api/v1/runs/${touched.run}/retry?harness=${h.id}`, {}],
        ] as const) {
          const res = await home.call("POST", path, { body });
          const error = res.body["error"] as Record<string, unknown> | undefined;
          expect([path, res.status, error?.["reason"]]).toEqual([path, 403, "people_withheld"]);
        }
      } finally {
        allow = false;
      }
    }
  });

  test("when the records can't be read, every conversation is withheld, and the page says so", async () => {
    if (!FILE_MODES) return;
    const file = join(h.dir, ".crewhaus", "run", "control", "people", "touched.jsonl");
    chmodSync(file, 0o000);
    try {
      for (const which of [touched, plain]) {
        await expectWithheld(which);
        await expectRowsKept(which);
        const page = await get(`/api/h/${h.id}/sessions/${which.session}`);
        expect(page.text).toContain("couldn't be checked");
      }
    } finally {
      chmodSync(file, 0o600);
    }
  }, 60_000);
});

test("a harness with no people records is served, and its records are never read", async () => {
  const dir = scratch();
  const one = conversation(dir, "plain", 1);
  let calls = 0;
  const deps: PeopleMarkDeps = {
    hangarRoot: scratch(),
    now: () => Date.parse(AT),
    readTouched: (...args) => {
      calls += 1;
      return readTouchedSessions(...args);
    },
    readStarters: (...args) => {
      calls += 1;
      return runStartersIn(...args);
    },
  };
  const marks = peopleMarksOf(deps, systemAccess("test"), HRN, dir);
  expect(marks.sessionWithheld(one.session)).toBeUndefined();
  expect(marks.why(one.run)).toBeUndefined();
  expect(marks.ranFor(mintRunId(), new Map())).toBeUndefined();
  expect(marks.proof(one.execution)).toBeUndefined();
  expect(marks.why(one.execution)).toBeUndefined();
  expect(marks.execution(one.execution).event({ runId: one.run, sessionId: one.session })).toBe(
    true,
  );
  const lines = executionMarksOf(deps, HRN, dir, one.execution);
  expect(lines.trace({ runId: one.run, sessionId: one.session })).toBe("internal");
  expect(marks.keepsSomething).toBe(false);
  expect(calls).toBe(0);
});

test("a run's pages on a harness with no people records open no other conversation's log", async () => {
  const SPEC = "one-check-bare";
  const h = await home.harness(SPEC, { specExtra: "provability:\n  level: cited" });
  const [one, two] = [conversation(h.dir, SPEC, 1), conversation(h.dir, SPEC, 2)];
  const opened: string[] = [];
  _setIoTapForTest({ open: (path) => opened.push(path) });
  try {
    for (const [path] of pathsOf(h, one, SPEC)) {
      expect([path, (await get(path)).status]).toEqual([path, 200]);
    }
    expect((await get(`/api/h/${h.id}/runs/${one.execution}`)).text).toContain(CANARY);
  } finally {
    _setIoTapForTest(undefined);
  }
  expect(opened.length).toBeGreaterThan(0);
  expect(opened.filter((path) => path.includes(two.session))).toEqual([]);
}, 30_000);

/** Everything a run and its execution said goes by the conversation the run carried on. */
describe("a plain run that carried on a conversation that is kept", () => {
  /** What the runs of `which` and its execution said, by its door, and whether it is quoted. */
  const doorsOf = (h: Harness, which: Planted, spec: string) => [
    ...pathsOf(h, which, spec).map(([path]) => path),
    `/api/h/${h.id}/runs/${which.execution}`,
    `/api/h/${h.id}/runs/${which.execution}/events`,
    ...[".log", ".events.jsonl"].map(
      (end) =>
        `/api/h/${h.id}/inspect/raw?path=${encodeURIComponent(`.crewhaus/logs/${which.execution}${end}`)}`,
    ),
  ];
  const isKept = async (path: string): Promise<boolean> => {
    const { status, text } = await get(path);
    expect([200, 403]).toContain(status);
    if (status === 403 && !text.includes("people_withheld")) throw new Error(text);
    const kept = status === 403 || text.includes('"hidden":["people"]');
    if (kept) expect([path, text.includes(CANARY)]).toEqual([path, false]);
    return kept;
  };
  const again = async (h: Harness, run: string) => {
    const out: unknown[] = [];
    for (const [path, body] of [
      [`/api/v1/harnesses/${h.id}/runs`, { from: run }],
      [`/api/v1/runs/${run}/retry?harness=${h.id}`, {}],
    ] as const) {
      const res = await home.call("POST", path, { body });
      out.push([
        res.status,
        (res.body["error"] as Record<string, unknown> | undefined)?.["reason"],
      ]);
    }
    return out;
  };
  /** Whether a v1 stream sends the trace; it says that a frame was withheld when not. */
  const traced = async (h: Harness, id: string): Promise<boolean> => {
    const text = await framesOf(
      `/api/v1/runs/${id}/events?harness=${h.id}`,
      (sent) => sent.includes('"reason":"withheld"') || sent.includes(TRACE_KIND),
    );
    return text.includes(TRACE_KIND);
  };
  const addTo = (dir: string, session: string, ...lines: readonly unknown[]) =>
    appendFileSync(join(dir, ".crewhaus", "sessions", `${session}.jsonl`), jsonl(lines));

  const cases = (["marked", "touched", "touched, its log gone"] as const).flatMap((how) =>
    (["the one it started", "itself"] as const).map((which) => ({ how, which })),
  );
  test.each(cases)(
    "is kept in full, and one beside it is served: $how, in $which",
    async ({ how, which }) => {
      const SPEC = `carried-${how.replaceAll(/[^a-z]+/g, "-")}-${which === "itself" ? 1 : 2}`;
      const h = await home.harness(SPEC, { specExtra: "provability:\n  level: cited" });
      const [starter, carried, plain] = [1, 2, 3].map((n) => conversation(h.dir, SPEC, n)) as [
        Planted,
        Planted,
        Planted,
      ];
      let asked = carried;
      if (which === "itself") {
        // Another run of the first conversation, in an execution of its own.
        const [run, execution] = [mintRunId(), "run_00000000000000e9"];
        appendRunLedger(h.dir, {
          runId: execution,
          kind: "daemon",
          argv: ["crewhaus", "daemon"],
          startedAt: AT,
          logFile: `logs/${execution}.log`,
        });
        put(h.dir, `run/logs/${execution}.log`, `${CANARY} in the prose\n`);
        put(
          h.dir,
          `run/logs/${execution}.events.jsonl`,
          jsonl([{ kind: TRACE_KIND, runId: run, timestamp: AT, note: CANARY }]),
        );
        put(h.dir, `tool-results/${run}/toolu_01.txt`, `${CANARY}\n`);
        addTo(h.dir, starter.session, logLine("run_stamp", { run }, AT));
        row(h.dir, run, "running", { session: starter.session, execution });
        row(h.dir, run, "succeeded", { execution });
        asked = { session: starter.session, run, execution };
      } else {
        // Its first run was a sub-agent's, which has no row. The run asked about came after.
        const child = mintRunId();
        const start = { childRunId: child, childSessionId: carried.session };
        addTo(h.dir, starter.session, logLine("sub_agent_start", start, AT));
        put(
          h.dir,
          `sessions/${carried.session}.jsonl`,
          jsonl([
            logLine("run_stamp", { run: child, parent: starter.run }, AT),
            logLine("run_stamp", { run: carried.run }, AT),
            logLine("user_message", { content: `tell me about ${CANARY}` }, AT),
          ]),
        );
      }
      // A line that names no run is the execution's, and that run's where its rows name it.
      const bare = { kind: TRACE_KIND, timestamp: AT, note: CANARY };
      put(h.dir, `run/logs/${asked.execution}.events.jsonl`, jsonl([bare]));
      for (const { execution } of [asked, plain]) {
        put(h.dir, `logs/${execution}.log`, `${CANARY} in the prose\n`);
        put(h.dir, `logs/${execution}.events.jsonl`, jsonl([{ kind: TRACE_KIND, note: CANARY }]));
      }
      const doors = doorsOf(h, asked, SPEC);
      for (const path of doors) expect([path, await isKept(path)]).toEqual([path, false]);

      if (how === "marked") await mark(h.dir, starter.run);
      else await touch(h.dir, starter.session, starter.run);
      if (how === "touched, its log gone") {
        rmSync(join(h.dir, ".crewhaus", "sessions", `${starter.session}.jsonl`));
      }
      // With the conversation's log gone its own pages have nothing left to keep.
      const left = (path: string) =>
        !(how === "touched, its log gone" && which === "itself") || !path.includes("sessions");
      for (const path of doors.filter(left)) {
        expect([path, await isKept(path)]).toEqual([path, true]);
      }
      expect(await again(h, asked.run)).toEqual([
        [403, "people_withheld"],
        [403, "people_withheld"],
      ]);
      for (const id of [asked.run, asked.execution]) {
        expect([id, await traced(h, id)]).toEqual([id, false]);
      }
      const marks = peopleMarksOf(
        { hangarRoot: scratch(), now: () => clock },
        undefined,
        h.id,
        h.dir,
      );
      const failed = { runId: asked.execution, exitCode: 1, signal: null, tail: [CANARY] };
      expect(forensicsShown(failed as never, marks)).toEqual({
        ...failed,
        tail: [],
        hidden: ["people"],
      } as never);

      for (const path of doorsOf(h, plain, SPEC)) {
        expect([path, await isKept(path)]).toEqual([path, false]);
      }
      for (const id of [plain.run, plain.execution]) {
        expect([id, await traced(h, id)]).toEqual([id, true]);
      }

      // A mark can be released, and then all is served but what a v1 stream traces: the stream
      // asks for no one. Private notes are released to no one.
      allow = true;
      try {
        for (const path of doors.filter(left)) {
          expect([path, await isKept(path)]).toEqual([path, how !== "marked"]);
        }
        expect(await traced(h, asked.run)).toBe(false);
      } finally {
        allow = false;
      }
    },
    60_000,
  );

  test("a feed that is open keeps what such a run says from the next look on, and reads the logs again for it only then", async () => {
    const dir = scratch();
    const [first, next] = ["sess_00000000000000d1", "sess_00000000000000d2"];
    const execution = "run_00000000000000e4";
    const [marked, plain, later] = [mintRunId(), mintRunId(), mintRunId()];
    row(dir, marked, "running", { session: first });
    await mark(dir, marked);
    put(dir, `sessions/${first}.jsonl`, jsonl([logLine("run_stamp", { run: marked }, AT)]));
    row(dir, plain, "running", { session: "sess_00000000000000d3", execution });
    let [now, walks] = [Date.parse(AT), 0];
    const deps: PeopleMarkDeps = {
      hangarRoot: scratch(),
      now: () => now,
      readStarters: (...args) => {
        walks += 1;
        return runStartersIn(...args);
      },
    };
    const live = liveExecutionShown(deps, undefined, HRN, dir, execution);
    const look = () => {
      now += LIVE_MARKS_REFRESH_MS;
      return [live.prose(), live.event({ kind: "x", runId: plain }), walks];
    };
    for (let i = 0; i < 3; i += 1) expect(look()).toEqual([true, true, 1]);
    addTo(
      dir,
      first,
      logLine("sub_agent_start", { childRunId: mintRunId(), childSessionId: next }, AT),
    );
    row(dir, later, "running", { session: next, execution });
    for (let i = 0; i < 3; i += 1) expect(look()).toEqual([false, true, 2]);
    expect(live.event({ kind: "x", runId: later })).toBe(false);
  });

  test("an open feed goes by a start that lands after it read the logs, and by rows that name a conversation later", async () => {
    const [first, next, own] = ["d1", "d2", "d3"].map((end) => `sess_00000000000000${end}`) as [
      string,
      string,
      string,
    ];
    const execution = "run_00000000000000e5";
    for (const queued of [false, true]) {
      const dir = scratch();
      const [marked, plain, child] = [mintRunId(), mintRunId(), mintRunId()];
      row(dir, marked, "running", { session: first });
      await mark(dir, marked);
      put(dir, `sessions/${first}.jsonl`, jsonl([logLine("run_stamp", { run: marked }, AT)]));
      // A run of the conversation that a sub-agent goes on in later, when no row says more of it.
      row(dir, mintRunId(), "running", { session: queued ? own : next, execution });
      if (queued) row(dir, plain, "queued");
      let [now, walks] = [Date.parse(AT), 0];
      const deps: PeopleMarkDeps = {
        hangarRoot: scratch(),
        now: () => now,
        readStarters: (...args) => {
          walks += 1;
          return runStartersIn(...args);
        },
      };
      const live = liveExecutionShown(deps, undefined, HRN, dir, execution);
      const stream = {};
      const traced = () =>
        executionMarksOf(deps, HRN, dir, execution, stream).trace({ runId: child });
      const fresh = () => peopleMarksOf(deps, undefined, HRN, dir).execution(execution);
      const look = () => {
        now += LIVE_MARKS_REFRESH_MS;
        return [live.prose(), live.event({ kind: "x", runId: plain })];
      };
      expect([look(), traced(), walks]).toEqual([[true, true], "internal", 2]);
      const start = { childRunId: child, childSessionId: next };
      addTo(dir, first, logLine("sub_agent_start", start, AT));
      if (queued) {
        row(dir, plain, "running", { session: next, execution });
        for (let i = 0; i < 2; i += 1) expect(look()).toEqual([false, false]);
      } else {
        // No row says anything of a sub-agent's run: its own line does.
        now += LIVE_MARKS_REFRESH_MS;
        // What was asked before that line came is asked again after it.
        live.prose();
        for (let i = 0; i < 2; i += 1) {
          expect(live.event({ kind: "x", runId: child })).toBe(false);
          expect(live.prose()).toBe(false);
          expect(live.event({ kind: "x", sessionId: next })).toBe(false);
          now += LIVE_MARKS_REFRESH_MS;
        }
        expect(traced()).toBe("people");
      }
      expect(fresh().event({ kind: "x", runId: child })).toBe(false);
      expect(fresh().prose).toBe(live.prose());
      // What is known by now is read no more.
      const before = walks;
      now += LIVE_MARKS_REFRESH_MS;
      expect(live.event({ kind: "x", runId: child })).toBe(false);
      expect(walks).toBe(before);
    }
  });

  test("a feed opens no log again while one of them can't be read and nothing changed", async () => {
    const opened: string[] = [];
    for (const n of [5, 20]) {
      const dir = scratch();
      const execution = "run_00000000000000e5";
      const marked = mintRunId();
      row(dir, marked, "running", { session: "sess_00000000000000d1" });
      await mark(dir, marked);
      put(dir, "sessions/sess_00000000000000d2.jsonl", '{"kind":"run_stamp","payl\n');
      for (let i = 0; i < n; i += 1) {
        const [run, session] = [mintRunId(), `sess_000000000000b${String(i).padStart(3, "0")}`];
        row(dir, run, "running", { session, execution });
        const said = logLine("user_message", { content: "hello" }, AT);
        const stamp = logLine("run_stamp", { run }, AT);
        // One has no log, and one does not say how it began.
        if (i !== 1) put(dir, `sessions/${session}.jsonl`, jsonl(i === 2 ? [said] : [stamp, said]));
      }
      let now = Date.parse(AT);
      const deps: PeopleMarkDeps = { hangarRoot: scratch(), now: () => now };
      _setIoTapForTest({ open: (path) => path.endsWith(".jsonl") && opened.push(path) });
      try {
        const logs = () => opened.splice(0).filter((path) => path.includes("sess_")).length;
        const live = liveExecutionShown(deps, undefined, HRN, dir, execution);
        // What can't be told of two of them keeps what ran in the same execution.
        expect(live.prose()).toBe(false);
        expect(logs()).toBeGreaterThan(n);
        for (let i = 0; i < 3; i += 1) {
          now += LIVE_MARKS_REFRESH_MS;
          expect([n, i, live.prose(), logs()]).toEqual([n, i, false, 0]);
        }
      } finally {
        _setIoTapForTest(undefined);
      }
    }
  });

  test("a feed and a stream open nothing again for a run and a conversation that nothing tells of", async () => {
    const dir = scratch();
    const execution = "run_00000000000000e5";
    const marked = mintRunId();
    row(dir, marked, "running", { session: "sess_00000000000000d1" });
    await mark(dir, marked);
    row(dir, mintRunId(), "running", { session: "sess_00000000000000d2", execution });
    // Conversations whose logs are gone, each with its saved summary, and one with its log.
    const gone = [1, 2, 3, 4].map((n) => `sess_000000000000b00${n}`);
    for (const id of gone) {
      put(dir, `sessions-index/${id}.json`, JSON.stringify({ runs: [{ run: mintRunId() }] }));
    }
    const stamp = logLine("run_stamp", { run: mintRunId() }, AT);
    put(dir, "sessions/sess_00000000000000d3.jsonl", jsonl([stamp]));
    let [now, walks] = [Date.parse(AT), 0];
    const deps: PeopleMarkDeps = {
      hangarRoot: scratch(),
      now: () => now,
      readStarters: (...args) => {
        walks += 1;
        return runStartersIn(...args);
      },
    };
    const lineOf = (n: number) => ({
      kind: "x",
      runId: mintRunId(),
      sessionId: `sess_000000000000c00${n}`,
    });
    const [line, other, late] = [1, 2, 3].map(lineOf) as [
      ReturnType<typeof lineOf>,
      ReturnType<typeof lineOf>,
      ReturnType<typeof lineOf>,
    ];
    const opened: string[] = [];
    const isRecord = (path: string) => /sess_[0-9a-f]{16}\.jsonl?$/.test(path);
    _setIoTapForTest({ open: (path) => isRecord(path) && opened.push(path) });
    try {
      const live = liveExecutionShown(deps, undefined, HRN, dir, execution);
      const feed = (record: unknown) => {
        now += LIVE_MARKS_REFRESH_MS;
        return live.event(record);
      };
      const stream = {};
      const batch = (record: unknown) =>
        executionMarksOf(deps, HRN, dir, execution, stream).trace(record) === "internal";
      for (const ask of [feed, batch]) {
        walks = 0;
        expect(ask(line)).toBe(true);
        // Both are asked of the first check, and of each one after it.
        for (let i = 0; i < 4; i += 1) expect([ask(line), ask(other)]).toEqual([true, true]);
        // Once more for each at the most, after a check that read them before the line was there.
        expect(walks).toBeLessThanOrEqual(3);
        const before = walks;
        opened.splice(0);
        for (let i = 0; i < 4; i += 1) expect([ask(line), ask(other)]).toEqual([true, true]);
        expect([walks - before, opened]).toEqual([0, []]);
        // One that is new has every file looked at, and none read while they are the same.
        expect([ask(late), ask(late), walks - before, opened]).toEqual([true, true, 0, []]);
      }
      // A log of its own that lands later says what started it.
      const started = logLine("run_stamp", { run: line.runId, parent: marked }, AT);
      put(dir, `sessions/${line.sessionId}.jsonl`, jsonl([started]));
      for (const ask of [feed, batch]) expect([ask(line), ask(other)]).toEqual([false, true]);
    } finally {
      _setIoTapForTest(undefined);
    }
  });

  describe("what nothing told of is asked again in a feed and a stream that are open", () => {
    const [FIRST, KID, OTHER] = ["d1", "d2", "d3"].map((end) => `sess_00000000000000${end}`) as [
      string,
      string,
      string,
    ];
    const execution = "run_00000000000000e5";
    const stampOf = (run: string, parent?: string) =>
      logLine("run_stamp", { run, ...(parent !== undefined ? { parent } : {}) }, AT);
    const startOf = (childRunId: string) =>
      logLine("sub_agent_start", { childRunId, childSessionId: KID }, AT);

    /** A marked run in a log of its own, and an execution of a plain one. */
    const harness = async () => {
      const dir = scratch();
      const [marked, plain, child] = [mintRunId(), mintRunId(), mintRunId()];
      row(dir, marked, "running", { session: FIRST });
      await mark(dir, marked);
      row(dir, plain, "running", { session: OTHER, execution });
      put(dir, `sessions/${FIRST}.jsonl`, jsonl([stampOf(marked)]));
      put(dir, `sessions/${OTHER}.jsonl`, jsonl([stampOf(plain)]));
      return { dir, marked, plain, child };
    };
    /** A feed and a stream of that execution, and how often the logs were read for them. */
    const open = (dir: string, over: (walk: number) => object = () => ({})) => {
      const clock = { now: Date.parse(AT), walks: 0 };
      const deps: PeopleMarkDeps = {
        hangarRoot: scratch(),
        now: () => clock.now,
        readStarters: (...args) => {
          clock.walks += 1;
          return { ...runStartersIn(...args), ...over(clock.walks) };
        },
      };
      const live = liveExecutionShown(deps, undefined, HRN, dir, execution);
      const holder = {};
      return {
        clock,
        deps,
        live,
        feed: (record: unknown) => live.event(record),
        stream: (record: unknown) =>
          executionMarksOf(deps, HRN, dir, execution, holder).trace(record) === "internal",
      };
    };
    const linesOf = (runId: string) => [{ runId }, { runId, sessionId: KID }, { sessionId: KID }];

    test.each([{ truncated: true }, { unread: 1 }])(
      "after a read that was cut short, and none is served until then: %p",
      async (cut) => {
        for (const door of ["feed", "stream"] as const) {
          for (const starts of ["marked", "plain"] as const) {
            for (const n of [0, 1, 2]) {
              const h = await harness();
              put(h.dir, `sessions/${starts === "marked" ? FIRST : OTHER}.jsonl`, "");
              const said = [stampOf(h[starts]), startOf(h.child)];
              addTo(h.dir, starts === "marked" ? FIRST : OTHER, ...said);
              const none = { starts: new Map(), stamps: new Map(), ranIn: new Map(), ...cut };
              const { clock, [door]: shown } = open(h.dir, (walk) => (walk < 3 ? none : {}));
              const line = linesOf(h.child)[n];
              const seen: unknown[] = [];
              for (let i = 0; i < 4; i += 1) {
                seen.push([shown(line), clock.walks]);
                clock.now += LIVE_MARKS_REFRESH_MS;
              }
              const last = starts === "plain";
              const expected = [1, 2, 3, 3].map((walk) => [walk < 3 ? false : last, walk]);
              expect([door, starts, n, seen]).toEqual([door, starts, n, expected]);
            }
          }
        }
      },
      30_000, // twenty-four harnesses, each with a mark written under a lock
    );

    test("when a log it was told of by comes later, or says more, and no file is read before", async () => {
      const ways = {
        "a line in the log of what started it": (h: Awaited<ReturnType<typeof harness>>) =>
          addTo(h.dir, FIRST, startOf(h.child)),
        "its own stamp, in a log that was there": (h: Awaited<ReturnType<typeof harness>>) =>
          addTo(h.dir, KID, stampOf(h.child, h.marked)),
        "a log that is new": (h: Awaited<ReturnType<typeof harness>>) =>
          put(
            h.dir,
            "sessions/sess_00000000000000d9.jsonl",
            jsonl([stampOf(h.marked), startOf(h.child)]),
          ),
        "a saved summary": (h: Awaited<ReturnType<typeof harness>>) => {
          rmSync(join(h.dir, ".crewhaus", "sessions", `${KID}.jsonl`));
          const runs = [{ run: h.child, parent: h.marked }];
          put(h.dir, `sessions-index/${KID}.json`, JSON.stringify({ runs }));
        },
      };
      for (const [way, land] of Object.entries(ways)) {
        for (const door of ["feed", "stream"] as const) {
          for (const n of [0, 1, 2]) {
            const h = await harness();
            // Its own log is there, and says nothing of who ran in it.
            put(h.dir, `sessions/${KID}.jsonl`, jsonl([logLine("user_message", {}, AT)]));
            const { clock, [door]: shown } = open(h.dir);
            const line = linesOf(h.child)[n];
            for (let i = 0; i < 5; i += 1) {
              expect([way, door, n, shown(line)]).toEqual([way, door, n, true]);
              clock.now += LIVE_MARKS_REFRESH_MS;
            }
            const before = clock.walks;
            expect(before).toBeLessThanOrEqual(2);
            land(h);
            for (let i = 0; i < 3; i += 1) {
              expect([way, door, n, shown(line)]).toEqual([way, door, n, false]);
              clock.now += LIVE_MARKS_REFRESH_MS;
            }
            expect([way, door, n, clock.walks - before]).toEqual([way, door, n, 1]);
          }
        }
      }
    }, 30_000); // as above

    test("no more often than the marks are read, whatever a stream's batches ask", async () => {
      const h = await harness();
      const cut = open(h.dir, () => ({ unread: 1 }));
      const [line] = linesOf(h.child);
      for (let i = 0; i < 5; i += 1) expect(cut.stream(line)).toBe(false);
      expect(cut.clock.walks).toBe(1);
      cut.clock.now += LIVE_MARKS_REFRESH_MS;
      for (let i = 0; i < 5; i += 1) expect(cut.stream(line)).toBe(false);
      expect(cut.clock.walks).toBe(2);
      // All that one batch named is looked for with the first of them that is named again.
      const batch = (of: ReturnType<typeof open>, holder: object, ...runs: readonly string[]) => {
        const marks = executionMarksOf(of.deps, HRN, h.dir, execution, holder);
        return runs.map((runId) => marks.trace({ runId }) === "internal");
      };
      const [a, b, c, d, e] = Array.from({ length: 5 }, () => mintRunId()) as [
        string,
        string,
        string,
        string,
        string,
      ];
      const many = open(h.dir, () => ({ unread: 1 }));
      const own = {};
      batch(many, own, a, b, c);
      for (const run of [b, c, b, c]) batch(many, own, run);
      expect(many.clock.walks).toBe(2);
      // Also where the files are the same: then those are looked at again a while later.
      const same = open(h.dir);
      const kept = {};
      for (const runs of [[a], [b], [c, d], [e]])
        expect(batch(same, kept, ...runs)).toContain(true);
      addTo(h.dir, FIRST, startOf(d));
      expect(batch(same, kept, d)).toEqual([true]);
      same.clock.now += LIVE_MARKS_REFRESH_MS;
      expect(batch(same, kept, d)).toEqual([false]);
      // One named since is looked for at once, and so is one whose own log is there since.
      const { clock, stream } = open(h.dir);
      expect([stream(line), clock.walks]).toEqual([true, 1]);
      addTo(h.dir, FIRST, startOf(h.child));
      expect([stream({ runId: mintRunId() }), stream(line)]).toEqual([true, false]);
      const next = "sess_00000000000000d8";
      expect(stream({ sessionId: next })).toBe(true);
      put(h.dir, `sessions/${next}.jsonl`, jsonl([stampOf(mintRunId(), h.marked)]));
      expect(stream({ sessionId: next })).toBe(false);
    });

    test("also for the conversation of a state frame, and for a run a request asks about", async () => {
      const h = await harness();
      const { clock, deps, live } = open(h.dir);
      const frame = { state: "running", runId: execution, sessionId: KID } as never;
      const holder = {};
      const ranFor = () =>
        peopleMarksOf(deps, undefined, HRN, h.dir, holder).ranFor(
          h.child,
          new Map([[h.child, h.plain]]),
        );
      for (let i = 0; i < 3; i += 1) {
        expect([live.snapshot(frame).sessionId, ranFor()]).toEqual([KID, undefined]);
        clock.now += LIVE_MARKS_REFRESH_MS;
      }
      addTo(h.dir, FIRST, startOf(h.child));
      expect([live.snapshot(frame).sessionId, ranFor()]).toEqual([undefined, "mark"]);
    });
  });

  test("rows that are newer than the runs model are asked about by the conversation they name", async () => {
    const dir = scratch();
    const [first, next, own] = ["d1", "d2", "d3"].map((end) => `sess_00000000000000${end}`) as [
      string,
      string,
      string,
    ];
    const [marked, later] = [mintRunId(), mintRunId()];
    row(dir, marked, "running", { session: first });
    await mark(dir, marked);
    const start = { childRunId: mintRunId(), childSessionId: next };
    put(dir, `sessions/${first}.jsonl`, jsonl([logLine("sub_agent_start", start, AT)]));
    put(dir, `sessions/${own}.jsonl`, jsonl([logLine("run_stamp", { run: later }, AT)]));
    const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
    const ctx = { deps, access: systemAccess("test") } as unknown as {
      -readonly [Key in keyof Parameters<typeof peopleWithheld>[0]]: Parameters<
        typeof peopleWithheld
      >[0][Key];
    };
    const runs = runsReadOf(deps, HRN, dir);
    const kept = (session?: string, run = later, read = runs) => {
      const rows = [{ id: run, ...(session !== undefined ? { session } : {}) }];
      const found = { entry: { id: HRN }, dir, rows, whole: true };
      return peopleWithheld(ctx, found as unknown as RunFound, run, { runs: read });
    };
    expect([kept(own), kept(next), kept(first)]).toEqual([false, true, true]);
    // Rows that name none leave it to what started the run.
    const started = mintRunId();
    addTo(dir, first, logLine("sub_agent_start", { childRunId: started }, AT));
    const fresh = runsReadOf({ ...deps, hangarRoot: scratch() }, HRN, dir);
    ctx.access = systemAccess("again");
    expect([kept(undefined), kept(undefined, started, fresh)]).toEqual([false, true]);
  });

  test("one whose newer rows name no conversation is kept beside one that can't be placed", async () => {
    const dir = scratch();
    const [used, own, odd] = ["d1", "d2", "d3"].map((end) => `sess_00000000000000${end}`) as [
      string,
      string,
      string,
    ];
    const later = mintRunId();
    await touch(dir, used);
    put(dir, `sessions/${own}.jsonl`, jsonl([logLine("run_stamp", { run: later }, AT)]));
    const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
    const runs = runsReadOf(deps, HRN, dir);
    const kept = () => {
      const ctx = { deps, access: systemAccess("test") } as unknown as Parameters<
        typeof peopleWithheld
      >[0];
      const found = { entry: { id: HRN }, dir, rows: [{ id: later }], whole: true };
      return peopleWithheld(ctx, found as unknown as RunFound, later, { runs });
    };
    expect(kept()).toBe(false);
    const stamp = logLine("run_stamp", { run: mintRunId(), parent: "?" }, AT);
    put(dir, `sessions/${odd}.jsonl`, jsonl([stamp]));
    expect(kept()).toBe(true);
  });
});

test("a line that names a marked run as its own is kept, whoever's execution it is in", async () => {
  const h = await home.harness("one-check-named");
  const execution = "run_00000000000000e6";
  const [marked, plain, fresh] = [mintRunId(), mintRunId(), mintRunId()];
  appendRunLedger(h.dir, {
    runId: execution,
    kind: "daemon",
    argv: ["crewhaus", "daemon"],
    startedAt: AT,
    logFile: `logs/${execution}.log`,
  });
  // The marked run's rows name no execution; another run's name this one.
  row(h.dir, marked, "running", { session: "sess_00000000000000d1" });
  await mark(h.dir, marked);
  row(h.dir, plain, "running", { session: "sess_00000000000000d2", execution });
  put(
    h.dir,
    `run/logs/${execution}.events.jsonl`,
    jsonl([
      { kind: TRACE_KIND, runId: marked, timestamp: AT, note: CANARY },
      { kind: TRACE_KIND, sessionId: "sess_00000000000000d1", timestamp: AT, note: CANARY },
      // A run no record tells of, such as a sub-agent's that has just begun: the execution's.
      { kind: "fresh_line", runId: fresh, timestamp: AT, note: "a fresh line" },
    ]),
  );
  for (const tail of ["", "/events"]) {
    const { text } = await get(`/api/h/${h.id}/runs/${execution}${tail}`);
    expect([tail, text.includes(CANARY), text.includes("a fresh line")]).toEqual([
      tail,
      false,
      true,
    ]);
  }
  const text = await framesOf(`/api/v1/runs/${execution}/events?harness=${h.id}`, (sent) =>
    sent.includes("fresh_line"),
  );
  expect([text.includes(TRACE_KIND), text.includes("withheld")]).toEqual([false, true]);
}, 30_000);

test("a line of a sub-agent that no record tells of yet is the execution's, once every log could be read", async () => {
  const execution = "run_00000000000000e6";
  for (const damaged of [false, true]) {
    const dir = scratch();
    const marked = mintRunId();
    row(dir, marked, "running", { session: "sess_00000000000000d1" });
    await mark(dir, marked);
    const [plain, own] = [mintRunId(), "sess_00000000000000d2"];
    row(dir, plain, "running", { session: own, execution });
    put(dir, `sessions/${own}.jsonl`, jsonl([logLine("run_stamp", { run: plain }, AT)]));
    if (damaged) put(dir, "sessions/sess_00000000000000d3.jsonl", '{"kind":"run_stamp","payl\n');
    const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
    const shown = (record: unknown) =>
      peopleMarksOf(deps, undefined, HRN, dir).execution(execution).event(record);
    // As the sub-agent's own events carry them, and each by itself.
    const line = { kind: "x", runId: mintRunId(), sessionId: "sess_00000000000000d4" };
    const { runId, sessionId } = line;
    const lines = [line, { kind: "x", runId }, { kind: "x", sessionId }];
    // The one that can't be read may be what tells of it.
    const all = lines.map(() => !damaged);
    expect([damaged, lines.map(shown)]).toEqual([damaged, all]);
    const marks = peopleMarksOf(deps, undefined, HRN, dir);
    expect(marks.lineTouched(line)).toBe(damaged ? "undetermined" : undefined);
    // So may what its own log doesn't say. A line that names nobody is the execution's.
    put(dir, `sessions/${sessionId}.jsonl`, jsonl([logLine("user_message", {}, AT)]));
    expect([damaged, lines.map(shown), shown({ kind: "x" })]).toEqual([damaged, all, true]);
  }
});

test("a run whose rows name no conversation is kept beside one that can't be placed, and what it ran in too", async () => {
  const h = await home.harness("one-check-unplaced");
  const [bare, job, loop] = [mintRunId(), mintRunId(), mintRunId()];
  const [ALONE, JOB] = ["run_00000000000000e7", "run_00000000000000e8"];
  const talk = "sess_00000000000000d4";
  for (const [execution, run] of [
    [ALONE, bare],
    [JOB, loop],
  ] as const) {
    appendRunLedger(h.dir, {
      runId: execution,
      kind: "daemon",
      argv: ["crewhaus", "daemon"],
      startedAt: AT,
      logFile: `logs/${execution}.log`,
    });
    put(h.dir, `run/logs/${execution}.log`, `${CANARY}\n`);
    const line = { kind: TRACE_KIND, runId: run, timestamp: AT, note: CANARY };
    put(h.dir, `run/logs/${execution}.events.jsonl`, jsonl([line]));
  }
  row(h.dir, bare, "running", { execution: ALONE });
  row(h.dir, job, "running", { execution: JOB });
  row(h.dir, loop, "running", { session: talk, parent: job, execution: JOB });
  const stamp = logLine("run_stamp", { run: loop, parent: job }, AT);
  put(h.dir, `sessions/${talk}.jsonl`, jsonl([stamp, logLine("user_message", {}, AT)]));
  // What used notes ran somewhere else, as its rows say.
  const used = mintRunId();
  row(h.dir, used, "running", {
    session: "sess_00000000000000d5",
    execution: "run_00000000000000e0",
  });
  await touch(h.dir, "sess_00000000000000d5", used);
  put(h.dir, `tool-results/${bare}/toolu_01.txt`, `${CANARY}\n`);
  // A line that names no run belongs to each run whose stream reads it.
  put(
    h.dir,
    `run/logs/${ALONE}.events.jsonl`,
    jsonl([
      { kind: TRACE_KIND, runId: bare, timestamp: AT, note: CANARY },
      { kind: TRACE_KIND, timestamp: AT, note: CANARY },
    ]),
  );
  const raw = encodeURIComponent(`.crewhaus/tool-results/${bare}/toolu_01.txt`);
  const seen = async () => {
    const shown = async (path: string) => (await get(path)).text.includes(CANARY);
    const deps = { hangarRoot: scratch(), now: () => clock };
    const live = liveExecutionShown(deps, undefined, h.id, h.dir, ALONE);
    const text = await framesOf(
      `/api/v1/runs/${ALONE}/events?harness=${h.id}`,
      (sent) => sent.includes('"reason":"withheld"') || sent.includes(TRACE_KIND),
    );
    return {
      alone: [
        await shown(`/api/h/${h.id}/runs/${ALONE}`),
        live.prose(),
        live.event({ runId: bare }),
        text.includes(TRACE_KIND),
        (await get(`/api/v1/runs/${bare}/raw?harness=${h.id}`)).status !== 403,
        await shown(`/api/h/${h.id}/inspect/raw?path=${raw}`),
        requestShownOf(deps, systemAccess("t"))(h, { id: "appr_00000000000000a1", runId: bare }),
        (
          await framesOf(
            `/api/v1/runs/${bare}/events?harness=${h.id}`,
            (sent) => sent.includes('"reason":"withheld"') || sent.includes(TRACE_KIND),
          )
        ).includes(TRACE_KIND),
      ],
      // The loop's conversation is placed, so it goes by that and not by the job's root.
      loop: (await get(`/api/v1/runs/${loop}/raw?harness=${h.id}`)).status,
      job: await shown(`/api/h/${h.id}/runs/${JOB}`),
    };
  };
  const all = Array.from({ length: 8 }, () => true);
  expect(await seen()).toEqual({ alone: all, loop: 200, job: true });
  const damaged = `{"kind":"run_stamp\n${jsonl([logLine("user_message", {}, AT)])}`;
  put(h.dir, "sessions/sess_00000000000000d6.jsonl", damaged);
  const after = await seen();
  expect([after.alone, after.loop]).toEqual([all.map(() => false), 200]);
  // What the job itself printed may be of any.
  expect((await get(`/api/h/${h.id}/runs/${JOB}`)).text).toContain('"proseTail":[]');
}, 30_000);

describe("what a feed reads", () => {
  test("the touched records are read once while their file is unchanged, and again when a row lands", async () => {
    const dir = scratch();
    const [one, two] = [conversation(dir, "live", 1), conversation(dir, "live", 2)];
    await touch(dir, one.session);
    let calls = 0;
    let now = Date.parse(AT);
    const deps: PeopleMarkDeps = {
      hangarRoot: scratch(),
      now: () => now,
      readTouched: (...args) => {
        calls += 1;
        return readTouchedSessions(...args);
      },
    };
    const live = liveExecutionShown(deps, undefined, HRN, dir, two.execution);
    const line = { kind: "turn_end", runId: two.run };
    for (let i = 0; i < 10; i += 1) {
      expect([i, live.prose(), live.event(line)]).toEqual([i, true, true]);
      now += LIVE_MARKS_REFRESH_MS;
    }
    expect(calls).toBe(1);
    await touch(dir, two.session);
    now += LIVE_MARKS_REFRESH_MS;
    expect([live.prose(), live.event(line)]).toEqual([false, false]);
    now += LIVE_MARKS_REFRESH_MS;
    expect(live.prose()).toBe(false);
    expect(calls).toBe(2);
  });

  test("one request reads them once, however many questions it asks", async () => {
    const dir = scratch();
    const [one, two] = [conversation(dir, "asks", 1), conversation(dir, "asks", 2)];
    await touch(dir, one.session);
    let calls = 0;
    const deps: PeopleMarkDeps = {
      hangarRoot: scratch(),
      now: () => Date.parse(AT),
      readTouched: (...args) => {
        calls += 1;
        return readTouchedSessions(...args);
      },
    };
    const access = systemAccess("test");
    const asked = [one, two].map(({ session, run, execution }) => {
      const marks = peopleMarksOf(deps, access, HRN, dir);
      return [marks.sessionWithheld(session), marks.why(run), marks.why(execution)];
    });
    expect(asked).toEqual([
      ["touched", "touched", "touched"],
      [undefined, undefined, undefined],
    ]);
    expect(calls).toBe(1);
  });

  test("a run that starts later is withheld with its conversation, or with the run that started it", async () => {
    const dir = scratch();
    const one = conversation(dir, "later", 1);
    await touch(dir, one.session);
    let calls = 0;
    const deps: PeopleMarkDeps = {
      hangarRoot: scratch(),
      now: () => Date.parse(AT),
      readTouched: (...args) => {
        calls += 1;
        return readTouchedSessions(...args);
      },
    };
    const holder = {};
    const executions = ["run_00000000000000f1", "run_00000000000000f2", "run_00000000000000f3"];
    const [same, child, other] = [mintRunId(), mintRunId(), mintRunId()];
    const traced = (execution: string, run: string) =>
      executionMarksOf(deps, HRN, dir, execution, holder).trace({ kind: "turn_end", runId: run });
    expect(traced(one.execution, one.run)).toBe("people");
    row(dir, same, "running", { session: one.session, execution: executions[0] });
    row(dir, child, "running", { parent: same, execution: executions[1] });
    row(dir, other, "running", { execution: executions[2] });
    expect([same, child, other].map((run, i) => traced(executions[i] as string, run))).toEqual([
      "people",
      "people",
      "internal",
    ]);
    expect(calls).toBe(1);
  });

  test("a row that lands while a run's v1 stream is open holds back the trace that follows", async () => {
    const h = await home.harness("one-check-landing");
    const session = "sess_00000000000000d5";
    const [run, execution] = [mintRunId(), "run_00000000000000e5"];
    row(h.dir, run, "running", { session, execution });
    const line = (kind: string): void => {
      mkdirSync(join(h.dir, ".crewhaus", "run", "logs"), { recursive: true });
      appendFileSync(
        join(h.dir, ".crewhaus", "run", "logs", `${execution}.events.jsonl`),
        jsonl([{ kind, runId: run, timestamp: AT }]),
      );
    };
    line("before_it");
    let landed = false;
    let landing: Promise<void> | undefined;
    const text = await framesOf(`/api/v1/runs/${run}/events?harness=${h.id}`, (sent) => {
      if (!landed && sent.includes("before_it")) {
        landed = true;
        landing = touch(h.dir, session).then(() => {
          clock += LIVE_MARKS_REFRESH_MS;
          line(TRACE_KIND);
        });
      }
      return sent.includes('"reason":"withheld"') || sent.includes(TRACE_KIND);
    });
    await landing;
    expect(text).toContain("before_it");
    expect(text).toContain('"reason":"withheld"');
    expect(text).not.toContain(TRACE_KIND);
  }, 30_000);
});

test("a marked run's proof is served on v1 to a caller it is released to, and to no other", async () => {
  const name = "one-check-proof";
  const h = await home.harness(name, { specExtra: "provability:\n  level: cited" });
  const one = conversation(h.dir, name, 1);
  await mark(h.dir, one.run);
  const path = `/api/v1/runs/${one.run}/proof?harness=${h.id}`;
  const refused = await get(path);
  expect([refused.status, refused.text.includes("people_withheld")]).toEqual([403, true]);
  expect(refused.text).not.toContain(CANARY);
  allow = true;
  try {
    const served = await get(path);
    expect(served.status).toBe(200);
    expect(served.text).toContain(`The claim says ${CANARY}.`);
    expect(served.text).toContain(`The excerpt says ${CANARY}.`);
  } finally {
    allow = false;
  }
}, 30_000);

describe("the text a review entry quotes", () => {
  const entry = (id: string, sourceRef: Record<string, unknown>) => ({
    schemaVersion: 1,
    id: `rev_rater_disagreement_${id}`,
    kind: "rater_disagreement",
    sourceRef,
    ts: AT,
    status: "open",
    context: `they said ${CANARY}`,
  });

  test("goes with the conversation it is from, on the review queue and in the attention list", async () => {
    const h = await home.harness("one-check-review");
    const [marked, noted, plain] = [1, 2, 3].map((n) => conversation(h.dir, "r", n)) as [
      Planted,
      Planted,
      Planted,
    ];
    await mark(h.dir, marked.run);
    await touch(h.dir, noted.session);
    const mined = entriesFromQuarantine(
      [
        { id: "marked", input: CANARY, metadata: { sessionId: marked.session } },
        { id: "noted", input: CANARY, metadata: { sessionId: noted.session } },
        { id: "plain", input: CANARY, metadata: { sessionId: plain.session } },
        // One that does not say which conversation it quotes.
        { id: "old", input: CANARY },
      ],
      { dataset: "cases", ts: AT },
    );
    put(
      h.dir,
      "review/queue.jsonl",
      jsonl([
        entry("marked", { sessionId: marked.session, turn: 1 }),
        entry("noted", { sessionId: noted.session, turn: 1 }),
        entry("none", { sampleId: "s1" }),
        ...mined,
      ]),
    );
    const ids = {
      marked: "rev_rater_disagreement_marked",
      noted: "rev_rater_disagreement_noted",
      none: "rev_rater_disagreement_none",
      ...Object.fromEntries(
        ["marked", "noted", "plain", "old"].map((name, i) => [`mined ${name}`, mined[i]?.id]),
      ),
    };
    const read = async () => {
      const queue = JSON.parse((await get("/api/review")).text) as {
        items: Record<string, unknown>[];
      };
      const list = JSON.parse((await get(`/api/v1/attention?harness=${h.id}`)).text) as {
        items: Record<string, unknown>[];
      };
      const rows = queue.items.filter((item) => item["harnessId"] === h.id);
      const items = list.items.filter((item) => item["kind"] === "review");
      expect([rows.length, items.length]).toEqual([7, 7]);
      const out: Record<string, unknown> = {};
      for (const [name, id] of Object.entries(ids)) {
        const row = rows.find((each) => each["id"] === id) ?? {};
        const item = items.find(
          (each) => (each["source"] as { id?: string } | undefined)?.id === id,
        );
        const one = JSON.parse(
          (await get(`/api/v1/attention/${String(item?.["ref"]).split("/").at(-1)}`)).text,
        ) as Record<string, unknown>;
        expect([name, row["sourceRef"] !== undefined, (one["choices"] as []).length > 0]).toEqual([
          name,
          true,
          true,
        ]);
        const said = [[row["context"], row["contextWithheld"]]];
        for (const each of [item, one]) {
          const { excerpt } = (each?.["body"] ?? {}) as { excerpt?: string };
          said.push([excerpt ?? null, each?.["bodyWithheld"]]);
        }
        const kept = said.every(([text, withheld]) => text === null && withheld === true);
        const shown = said.every(
          ([text, withheld]) => String(text).includes(CANARY) && withheld === undefined,
        );
        out[name] = kept ? "kept" : shown ? "shown" : said;
      }
      return out;
    };
    const unreleased = {
      marked: "kept",
      noted: "kept",
      none: "shown",
      "mined marked": "kept",
      "mined noted": "kept",
      "mined plain": "shown",
      "mined old": "kept",
    };
    expect(await read()).toEqual(unreleased);
    allow = true;
    try {
      // The harness still keeps the noted one from everyone, so the old entry could be of it.
      expect(await read()).toEqual({ ...unreleased, marked: "shown", "mined marked": "shown" });
    } finally {
      allow = false;
    }
  }, 30_000);

  test("goes with it in the answer to a verdict, the first and a repeated one", async () => {
    const h = await home.harness("one-check-verdict");
    const [marked, noted] = [conversation(h.dir, "v", 1), conversation(h.dir, "v", 2)];
    await mark(h.dir, marked.run);
    await touch(h.dir, noted.session);
    const mined = entriesFromQuarantine(
      [{ id: "s1", input: CANARY, metadata: { sessionId: marked.session } }],
      { dataset: "cases", ts: AT },
    );
    put(
      h.dir,
      "review/queue.jsonl",
      jsonl([
        entry("marked", { sessionId: marked.session, turn: 1 }),
        entry("noted", { sessionId: noted.session, turn: 1 }),
        entry("none", { sampleId: "s1" }),
        ...mined,
      ]),
    );
    const verdict = async (id: string) => {
      const res = await home.call("POST", `/api/h/${h.id}/review/${id}`, {
        body: { verdict: "pass" },
      });
      const answered = res.body["entry"] as Record<string, unknown>;
      expect([id, res.status, answered["status"] !== undefined]).toEqual([id, 200, true]);
      return [
        res.body["alreadyResolved"],
        JSON.stringify(res.body).includes(CANARY),
        answered["contextWithheld"],
      ];
    };
    const [one, two, three] = ["marked", "noted", "none"].map(
      (name) => `rev_rater_disagreement_${name}`,
    ) as [string, string, string];
    for (const id of [one, two, mined[0]?.id as string]) {
      expect([id, await verdict(id)]).toEqual([id, [false, false, true]]);
      expect([id, await verdict(id)]).toEqual([id, [true, false, true]]);
    }
    expect(await verdict(three)).toEqual([false, true, undefined]);
    allow = true;
    try {
      expect(await verdict(one)).toEqual([true, true, undefined]);
      expect(await verdict(two)).toEqual([true, false, true]);
    } finally {
      allow = false;
    }
    // Who may act on it and not read the harness's content gets no text either.
    const actor = await home.service("verdict-only", [h.id], {
      permissions: ["home.read", "h.decision.resolve"],
    });
    const res = await home.call("POST", `/api/h/${h.id}/review/${three}`, {
      body: { verdict: "pass" },
      secret: actor.secret,
    });
    expect([res.status, JSON.stringify(res.body).includes(CANARY)]).toEqual([200, false]);
    expect(res.body["entry"]).toMatchObject({ context: null, contextWithheld: true });
  }, 30_000);

  test("is not served from the queue's own file, by any name it has", async () => {
    // Nothing is kept on this harness: the file is left to the screens that decide per entry.
    const h = await home.harness("one-check-queue-file");
    put(h.dir, "review/queue.jsonl", jsonl([entry("none", { sampleId: "s1" })]));
    const paths = [".crewhaus/review/queue.jsonl", ".crewhaus/Review/QUEUE.jsonl"];
    if (process.platform !== "win32") {
      symlinkSync(join("review", "queue.jsonl"), join(h.dir, ".crewhaus", "notes.jsonl"));
      paths.push(".crewhaus/notes.jsonl");
    }
    for (const path of paths) {
      const res = await get(`/api/h/${h.id}/inspect/raw?path=${encodeURIComponent(path)}`);
      expect([path, res.status, res.text.includes(CANARY)]).toEqual([path, 403, false]);
      expect(res.text).toContain("excluded from every inspect route");
    }
    expect((await get("/api/review")).text).toContain(CANARY);
  });

  test("of a mined case that names no conversation is shown where nothing is kept", () => {
    const dir = scratch();
    const { session, run } = conversation(dir, "o", 1);
    put(
      dir,
      "review/queue.jsonl",
      jsonl(entriesFromQuarantine([{ id: "old", input: CANARY }], { dataset: "cases", ts: AT })),
    );
    const deps: PeopleMarkDeps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
    const contexts = () => {
      const shown = sessionsShownOf(deps, undefined);
      return reviewInbox([{ id: HRN, dir, specName: "x" }], { sessionShown: shown }).items.map(
        ({ context }) => context,
      );
    };
    expect(contexts()).toEqual([CANARY]);
    row(dir, run, "running", { session, peopleProjection: [`home/person/${mintId("psn")}`] });
    expect(contexts()).toEqual([null]);
  });

  test("is asked of a conversation only where one is quoted to a reader of the content", () => {
    const dir = scratch();
    const session = "sess_00000000000000d1";
    const { context: _context, ...bare } = entry("bare", { sessionId: session, turn: 1 });
    put(
      dir,
      "review/queue.jsonl",
      jsonl([
        entry("one", { sessionId: session, turn: 1 }),
        entry("odd", { sessionId: "not a session" }),
        entry("none", { sampleId: "s1" }),
        bare,
      ]),
    );
    const asked: (string | undefined)[] = [];
    const inbox = (content: boolean) =>
      reviewInbox([{ id: HRN, dir, specName: "x" }], {
        showsContent: () => content,
        sessionShown: (_harness, each) => {
          asked.push(each);
          return false;
        },
      }).items.map((item) => item.contextWithheld === true);
    expect(inbox(true).filter(Boolean)).toHaveLength(1);
    expect(asked).toEqual([session]);
    inbox(false);
    expect(asked).toEqual([session]);
  });
});

/** What the check answers where a record says less than the rule needs to say yes. */
describe("what can't be told is withheld", () => {
  const READ_AT = Date.parse(AT);
  const session = (n: number) => `sess_00000000000001a${n}`;
  const execution = (n: number) => `run_00000000000001e${n}`;
  const log = (dir: string, of: string, lines: readonly unknown[]) =>
    put(dir, `sessions/${of}.jsonl`, jsonl(lines));
  const checkOf = (dir: string, over: Partial<PeopleMarkDeps> = {}, access = systemAccess("t")) =>
    peopleMarksOf({ hangarRoot: scratch(), now: () => READ_AT, ...over }, access, HRN, dir);
  /** A run that is marked and released to no one: something is kept on this harness. */
  const keepSomething = (dir: string): string => {
    const run = mintRunId();
    row(dir, run, "running", { peopleProjection: [`home/person/${mintId("psn")}`] });
    return run;
  };

  /** Home's saved runs model of a harness, changed as a longer ledger would have left it. */
  async function modelOf(dir: string, change: (state: RunsState) => void): Promise<PeopleMarkDeps> {
    const hangarRoot = scratch();
    await projectOnce({
      hangarRoot,
      harnesses: [{ id: HRN, dir }],
      now: READ_AT,
      projections: [RUNS_PROJECTION],
    });
    const file = join(hangarRoot, CACHE_INDEX_DIR, projectionRel(HRN, "runs"));
    const saved = JSON.parse(readFileSync(file, "utf8")) as { state: RunsState };
    change(saved.state);
    writeFileSync(file, JSON.stringify(saved));
    return { hangarRoot, now: () => READ_AT };
  }
  /** Take a run out of the model's held ones, as one pushed out by newer runs. */
  const pushOut = (state: RunsState, run: string): void => {
    expect(Reflect.deleteProperty(state.runs, run)).toBe(true);
  };

  test("a run that names more runs than are kept may have come from a touched one", async () => {
    const dir = scratch();
    const [plain, over] = [mintRunId(), mintRunId()];
    await touch(dir, session(1));
    row(dir, mintRunId(), "running", { session: session(1) });
    row(dir, plain, "running", { parent: mintRunId() });
    for (let i = 0; i <= RUN_LINKS_MAX; i += 1) row(dir, over, "running", { parent: mintRunId() });
    const marks = checkOf(dir);
    expect([marks.touched(plain), marks.touched(over)]).toEqual([undefined, "undetermined"]);
  });

  test("an execution is withheld when a touched run named more of them than are kept", async () => {
    const dir = scratch();
    const run = mintRunId();
    await touch(dir, session(1), run);
    row(dir, run, "running", { session: session(1), execution: execution(1) });
    row(dir, mintRunId(), "running", { execution: execution(2) });
    const shown = (deps: PeopleMarkDeps) =>
      [1, 2].map((n) => checkOf(dir, deps).touched(execution(n)));
    const deps = { hangarRoot: scratch(), now: () => READ_AT };
    expect(shown(deps)).toEqual(["touched", undefined]);
    // Pushed out of the model, which still says what the run had, and then that there was more.
    for (const over of [false, true]) {
      const gone = await modelOf(dir, (state) => {
        pushOut(state, run);
        state.goneExecutions = {
          [run]: { executions: [execution(1)], ...(over ? { over: true as const } : {}) },
        };
      });
      expect([over, shown(gone)]).toEqual([over, ["touched", over ? "touched" : undefined]]);
    }
    // The model let go of which executions a run of that age had.
    const letGo = await modelOf(dir, (state) => {
      pushOut(state, run);
      state.goneExecutionsMax = run;
    });
    expect(shown(letGo)).toEqual(["touched", "touched"]);
    // Sixteen are kept of a run the model holds.
    for (let i = 0; i < 16; i += 1) {
      row(dir, run, "running", { execution: `run_00000000000002${String(i).padStart(2, "0")}` });
    }
    expect(shown(deps)).toEqual(["touched", "touched"]);
  });

  test("a run whose row was read, and that the model let go of with no execution, had none", async () => {
    const dir = scratch();
    const [run, child] = [mintRunId(), mintRunId()];
    log(dir, session(1), [
      logLine("run_stamp", { run }, AT),
      logLine("sub_agent_start", { childRunId: child, childSessionId: session(2) }, AT),
    ]);
    row(dir, run, "succeeded", { session: session(1) });
    row(dir, mintRunId(), "running", { execution: execution(2) });
    await touch(dir, session(1));
    await touch(dir, session(2), child);
    const gone = await modelOf(dir, (state) => pushOut(state, run));
    expect(checkOf(dir, gone).touched(execution(2))).toBeUndefined();
  });

  test("something is kept while a marked run is only remembered, or one can't be vouched for", async () => {
    const dir = scratch();
    const marked = keepSomething(dir);
    const plain = mintRunId();
    row(dir, plain, "running", { session: session(1) });
    const remembered = (as: "people" | undefined) =>
      modelOf(dir, (state) => {
        pushOut(state, marked);
        if (as !== undefined) state.goneMarks = { [marked]: { marked: as } };
      });
    expect(checkOf(dir, await remembered("people")).keepsSomething).toBe(true);
    expect(checkOf(dir, await remembered(undefined)).keepsSomething).toBe(false);

    // Released for every marked run there is, and still kept from a run of an unknown lineage.
    const other = scratch();
    keepSomething(other);
    const [over, child] = [mintRunId(), mintRunId()];
    for (let i = 0; i <= RUN_LINKS_MAX; i += 1) {
      row(other, over, "running", { session: session(2), parent: mintRunId() });
    }
    log(other, session(2), [
      logLine("run_stamp", { run: over }, AT),
      logLine("sub_agent_start", { childRunId: child, childSessionId: session(3) }, AT),
    ]);
    row(other, mintRunId(), "running", { session: session(4) });
    const released = { ...systemAccess("t"), peopleAllowed: () => true };
    const deps = { hangarRoot: scratch(), now: () => READ_AT };
    const marks = checkOf(other, deps, released);
    expect([marks.sessionWithheld(session(2)), marks.keepsSomething]).toEqual(["mark", true]);
    expect(marks.ranFor(child, new Map())).toBe("mark");
    const shown = sessionsShownOf(deps, released);
    expect([2, 4].map((n) => shown({ id: HRN, dir: other }, session(n)))).toEqual([false, true]);
  });

  test("a sub-agent's run is withheld when the logs could not all be read", () => {
    const dir = scratch();
    keepSomething(dir);
    const [parent, child, bare] = [mintRunId(), mintRunId(), mintRunId()];
    row(dir, parent, "running", { session: session(1) });
    log(dir, session(1), [
      logLine("run_stamp", { run: parent }, AT),
      logLine("sub_agent_start", { childRunId: child, childSessionId: session(2) }, AT),
      // One whose conversation the line doesn't name.
      logLine("sub_agent_start", { childRunId: bare }, AT),
    ]);
    const kept = (over?: Partial<PeopleMarkDeps>) => {
      const marks = checkOf(dir, over);
      return [child, bare].map((run) => marks.ranFor(run, new Map()));
    };
    expect(kept()).toEqual([undefined, undefined]);
    const cut: PeopleMarkDeps["readStarters"] = (root) => ({
      ...runStartersIn(root),
      truncated: true,
    });
    expect(kept({ readStarters: cut })).toEqual(["undetermined", "undetermined"]);
    // The sessions folder is another place's: none of it is read.
    const elsewhere = join(scratch(), "sessions");
    renameSync(join(dir, ".crewhaus", "sessions"), elsewhere);
    symlinkSync(elsewhere, join(dir, ".crewhaus", "sessions"), "junction");
    let calls = 0;
    const counted: PeopleMarkDeps["readStarters"] = (root) => {
      calls += 1;
      return runStartersIn(root);
    };
    expect(checkOf(dir, { readStarters: counted }).ranFor(child, new Map())).toBe("undetermined");
    expect(calls).toBe(0);
  });

  test("who started a run is read where the harness keeps its session logs", () => {
    const dir = scratch();
    writeFileSync(join(dir, ".env"), "CREWHAUS_SESSION_DIR=data/sessions\n");
    const [marked, plain, child, other, older] = [
      keepSomething(dir),
      mintRunId(),
      mintRunId(),
      mintRunId(),
      mintRunId(),
    ];
    row(dir, plain, "running", { session: session(1) });
    const says = (by: string, run: string, n = 2) =>
      jsonl([
        logLine("run_stamp", { run: by }, AT),
        logLine("sub_agent_start", { childRunId: run, childSessionId: session(n) }, AT),
      ]);
    mkdirSync(join(dir, "data", "sessions"), { recursive: true });
    // Each in a conversation of its own: the mark of one is that of all that ran in it.
    for (const [n, text] of [
      [1, says(plain, child)],
      [4, says(marked, other, 5)],
    ] as const) {
      writeFileSync(join(dir, "data", "sessions", `${session(n)}.jsonl`), text);
    }
    const why = () => {
      const marks = checkOf(dir);
      return [child, other, older].map((run) => marks.ranFor(run, new Map()));
    };
    expect(why()).toEqual([undefined, "mark", "undetermined"]);
    // What it wrote before it named that folder is in the usual one, and counts as well.
    put(dir, `sessions/${session(3)}.jsonl`, says(marked, older) + says(marked, child));
    expect(why()).toEqual(["mark", "mark", "mark"]);
  });

  test("a damaged line in another log withholds nothing of a conversation that nothing started", () => {
    const dir = scratch();
    keepSomething(dir);
    const [own, later, late] = [mintRunId(), mintRunId(), mintRunId()];
    const said = logLine("user_message", { content: "hello" }, AT);
    const toolset = logLine("toolset", { toolNames: [] }, AT);
    // Neither run has a row.
    log(dir, session(1), [
      toolset,
      logLine("run_stamp", { run: own }, AT),
      said,
      logLine("run_stamp", { run: later }, AT),
      said,
    ]);
    // Something may have started this one before the run its stamp names.
    log(dir, session(2), [said, logLine("run_stamp", { run: late }, AT)]);
    log(dir, session(3), [
      logLine("run_stamp", { run: mintRunId(), parent: mintRunId() }, AT),
      said,
    ]);
    const why = () => {
      const marks = checkOf(dir);
      return [
        ...[1, 2, 3].map((n) => marks.sessionWithheld(session(n))),
        marks.session(session(1), true),
        ...[own, later].map((run) => marks.ranFor(run, new Map())),
      ];
    };
    const [served, kept] = [undefined, "undetermined"] as const;
    expect(why()).toEqual([served, served, kept, served, served, served]);
    put(dir, `sessions/${session(4)}.jsonl`, '{"kind":"sub_agent_start","payload":{\n{}\n');
    expect(why()).toEqual([served, kept, kept, served, served, served]);
    // A line of its own before the stamp that can't be read may have been anything.
    put(
      dir,
      `sessions/${session(1)}.jsonl`,
      `{"kind":\n${jsonl([logLine("run_stamp", { run: own }, AT)])}`,
    );
    expect(checkOf(dir).sessionWithheld(session(1))).toBe(kept);
  });

  test("nor of a conversation of a job, whose stamp names the job's own run", () => {
    const dir = scratch();
    keepSomething(dir);
    const said = logLine("user_message", { content: "hello" }, AT);
    const [job, inbound, talk] = [mintRunId(), mintRunId(), mintRunId()];
    row(dir, job, "preparing", { execution: execution(1) });
    // A run whose conversation is not on record yet is no job, nor is a conversation's own.
    row(dir, inbound, "preparing");
    row(dir, talk, "running", { session: session(9), execution: execution(1) });
    for (const [n, parent] of [job, inbound, talk].entries()) {
      const run = mintRunId();
      row(dir, run, "running", { session: session(n), execution: execution(1), parent });
      log(dir, session(n), [logLine("run_stamp", { run, parent }, AT), said]);
    }
    const why = () => [0, 1, 2].map((n) => checkOf(dir).sessionWithheld(session(n)));
    expect(why()).toEqual([undefined, undefined, undefined]);
    put(dir, `sessions/${session(4)}.jsonl`, '{"kind":"sub_agent_start","payload":{\n{}\n');
    expect(why()).toEqual([undefined, "undetermined", "undetermined"]);
  });

  test("a conversation that nothing started goes by who started a run that carried it on", () => {
    const dir = scratch();
    const marked = keepSomething(dir);
    const [own, between, later] = [mintRunId(), mintRunId(), mintRunId()];
    const said = logLine("user_message", { content: "hello" }, AT);
    const stamps = (run: string, parent?: string) =>
      logLine("run_stamp", { run, ...(parent !== undefined ? { parent } : {}) }, AT);
    row(dir, own, "running", { session: session(1) });
    log(dir, session(1), [stamps(own), said]);
    // What started the later one has no row, and another log says a marked run started it.
    log(dir, session(2), [stamps(between, marked), said]);
    expect(checkOf(dir).sessionWithheld(session(1))).toBeUndefined();
    log(dir, session(1), [stamps(own), said, stamps(later, between), said]);
    expect(checkOf(dir).sessionWithheld(session(1))).toBe("mark");
  });

  test("a run with rows goes by them, whatever is left of the run they say it came from", () => {
    const dir = scratch();
    keepSomething(dir);
    const [own, gone] = [mintRunId(), mintRunId()];
    row(dir, own, "running", { session: session(1), parent: gone });
    const stamp = logLine("run_stamp", { run: own, parent: gone }, AT);
    log(dir, session(1), [stamp, logLine("user_message", { content: "hello" }, AT)]);
    const marks = checkOf(dir);
    expect([marks.why(own), marks.ranFor(own, new Map())]).toEqual([undefined, undefined]);
    expect(marks.sessionWithheld(session(1))).toBeUndefined();
  });

  test("nor is a transcript believed when the harness names a folder outside itself", () => {
    const dir = scratch();
    keepSomething(dir);
    const said = logLine("user_message", { content: "hello" }, AT);
    log(dir, session(1), [logLine("run_stamp", { run: mintRunId() }, AT), said]);
    expect(checkOf(dir).sessionWithheld(session(1))).toBeUndefined();
    writeFileSync(join(dir, ".env"), `CREWHAUS_SESSION_DIR=${scratch()}\n`);
    expect(checkOf(dir).sessionWithheld(session(1))).toBe("undetermined");
  });

  test("a usual folder that leads outside the harness may hold its people mark, so nothing is told", () => {
    const dir = scratch();
    keepSomething(dir);
    writeFileSync(join(dir, ".env"), "CREWHAUS_SESSION_DIR=data/sessions\n");
    mkdirSync(join(dir, "data", "sessions"), { recursive: true });
    const said = logLine("user_message", { content: "hello" }, AT);
    const own = logLine("run_stamp", { run: mintRunId() }, AT);
    for (const [n, lines] of [
      [1, [own, said]],
      [2, [said]],
    ] as const) {
      writeFileSync(join(dir, "data", "sessions", `${session(n)}.jsonl`), jsonl(lines));
    }
    const why = () => {
      const marks = checkOf(dir);
      return [1, 2].map((n) => marks.sessionWithheld(session(n)));
    };
    expect(why()).toEqual([undefined, undefined]);
    symlinkSync(scratch(), join(dir, ".crewhaus", "sessions"), "junction");
    expect(why()).toEqual(["undetermined", "undetermined"]);
  });

  test("a harness with no people records is asked again without its environment files, until it has some", async () => {
    const dir = scratch();
    writeFileSync(join(dir, ".env"), "CREWHAUS_SESSION_DIR=data/sessions\n");
    const holder = {};
    const first = touchedOf(holder, dir);
    expect([first.undetermined, first.touched.size]).toEqual([false, 0]);
    // The environment files are not opened again: one that can't be read changes nothing.
    rmSync(join(dir, ".env"));
    mkdirSync(join(dir, ".env"));
    expect(touchedOf(holder, dir)).toBe(first);
    rmSync(join(dir, ".env"), { recursive: true });
    await touch(dir, session(1));
    expect([...touchedOf(holder, dir).touched]).toEqual([session(1)]);
  });

  test("a harness that lost its people directory is known by the mark in its session folder", async () => {
    const dir = scratch();
    const used = session(1);
    await touch(dir, used);
    log(dir, used, [logLine("people_projected", { grant: mintId("pgr"), rev: 1 }, AT)]);
    log(dir, session(2), [logLine("user_message", { content: "hi" }, AT)]);
    expect(checkOf(dir).sessionWithheld(used)).toBe("touched");
    expect(checkOf(dir).sessionWithheld(session(2))).toBeUndefined();
    rmSync(join(dir, ".crewhaus", "run", "control", "people"), { recursive: true });
    // Which ones did can't be told any more, so none is shown.
    for (const id of [used, session(2)]) {
      expect(checkOf(dir).sessionWithheld(id)).toBe("undetermined");
    }
    // With neither, no log is asked.
    rmSync(join(dir, ".crewhaus", "sessions", PEOPLE_MARKER));
    expect(checkOf(dir).sessionWithheld(used)).toBeUndefined();
  });

  test("a sessions folder the harness names outside itself is one that can't be read", async () => {
    const dir = scratch();
    const one = conversation(dir, "outside", 1);
    await touch(dir, session(1));
    expect(checkOf(dir).sessionWithheld(one.session)).toBeUndefined();
    writeFileSync(join(dir, ".env"), `CREWHAUS_SESSION_DIR=${scratch()}\n`);
    expect(checkOf(dir).sessionWithheld(one.session)).toBe("undetermined");
  });

  test("a start that names only a conversation goes by that conversation", async () => {
    for (const how of ["marked", "touched"] as const) {
      const dir = scratch();
      const [child, own] = [mintRunId(), mintRunId()];
      // No stamp is above the line, so the log says which conversation started it, and no run.
      log(dir, session(1), [
        logLine("sub_agent_start", { childRunId: child, childSessionId: session(2) }, AT),
      ]);
      log(dir, session(3), [logLine("run_stamp", { run: own }, AT)]);
      row(dir, mintRunId(), "running", {
        session: session(1),
        ...(how === "marked" ? { peopleProjection: [`home/person/${mintId("psn")}`] } : {}),
      });
      if (how === "touched") await touch(dir, session(1));
      const marks = checkOf(dir);
      const why = how === "marked" ? "mark" : "touched";
      expect([how, marks.ranFor(child, new Map())]).toEqual([how, why]);
      expect([how, marks.ranFor(own, new Map())]).toEqual([how, undefined]);
    }
  });

  test("a run with no rows goes by the touched records' own name for it, and by its age in a model that is behind", async () => {
    const dir = scratch();
    const [noted, first] = [mintRunId(), mintRunId()];
    log(dir, session(2), [logLine("run_stamp", { run: noted }, AT)]);
    log(dir, session(3), [logLine("run_stamp", { run: first }, AT)]);
    row(dir, mintRunId(), "running", { session: session(3) });
    // The row names the run beside another conversation than the one its own stamp is in.
    await touch(dir, session(1), noted);
    const marks = checkOf(dir);
    expect([noted, first].map((run) => marks.ranFor(run, new Map()))).toEqual([
      "touched",
      undefined,
    ]);
    // The model let go of the marks of runs of that age.
    const behind = await modelOf(dir, (state) => {
      state.goneMarksMax = first;
      state.marksSeen = true;
    });
    expect(checkOf(dir, behind).ranFor(first, new Map())).toBe("mark");
  });

  test("a run is asked with what a transcript says started it, beside what the logs say of it", async () => {
    const dir = scratch();
    const marked = keepSomething(dir);
    const [plain, noted, a, b] = [mintRunId(), mintRunId(), mintRunId(), mintRunId()];
    row(dir, plain, "running", { session: session(3) });
    await touch(dir, session(2));
    log(dir, session(2), [logLine("run_stamp", { run: noted }, AT)]);
    // One that two started says the mark, whichever start is read first.
    const twice = mintRunId();
    const by = [noted, marked, noted].map((parent) => ({ run: twice, parent }));
    log(
      dir,
      session(4),
      by.map((each) => logLine("run_stamp", each, AT)),
    );
    // The line that started a conversation names its run, and that run is the marked one.
    log(dir, session(5), [
      logLine("run_stamp", { run: plain }, AT),
      logLine("sub_agent_start", { childRunId: marked, childSessionId: session(6) }, AT),
      logLine("sub_agent_start", { childRunId: mintRunId(), childSessionId: session(7) }, AT),
    ]);
    const marks = checkOf(dir);
    expect(marks.ranFor(twice, new Map())).toBe("mark");
    expect([6, 7].map((n) => marks.listRow(session(n), true))).toEqual(["mark", undefined]);
    const started = (...by: readonly (readonly [string, string])[]) => marks.ranFor(a, new Map(by));
    expect(started([a, plain])).toBeUndefined();
    expect(started([a, marked])).toBe("mark");
    expect(started([a, b], [b, marked])).toBe("mark");
    // One on the way was in a conversation that used notes, wherever it is said to come from.
    expect(started([a, noted], [noted, plain])).toBe("touched");
    // Two that name only each other come from nowhere that can be found.
    expect(started([a, b], [b, a])).toBe("undetermined");
    // The same of a conversation's own transcript, when its log is not among those that were read.
    const cut = { ...runStartersIn(scratch()), truncated: true };
    const page = (parent: unknown, ...more: readonly unknown[]) => {
      log(dir, session(3), [
        logLine("run_stamp", { run: plain }, AT),
        logLine("run_stamp", { run: a, ...(parent !== undefined ? { parent } : {}) }, AT),
        ...more,
      ]);
      return checkOf(dir, { readStarters: () => cut }).sessionWithheld(session(3));
    };
    const said = { ...(logLine("user_message", { content: "hello" }, AT) as object), run: a };
    for (const more of [[], [said]]) {
      const pages = [undefined, plain, marked, 7].map((parent) => page(parent, ...more));
      expect(pages).toEqual([undefined, undefined, "mark", "undetermined"]);
    }
    // No stamp says what started one that only another line names.
    expect(page(plain, { ...said, run: b })).toBe("undetermined");
  });

  /** What the list, the page and a quote of a conversation each say of it. */
  const alike = (dir: string, of: string, over: Partial<PeopleMarkDeps> = {}) => {
    const ask = (one: (marks: ReturnType<typeof checkOf>) => unknown) => one(checkOf(dir, over));
    return [
      ask((marks) => marks.listRow(of, false)),
      ask((marks) => marks.sessionWithheld(of)),
      ask((marks) => marks.quoted(of)),
    ];
  };

  test("a run only the touched records tell of started what its stamp says", async () => {
    const dir = scratch();
    const [run, starter] = [mintRunId(), mintRunId()];
    row(dir, run, "running", { session: session(1) });
    log(dir, session(1), [logLine("run_stamp", { run, parent: starter }, AT)]);
    // Nothing is left of the conversation that used notes but its row.
    await touch(dir, session(2), starter);
    expect(alike(dir, session(1))).toEqual(["touched", "touched", "touched"]);
  });

  test("so did one whose stamp landed after the touched records were read", async () => {
    const dir = scratch();
    const [run, starter] = [mintRunId(), mintRunId()];
    await touch(dir, session(2), starter);
    const before = readTouchedSessions(dir);
    const over = { readTouched: () => before };
    row(dir, run, "running", { session: session(1) });
    log(dir, session(1), [logLine("run_stamp", { run, parent: starter }, AT)]);
    expect(alike(dir, session(1), over)).toEqual(["touched", "touched", "touched"]);
    // Beside another start of it that nothing tells of, the one that is known is said.
    for (const first of [mintRunId(), undefined]) {
      const starts = [
        { run: mintRunId(), parent: first ?? starter },
        { run: mintRunId(), parent: first !== undefined ? starter : mintRunId() },
      ];
      log(
        dir,
        session(1),
        starts.map((each) => logLine("run_stamp", each, AT)),
      );
      expect(checkOf(dir, over).listRow(session(1), false)).toBe("touched");
    }
  });

  test("a conversation a cut scan of the logs did not get to goes by its own log, on every door", () => {
    const cases = [true, false].flatMap((marked) => [
      { marked, summarized: false },
      { marked, summarized: true },
    ]);
    for (const { marked, summarized } of cases) {
      const dir = scratch();
      const kept = keepSomething(dir);
      const plain = mintRunId();
      row(dir, plain, "running", { session: session(3) });
      log(dir, session(3), [logLine("run_stamp", { run: plain }, AT)]);
      const [first, later, after] = [mintRunId(), mintRunId(), mintRunId()];
      // A summary saved before the later runs says the first.
      const stamps = new Map(summarized ? [[first, { sessions: [session(1)], first: true }]] : []);
      const readStarters: PeopleMarkDeps["readStarters"] = () => ({
        ...runStartersIn(scratch()),
        stamps,
        truncated: true,
      });
      row(dir, after, "running", { session: session(1), execution: execution(1) });
      const lines = [
        logLine("run_stamp", { run: first }, AT),
        logLine("user_message", { content: "hello" }, AT),
        logLine("run_stamp", { run: later, parent: marked ? kept : plain }, AT),
      ];
      log(dir, session(1), lines);
      const why = marked ? "mark" : undefined;
      const two = () => alike(dir, session(1), { readStarters }).slice(0, 2);
      expect([marked, summarized, ...two()]).toEqual([marked, summarized, why, why]);
      const marks = checkOf(dir, { readStarters });
      expect([marks.ranFor(after, new Map()), marks.why(after), marks.why(execution(1))]).toEqual([
        why,
        why,
        why,
      ]);
      if (marked) continue;
      const file = join(dir, ".crewhaus", "sessions", `${session(1)}.jsonl`);
      // A start that is no run's id, and a stamp that can't be read.
      appendFileSync(file, jsonl([logLine("run_stamp", { run: mintRunId(), parent: "x" }, AT)]));
      expect(two()).toEqual(["undetermined", "undetermined"]);
      log(dir, session(1), lines);
      appendFileSync(file, '{"kind":"run_stamp","payl\n');
      expect(two()).toEqual(["undetermined", "undetermined"]);
    }
  });

  test("so does one whose own log has a stamp that can't be read, when that is the only one", () => {
    const dir = scratch();
    keepSomething(dir);
    const run = mintRunId();
    row(dir, run, "running", { session: session(1), execution: execution(1) });
    log(dir, session(1), [logLine("run_stamp", { run }, AT), logLine("user_message", {}, AT)]);
    expect(alike(dir, session(1))).toEqual([undefined, undefined, undefined]);
    const file = join(dir, ".crewhaus", "sessions", `${session(1)}.jsonl`);
    appendFileSync(file, '{"kind":"run_stamp","payl\n');
    expect(alike(dir, session(1))).toEqual(["undetermined", "undetermined", "undetermined"]);
    const marks = checkOf(dir);
    expect([marks.why(run), marks.why(execution(1))]).toEqual(["undetermined", "undetermined"]);
  });

  test("what a run the model let go of ran in is withheld where nothing says which conversation it was", async () => {
    const dir = scratch();
    const marked = keepSomething(dir);
    row(dir, marked, "running", { session: session(1) });
    log(dir, session(1), [
      logLine("run_stamp", { run: marked }, AT),
      logLine("sub_agent_start", { childRunId: mintRunId(), childSessionId: session(2) }, AT),
    ]);
    const [carried, plain] = [mintRunId(), mintRunId()];
    row(dir, carried, "running", { session: session(2), execution: execution(2) });
    row(dir, plain, "running", { session: session(3), execution: execution(3) });
    log(dir, session(3), [logLine("run_stamp", { run: plain }, AT)]);
    const whys = (deps: PeopleMarkDeps) =>
      [carried, execution(2), plain, execution(3)].map((id) => checkOf(dir, deps).why(id));
    expect(whys({ hangarRoot: scratch(), now: () => READ_AT })).toEqual([
      "mark",
      "mark",
      undefined,
      undefined,
    ]);
    const gone = await modelOf(dir, (state) => {
      for (const [n, run] of [
        [2, carried],
        [3, plain],
      ] as const) {
        pushOut(state, run);
        state.goneExecutions = { ...state.goneExecutions, [run]: { executions: [execution(n)] } };
      }
    });
    expect(whys(gone)).toEqual(["undetermined", "undetermined", undefined, undefined]);
  });

  test("a job's root the model let go of goes by the loops whose rows name it", async () => {
    const dir = scratch();
    const marked = keepSomething(dir);
    row(dir, marked, "running", { session: session(1) });
    const [root, plain, more, alone] = [mintRunId(), mintRunId(), mintRunId(), mintRunId()];
    row(dir, root, "running", { execution: execution(1) });
    row(dir, plain, "running", { session: session(2), parent: root, execution: execution(1) });
    row(dir, alone, "running", { execution: execution(2) });
    const whys = async () => {
      const gone = await modelOf(dir, (state) => {
        for (const [n, run] of [
          [1, root],
          [2, alone],
        ] as const) {
          pushOut(state, run);
          state.goneExecutions = { ...state.goneExecutions, [run]: { executions: [execution(n)] } };
        }
      });
      const marks = checkOf(dir, gone);
      return [root, execution(1), plain, alone, execution(2)].map((id) => marks.why(id));
    };
    const none = [undefined, undefined, undefined, "undetermined", "undetermined"] as const;
    expect(await whys()).toEqual([...none]);
    // One loop that is kept keeps what the job printed, and no other loop.
    row(dir, more, "running", { session: session(1), parent: root, execution: execution(1) });
    expect((await whys()).slice(0, 3)).toEqual(["mark", "mark", undefined]);
  });

  test("nor is one let go of together with its loops, whose links say the conversations", async () => {
    const dir = scratch();
    const marked = keepSomething(dir);
    row(dir, marked, "running", { session: session(1) });
    const [root, ...loops] = [mintRunId(), mintRunId(), mintRunId()] as const;
    row(dir, root, "running", { execution: execution(1) });
    const why = async (of: readonly string[]) => {
      const gone = await modelOf(dir, (state) => {
        const executions = [execution(1)];
        pushOut(state, root);
        state.goneExecutions = { [root]: { executions } };
        state.goneLinks = Object.fromEntries(
          loops.map((run, i) => [run, { session: of[i] as string, parents: [root] }]),
        );
      });
      const marks = checkOf(dir, gone);
      return [root, execution(1)].map((id) => marks.why(id));
    };
    expect(await why([session(2), session(3)])).toEqual([undefined, undefined]);
    expect(await why([session(2), session(1)])).toEqual(["mark", "mark"]);
  });

  test("a job's root is kept beside a conversation that can't be placed, held by the model or let go of", async () => {
    const dir = scratch();
    await touch(dir, session(1), mintRunId());
    const [root, plain] = [mintRunId(), mintRunId()];
    row(dir, root, "running", { execution: execution(1) });
    row(dir, plain, "running", { session: session(2), parent: root, execution: execution(1) });
    log(dir, session(2), [logLine("run_stamp", { run: plain, parent: root }, AT)]);
    const whys = async (isGone: boolean) => {
      const deps = await modelOf(dir, (state) => {
        if (!isGone) return;
        pushOut(state, root);
        state.goneExecutions = { [root]: { executions: [execution(1)] } };
      });
      return checkOf(dir, deps).why(root);
    };
    expect([await whys(false), await whys(true)]).toEqual([undefined, undefined]);
    log(dir, session(3), [logLine("run_stamp", { run: mintRunId(), parent: "?" }, AT)]);
    expect([await whys(false), await whys(true)]).toEqual(["undetermined", "undetermined"]);
  });

  test("where the model may not know of every run, what only a line or a log names is withheld", async () => {
    const dir = scratch();
    const old = mintRunId({ now: READ_AT - 3 * 3_600_000 });
    const marked = keepSomething(dir);
    row(dir, marked, "running", { session: session(1) });
    log(dir, session(1), [
      logLine("run_stamp", { run: old }, AT),
      logLine("run_stamp", { run: marked }, AT),
    ]);
    const plain = mintRunId();
    row(dir, plain, "running", { session: session(3), execution: execution(3) });
    log(dir, session(3), [logLine("run_stamp", { run: plain }, AT)]);
    const asked = async (isMissing: boolean) => {
      const deps = await modelOf(dir, (state) => {
        if (isMissing) state.goneMarksSessionless = true;
      });
      const marks = checkOf(dir, deps);
      const line = { runId: mintRunId(), sessionId: session(9) };
      return [
        marks.lineTouched(line),
        marks.lineTouched({ runId: line.runId }),
        // A run with no rows that is older than any the model has marked may be younger than one
        // it doesn't know.
        marks.why(execution(3)),
      ];
    };
    expect(await asked(false)).toEqual([undefined, undefined, undefined]);
    expect(await asked(true)).toEqual(["mark", undefined, "mark"]);
  });

  test("a run goes by the conversation whose log says it started it, where nothing says what started that", () => {
    const dir = scratch();
    const marked = keepSomething(dir);
    const run = mintRunId();
    row(dir, marked, "running", { session: session(1) });
    row(dir, run, "running", { session: session(2) });
    log(dir, session(1), [logLine("sub_agent_start", { childRunId: run }, AT)]);
    log(dir, session(2), [logLine("user_message", { content: "hello" }, AT)]);
    expect(checkOf(dir).ranFor(run, new Map())).toBe("mark");
    expect(alike(dir, session(2))).toEqual(["mark", "mark", "mark"]);
  });

  test("one started by a conversation that used notes says so, also when another start of it can't be told", async () => {
    const dir = scratch();
    const [used, run, other] = [mintRunId(), mintRunId(), mintRunId()];
    row(dir, used, "running", { session: session(1) });
    await touch(dir, session(1), used);
    for (const parents of [
      [used, ""],
      ["", used],
    ]) {
      const stamps = [run, other].map((each, i) => ({ run: each, parent: parents[i] }));
      log(
        dir,
        session(2),
        stamps.map((each) => logLine("run_stamp", each, AT)),
      );
      expect([parents, checkOf(dir).listRow(session(2), false)]).toEqual([parents, "touched"]);
    }
  });

  test("a run whose conversation is not known is found by its id and state alone", () => {
    const dir = scratch();
    const [held, unknown] = [mintRunId(), mintRunId()];
    row(dir, held, "running", { session: session(1) });
    const gate = searchGate({ hangarRoot: scratch(), now: () => READ_AT }, systemAccess("t"));
    const found = (run: string) =>
      gate(
        { hrn: HRN, dir },
        { kind: "run", ref: `${HRN}/run/${run}`, contentTitle: "a talk", ownTitle: false },
      );
    expect([found(held), found(unknown)]).toEqual([true, "names"]);
  });
});

test("an execution no run names is withheld while the records can't be read", async () => {
  if (!FILE_MODES) return;
  const dir = scratch();
  const execution = "run_00000000000000e7";
  const used = mintRunId();
  await touch(dir, "sess_00000000000000d1", used);
  // What used notes has a row that says where it ran, so nothing else has a part in it.
  row(dir, used, "running", {
    session: "sess_00000000000000d1",
    execution: "run_00000000000000e8",
  });
  const why = () => {
    const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
    return peopleMarksOf(deps, undefined, HRN, dir).why(execution);
  };
  const before = why();
  const file = join(dir, ".crewhaus", "run", "control", "people", "touched.jsonl");
  chmodSync(file, 0o000);
  try {
    expect([before, why()]).toEqual([undefined, "undetermined"]);
  } finally {
    chmodSync(file, 0o600);
  }
});

/** Which executions are withheld for a sub-agent that used notes, which has no run row. */
describe("where a touched sub-agent ran", () => {
  const [PARENT, CHILD, LATER] = ["a1", "a2", "a3"].map((end) => `sess_00000000000005${end}`) as [
    string,
    string,
    string,
  ];
  const BEFORE = "run_00000000000005e1";
  const DURING = "run_00000000000005e2";
  const AFTER = "run_00000000000005e3";
  const UNKNOWN = "run_00000000000005e4";
  const ALL = [BEFORE, DURING, AFTER, UNKNOWN];
  /** Those that had not ended before the first use. */
  const SINCE = [DURING, AFTER, UNKNOWN];
  const [USED, HOUR] = [Date.parse(AT), 3_600_000];
  const iso = (ms: number) => new Date(ms).toISOString();
  const log = (dir: string, of: string, lines: readonly unknown[]) =>
    put(dir, `sessions/${of}.jsonl`, jsonl(lines));
  const stamp = (run: string, parent?: string, at = USED) =>
    logLine("run_stamp", { run, ...(parent !== undefined ? { parent } : {}) }, iso(at));
  const started = (childRunId: string, childSessionId: string) =>
    logLine("sub_agent_start", { childRunId, childSessionId }, AT);
  const execution = (dir: string, runId: string, from: number, to?: number): void => {
    const logFile = `logs/${runId}.log`;
    const argv = ["crewhaus", "daemon"];
    appendRunLedger(dir, { runId, kind: "daemon", argv, startedAt: iso(from), logFile });
    if (to !== undefined) patchRunLedger(dir, { runId, endedAt: iso(to) });
  };
  /** A harness with an execution that ended before the notes were used, one that ran then,
   * one that began later, and one the supervisor has no record of, each with a plain run. */
  const harness = (): string => {
    const dir = scratch();
    execution(dir, BEFORE, USED - 2 * HOUR, USED - HOUR);
    execution(dir, DURING, USED - HOUR);
    execution(dir, AFTER, USED + HOUR);
    for (const id of ALL) row(dir, mintRunId(), "running", { execution: id });
    return dir;
  };
  const checkOf = (dir: string, over: Partial<PeopleMarkDeps> = {}) =>
    peopleMarksOf({ hangarRoot: scratch(), now: () => USED, ...over }, undefined, HRN, dir);
  const withheld = (dir: string, over: Partial<PeopleMarkDeps> = {}): string[] => {
    const marks = checkOf(dir, over);
    return ALL.filter((id) => !marks.execution(id).prose);
  };

  test("one that can't be placed is withheld in each execution that had not ended before", async () => {
    const dir = harness();
    expect(withheld(dir)).toEqual([]);
    await touch(dir, CHILD, mintRunId());
    // It can go on in a later one, and the one with no record may be that.
    expect(withheld(dir)).toEqual(SINCE);
    const edge = (n: number) => `run_00000000000005f${n}`;
    const edges = [1, 2, 3, 4, 5].map(edge);
    execution(dir, edge(1), USED - HOUR, USED);
    execution(dir, edge(2), USED - HOUR, USED - 1);
    execution(dir, edge(3), USED + HOUR, USED + 2 * HOUR);
    // When these two ran can't be read whole.
    execution(dir, edge(4), USED - 2 * HOUR, USED - HOUR);
    patchRunLedger(dir, { runId: edge(4), startedAt: "early" });
    execution(dir, edge(5), USED - 2 * HOUR);
    patchRunLedger(dir, { runId: edge(5), endedAt: "early" });
    for (const id of edges) row(dir, mintRunId(), "running", { execution: id });
    expect(edges.map((id) => checkOf(dir).touched(id))).toEqual([
      "touched",
      undefined,
      "touched",
      "touched",
      "touched",
    ]);
    // Of two that can't be placed, the one that used notes first counts.
    const file = join(dir, ".crewhaus", "run", "control", "people", "touched.jsonl");
    const rows = readFileSync(file, "utf8");
    const earlier = rows.replaceAll(AT, iso(USED - HOUR)).replaceAll(CHILD, PARENT);
    writeFileSync(file, rows + earlier.replace(/"run":"[^"]*",/, ""));
    expect(checkOf(dir).touched(edge(2))).toBe("touched");
    writeFileSync(file, rows);
    // A record of its use with no time that can be read could be of any of them.
    writeFileSync(file, rows.replaceAll(AT, "today"));
    expect(withheld(dir)).toEqual(ALL);
  });

  test("a conversation whose runs have no rows, carried on later, with its log and without", async () => {
    const dir = harness();
    const run = mintRunId();
    const said = logLine("user_message", { content: CANARY }, AT);
    log(dir, PARENT, [stamp(run), said, stamp(mintRunId()), said]);
    await touch(dir, PARENT, run);
    expect(withheld(dir)).toEqual(SINCE);
    rmSync(join(dir, ".crewhaus", "sessions", `${PARENT}.jsonl`));
    expect(withheld(dir)).toEqual(SINCE);
    // Rows of its own say where it ran.
    row(dir, run, "running", { session: PARENT, execution: AFTER });
    expect(withheld(dir)).toEqual([AFTER]);
  });

  test("a run with no rows of a conversation that is kept for a mark, as one of a conversation that used notes", async () => {
    const dir = harness();
    const [marked, child, other] = [mintRunId(), mintRunId(), mintRunId()];
    row(dir, marked, "running", { session: PARENT, execution: AFTER });
    log(dir, PARENT, [stamp(marked), started(child, CHILD)]);
    log(dir, CHILD, [stamp(child, marked)]);
    await mark(dir, marked);
    // Its sub-agent ran where it did, also beside a log that can't be read.
    expect(withheld(dir)).toEqual([AFTER]);
    put(dir, `sessions/${LATER}.jsonl`, '{"kind":"run_stamp","payl\n');
    expect(withheld(dir)).toEqual([AFTER]);
    rmSync(join(dir, ".crewhaus", "sessions", `${LATER}.jsonl`));
    // A line under no run leaves it to the conversation, and another log may say who carried
    // that on.
    log(dir, PARENT, [started(child, CHILD)]);
    log(dir, CHILD, []);
    expect(withheld(dir)).toEqual([AFTER]);
    put(dir, `sessions/${LATER}.jsonl`, '{"kind":"run_stamp","payl\n');
    expect(withheld(dir)).toEqual(SINCE);
    rmSync(join(dir, ".crewhaus", "sessions", `${LATER}.jsonl`));
    log(dir, PARENT, [stamp(marked), started(child, CHILD)]);
    // One that carried the sub-agent's conversation on with no row may have run in any that
    // had not ended by the time it was minted.
    log(dir, CHILD, [stamp(child, marked), stamp(other)]);
    const ended = "run_00000000000005f1";
    execution(dir, ended, Date.now() - 2 * HOUR, Date.now() - HOUR);
    row(dir, mintRunId(), "running", { execution: ended });
    const marks = checkOf(dir);
    expect([marks.why(other), ...[DURING, UNKNOWN, ended].map(marks.why)]).toEqual([
      "mark",
      "mark",
      "mark",
      undefined,
    ]);
    expect(marks.touched(DURING)).toBeUndefined();
    row(dir, other, "running", { session: CHILD, execution: AFTER });
    expect(withheld(dir)).toEqual([AFTER]);
    // What started the sub-agent is plain, and a marked run carried its conversation on: what
    // the sub-agent said is in its starter's execution.
    const own = harness();
    const [first, next] = [mintRunId(), mintRunId()];
    row(own, first, "running", { session: PARENT, execution: DURING });
    log(own, PARENT, [stamp(first), started(child, CHILD)]);
    log(own, CHILD, [stamp(child, first), stamp(next)]);
    row(own, next, "running", { session: CHILD, execution: AFTER });
    expect(withheld(own)).toEqual([]);
    await mark(own, next);
    expect(withheld(own)).toEqual([DURING, AFTER]);
  });

  test("a run with no rows from before its mark holds no execution back", async () => {
    const dir = harness();
    const now = Date.now();
    const [old, marked, later] = [mintRunId({ now: now - 3 * HOUR }), mintRunId(), mintRunId()];
    const ended = "run_00000000000005f1";
    execution(dir, ended, now - 2 * HOUR, now - HOUR);
    row(dir, mintRunId(), "running", { session: LATER, execution: ended });
    row(dir, marked, "running", { session: PARENT, execution: AFTER });
    log(dir, PARENT, [stamp(old), stamp(marked)]);
    await mark(dir, marked);
    const kept = () => {
      const marks = checkOf(dir);
      return [...ALL, ended].filter((id) => marks.why(id) !== undefined);
    };
    expect(checkOf(dir).why(old)).toBe("mark");
    expect(kept()).toEqual([AFTER]);
    // One that came after it may have run in any that had not ended by then.
    log(dir, PARENT, [stamp(old), stamp(marked), stamp(later)]);
    expect(kept()).toEqual(SINCE);
    // The id of this one doesn't say when it was minted.
    log(dir, PARENT, [stamp("run_00000000000005c1"), stamp(marked)]);
    expect(kept()).toEqual([...ALL, ended]);
  });

  describe("a run with no rows goes by the marks it is kept for, and by no other", () => {
    const ENDED = "run_00000000000005f1";
    const [ELSEWHERE, TORN, OWN] = ["a4", "a5", "a6"].map((end) => `sess_00000000000005${end}`) as [
      string,
      string,
      string,
    ];
    const ago = (hours: number) => mintRunId({ now: Date.now() - hours * HOUR });
    /** One that ended between three hours ago and two, and a run that is marked now. */
    const marked = async (parent?: string) => {
      const dir = harness();
      execution(dir, ENDED, Date.now() - 3 * HOUR, Date.now() - 2 * HOUR);
      const plain = mintRunId();
      row(dir, plain, "running", { session: OWN, execution: ENDED });
      log(dir, OWN, [stamp(plain)]);
      const run = mintRunId();
      const by = parent !== undefined ? { parent } : {};
      row(dir, run, "running", { session: PARENT, execution: AFTER, ...by });
      await mark(dir, run);
      return { dir, run };
    };
    /** Home's saved runs model, changed as a longer ledger would have left it. */
    const modelOf = async (dir: string, change: (state: RunsState) => void) => {
      const hangarRoot = scratch();
      const harnesses = [{ id: HRN, dir }];
      await projectOnce({ hangarRoot, harnesses, now: USED, projections: [RUNS_PROJECTION] });
      const file = join(hangarRoot, CACHE_INDEX_DIR, projectionRel(HRN, "runs"));
      const saved = JSON.parse(readFileSync(file, "utf8")) as { state: RunsState };
      change(saved.state);
      writeFileSync(file, JSON.stringify(saved));
      return { hangarRoot };
    };
    const kept = (dir: string, over: Partial<PeopleMarkDeps> = {}) => {
      const marks = checkOf(dir, over);
      return [...ALL, ENDED].filter((id) => marks.why(id) !== undefined);
    };

    test("a marked run of another conversation, from before it, counts for nothing", async () => {
      const { dir, run } = await marked();
      const first = ago(9);
      row(dir, first, "running", { session: ELSEWHERE, execution: AFTER });
      await mark(dir, first);
      const old = ago(4);
      log(dir, PARENT, [stamp(old), stamp(run)]);
      expect([checkOf(dir).why(old), kept(dir)]).toEqual(["mark", [AFTER]]);
      // It counts where a log that can't be read may say that it started this one.
      put(dir, `sessions/${TORN}.jsonl`, '{"kind":"run_stamp","payl\n');
      expect(kept(dir)).toEqual([...SINCE, ENDED]);
      const gone = await modelOf(dir, (state) => {
        expect(Reflect.deleteProperty(state.runs, first)).toBe(true);
        state.goneMarks = { [first]: { marked: "people", session: ELSEWHERE } };
      });
      expect(kept(dir, gone)).toEqual([...SINCE, ENDED]);
      // None of the harness is from before this one.
      const older = ago(10);
      log(dir, PARENT, [stamp(older), stamp(run)]);
      expect(kept(dir)).toEqual([AFTER]);
    });

    test("nor does the job that the marked run is of, which began before it", async () => {
      const job = ago(9);
      const { dir, run } = await marked(job);
      row(dir, job, "running", { execution: AFTER });
      await mark(dir, job);
      log(dir, PARENT, [stamp(ago(4)), stamp(run, job)]);
      expect(kept(dir)).toEqual([AFTER]);
    });

    test("one that started its conversation counts, whatever marked run carried that on since", async () => {
      const { dir, run } = await marked();
      const [first, child, old] = [ago(9), ago(8), ago(4)];
      row(dir, first, "running", { session: ELSEWHERE, execution: AFTER });
      await mark(dir, first);
      log(dir, ELSEWHERE, [stamp(first), started(child, PARENT)]);
      log(dir, PARENT, [stamp(child, first), stamp(old), stamp(run)]);
      expect(kept(dir)).toEqual([...SINCE, ENDED]);
      // So does one whose sub-agent's conversation that one started.
      log(dir, ELSEWHERE, [stamp(first), started(child, CHILD)]);
      log(dir, CHILD, [stamp(child, first), started(ago(7), PARENT)]);
      log(dir, PARENT, [stamp(old), stamp(run)]);
      expect(kept(dir)).toEqual([...SINCE, ENDED]);
    });

    test("a start that a feed reads later counts for what it was asked before", async () => {
      const { dir, run } = await marked();
      const first = ago(9);
      row(dir, first, "running", { session: ELSEWHERE, execution: AFTER });
      await mark(dir, first);
      log(dir, PARENT, [stamp(ago(4)), stamp(run)]);
      let now = USED;
      const deps = { hangarRoot: scratch(), now: () => now };
      const live = liveExecutionShown(deps, undefined, HRN, dir, ENDED);
      expect([live.prose(), live.event({ runId: mintRunId() })]).toEqual([true, true]);
      now += LIVE_MARKS_REFRESH_MS;
      expect(live.prose()).toBe(true);
      log(dir, ELSEWHERE, [stamp(first), started(mintRunId(), PARENT)]);
      // The line of a run that nothing tells of has the logs read again.
      expect([live.event({ runId: mintRunId() }), live.prose()]).toEqual([false, false]);
    });

    test("one that the model remembers counts as one that it holds", async () => {
      const { dir, run } = await marked();
      const [first, old] = [ago(5), ago(4)];
      row(dir, first, "running", { session: PARENT, execution: AFTER });
      await mark(dir, first);
      // No log says that it was in the conversation: its rows do, or what is left of them.
      log(dir, PARENT, [stamp(old), stamp(run)]);
      const gone = await modelOf(dir, (state) => {
        expect(Reflect.deleteProperty(state.runs, first)).toBe(true);
        state.goneMarks = { [first]: { marked: "people", session: PARENT } };
      });
      expect([kept(dir), kept(dir, gone)]).toEqual([
        [...SINCE, ENDED],
        [...SINCE, ENDED],
      ]);
    });

    test("nor does it keep them all where the model let go of what it ran in", async () => {
      const { dir, run } = await marked();
      const first = ago(9);
      row(dir, first, "running", { session: ELSEWHERE, execution: AFTER });
      await mark(dir, first);
      const [old, later] = [ago(4), mintRunId()];
      const gone = await modelOf(dir, (state) => {
        state.goneExecutionsMax = later;
      });
      log(dir, PARENT, [stamp(old), stamp(run)]);
      expect([checkOf(dir, gone).why(old), kept(dir, gone)]).toEqual(["mark", [AFTER]]);
      // What ran in it after the mark may have run in any.
      log(dir, PARENT, [stamp(old), stamp(run), stamp(later)]);
      expect(kept(dir, gone)).toEqual([...ALL, ENDED]);
    });

    test("but one from before its mark that used notes does, where it is not known what it ran in", async () => {
      const { dir, run } = await marked();
      const [starter, child] = [ago(5), ago(4)];
      log(dir, PARENT, [stamp(starter), started(child, CHILD), stamp(run)]);
      log(dir, CHILD, [stamp(child, starter)]);
      row(dir, child, "running", { session: CHILD, execution: BEFORE });
      const gone = await modelOf(dir, (state) => {
        expect(Reflect.deleteProperty(state.runs, child)).toBe(true);
        state.goneExecutionsMax = child;
      });
      expect([checkOf(dir, gone).why(child), kept(dir, gone)]).toEqual(["mark", [AFTER]]);
      await touch(dir, CHILD, child);
      expect([checkOf(dir, gone).why(child), kept(dir, gone)]).toEqual(["mark", [...ALL, ENDED]]);
    });

    test("a sub-agent's run ran where its starter did, which is asked by its own time", async () => {
      const { dir, run } = await marked();
      const [starter, child] = [ago(5), ago(4)];
      log(dir, LATER, [stamp(starter), started(child, PARENT)]);
      log(dir, PARENT, [stamp(child, starter), stamp(run)]);
      const gone = await modelOf(dir, (state) => {
        state.goneExecutionsMax = starter;
      });
      expect([checkOf(dir, gone).why(child), kept(dir, gone)]).toEqual(["mark", [AFTER]]);
      const next = mintRunId();
      log(dir, LATER, [stamp(starter), started(next, PARENT)]);
      log(dir, PARENT, [stamp(run), stamp(next, starter)]);
      expect(kept(dir, gone)).toEqual([...ALL, ENDED]);
    });
  });

  test("how many runs a conversation has with no rows adds no more than each of them", async () => {
    const grows = await growth((turns) => {
      const dir = scratch();
      const run = mintRunId();
      row(dir, run, "running", {
        session: PARENT,
        peopleProjection: [`home/person/${mintId("psn")}`],
      });
      row(dir, mintRunId(), "running", { execution: AFTER });
      const old = Array.from({ length: turns }, () => mintRunId({ now: USED - HOUR }));
      log(dir, PARENT, [...old.map((each) => stamp(each)), stamp(run)]);
      const marks = checkOf(dir);
      return () => expect(marks.why(AFTER)).toBeUndefined();
    }, 60);
    expect(grows).toBeLessThan(IN_PROPORTION);
  }, 60_000); // up to two hundred and forty runs in one log

  test("a run's own rows decide once they land, in a feed that is open too, whatever its parent", async () => {
    const dir = harness();
    const [first, run] = [mintRunId(), mintRunId()];
    row(dir, first, "running", { session: PARENT, execution: AFTER });
    await touch(dir, PARENT, run, mintRunId());
    let now = USED;
    const deps = { hangarRoot: scratch(), now: () => now };
    const live = liveExecutionShown(deps, undefined, HRN, dir, DURING);
    expect(live.prose()).toBe(false);
    row(dir, run, "running", { execution: AFTER });
    now += LIVE_MARKS_REFRESH_MS;
    expect(live.prose()).toBe(true);
  });

  test("a conversation's rows place the runs they are of, and no other that used notes", async () => {
    const at = "2026-11-20T00:00:00.000Z";
    const use = logLine("people_projected", { grant: mintId("pgr"), rev: 1 }, at);
    const [quiet, later] = [mintRunId(), mintRunId()];
    /** Its log says it used notes, with no row; a later run of it has rows. */
    const carriedOn = async (lines: readonly unknown[]): Promise<string> => {
      const dir = harness();
      log(dir, PARENT, [...lines, stamp(later)]);
      row(dir, later, "running", { session: PARENT, execution: AFTER });
      mkdirSync(join(dir, ".crewhaus", "run", "control", "people"), { recursive: true });
      return dir;
    };
    // The run that used them has no row, or no stamp says which it was.
    expect(withheld(await carriedOn([stamp(quiet), use]))).toEqual(SINCE);
    expect(withheld(await carriedOn([use]))).toEqual(SINCE);
    // It has a stamp and rows.
    expect(withheld(await carriedOn([stamp(later), use]))).toEqual([AFTER]);
    // A record of its use that names no run is one more use that can't be placed.
    const dir = await carriedOn([]);
    await touch(dir, PARENT, later);
    expect(withheld(dir)).toEqual([AFTER]);
    // One from before the use has nothing of it.
    log(dir, PARENT, [stamp(quiet, undefined, USED - 1), stamp(later)]);
    expect(withheld(dir)).toEqual([AFTER]);
    await touch(dir, PARENT);
    expect(withheld(dir)).toEqual(SINCE);
    // The run it is of has rows after all.
    row(dir, quiet, "running", { execution: DURING });
    expect(withheld(dir)).toEqual([DURING, AFTER]);
  });

  test("a run that carried it on without a row is asked about by itself", async () => {
    const BETWEEN = "run_00000000000005e5";
    const said = logLine("user_message", { content: CANARY }, AT);
    /** Notes used in a run whose rows name one execution, carried on in one with no row. */
    const carriedOn = async (more: readonly unknown[], parent?: string) => {
      const dir = harness();
      execution(dir, BETWEEN, USED - HOUR, USED + HOUR / 2);
      row(dir, mintRunId(), "running", { execution: BETWEEN });
      const [noted, starter] = [mintRunId(), mintRunId()];
      if (parent === undefined) row(dir, noted, "running", { session: PARENT, execution: DURING });
      else row(dir, starter, "running", { session: LATER, execution: DURING });
      const by = parent === undefined ? undefined : starter;
      await touch(dir, PARENT, noted, by);
      log(dir, PARENT, [stamp(noted, by), said, ...more]);
      return dir;
    };
    const all = (dir: string) => [
      ...withheld(dir),
      ...(checkOf(dir).execution(BETWEEN).prose ? [] : [BETWEEN]),
    ];
    const quiet = mintRunId();
    const next = [stamp(quiet, undefined, USED + HOUR), said];
    for (const parent of [undefined, LATER]) {
      const alone = await carriedOn([], parent);
      expect([parent, all(alone)]).toEqual([parent, [DURING]]);
      // It began an hour later, so the one that ended before that is served.
      const dir = await carriedOn(next, parent);
      expect([parent, all(dir)]).toEqual([parent, SINCE]);
      const marks = checkOf(dir);
      expect([marks.why(quiet), marks.lineTouched({ runId: quiet })]).toEqual([
        "touched",
        "touched",
      ]);
      // A row of its own says where.
      row(dir, quiet, "running", { execution: AFTER });
      expect([parent, all(dir)]).toEqual([parent, [DURING, AFTER]]);
      // A later stamp that can't be read may be of a run in any of them since the use, and a run
      // whose rows name no conversation may be of one that can't be placed, whenever it ran.
      const torn = await carriedOn([logLine("run_stamp", { run: "?" }, iso(USED + HOUR))], parent);
      expect([parent, all(torn)]).toEqual([parent, [BEFORE, ...SINCE, BETWEEN]]);
    }
    // One that a run with rows started ran where that did.
    const placed = await carriedOn([]);
    const other = mintRunId();
    row(placed, other, "running", { session: LATER, execution: AFTER });
    log(placed, LATER, [stamp(quiet, other, USED + HOUR), logLine("user_message", {}, AT)]);
    await touch(placed, LATER, other);
    expect(all(placed)).toEqual([DURING, AFTER]);
    // Its own stamp says so, whatever another log says or can't.
    log(placed, LATER, [stamp(other), stamp(quiet, other, USED + HOUR)]);
    put(placed, `sessions/${CHILD}.jsonl`, '{"kind":"sub_agent_start",\n{}\n');
    expect(all(placed)).toEqual([DURING, AFTER]);
    // Once the log is gone, its row beside the conversation's is what names it.
    const sessionRoot = (dir: string) => join(dir, ".crewhaus", "sessions");
    for (const said of ["a use", "that it carries it on"]) {
      const gone = await carriedOn(next);
      rmSync(join(sessionRoot(gone), `${PARENT}.jsonl`));
      expect([said, all(gone)]).toEqual([said, [DURING]]);
      if (said === "a use") await touch(gone, PARENT, quiet);
      else {
        const by = [{ grant: mintId("pgr"), rev: 1 }];
        const places = { sessionRoot: sessionRoot(gone) };
        expect(await appendCarriedRun(gone, by, { session: PARENT, run: quiet }, places)).toBe(
          true,
        );
      }
      // One that ended before the first use is served all the same.
      expect(withheld(gone)).not.toContain(BEFORE);
      expect([said, checkOf(gone).touched(quiet)]).toEqual([said, "touched"]);
    }
  }, 20_000); // nine harnesses, each record written under a lock

  test("the rows of a conversation that land while a feed is open don't place it there", async () => {
    const dir = harness();
    const [quiet, later] = [mintRunId(), mintRunId()];
    await touch(dir, PARENT, quiet);
    let now = USED;
    const deps = { hangarRoot: scratch(), now: () => now };
    const live = liveExecutionShown(deps, undefined, HRN, dir, DURING);
    expect(live.prose()).toBe(false);
    row(dir, later, "running", { session: PARENT, execution: AFTER });
    row(dir, quiet, "running", { execution: AFTER });
    now += LIVE_MARKS_REFRESH_MS;
    expect(live.prose()).toBe(false);
    expect(withheld(dir)).toEqual([AFTER]);
  });

  test("a sub-agent whose log is gone ran where the run its record names as its parent did", async () => {
    const [parent, between, child] = [mintRunId(), mintRunId(), mintRunId()];
    const named = harness();
    row(named, parent, "running", { execution: DURING });
    await touch(named, CHILD, child, parent);
    expect(withheld(named)).toEqual([DURING]);
    // One of its records names none: it may have run elsewhere too.
    await touch(named, CHILD, child);
    expect(withheld(named)).toEqual(SINCE);

    // By that run's own parent, when it has no rows either.
    const chain = harness();
    row(chain, parent, "running", { execution: DURING });
    await touch(chain, LATER, child, between);
    expect(withheld(chain)).toEqual(SINCE);
    await touch(chain, CHILD, between, parent);
    expect(withheld(chain)).toEqual([DURING]);

    // What names no run that can be found is asked of the logs.
    const logged = harness();
    row(logged, parent, "running", { session: PARENT, execution: DURING });
    log(logged, PARENT, [stamp(parent), started(child, CHILD)]);
    await touch(logged, CHILD, child, between);
    expect(withheld(logged)).toEqual([DURING]);
  });

  test("a sub-agent that is recorded ran where its starter did once both logs are gone", async () => {
    const [starter, run, below] = [mintRunId(), mintRunId(), mintRunId()];
    const use = { grant: mintId("pgr"), rev: 1 };
    /** The records as the runtime writes them, the logs taken away after. */
    const recorded = async (write: (dir: string) => Promise<boolean>, stamped = true) => {
      const dir = harness();
      row(dir, starter, "running", { session: PARENT, execution: DURING });
      log(dir, PARENT, [...(stamped ? [stamp(starter)] : []), started(run, CHILD)]);
      log(dir, CHILD, [stamp(run, starter), started(below, LATER)]);
      await touch(dir, PARENT, starter);
      expect(await write(dir)).toBe(true);
      rmSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
      return withheld(dir);
    };
    const asItStarts = (dir: string) =>
      appendTouchedChildren(dir, [use], [{ session: CHILD, run, parent: starter }], {
        sessionRoot: join(dir, ".crewhaus", "sessions"),
      });
    const fromTheLogs = async (dir: string) => {
      const { started: found } = subAgentsStartedBy(join(dir, ".crewhaus", "sessions"), PARENT);
      expect(found.map(({ session: id }) => id)).toEqual([CHILD, LATER]);
      return appendTouchedChildren(dir, [use], found, {
        sessionRoot: join(dir, ".crewhaus", "sessions"),
      });
    };
    expect(await recorded(asItStarts)).toEqual([DURING]);
    expect(await recorded(fromTheLogs)).toEqual([DURING]);
    // With no stamp that says who started it, it can't be placed.
    expect(await recorded(fromTheLogs, false)).toEqual(SINCE);
  }, 20_000); // three harnesses, each record written under a lock

  test("a chain of parents is followed so far and no further", async () => {
    for (const [links, expected] of [
      [32, [DURING]],
      [33, SINCE],
    ] as const) {
      const dir = harness();
      const chain = Array.from({ length: links + 1 }, () => mintRunId());
      row(dir, chain[0] as string, "running", { execution: DURING });
      const last = chain.at(-1) as string;
      for (let i = 1; i <= links; i += 1) {
        const talk = `sess_00000000000007${i.toString(16).padStart(2, "0")}`;
        await touch(dir, talk, chain[i], chain[i - 1]);
      }
      expect([links, withheld(dir)]).toEqual([links, [...expected]]);
      expect(last).toBe(chain[links] as string);
    }
  }, 20_000); // sixty-five records, each written under a lock

  test("two that name only each other are placed by neither", async () => {
    const [first, second] = [mintRunId(), mintRunId()];
    const noted = harness();
    await touch(noted, CHILD, first, second);
    await touch(noted, LATER, second, first);
    expect(withheld(noted)).toEqual(SINCE);

    const dir = harness();
    log(dir, CHILD, [stamp(first, second), started(second, LATER)]);
    log(dir, LATER, [stamp(second, first), started(first, CHILD)]);
    await touch(dir, CHILD, first);
    expect(withheld(dir)).toEqual(SINCE);
    // One of them was started by a run that has rows, so both ran where that did.
    const parent = mintRunId();
    row(dir, parent, "running", { session: PARENT, execution: DURING });
    log(dir, PARENT, [stamp(parent), started(first, CHILD)]);
    expect(withheld(dir)).toEqual([DURING]);
  });

  test("the run detail of one that had ended is served, on Home's own page", async () => {
    const h = await home.harness("one-check-times");
    execution(h.dir, BEFORE, USED - 2 * HOUR, USED - HOUR);
    execution(h.dir, DURING, USED - HOUR, USED + HOUR);
    execution(h.dir, AFTER, USED + HOUR, USED + 2 * HOUR);
    for (const id of [BEFORE, DURING, AFTER]) {
      row(h.dir, mintRunId(), "succeeded", { execution: id });
      put(h.dir, `run/logs/${id}.log`, `${CANARY} in the prose\n`);
    }
    await touch(h.dir, CHILD, mintRunId());
    const shown: unknown[] = [];
    for (const id of [BEFORE, DURING, AFTER]) {
      const { status, text } = await get(`/api/h/${h.id}/runs/${id}`);
      shown.push([status, text.includes(CANARY)]);
    }
    expect(shown).toEqual([
      [200, true],
      [200, false],
      [200, false],
    ]);
  }, 30_000);

  test("a start that is named and can't be followed places nothing", async () => {
    const dir = harness();
    const [run, parent] = [mintRunId(), mintRunId()];
    log(dir, CHILD, [stamp(run, parent)]);
    await touch(dir, CHILD, run);
    expect(withheld(dir)).toEqual(SINCE);
  });

  test("nor does one of two starts when the other can't be found", async () => {
    const dir = harness();
    const [parent, run, other] = [mintRunId(), mintRunId(), mintRunId()];
    row(dir, parent, "running", { session: PARENT, execution: DURING });
    log(dir, PARENT, [stamp(parent), started(run, CHILD)]);
    log(dir, CHILD, [stamp(run, parent)]);
    await touch(dir, CHILD, run);
    expect(withheld(dir)).toEqual([DURING]);
    // Carried on by a run whose row was never written.
    log(dir, CHILD, [stamp(run, parent), stamp(other)]);
    expect(withheld(dir)).toEqual(SINCE);
    // Its row lands, and says where.
    row(dir, other, "running", { execution: AFTER });
    expect(withheld(dir)).toEqual([DURING, AFTER]);
    // The one start that has a row, and one from a conversation that is known no more.
    log(dir, LATER, [started(mintRunId(), CHILD)]);
    expect(withheld(dir)).toEqual(SINCE);
    // A conversation some run is known of is not all placed by it.
    row(dir, mintRunId(), "running", { session: LATER, execution: AFTER });
    expect(withheld(dir)).toEqual([DURING, AFTER]);
    log(dir, PARENT, [stamp(parent), started(mintRunId(), CHILD), started(mintRunId(), LATER)]);
    log(dir, LATER, [started(mintRunId(), CHILD), stamp(mintRunId())]);
    expect(withheld(dir)).toEqual(SINCE);
  });

  test("nor does a start that is found when the logs could not all be read", async () => {
    const dir = harness();
    const [parent, run] = [mintRunId(), mintRunId()];
    row(dir, parent, "running", { session: PARENT, execution: DURING });
    log(dir, PARENT, [stamp(parent), started(run, CHILD)]);
    await touch(dir, CHILD, run);
    expect(withheld(dir)).toEqual([DURING]);
    for (const cut of [{ truncated: true }, { unread: 1 }]) {
      const readStarters: PeopleMarkDeps["readStarters"] = (root) => ({
        ...runStartersIn(root),
        ...cut,
      });
      expect([cut, withheld(dir, { readStarters })]).toEqual([cut, SINCE]);
    }
  });

  test("is looked up once per read of the logs, and no further than it takes to know", async () => {
    const dir = harness();
    const [parent, plain] = [mintRunId(), mintRunId()];
    row(dir, parent, "running", { session: PARENT, execution: DURING });
    const kids = Array.from({ length: 20 }, (_, i) => ({
      run: mintRunId(),
      session: `sess_00000000000006${String(i).padStart(2, "0")}`,
    }));
    log(dir, PARENT, [stamp(parent), ...kids.map((kid) => started(kid.run, kid.session))]);
    for (const kid of kids) {
      log(dir, kid.session, [stamp(kid.run, parent)]);
      await touch(dir, kid.session);
    }
    row(dir, plain, "running", { execution: AFTER });
    const count = { walks: 0, stamps: 0, looks: 0 };
    let cut = false;
    /** What the logs say, counting each stamp gone through and each start looked up. */
    class Counted<V> extends Map<string, V> {
      override *[Symbol.iterator]() {
        for (const each of super[Symbol.iterator]()) {
          count.stamps += 1;
          yield each;
        }
        return undefined;
      }
      override get(id: string): V | undefined {
        count.looks += 1;
        return super.get(id);
      }
    }
    let now = USED;
    const deps: PeopleMarkDeps = {
      hangarRoot: scratch(),
      now: () => now,
      readStarters: (root) => {
        count.walks += 1;
        const { starts, stamps, ...rest } = runStartersIn(root);
        // Cut: nothing is said of who started the sub-agents, and each was carried on twice.
        const twice = kids.flatMap(({ session }) =>
          [mintRunId(), mintRunId()].map(
            (run) => [run, { sessions: [session], first: true }] as const,
          ),
        );
        return {
          starts: new Counted(cut ? [] : starts),
          stamps: new Counted(cut ? twice : stamps),
          ...rest,
        };
      },
    };
    const refreshed = (): unknown[] => {
      Object.assign(count, { walks: 0, stamps: 0, looks: 0 });
      const live = liveExecutionShown(deps, undefined, HRN, dir, AFTER);
      const shown: boolean[] = [];
      for (let i = 0; i < 5; i += 1) {
        shown.push(live.prose());
        now += LIVE_MARKS_REFRESH_MS;
      }
      return [...new Set(shown)];
    };
    expect(refreshed()).toEqual([true]);
    expect([count.walks, count.stamps]).toEqual([1, kids.length + 1]);
    cut = true;
    expect(refreshed()).toEqual([false]);
    expect([count.walks, count.stamps]).toEqual([1, 2 * kids.length]);
    // At each of five looks, to place each of them at most itself and its two runs, and its own
    // run; and for the one question each of the runs is asked, those only a log tells of among
    // them, at most three of it.
    const runs = 3 * kids.length + 2;
    expect(count.looks).toBeGreaterThan(0);
    expect(count.looks).toBeLessThanOrEqual(5 * (4 * kids.length + 3 * runs));
  }, 20_000); // two reads of twenty-one logs and their records, on a busy runner
});

describe("a line, or an execution, of a touched run the run index does not hold", () => {
  const SHARED = "run_00000000000003e1";
  const OTHER = "run_00000000000003e2";
  const TALK = "sess_00000000000003a1";
  const events = (dir: string, of: string, lines: readonly unknown[]) =>
    put(dir, `run/logs/${of}.events.jsonl`, jsonl(lines));

  test("a line that names it is withheld on the run detail, its feed and the v1 streams, whoever owns it", async () => {
    const h = await home.harness("one-check-rowless");
    const [parent, noted, plain, beside] = [1, 2, 3, 4].map(() => mintRunId()) as [
      string,
      string,
      string,
      string,
    ];
    for (const id of [SHARED, OTHER]) {
      appendRunLedger(h.dir, {
        runId: id,
        kind: "daemon",
        argv: ["crewhaus", "daemon"],
        startedAt: AT,
        logFile: `logs/${id}.log`,
      });
      put(h.dir, `run/logs/${id}.log`, "prose\n");
    }
    // What started the touched run ran in another execution, so this one has other lines to show.
    row(h.dir, parent, "running", { execution: OTHER });
    row(h.dir, plain, "running", { execution: SHARED });
    row(h.dir, plain, "succeeded", { execution: SHARED });
    row(h.dir, beside, "running", { execution: SHARED });
    put(
      h.dir,
      "sessions/sess_00000000000003a2.jsonl",
      jsonl([
        logLine("run_stamp", { run: parent }, AT),
        logLine("sub_agent_start", { childRunId: noted, childSessionId: TALK }, AT),
      ]),
    );
    await touch(h.dir, TALK, noted);
    events(h.dir, SHARED, [
      { kind: "plain_line", runId: beside, timestamp: AT, note: "a plain line" },
      { kind: TRACE_KIND, runId: noted, timestamp: AT, note: CANARY },
      { kind: TRACE_KIND, sessionId: TALK, timestamp: AT, note: CANARY },
      { kind: TRACE_KIND, runId: plain, sessionId: TALK, timestamp: AT, note: CANARY },
    ]);
    for (const tail of ["", "/events"]) {
      const res = await get(`/api/h/${h.id}/runs/${SHARED}${tail}`);
      expect([tail, res.status, res.text.includes(CANARY)]).toEqual([tail, 200, false]);
      expect([tail, res.text.includes("a plain line")]).toEqual([tail, true]);
      expect([tail, res.text.includes('"hidden":["people"]')]).toEqual([tail, true]);
    }
    for (const id of [SHARED, plain]) {
      const text = await framesOf(`/api/v1/runs/${id}/events?harness=${h.id}`, (sent) =>
        sent.includes('"reason":"withheld"'),
      );
      expect([id, text.includes(TRACE_KIND), text.includes("withheld")]).toEqual([id, false, true]);
    }
    const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
    const live = liveExecutionShown(deps, undefined, HRN, h.dir, SHARED);
    expect([
      live.event({ kind: "x", runId: noted }),
      live.event({ kind: "x", sessionId: TALK }),
      live.event({ kind: "x", runId: beside }),
      live.prose(),
    ]).toEqual([false, false, true, true]);
    const { trace } = executionMarksOf(deps, HRN, h.dir, SHARED);
    expect([trace({ runId: noted }), trace({ sessionId: TALK }), trace({ runId: beside })]).toEqual(
      ["people", "people", "internal"],
    );
    // The execution its start is placed in is withheld whole.
    expect((await get(`/api/h/${h.id}/runs/${OTHER}`)).text).toContain('"hidden":["people"]');
  }, 30_000);

  test("one that can't be placed may have run in any execution", async () => {
    const dir = scratch();
    row(dir, mintRunId(), "running", { execution: SHARED });
    let walks = 0;
    let now = Date.parse(AT);
    const deps: PeopleMarkDeps = {
      hangarRoot: scratch(),
      now: () => now,
      readStarters: (root) => {
        walks += 1;
        return runStartersIn(root);
      },
    };
    const live = liveExecutionShown(deps, undefined, HRN, dir, SHARED);
    expect(live.prose()).toBe(true);
    const noted = mintRunId();
    await touch(dir, TALK, noted);
    for (let i = 0; i < 5; i += 1) {
      now += LIVE_MARKS_REFRESH_MS;
      expect([i, live.prose(), live.event({ kind: "x" })]).toEqual([i, false, false]);
    }
    // The logs are walked once for as long as the touched records are what they were.
    expect(walks).toBe(1);
    // Its first row lands, and says where it runs to whoever reads the records after that.
    row(dir, noted, "running", { session: TALK, execution: OTHER });
    const marks = peopleMarksOf(deps, undefined, HRN, dir);
    expect([SHARED, OTHER].map((id) => marks.touched(id))).toEqual([undefined, "touched"]);
  });
});

test("a run's v1 stream holds back its trace when the records can't be read", async () => {
  if (!FILE_MODES) return;
  const h = await home.harness("one-check-unread");
  const plain = conversation(h.dir, "u", 1);
  await touch(h.dir, "sess_00000000000000df");
  // A line that names nobody is the run's own.
  put(
    h.dir,
    `run/logs/${plain.execution}.events.jsonl`,
    jsonl([{ kind: TRACE_KIND, timestamp: AT }]),
  );
  const path = `/api/v1/runs/${plain.run}/events?harness=${h.id}`;
  const file = join(h.dir, ".crewhaus", "run", "control", "people", "touched.jsonl");
  chmodSync(file, 0o000);
  try {
    const text = await framesOf(path, (sent) => sent.includes('"reason":"withheld"'));
    expect([text.includes(TRACE_KIND), text.includes("event: run.succeeded")]).toEqual([
      false,
      true,
    ]);
  } finally {
    chmodSync(file, 0o600);
  }
  expect(await framesOf(path, (sent) => sent.includes(TRACE_KIND))).toContain(TRACE_KIND);
}, 30_000);

describe("a sub-agent's conversation whose transcript is gone", () => {
  const PARENT = "sess_00000000000004a1";
  const CHILD = "sess_00000000000004a2";
  const OLD = "sess_00000000000004a3";
  const CARRIED = "sess_00000000000004a4";

  test("goes by the run that started it, as another log says, on every door to what is left of it", async () => {
    const h = await home.harness("one-check-evicted");
    const [parent, child, childOfTwo] = [mintRunId(), mintRunId(), mintRunId()];
    row(h.dir, parent, "running", { session: PARENT });
    put(
      h.dir,
      `sessions/${PARENT}.jsonl`,
      jsonl([
        logLine("run_stamp", { run: parent }, AT),
        logLine("sub_agent_start", { childRunId: child, childSessionId: CHILD }, AT),
      ]),
    );
    for (const id of [CHILD, OLD]) {
      put(h.dir, `sessions-index/${id}.json`, JSON.stringify({ summarizedAt: AT, last: CANARY }));
      put(h.dir, `proofs/e/${id}/turn-1.json`, JSON.stringify(bundle));
    }
    const doors = (id: string) => [
      `/api/h/${h.id}/sessions/${id}`,
      `/api/runs/${id}/proof?harness=${h.id}`,
      ...[`.crewhaus/sessions-index/${id}.json`, `.crewhaus/proofs/e/${id}/turn-1.json`].map(
        (rel) => `/api/h/${h.id}/inspect/raw?path=${encodeURIComponent(rel)}`,
      ),
    ];
    const answers = async (id: string) => {
      const out: unknown[] = [];
      for (const path of doors(id)) {
        const res = await get(path);
        out.push([res.status, res.text.includes(CANARY)]);
      }
      return out;
    };
    const [served, kept] = [Array(4).fill([200, true]), Array(4).fill([403, false])];
    expect(await answers(CHILD)).toEqual(served);
    await mark(h.dir, parent);
    expect(await answers(CHILD)).toEqual(kept);
    // One that no log says was started goes by itself.
    expect(await answers(OLD)).toEqual(served);
    // Carried on later by a run of its own, it is still the one the marked run started.
    row(h.dir, childOfTwo, "running", { session: CHILD });
    expect(await answers(CHILD)).toEqual(kept);
    allow = true;
    try {
      expect(await answers(CHILD)).toEqual(served);
    } finally {
      allow = false;
    }
  }, 30_000);

  test("one that is there goes by its start as well, whatever its own transcript says", async () => {
    const dir = scratch();
    const [parent, carried] = [mintRunId(), mintRunId()];
    row(dir, parent, "running", { session: PARENT });
    row(dir, carried, "running", { session: CARRIED });
    put(
      dir,
      `sessions/${PARENT}.jsonl`,
      jsonl([
        logLine("run_stamp", { run: parent }, AT),
        logLine("sub_agent_start", { childSessionId: CHILD }, AT),
        logLine("sub_agent_start", { childSessionId: CARRIED }, AT),
      ]),
    );
    const said = logLine("user_message", { content: CANARY }, AT);
    for (const id of [CHILD, OLD]) put(dir, `sessions/${id}.jsonl`, jsonl([said]));
    // Its own start has no stamp; a run that is not marked carried it on later, and has one.
    put(
      dir,
      `sessions/${CARRIED}.jsonl`,
      jsonl([said, logLine("run_stamp", { run: carried }, AT), said]),
    );
    await mark(dir, parent);
    const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
    expect(
      [CHILD, CARRIED, OLD].map((id) => sessionWithheld(deps, systemAccess("t"), HRN, dir, id)),
    ).toEqual([true, true, false]);
  });
});

/** Session logs a harness left in the usual folder when it named another for its sessions. */
describe("a harness that moved its sessions folder", () => {
  const [PARENT, CHILD, OWN, OLD, NEW] = ["1", "2", "3", "4", "5"].map(
    (n) => `sess_00000000000008a${n}`,
  ) as [string, string, string, string, string];
  const said = logLine("user_message", { content: CANARY }, AT);

  /** A touched conversation's log in the usual folder names the sub-agent it started. */
  async function moved(name: string) {
    const h = await home.harness(name);
    const [parent, child] = [mintRunId(), mintRunId()];
    writeFileSync(join(h.dir, ".env"), "CREWHAUS_SESSION_DIR=data/sessions\n");
    mkdirSync(join(h.dir, "data", "sessions"), { recursive: true });
    const now = (id: string, lines: readonly unknown[]) =>
      writeFileSync(join(h.dir, "data", "sessions", `${id}.jsonl`), jsonl(lines));
    put(
      h.dir,
      `sessions/${PARENT}.jsonl`,
      jsonl([
        logLine("run_stamp", { run: parent }, AT),
        logLine("sub_agent_start", { childRunId: child, childSessionId: CHILD }, AT),
        said,
      ]),
    );
    now(CHILD, [said]);
    now(OWN, [logLine("run_stamp", { run: mintRunId() }, AT), said]);
    put(h.dir, `sessions/${OLD}.jsonl`, jsonl([said]));
    for (const id of [CHILD, OWN, OLD]) {
      put(h.dir, `sessions-index/${id}.json`, JSON.stringify({ summarizedAt: AT, last: CANARY }));
      put(h.dir, `proofs/m/${id}/turn-1.json`, JSON.stringify(bundle));
    }
    await touch(h.dir, PARENT);
    return { h, parent, child, now };
  }
  const raw = (h: Harness, rel: string) =>
    `/api/h/${h.id}/inspect/raw?path=${encodeURIComponent(rel)}`;
  const doors = (h: Harness, id: string, log: string) => [
    `/api/h/${h.id}/sessions/${id}`,
    `/api/runs/${id}/proof?harness=${h.id}`,
    raw(h, `.crewhaus/sessions-index/${id}.json`),
    raw(h, `.crewhaus/proofs/m/${id}/turn-1.json`),
    raw(h, `${log}/${id}.jsonl`),
  ];
  const answers = async (paths: readonly string[]) => {
    const out: unknown[] = [];
    for (const path of paths) {
      const { status, text } = await get(path);
      out.push([status, text.includes(CANARY)]);
    }
    return out;
  };
  const [SERVED, KEPT] = [Array(5).fill([200, true]), Array(5).fill([403, false])];

  test("what its older logs say started a sub-agent counts, on every door to what it left", async () => {
    const { h } = await moved("one-check-moved");
    expect(await answers(doors(h, CHILD, "data/sessions"))).toEqual(KEPT);
    expect(await answers(doors(h, OWN, "data/sessions"))).toEqual(SERVED);
    // A log that stayed behind is a conversation's too.
    expect(await answers(doors(h, OLD, ".crewhaus/sessions"))).toEqual(SERVED);
    expect(await answers([raw(h, `.crewhaus/sessions/${PARENT}.jsonl`)])).toEqual([[403, false]]);
    const real = realpathSync(h.dir);
    const files = [
      ["data", "sessions", `${CHILD}.jsonl`],
      [".crewhaus", "sessions", `${PARENT}.jsonl`],
      [".crewhaus", "sessions-index", `${OLD}.json`],
      ["data", `${CHILD}.jsonl`],
    ];
    expect(files.map((at) => sessionOfFile(h.dir, join(real, ...at)))).toEqual([
      CHILD,
      PARENT,
      OLD,
      undefined,
    ]);
    await touch(h.dir, OLD);
    expect(await answers(doors(h, OLD, ".crewhaus/sessions"))).toEqual(KEPT);
  }, 30_000);

  test("a chain of starts that runs through both folders is followed", async () => {
    const { h, child, now } = await moved("one-check-moved-chain");
    now(CHILD, [
      logLine("run_stamp", { run: child }, AT),
      logLine("sub_agent_start", { childRunId: mintRunId(), childSessionId: NEW }, AT),
    ]);
    now(NEW, [said]);
    const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
    const marks = peopleMarksOf(deps, systemAccess("t"), h.id, h.dir);
    expect([NEW, OWN].map((id) => marks.sessionWithheld(id))).toEqual(["touched", undefined]);
  });

  test("a conversation left behind goes by the runs its own log there has a stamp of", async () => {
    const { h, parent } = await moved("one-check-moved-mark");
    const [marked, sub] = [mintRunId(), mintRunId()];
    row(h.dir, marked, "running");
    await mark(h.dir, marked);
    put(
      h.dir,
      `sessions/${OLD}.jsonl`,
      jsonl([logLine("run_stamp", { run: sub, parent: marked }, AT), said]),
    );
    expect(await answers(doors(h, OLD, ".crewhaus/sessions"))).toEqual(KEPT);
    allow = true;
    try {
      expect(await answers(doors(h, OLD, ".crewhaus/sessions"))).toEqual(SERVED);
    } finally {
      allow = false;
    }
    expect(parent).not.toBe(marked);
  }, 30_000);

  test("when the older folder can't be read, every conversation is withheld", async () => {
    if (!FILE_MODES) return;
    const { h } = await moved("one-check-moved-closed");
    const usual = join(h.dir, ".crewhaus", "sessions");
    chmodSync(usual, 0o000);
    try {
      expect(await answers(doors(h, OWN, "data/sessions"))).toEqual(KEPT);
    } finally {
      chmodSync(usual, 0o700);
    }
    expect(await answers(doors(h, OWN, "data/sessions"))).toEqual(SERVED);
    // It leads out of the harness.
    const elsewhere = join(scratch(), "sessions");
    renameSync(usual, elsewhere);
    symlinkSync(elsewhere, usual);
    expect(await answers(doors(h, OWN, "data/sessions"))).toEqual(KEPT);
    // Nothing is there: nothing was left behind.
    rmSync(usual);
    expect(await answers(doors(h, OWN, "data/sessions"))).toEqual(SERVED);
  }, 30_000);
});
