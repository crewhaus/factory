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
import { bearer } from "./__test__/browser";
import { type V1Home, v1Home } from "./__test__/v1-home";
import { systemAccess } from "./access";
import { logLine } from "./fixture";
import {
  LIVE_MARKS_REFRESH_MS,
  type PeopleMarkDeps,
  executionMarksOf,
  liveExecutionShown,
  peopleMarksOf,
  sessionWithheld,
  sessionsShownOf,
} from "./people-marks";
import { reviewInbox } from "./review";
import { searchGate } from "./search-gate";
import { sessionOfFile, touchedOf } from "./sessions";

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
  expect(marks.keepsSomething).toBe(false);
  expect(calls).toBe(0);
});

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
      // A later stamp that can't be read may be of a run in any of them since the use.
      const torn = await carriedOn([logLine("run_stamp", { run: "?" }, iso(USED + HOUR))], parent);
      expect([parent, all(torn)]).toEqual([parent, [...SINCE, BETWEEN]]);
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
    // For each of them at most itself and its two runs, and its own run, at each of five looks.
    expect(count.looks).toBeGreaterThan(0);
    expect(count.looks).toBeLessThanOrEqual(5 * 4 * kids.length);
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
