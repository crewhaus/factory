/**
 * What a conversation leaves in Home's lists goes with it: its row in the sessions list and in
 * search, the words written beside its ratings, the cases mined from it, and an article's
 * version written in it. Each row, score and count stays for every reader.
 *
 * Three readers ask: one who may read content and not people's notes, one who may read
 * neither, and one who may read both.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DomainChecker } from "@crewhaus/access-control";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import {
  append,
  appendTouchedRow,
  readTouchedSessions,
  runStartersIn,
  runsLedger,
} from "@crewhaus/control-records";
import { READ_CAPS, recordRunSensitivity } from "@crewhaus/control-service";
import { reviewEntryId } from "@crewhaus/feedback-distill";
import {
  type RunLedgerEntry,
  type SupervisorSnapshot,
  appendRunLedger,
} from "@crewhaus/harness-supervisor";
import { HarnessRead, buildShard } from "@crewhaus/knowledge-index";
import { summarizeSessionIntoIndex } from "@crewhaus/session-store";
import { createWikiStore } from "@crewhaus/wiki-store";
import { IN_PROPORTION, growth } from "../../control-records/src/__test__/work";
import { bearer } from "./__test__/browser";
import { type V1Home, v1Home } from "./__test__/v1-home";
import { type RequestAccess, systemAccess } from "./access";
import { feedback } from "./feedback-ops";
import { feedbackRecord, logLine } from "./fixture";
import { inspectRaw } from "./inspect";
import {
  type PeopleMarkDeps,
  liveExecutionShown,
  peopleMarksOf,
  quotedTextOf,
  runRowsShown,
  sessionsListed,
} from "./people-marks";
import { quotedTextIn, refuseQuotedText } from "./quoted-text";
import { searchGate } from "./search-gate";
import { RUN_PROVIDER, registerHomeSearchProviders } from "./search-providers";
import {
  PEOPLE_UNDETERMINED_NOTE,
  PEOPLE_UNPLACED_NOTE,
  PEOPLE_UNVOUCHED_NOTE,
  QUOTED_UNDETERMINED_NOTE,
  QUOTED_UNVOUCHED_NOTE,
  listSessions,
} from "./sessions";

const AT = "2026-11-20T00:00:00.000Z";
const CANARY = ["CANARY", "NOTE", "7731"].join("-");
const HRN = "hrn_0000000000000001";
const LINKS = process.platform !== "win32";
const FILE_MODES = LINKS && process.getuid?.() !== 0;

type Harness = { readonly id: string; readonly dir: string };
type Row = Record<string, unknown>;

let allow = false;
const people: DomainChecker = (request) =>
  allow && request.ref !== undefined
    ? { allow: true, grant: "test-people-rule" }
    : { allow: false, needs: request.permission, role: null };

const dirs: string[] = [];
let home: V1Home;
beforeAll(async () => {
  home = await v1Home({ domains: { people } });
}, 60_000);
afterAll(async () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  await home?.t.stop();
});

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "people-lists-"));
  dirs.push(dir);
  return dir;
};
function put(dir: string, rel: string, value: unknown): void {
  const path = join(dir, ".crewhaus", rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}
const jsonl = (lines: readonly unknown[]): string =>
  lines.map((line) => `${JSON.stringify(line)}\n`).join("");

function row(dir: string, id: string, more: Row = {}): void {
  const start = { id, state: "running", at: AT, trigger: { kind: "api" }, ...more };
  const written = append(runsLedger(dir), start);
  if (!written.ok) throw new Error(written.reason);
}
async function mark(dir: string, run: string): Promise<void> {
  const peopleProjection = [`home/person/${mintId("psn")}`];
  expect(await recordRunSensitivity(dir, run, { peopleProjection })).toEqual({ ok: true });
}
async function touch(dir: string, session: string, run?: string): Promise<void> {
  const why = { slot: "asker", purpose: "communication", domains: ["work"], claims: 1 };
  const by = run !== undefined ? { run } : {};
  const use = { at: AT, session, ...by, grant: mintId("pgr"), rev: 1, ...why };
  expect(
    await appendTouchedRow(dir, use, { sessionRoot: join(dir, ".crewhaus", "sessions") }),
  ).toBe(true);
}

const said = logLine("user_message", { content: "hello" }, AT);
const sess = (n: number) => `sess_00000000000009a${n}`;
const [MARKED, TOUCHED, CHILD, PLAIN, LOGLESS] = [1, 2, 3, 4, 5].map(sess) as [
  string,
  string,
  string,
  string,
  string,
];

/** One conversation: its record, and its log unless it is `null`. */
function talk(dir: string, id: string, lines: readonly unknown[] | null, more: Row = {}): void {
  const record = { id, name: `${CANARY} talk`, model: `${CANARY}-model`, target: "cli" };
  put(dir, `sessions/${id}.json`, { ...record, updatedAt: AT, lastTurnIndex: 3, ...more });
  if (lines !== null) put(dir, `sessions/${id}.jsonl`, jsonl(lines));
}

/** A marked conversation, the sub-agent it started, a touched one and a plain one. */
async function conversations(dir: string): Promise<{ readonly parent: string }> {
  const [parent, child, plain, logless] = [mintRunId(), mintRunId(), mintRunId(), mintRunId()];
  talk(dir, MARKED, [logLine("run_stamp", { run: parent }, AT), said]);
  // Its own transcript says nothing of what started it.
  const start = { childRunId: child, childSessionId: CHILD };
  put(
    dir,
    `sessions/${MARKED}.jsonl`,
    jsonl([logLine("run_stamp", { run: parent }, AT), logLine("sub_agent_start", start, AT)]),
  );
  talk(dir, CHILD, [said], { target: "subagent" });
  talk(dir, TOUCHED, [said]);
  talk(dir, PLAIN, [logLine("run_stamp", { run: plain }, AT), said]);
  row(dir, parent, { session: MARKED });
  row(dir, plain, { session: PLAIN });
  row(dir, logless, { session: LOGLESS });
  await mark(dir, parent);
  await touch(dir, TOUCHED);
  return { parent };
}

const get = async (path: string, secret = home.session) => {
  const res = await home.t.fetchRaw(path, { headers: bearer(secret) });
  return { status: res.status, text: await res.text() };
};
const rowsOf = async (h: Harness, secret?: string): Promise<Map<string, Row>> => {
  const { status, text } = await get(`/api/h/${h.id}/sessions`, secret);
  expect(status).toBe(200);
  const { sessions } = JSON.parse(text) as { sessions: Row[] };
  return new Map(sessions.map((each) => [String(each["id"]), each]));
};

/** The three readers of one harness: what each is asked with, and whether people is released. */
async function readersOf(h: Harness) {
  const blind = await home.service(`lists-${h.id}`, [h.id], {
    permissions: ["h.read", "home.read"],
  });
  const as = async <T>(released: boolean, ask: () => Promise<T>): Promise<T> => {
    allow = released;
    try {
      return await ask();
    } finally {
      allow = false;
    }
  };
  return {
    content: (path: string) => as(false, () => get(path)),
    neither: (path: string) => as(false, () => get(path, blind.secret)),
    both: (path: string) => as(true, () => get(path)),
    blind: blind.secret,
  };
}

describe("a row of the sessions list", () => {
  test("is decided as the conversation's own route is, live or gone, and holds no text when withheld", async () => {
    const h = await home.harness("lists-rows");
    const { parent } = await conversations(h.dir);
    // Its record says a kind and a time that are neither.
    talk(h.dir, MARKED, null, { target: CANARY, updatedAt: `${CANARY} yesterday` });
    const written = new Date("2026-11-19T10:00:00.000Z");
    utimesSync(join(h.dir, ".crewhaus", "sessions", `${MARKED}.json`), written, written);
    // One that is listed and whose log is gone, and four of which only a summary is left.
    talk(h.dir, LOGLESS, null);
    const [goneChild, gonePlain] = [sess(6), sess(7)];
    const left = { summarizedAt: `${CANARY} once`, outcome: CANARY, turnCount: 2 };
    const child = { run: mintRunId(), parent };
    put(h.dir, `sessions-index/${goneChild}.json`, { ...left, runs: [child] });
    put(h.dir, `sessions-index/${gonePlain}.json`, { ...left, summarizedAt: AT });

    for (const released of [false, true]) {
      allow = released;
      try {
        const rows = await rowsOf(h);
        for (const [id, each] of rows) {
          const { status } = await get(`/api/h/${h.id}/sessions/${id}`);
          expect([released, id, each["hidden"]]).toEqual([
            released,
            id,
            status === 403 ? ["people"] : undefined,
          ]);
        }
        const hidden = [...rows].filter(([, each]) => each["hidden"] !== undefined);
        const kept = released ? [TOUCHED] : [MARKED, TOUCHED, CHILD, goneChild];
        expect(hidden.map(([id]) => id).sort()).toEqual([...kept].sort());
        expect(JSON.stringify(hidden)).not.toContain(CANARY);
        if (released) continue;
        expect(rows.get(MARKED)).toEqual({
          id: MARKED,
          name: "",
          model: "",
          target: "",
          updatedAt: written.toISOString(),
          lastTurnIndex: 3,
          ageDays: expect.any(Number),
          evicted: false,
          hidden: ["people"],
        });
        expect(rows.get(CHILD)).toMatchObject({ target: "subagent", updatedAt: AT });
        expect(rows.get(goneChild)).toEqual({
          id: goneChild,
          evicted: true,
          summary: {},
          summarizedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
          hidden: ["people"],
        });
        expect(rows.get(PLAIN)).toEqual({
          id: PLAIN,
          name: `${CANARY} talk`,
          model: `${CANARY}-model`,
          target: "cli",
          updatedAt: AT,
          lastTurnIndex: 3,
          ageDays: expect.any(Number),
          evicted: false,
        });
      } finally {
        allow = false;
      }
    }
  }, 60_000);

  test("a time in it is written anew, so words beside one are not served", () => {
    const dir = scratch();
    for (const id of [MARKED, PLAIN]) {
      talk(dir, id, [said], { updatedAt: `${CANARY} Nov 20 2026 10:00 GMT` });
    }
    row(dir, mintRunId(), { session: MARKED, peopleProjection: [`home/person/${mintId("psn")}`] });
    const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
    const { sessions } = sessionsListed(deps, undefined, HRN, dir, listSessions(dir, deps.now()), {
      content: true,
    });
    const kept = sessions.find((each) => each.id === MARKED);
    expect(kept).toMatchObject({ hidden: ["people"] });
    expect(JSON.stringify(kept)).not.toContain(CANARY);
  });

  test("the logs are read once for all of them, and none on a harness that keeps nothing", async () => {
    const dir = scratch();
    let walks = 0;
    const deps: PeopleMarkDeps = {
      hangarRoot: scratch(),
      now: () => Date.parse(AT),
      readStarters: (...args) => {
        walks += 1;
        return runStartersIn(...args);
      },
    };
    for (const n of [1, 2, 3, 4]) talk(dir, sess(n), [said]);
    const listed = () =>
      sessionsListed(deps, systemAccess("t"), HRN, dir, listSessions(dir, deps.now()), {
        content: true,
      });
    const all = listSessions(dir, deps.now());
    expect(listed()).toEqual(all);
    expect(walks).toBe(0);
    await touch(dir, TOUCHED);
    const { sessions } = listed();
    expect(sessions.filter((each) => each.hidden !== undefined).map(({ id }) => id)).toEqual([
      TOUCHED,
    ]);
    expect(walks).toBe(1);
  });

  test.skipIf(!FILE_MODES)(
    "says so when which conversations used notes can't be told",
    async () => {
      const h = await home.harness("lists-unread");
      await conversations(h.dir);
      const file = join(h.dir, ".crewhaus", "run", "control", "people", "touched.jsonl");
      chmodSync(file, 0o000);
      try {
        const { text } = await get(`/api/h/${h.id}/sessions`);
        const { note, sessions } = JSON.parse(text) as { note: string; sessions: Row[] };
        expect(note).toBe(PEOPLE_UNDETERMINED_NOTE);
        expect(sessions.map((each) => each["hidden"])).toEqual(sessions.map(() => ["people"]));
        expect(text).not.toContain(CANARY);
      } finally {
        chmodSync(file, 0o600);
      }
    },
    30_000,
  );

  test("a marked run's live sub-agent is no search row either", async () => {
    const dir = scratch();
    await conversations(dir);
    registerHomeSearchProviders();
    const { searchProviders } = await import("@crewhaus/knowledge-index");
    const provider = searchProviders().find(({ kind }) => kind === "session");
    const rows = await provider?.list(new HarnessRead({ harnessDir: dir, hrn: HRN }), {
      canReadContent: true,
    });
    expect(rows?.map(({ ref }) => ref)).toEqual([`${HRN}/session/${PLAIN}`]);
    // Nor is one that an index still has, for a caller its run is not released to.
    const mayFind = searchGate({ hangarRoot: scratch(), now: () => Date.parse(AT) }, undefined);
    const found = (id: string) =>
      mayFind({ hrn: HRN, dir }, { kind: "session", ref: `${HRN}/session/${id}` });
    expect([MARKED, TOUCHED, CHILD, PLAIN].map(found)).toEqual([false, false, false, true]);
  });
});

describe("a reader who may not read the harness's content", () => {
  const [CHANNEL, ODD, OWN, GONE] = [1, 2, 3, 4].map((n) => `sess_00000000000009b${n}`) as [
    string,
    string,
    string,
    string,
  ];
  const PEER = "whatsapp:1:15550100";

  test("gets no word of a summary, no channel conversation's name, and each time and count", async () => {
    const h = await home.harness("lists-names");
    talk(h.dir, CHANNEL, [said], { target: "channel", name: PEER });
    talk(h.dir, ODD, [said], { target: CANARY });
    talk(h.dir, OWN, [said], { name: "quarterly report", model: "m" });
    const counts = { turnCount: 4, ratings: { positive: 1, negative: 2 } };
    const summary = {
      ...counts,
      summarizedAt: AT,
      outcome: `${CANARY} outcome`,
      keyFacts: [CANARY],
      toolsUsed: [CANARY],
      runs: [{ run: mintRunId() }],
      later: CANARY,
    };
    put(h.dir, `sessions-index/${GONE}.json`, summary);
    // Counts that are words.
    const [WORDS, HALF] = ["sess_00000000000009b5", "sess_00000000000009b6"] as const;
    const ratings = { positive: CANARY, negative: 2 };
    put(h.dir, `sessions-index/${WORDS}.json`, { ...summary, turnCount: CANARY, ratings });
    put(h.dir, `sessions-index/${HALF}.json`, {
      ...summary,
      ratings: { positive: 1, negative: CANARY },
    });
    const { blind } = await readersOf(h);
    const [seen, whole] = [await rowsOf(h, blind), await rowsOf(h)];
    expect(JSON.stringify([...seen])).not.toContain(CANARY);
    expect(JSON.stringify([...seen])).not.toContain("15550100");
    expect(seen.get(GONE)).toEqual({
      id: GONE,
      evicted: true,
      summary: counts,
      summarizedAt: AT,
      hidden: ["content"],
    });
    expect(seen.get(WORDS)?.["summary"]).toEqual({});
    expect(seen.get(HALF)?.["summary"]).toEqual({ turnCount: 4 });
    const left = { name: "", model: "", hidden: ["content"] };
    expect(seen.get(CHANNEL)).toMatchObject({ ...left, target: "channel" });
    expect(seen.get(ODD)).toMatchObject({ ...left, target: "" });
    expect(seen.get(OWN)).toEqual(whole.get(OWN) as Row);
    expect(whole.get(OWN)?.["name"]).toBe("quarterly report");
    expect(whole.get(GONE)?.["summary"]).toEqual(summary);
    expect([whole.get(CHANNEL)?.["name"], whole.get(CHANNEL)?.["hidden"]]).toEqual([
      PEER,
      undefined,
    ]);

    // A search keeps the same promise.
    const built = await buildShard({
      hangarRoot: home.t.hangarRoot,
      hrn: h.id,
      harnessDir: h.dir,
      now: () => new Date(),
    });
    expect(built.ok).toBe(true);
    const hits = async (q: string, secret: string) => {
      const { status, body } = await home.call("POST", "/api/v1/search", { body: { q }, secret });
      expect([q, status]).toEqual([q, 200]);
      const text = JSON.stringify(body["items"]);
      return [text.includes(CHANNEL), text.includes("whatsapp")];
    };
    expect(await hits("15550100", blind)).toEqual([false, false]);
    expect(await hits(`type:session ${CHANNEL}`, blind)).toEqual([true, false]);
    expect(await hits("15550100", home.session)).toEqual([true, true]);
  }, 30_000);
});

describe("the words beside a rating", () => {
  const rated = (session: string, turn: number, more: Row) => ({
    ...(feedbackRecord(session, turn, turn === 1 ? "down" : "up", AT) as Row),
    ...more,
  });

  test("go with the conversation it is of, and its score and every count stay", async () => {
    const h = await home.harness("lists-ratings");
    const { parent: _ } = await conversations(h.dir);
    const written = (session: string) => rated(session, 1, { comment: `${CANARY} comment` });
    const corrected = (session: string) => rated(session, 2, { correction: `${CANARY} right` });
    for (const session of [MARKED, TOUCHED, PLAIN]) {
      const log = join(h.dir, ".crewhaus", "sessions", `${session}.jsonl`);
      writeFileSync(log, jsonl([logLine("user_feedback", written(session), AT)]), { flag: "a" });
    }
    put(
      h.dir,
      "feedback/web.jsonl",
      jsonl([MARKED, TOUCHED, PLAIN].map(corrected).concat([rated(MARKED, 3, {})])),
    );
    const path = `/api/h/${h.id}/feedback`;
    const { content, neither, both } = await readersOf(h);
    const texts = new Map<string, Row>();
    const asked = { content, neither, both };
    for (const [who, ask] of Object.entries(asked)) {
      const { status, text } = await ask(path);
      expect([who, status]).toEqual([who, 200]);
      texts.set(who, JSON.parse(text) as Row);
    }
    /** Which rows show their text to a reader, and why each of the others doesn't. */
    const shownTo = (who: string) =>
      (texts.get(who)?.["items"] as Row[])
        .map((item) => {
          const text = `${String(item["comment"])}${String(item["correction"])}`;
          const words = item["hidden"] ?? (text === "" ? undefined : text.includes(CANARY));
          return [item["sessionId"], item["turnNumber"], words];
        })
        .sort((a, b) => String(a).localeCompare(String(b)));
    const expected = (of: (session: string) => unknown) =>
      [MARKED, TOUCHED, PLAIN]
        .flatMap((session) => [1, 2].map((turn) => [session, turn, of(session)]))
        // One that leaves nothing out has no reason to give.
        .concat([[MARKED, 3, undefined]])
        .sort((a, b) => String(a).localeCompare(String(b)));
    expect(shownTo("content")).toEqual(expected((id) => (id === PLAIN ? true : ["people"])));
    expect(shownTo("neither")).toEqual(expected(() => ["content"]));
    expect(shownTo("both")).toEqual(expected((id) => (id === TOUCHED ? ["people"] : true)));
    // Everything else is the same for each of them.
    const rest = (who: string) => {
      const { items, ...counts } = texts.get(who) as Row;
      const bare = (items as Row[]).map(({ comment, correction, rater, hidden, ...item }) => item);
      return { ...counts, items: bare };
    };
    expect(rest("content")).toEqual(rest("both"));
    expect(rest("neither")).toEqual(rest("both"));
    expect((rest("both") as Row)["balance"]).toEqual({ up: 4, down: 3, total: 7 });
  }, 60_000);

  test("nor does another field of it hold any word, or who wrote it, for one they are kept from", async () => {
    const h = await home.harness("lists-ratings-fields");
    await conversations(h.dir);
    const runId = mintRunId();
    const words = { id: `${CANARY} id`, source: CANARY, runId: CANARY, rater: CANARY };
    const lines = [
      rated(MARKED, 1, { ...words, ts: `Nov 20 2026 10:00 GMT (${CANARY})` }),
      rated(MARKED, 2, { rater: CANARY, runId }),
      rated(PLAIN, 1, { ...words, ts: `${CANARY}, soon` }),
      rated(PLAIN, 2, { rater: "ada", runId }),
    ];
    put(h.dir, "feedback/web.jsonl", jsonl(lines));
    const { content, neither } = await readersOf(h);
    const itemsOf = async (ask: typeof content) =>
      (JSON.parse((await ask(`/api/h/${h.id}/feedback`)).text) as { items: Row[] }).items;
    const [seen, blind] = [await itemsOf(content), await itemsOf(neither)];
    const at = (items: readonly Row[], session: string, turn: number) =>
      items.find((item) => item["sessionId"] === session && item["turnNumber"] === turn);
    expect(JSON.stringify(blind)).not.toContain(CANARY);
    expect(JSON.stringify(seen.filter((item) => item["sessionId"] === MARKED))).not.toContain(
      CANARY,
    );
    const nothing = { id: null, source: null, runId: null, rater: null };
    expect(at(seen, MARKED, 1)).toMatchObject({ ...nothing, hidden: ["people"] });
    expect(at(seen, MARKED, 1)?.["ts"]).toBe("2026-11-20T10:00:00.000Z");
    expect(at(blind, PLAIN, 1)).toMatchObject({ ...nothing, ts: null, hidden: ["content"] });
    // What is of a known kind stays.
    for (const each of [at(seen, MARKED, 2), at(blind, PLAIN, 2)]) {
      expect(each).toMatchObject({ source: "cli", runId, rater: null, ts: AT });
      expect(String(each?.["id"])).toStartWith("fb_");
    }
    expect(at(seen, PLAIN, 2)).toMatchObject({ rater: "ada", runId, ts: AT });
  }, 30_000);

  test("one conversation is decided once, and none for a reader without content", async () => {
    const dir = scratch();
    await conversations(dir);
    let reads = 0;
    const deps: PeopleMarkDeps = {
      hangarRoot: scratch(),
      now: () => {
        reads += 1;
        return Date.parse(AT);
      },
    };
    // A sub-agent's of which only the start is left, in the log of what started it.
    const start = logLine("sub_agent_start", { childSessionId: sess(8) }, AT);
    appendFileSync(join(dir, ".crewhaus", "sessions", `${PLAIN}.jsonl`), jsonl([start]));
    const blind = quotedTextOf(deps, undefined, { id: HRN, dir }, false);
    expect([blind.hidden(PLAIN), blind.hidden(undefined)]).toEqual([["content"], ["content"]]);
    expect([blind.unsure(), reads]).toEqual([null, 0]);
    const { hidden, unsure } = quotedTextOf(deps, undefined, { id: HRN, dir }, true);
    expect([hidden(TOUCHED), hidden(MARKED), unsure()]).toEqual([["people"], ["people"], null]);
    expect([PLAIN, sess(8), TOUCHED, sess(9), "not a session"].map(hidden)).toEqual([
      undefined,
      undefined,
      ["people"],
      ["people"],
      ["people"],
    ]);
    // Nothing tells of the last two.
    expect(unsure()).toBe(QUOTED_UNDETERMINED_NOTE);
    const once = reads;
    for (let i = 0; i < 3; i += 1) expect(hidden(PLAIN)).toBeUndefined();
    expect(reads).toBe(once);
  });
});

/** A rating with a thumb and nothing else. */
const rated0 = (session: string): Row => feedbackRecord(session, 1, "up", AT) as Row;

/** A case mined from a conversation, with the canary wherever text can be. */
const mined = (session: string | undefined, id = "mine_error_1"): Row => ({
  id,
  input: `${CANARY} asked`,
  expected_output: `${CANARY} answer`,
  metadata: {
    source: "production_log",
    mined: true,
    signal: "error",
    ...(session !== undefined ? { sessionId: session } : {}),
    turnNumber: 2,
    eval_score: 0.25,
    eval_retried: true,
    eval_grader_type: CANARY,
    [`eval_${CANARY}`]: 1,
    reason: `runtime error: ${CANARY}`,
    status: CANARY,
  },
});

describe("a mined case that waits for a person", () => {
  test("goes with the conversation it is from, and its row, signal and counts stay", async () => {
    const h = await home.harness("lists-mined");
    await conversations(h.dir);
    const facts = ["source", "mined", "signal", "sessionId", "turnNumber", "eval_score"];
    const metadata = Object.fromEntries(facts.map((key) => [key, CANARY]));
    const odd = { ...mined(MARKED), metadata };
    put(
      h.dir,
      "datasets/_quarantine/mined.jsonl",
      jsonl([mined(MARKED), mined(TOUCHED), mined(PLAIN), mined(undefined), { ...odd, id: "a b" }]),
    );
    const { content, neither, both } = await readersOf(h);
    const ask = async (reader: typeof content) => {
      const { status, text } = await reader(`/api/h/${h.id}/data/quarantine`);
      expect(status).toBe(200);
      return (JSON.parse(text) as { entries: Row[] }).entries;
    };
    const why = (entries: readonly Row[]) => entries.map((entry) => entry["hidden"] ?? "shown");
    const [seen, blind, whole] = [await ask(content), await ask(neither), await ask(both)];
    expect(why(seen)).toEqual([["people"], ["people"], "shown", ["people"], ["people"]]);
    expect(why(blind)).toEqual(Array(5).fill(["content"]));
    expect(why(whole)).toEqual(["shown", ["people"], "shown", ["people"], ["people"]]);
    expect(JSON.stringify(blind)).not.toContain(CANARY);
    for (const entries of [seen, blind, whole]) {
      const left = entries.filter((entry) => entry["hidden"] !== undefined);
      expect(JSON.stringify(left)).not.toContain(CANARY);
    }
    expect(blind[0]).toEqual({
      file: "mined.jsonl",
      id: "mine_error_1",
      input: "",
      expectedOutput: "",
      source: "production_log",
      reason: "",
      metadata: {
        source: "production_log",
        mined: true,
        signal: "error",
        sessionId: MARKED,
        turnNumber: 2,
        eval_score: 0.25,
        eval_retried: true,
      },
      hidden: ["content"],
    });
    expect(blind[4]).toMatchObject({ id: null, source: null, metadata: {} });
    expect(whole[0]).toMatchObject({
      input: `${CANARY} asked`,
      expectedOutput: `${CANARY} answer`,
      reason: `runtime error: ${CANARY}`,
    });
  }, 60_000);

  test("one that names no conversation is shown where nothing is kept from the reader", async () => {
    const h = await home.harness("lists-mined-plain");
    put(h.dir, "datasets/_quarantine/mined.jsonl", jsonl([mined(undefined)]));
    const { text } = await get(`/api/h/${h.id}/data/quarantine`);
    const [entry] = (JSON.parse(text) as { entries: Row[] }).entries;
    expect([entry?.["input"], entry?.["hidden"]]).toEqual([`${CANARY} asked`, undefined]);
  });
});

describe("the raw file of ratings, or of mined cases", () => {
  const rating = (session: string) => ({
    ...(feedbackRecord(session, 1, "up", AT) as Row),
    comment: CANARY,
  });
  const FOLDERS = [
    ["feedback", rating],
    ["datasets/_quarantine", mined],
  ] as const;
  const raw = (h: Harness, rel: string) =>
    `/api/h/${h.id}/inspect/raw?path=${encodeURIComponent(`.crewhaus/${rel}`)}`;

  test("is opened only for a reader who gets the text of every record in it", async () => {
    const h = await home.harness("lists-raw");
    await conversations(h.dir);
    const { content, both } = await readersOf(h);
    const answer = async (reader: typeof content, rel: string) => {
      const { status, text } = await reader(raw(h, rel));
      return [rel, status, text.includes(CANARY)];
    };
    for (const [folder, of] of FOLDERS) {
      const files: Readonly<Record<string, string>> = {
        plain: jsonl([of(PLAIN), of(PLAIN)]),
        marked: jsonl([of(PLAIN), of(MARKED)]),
        touched: jsonl([of(TOUCHED)]),
        torn: `${jsonl([of(PLAIN)])}{"comment":"${CANARY}`,
        unnamed: jsonl([{ comment: CANARY }]),
      };
      for (const [name, text] of Object.entries(files)) put(h.dir, `${folder}/${name}.jsonl`, text);
      const at = (name: string) => `${folder}/${name}.jsonl`;
      expect(await answer(content, at("plain"))).toEqual([at("plain"), 200, true]);
      expect(await answer(both, at("marked"))).toEqual([at("marked"), 200, true]);
      for (const name of ["marked", "touched", "torn", "unnamed"]) {
        expect(await answer(content, at(name))).toEqual([at(name), 403, false]);
      }
      expect((await content(raw(h, at("marked")))).text).toContain("people_withheld");
      expect(await answer(both, at("touched"))).toEqual([at("touched"), 403, false]);
      // Another spelling is another file here, or the same one.
      const spelled = at("marked").toUpperCase();
      expect((await content(raw(h, spelled))).text).not.toContain(CANARY);
      if (!LINKS) continue;
      const link = `skills/${folder.replace("/", "-")}.jsonl`;
      put(h.dir, "skills/keep", "");
      const target = join(h.dir, ".crewhaus", folder, "marked.jsonl");
      symlinkSync(target, join(h.dir, ".crewhaus", link));
      expect(await answer(content, link)).toEqual([link, 403, false]);
      expect(await answer(both, link)).toEqual([link, 200, true]);
      // By the store its link is in, too.
      const entry = `/api/h/${h.id}/inspect/skills/${link.slice("skills/".length)}`;
      const { status, text } = await content(entry);
      expect([entry, status, text.includes(CANARY)]).toEqual([entry, 403, false]);
    }
  }, 60_000);

  test("one longer than is answered is judged whole, and refused when it can't be", async () => {
    const h = await home.harness("lists-raw-long");
    await conversations(h.dir);
    const many = jsonl(Array.from({ length: 2_000 }, () => rating(PLAIN)));
    expect(many.length).toBeGreaterThan(256 * 1024);
    const file = (name: string) => join(h.dir, ".crewhaus", "feedback", `${name}.jsonl`);
    put(h.dir, "feedback/plain.jsonl", many);
    put(h.dir, "feedback/marked.jsonl", `${many}${jsonl([rating(MARKED)])}`);
    // Past what is read whole, with the end of what is read at the end of a line.
    const line = JSON.stringify(rating(PLAIN)).padEnd(8 * 1024 * 1024 - 1);
    put(h.dir, "feedback/huge.jsonl", `${line}\n${jsonl([rating(MARKED)])}`);
    put(h.dir, "feedback/sparse.jsonl", many);
    truncateSync(file("sparse"), 8 * 1024 * 1024 + 1);
    const statuses: unknown[] = [];
    for (const name of ["plain", "marked", "huge", "sparse"]) {
      const { status, text } = await get(raw(h, `feedback/${name}.jsonl`));
      statuses.push([name, status, text.includes(CANARY)]);
    }
    expect(statuses).toEqual([
      ["plain", 200, true],
      ["marked", 403, false],
      ["huge", 403, false],
      ["sparse", 403, false],
    ]);
  }, 30_000);

  test("what is answered is what was judged, whatever the file is by then", async () => {
    const dir = scratch();
    await conversations(dir);
    const rel = [".crewhaus", "feedback", "web.jsonl"];
    const path = join(dir, ...rel);
    const ctx = {
      entry: { id: HRN },
      harnessDir: dir,
      hangarRoot: scratch(),
      now: () => Date.parse(AT),
      authorize: () => ({ allow: true, role: "viewer" }),
    } as never;
    const whole = jsonl([rating(PLAIN), rating(PLAIN), rating(PLAIN)]);
    // Cut in the middle of a line, and of a character.
    const cut = Buffer.from(whole.replace(/(.*)CANARY/s, "$1\u00e9"));
    const head = cut.subarray(0, cut.indexOf(0xc3, whole.length / 2) + 1).toString("utf8");
    const judged = (text: string, truncated: boolean) => () =>
      refuseQuotedText(ctx, [rel], path, { text, truncated });
    const refusal = { status: 403, body: expect.objectContaining({ reason: "people_withheld" }) };
    put(dir, "feedback/web.jsonl", cut.toString("utf8"));
    expect(head.endsWith("\ufffd")).toBe(true);
    expect(judged(head, true)).not.toThrow();
    const other = jsonl([rating(PLAIN)]).replace(CANARY, "another");
    for (const now of [other, "", undefined]) {
      if (now === undefined) rmSync(path);
      else put(dir, "feedback/web.jsonl", now);
      expect(judged(head, true)).toThrow(expect.objectContaining(refusal));
    }
    // A whole read is judged by itself.
    expect(judged(whole, false)).not.toThrow();
    expect(judged(jsonl([rating(MARKED)]), false)).toThrow(expect.objectContaining(refusal));
  });

  test("where nothing is kept from the reader no line is judged", async () => {
    const h = await home.harness("lists-raw-plain");
    for (const [folder] of FOLDERS) {
      put(h.dir, `${folder}/any.jsonl`, `${CANARY}, and not a record\n`);
      const { status, text } = await get(raw(h, `${folder}/any.jsonl`));
      expect([folder, status, text.includes(CANARY)]).toEqual([folder, 200, true]);
    }
  });

  test("is not opened without content access, whatever is in it", async () => {
    const dir = scratch();
    put(dir, "feedback/web.jsonl", jsonl([rating(PLAIN)]));
    put(dir, "feedback/notes.txt", "not a record");
    const open = (content: boolean, rel: string) => () =>
      inspectRaw({
        entry: { id: HRN },
        harnessDir: dir,
        hangarRoot: scratch(),
        now: () => Date.parse(AT),
        query: new URLSearchParams({ path: `.crewhaus/${rel}` }),
        contain: (segments: readonly string[]) => join(dir, ...segments),
        nestedHarnessAt: () => undefined,
        authorize: () =>
          content
            ? { allow: true, role: "viewer" }
            : { allow: false, needs: "h.read.content", role: null },
        env: {},
      } as never);
    const refusal = { status: 403, body: expect.objectContaining({ needs: "h.read.content" }) };
    expect(open(false, "feedback/web.jsonl")).toThrow(expect.objectContaining(refusal));
    expect(open(true, "feedback/web.jsonl")()).toMatchObject({ present: true });
    expect(open(false, "feedback/notes.txt")()).toMatchObject({ present: true });
  });
});

describe("an article's older versions", () => {
  const SLUG = "how-to";

  /** An article whose versions 1 and 2 two conversations wrote, and 3 and 4 a person. */
  async function versions(name: string) {
    const h = await home.harness(name);
    const store = createWikiStore({ specName: name, rootDir: join(h.dir, ".crewhaus", "wiki") });
    for (const [n, session] of [TOUCHED, PLAIN, undefined, undefined].entries()) {
      await store.write({
        slug: SLUG,
        title: `Version ${n + 1}`,
        body: `${CANARY} v${n + 1}`,
        ...(n > 0 ? { expectedVersion: n } : {}),
        ...(session !== undefined
          ? { createdBy: { sessionId: session } }
          : { author: { kind: "operator" as const, via: "home" as const } }),
      });
    }
    const listed = async () => {
      const { text } = await get(`/api/h/${h.id}/memory/wiki/${SLUG}/versions`);
      const list = (JSON.parse(text) as { versions: Row[] }).versions.map((v) => v["version"]);
      const pages: unknown[] = [];
      for (const n of [1, 2, 3]) {
        const page = await get(`/api/h/${h.id}/memory/wiki/${SLUG}/versions/${n}`);
        const { present, body } = JSON.parse(page.text) as Row;
        pages.push([n, present, String(body).includes(`${CANARY} v${n}`)]);
      }
      return { list, pages };
    };
    return { h, listed };
  }
  const ALL = [1, 2, 3].map((n) => [n, true, true]);

  test("one written in a conversation that used notes is not there, for any reader", async () => {
    const { h, listed } = await versions("lists-versions");
    expect(await listed()).toEqual({ list: [3, 2, 1], pages: ALL });
    await touch(h.dir, TOUCHED);
    for (const released of [false, true]) {
      allow = released;
      try {
        expect(await listed()).toEqual({
          list: [3, 2],
          pages: [[1, false, false], ...ALL.slice(1)],
        });
      } finally {
        allow = false;
      }
    }
    const gone = await get(`/api/h/${h.id}/memory/wiki/${SLUG}/versions/1`);
    const never = await get(`/api/h/${h.id}/memory/wiki/${SLUG}/versions/9`);
    expect(gone.text.replaceAll("1", "9")).toBe(never.text.replaceAll("1", "9"));
  }, 30_000);

  /** The file of one version. */
  const fileOf = (dir: string, n: number): string => {
    const wiki = join(dir, ".crewhaus", "wiki");
    const name = readdirSync(wiki, { recursive: true, encoding: "utf8" }).find((rel) =>
      rel.endsWith(join("versions", SLUG, `${n}.md`)),
    );
    return join(wiki, name as string);
  };

  test("nor is one that can't be read for who wrote it, where a conversation used notes", async () => {
    for (const [i, damage] of [
      [/^version: .*$/m, "version: one"],
      [/^createdBy:$/m, "createdBy: someone\nwas:"],
      [/sessionId: .*$/m, "sessionId: 7"],
      [/sessionId: .*$/m, "sessionId: sess_1"],
      [/^---\n/, ""],
    ].entries()) {
      const { h, listed } = await versions(`lists-versions-damaged-${i}`);
      const file = fileOf(h.dir, 1);
      const text = readFileSync(file, "utf8");
      writeFileSync(file, text.replace(damage[0] as RegExp, damage[1] as string));
      expect(readFileSync(file, "utf8")).not.toBe(text);
      expect([i, await listed()]).toEqual([i, { list: [3, 2, 1], pages: ALL }]);
      await touch(h.dir, TOUCHED);
      const left = { list: [3, 2], pages: [[1, false, false], ...ALL.slice(1)] };
      expect([i, await listed()]).toEqual([i, left]);
    }
  }, 60_000);

  test("an article whose older versions are all left out doesn't say that it was never edited", async () => {
    const h = await home.harness("lists-versions-one");
    const rootDir = join(h.dir, ".crewhaus", "wiki");
    const store = createWikiStore({ specName: "lists-versions-one", rootDir });
    for (const [n, sessionId] of [TOUCHED, PLAIN].entries()) {
      const more = n > 0 ? { expectedVersion: n } : {};
      await store.write({ slug: SLUG, title: "T", body: "b", createdBy: { sessionId }, ...more });
    }
    const note = async () => {
      const { text } = await get(`/api/h/${h.id}/memory/wiki/${SLUG}/versions`);
      const { note: said, versions: list } = JSON.parse(text) as { note: unknown; versions: Row[] };
      return [said, list.length];
    };
    expect(await note()).toEqual([null, 1]);
    await touch(h.dir, TOUCHED);
    expect(await note()).toEqual(["this article has no older version that can be shown", 0]);
  }, 30_000);

  test("nor is one that names a conversation when which used notes can't be told", async () => {
    const { h, listed } = await versions("lists-versions-unread");
    put(h.dir, "run/control/people/touched.jsonl", "not a row\n");
    expect(await listed()).toEqual({
      list: [3],
      pages: [[1, false, false], [2, false, false], ...ALL.slice(2)],
    });
  }, 30_000);
});

test("a listed conversation with no transcript is decided as its route decides it: as one that is gone", async () => {
  const dir = scratch();
  // No run names any of them: two have a transcript, the other none.
  const [there, gone, child] = [sess(8), sess(9), sess(6)];
  row(dir, mintRunId(), { peopleProjection: [`home/person/${mintId("psn")}`] });
  // The first started another, which goes by it.
  talk(dir, there, [said, logLine("sub_agent_start", { childSessionId: child }, AT)]);
  talk(dir, child, [said]);
  talk(dir, gone, null);
  const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
  const decided = () => {
    const marks = peopleMarksOf(deps, undefined, HRN, dir);
    return [there, child, gone].map((id) => [marks.listRow(id, false), marks.sessionWithheld(id)]);
  };
  expect(decided()).toEqual(Array(3).fill([undefined, undefined]));
  // A line that can't be read may have been of any run, and no transcript says it was of none.
  const runs = join(dir, ".crewhaus", "run", "control", "runs", "000001.jsonl");
  writeFileSync(runs, "not a row\n", { flag: "a" });
  expect(decided()).toEqual([
    [undefined, undefined],
    [undefined, undefined],
    ["mark", "mark"],
  ]);
  // Nor what stands for one whose transcript may be gone, such as an item it left.
  const marks = peopleMarksOf(deps, undefined, HRN, dir);
  expect([false, true].map((evicted) => marks.session(there, evicted))).toEqual([
    undefined,
    "mark",
  ]);
  const listed = sessionsListed(deps, undefined, HRN, dir, listSessions(dir, deps.now()), {
    content: true,
  });
  expect(listed.note).toBe(PEOPLE_UNPLACED_NOTE);
});

test("a check says which rows it withholds without a transcript being loaded", async () => {
  const dir = scratch();
  await conversations(dir);
  const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
  const marks = peopleMarksOf(deps, undefined, HRN, dir);
  expect(marks.undetermined).toBe(false);
  expect([MARKED, TOUCHED, CHILD, PLAIN].map((id) => marks.listRow(id, false))).toEqual([
    "mark",
    "touched",
    "mark",
    undefined,
  ]);
});

/** A marked conversation, and the summary of a sub-agent it started, which nothing else names. */
async function evictedChild(dir: string, base = "sessions-index"): Promise<Row> {
  const [parent, child] = [mintRunId(), mintRunId()];
  row(dir, parent, { session: MARKED });
  await mark(dir, parent);
  const summary = { sessionId: CHILD, summarizedAt: AT, outcome: CANARY, keyFacts: [CANARY] };
  put(dir, `${base}/${CHILD}.json`, { ...summary, runs: [{ run: child, parent }] });
  return summary;
}
const rawOf = (h: Harness, rel: string) =>
  `/api/h/${h.id}/inspect/raw?path=${encodeURIComponent(`.crewhaus/${rel}`)}`;

describe("a sub-agent's conversation of which a summary is left", () => {
  /** What the unreleased owner gets: the summary's words in the list, and two more doors. */
  const doors = async (h: Harness, rel = `sessions-index/${CHILD}.json`) => {
    const list = await get(`/api/h/${h.id}/sessions`);
    const page = await get(`/api/h/${h.id}/sessions/${CHILD}`);
    const raw = await get(rawOf(h, rel));
    return [list.text.includes(CANARY), page.text.includes(CANARY), raw.status];
  };
  const KEPT = [false, false, 403];

  test("stays as it was decided when a log without a stamp is there again", async () => {
    const h = await home.harness("lists-again");
    await evictedChild(h.dir);
    expect(await doors(h)).toEqual(KEPT);
    const rating = logLine("user_feedback", feedbackRecord(CHILD, 1, "up", AT) as Row, AT);
    for (const text of ["", jsonl([rating])]) {
      put(h.dir, `sessions/${CHILD}.jsonl`, text);
      expect([text, await doors(h)]).toEqual([text, KEPT]);
    }
  }, 30_000);

  test("and when a verdict on a review entry of it is written into its log", async () => {
    const h = await home.harness("lists-verdict");
    await evictedChild(h.dir);
    mkdirSync(join(h.dir, ".crewhaus", "sessions"), { recursive: true });
    const sourceRef = { sessionId: CHILD, turn: 1 };
    const id = reviewEntryId("rater_disagreement", sourceRef);
    const entry = { schemaVersion: 1, id, kind: "rater_disagreement", sourceRef, ts: AT };
    put(h.dir, "review/queue.jsonl", jsonl([{ ...entry, status: "open" }]));
    const done = await home.call("POST", `/api/h/${h.id}/review/${id}`, {
      body: { verdict: "up", confirm: true },
    });
    expect(done.status).toBe(200);
    expect(existsSync(join(h.dir, ".crewhaus", "sessions", `${CHILD}.jsonl`))).toBe(true);
    expect(await doors(h)).toEqual(KEPT);
  }, 30_000);

  test("and when that log is summarized over it, with what is filed under its id", async () => {
    const h = await home.harness("lists-summarized-again");
    await evictedChild(h.dir);
    const index = join(h.dir, ".crewhaus", "sessions-index");
    const saved = () => JSON.parse(readFileSync(join(index, `${CHILD}.json`), "utf8")) as Row;
    const { runs } = saved();
    // What it started, by the only run its summary names.
    const own = mintRunId();
    const [{ run }] = runs as [{ run: string }];
    const summary = { sessionId: sess(8), summarizedAt: AT, outcome: CANARY };
    put(h.dir, `sessions-index/${sess(8)}.json`, { ...summary, runs: [{ run: own, parent: run }] });
    put(h.dir, `proofs/e/${CHILD}/turn-1.json`, { outcome: CANARY });
    const rating = logLine("user_feedback", feedbackRecord(CHILD, 1, "up", AT) as Row, AT);
    put(h.dir, `sessions/${CHILD}.jsonl`, jsonl([rating]));
    summarizeSessionIntoIndex(CHILD, join(h.dir, ".crewhaus", "sessions", `${CHILD}.jsonl`), index);
    expect(saved()).toMatchObject({ runs, turnCount: 0 });
    expect(await doors(h)).toEqual(KEPT);
    for (const rel of [`proofs/e/${CHILD}/turn-1.json`, `sessions-index/${sess(8)}.json`]) {
      const { status, text } = await get(rawOf(h, rel));
      expect([rel, status, text.includes(CANARY)]).toEqual([rel, 403, false]);
    }
    expect((await get(`/api/h/${h.id}/sessions/${CHILD}`)).status).toBe(403);
  }, 30_000);

  test("is kept when the stamp in its log could not be read, before and after the log is gone", async () => {
    const h = await home.harness("lists-torn");
    const [parent, child] = [mintRunId(), mintRunId()];
    row(h.dir, parent, { session: MARKED });
    await mark(h.dir, parent);
    const stamp = JSON.stringify(logLine("run_stamp", { run: child, parent }, AT)).slice(0, -4);
    const answer = { content: [{ type: "text", text: CANARY }] };
    talk(h.dir, CHILD, [], { target: "subagent" });
    const log = join(h.dir, ".crewhaus", "sessions", `${CHILD}.jsonl`);
    writeFileSync(log, `${stamp}\n${jsonl([said, logLine("assistant_message", answer, AT)])}`);
    expect((await get(`/api/h/${h.id}/sessions/${CHILD}`)).status).toBe(403);
    summarizeSessionIntoIndex(CHILD, log, join(h.dir, ".crewhaus", "sessions-index"));
    for (const file of [log, log.replace(/l$/, "")]) rmSync(file);
    const index = join(h.dir, ".crewhaus", "sessions-index", `${CHILD}.json`);
    expect(readFileSync(index, "utf8")).toContain(CANARY);
    expect(await doors(h)).toEqual(KEPT);
  }, 30_000);

  test("goes by it in a customer's folder too, in the raw file and among what the harness knows", async () => {
    const h = await home.harness("lists-customer");
    const base = "tenants/acme/sessions-index";
    await evictedChild(h.dir, base);
    const items = `/api/v1/harnesses/${h.id}/knowledge/items`;
    const file = rawOf(h, `${base}/${CHILD}.json`);
    const seen = async () => [
      (await get(items)).text.includes(CANARY),
      (await get(file)).text.includes(CANARY),
    ];
    expect([await seen(), (await get(file)).status]).toEqual([[false, false], 403]);
    allow = true;
    try {
      expect(await seen()).toEqual([true, true]);
    } finally {
      allow = false;
    }
  }, 30_000);
});

describe("a sub-agent's conversation that another run carried on", () => {
  const [SECOND, AGAIN, OTHER] = [sess(6), sess(8), sess(9)];
  const cases = (["marked", "touched"] as const).flatMap((how) =>
    [false, true].flatMap((there) => [false, true].map((rows) => ({ how, there, rows }))),
  );
  test.each(cases)(
    "is kept with all its runs started: $how, its log there: $there, that run has rows: $rows",
    async ({ how, there, rows }) => {
      const h = await home.harness(`lists-carried-${how}-${there}-${rows}`);
      const [used, plain, first, later, second, again, other] = Array.from({ length: 7 }, () =>
        mintRunId(),
      ) as [string, string, string, string, string, string, string];
      row(h.dir, used, { session: MARKED });
      row(h.dir, plain, { session: PLAIN });
      talk(h.dir, PLAIN, [logLine("run_stamp", { run: plain }, AT), said]);
      if (rows) row(h.dir, later, { session: CHILD });
      const wrote = logLine("assistant_message", { content: [{ type: "text", text: CANARY }] }, AT);
      /** One conversation: its summary, and its log where it is there. */
      const left = (id: string, runs: readonly Row[]) => {
        const summary = { sessionId: id, summarizedAt: AT, outcome: CANARY, keyFacts: [] };
        put(h.dir, `sessions-index/${id}.json`, { ...summary, runs });
        if (there) talk(h.dir, id, [...runs.map((each) => logLine("run_stamp", each, AT)), wrote]);
      };
      // What used notes started its first run, and a plain conversation the one that carried it on.
      left(CHILD, [
        { run: first, parent: used },
        { run: later, ...(rows ? {} : { parent: plain }) },
      ]);
      left(SECOND, [{ run: second, parent: later }]);
      // One with rows of its own, which say what it came from.
      row(h.dir, again, { session: AGAIN, parent: later });
      left(AGAIN, [{ run: again, parent: later }]);
      left(OTHER, [{ run: other, parent: plain }]);
      const ids = [CHILD, SECOND, AGAIN, OTHER];
      const runs = [later, second, again, other];
      for (const run of runs) {
        put(h.dir, `tool-results/${run}/toolu_01.txt`, CANARY);
      }
      const rating = (session: string) => ({
        ...(feedbackRecord(session, 1, "up", AT) as Row),
        comment: CANARY,
      });
      put(h.dir, "feedback/web.jsonl", jsonl(ids.map(rating)));
      /** What each door says of the one carried on, the two it started, and the plain one's. */
      const seen = async () => {
        const list = await rowsOf(h);
        const { text } = await get(`/api/h/${h.id}/feedback`);
        const { items } = JSON.parse(text) as { items: Row[] };
        const statuses = async (paths: readonly string[]) => {
          const out: number[] = [];
          for (const path of paths) out.push((await get(path)).status);
          return out;
        };
        return {
          rows: ids.map((id) => list.get(id)?.["hidden"]),
          words: ids.map(
            (id) => items.find((item) => item["sessionId"] === id)?.["comment"] === CANARY,
          ),
          pages: await statuses(ids.map((id) => `/api/h/${h.id}/sessions/${id}`)),
          summaries: await statuses(ids.map((id) => rawOf(h, `sessions-index/${id}.json`))),
          results: await statuses(runs.map((run) => rawOf(h, `tool-results/${run}/toolu_01.txt`))),
        };
      };
      const [open, kept] = [
        [200, 200, 200, 200],
        [403, 403, 403, 200],
      ];
      expect(await seen()).toEqual({
        rows: ids.map(() => undefined),
        words: ids.map(() => true),
        pages: open,
        summaries: open,
        results: open,
      });
      if (how === "marked") await mark(h.dir, used);
      else await touch(h.dir, MARKED, used);
      expect(await seen()).toEqual({
        rows: [["people"], ["people"], ["people"], undefined],
        words: [false, false, false, true],
        pages: kept,
        summaries: kept,
        results: kept,
      });
    },
    30_000,
  );
});

describe("what ties a conversation to one that is kept", () => {
  const talkId = (n: number) => `sess_00000000000009b${n.toString(16)}`;
  const KEPT = talkId(0);
  /** Each: one conversation, and the only record that ties it to the kept one. */
  const ties = [
    "the line that started another run of the kept one",
    "the rows of another run of the kept one",
    "the parent its run's rows name",
    "the same, beside a log that begins with that run",
    "a log's line that a run started its run",
    "a log's line that the kept one started its run",
    "another run of the kept one, which its run's rows name as its parent",
    "a run stamped in the kept one's log, which its run's rows name as its parent",
    "nothing",
  ] as const;

  test.each(["marked", "touched"] as const)(
    "is said alike by every page, list and quote of it: %s",
    async (how) => {
      const h = await home.harness(`lists-ties-${how}`);
      const [used, plain, carried] = [mintRunId(), mintRunId(), mintRunId()];
      const [resumed, between, early] = [mintRunId(), mintRunId(), mintRunId()];
      const ids = ties.map((_, i) => talkId(i + 1));
      // One run in each of them.
      const runs = ids.map(() => mintRunId());
      const of = (i: number) => runs[i] as string;
      const stamp = (run: unknown, parent?: unknown) =>
        logLine("run_stamp", { run, ...(parent !== undefined ? { parent } : {}) }, AT);
      const child = (childRunId: unknown, childSessionId?: string) =>
        logLine(
          "sub_agent_start",
          { childRunId, ...(childSessionId !== undefined ? { childSessionId } : {}) },
          AT,
        );
      row(h.dir, used, { session: KEPT });
      row(h.dir, plain, { session: PLAIN });
      // A plain conversation carried the kept one on, and nothing else says that it did.
      talk(h.dir, PLAIN, [stamp(plain), child(carried, KEPT)]);
      row(h.dir, resumed, { session: KEPT });
      row(h.dir, of(2), { session: ids[2], parent: carried });
      row(h.dir, of(3), { session: ids[3], parent: carried });
      row(h.dir, of(4), { session: ids[4] });
      talk(h.dir, sess(7), [stamp(between, carried), child(of(4))]);
      row(h.dir, of(5), { session: ids[5] });
      put(h.dir, `sessions/${KEPT}.jsonl`, jsonl([child(of(5)), stamp(early)]));
      row(h.dir, of(6), { session: ids[6], parent: resumed });
      row(h.dir, of(7), { session: ids[7], parent: early });
      const saved: Record<number, readonly Row[]> = {
        0: [{ run: of(0), parent: carried }],
        1: [{ run: of(1), parent: resumed }],
        8: [{ run: of(8), parent: plain }],
      };
      const sourceRef = (sessionId: string) => ({ sessionId, turn: 1 });
      const reviewId = (id: string) => reviewEntryId("rater_disagreement", sourceRef(id));
      for (const [i, id] of ids.entries()) {
        talk(h.dir, id, i === 3 ? [stamp(of(3)), said] : null);
        const summary = { sessionId: id, summarizedAt: AT, outcome: CANARY };
        const named = saved[i] !== undefined ? { runs: saved[i] } : {};
        put(h.dir, `sessions-index/${id}.json`, { ...summary, ...named });
        put(h.dir, `proofs/e/${id}/turn-1.json`, { outcome: CANARY });
        put(h.dir, `tool-results/${of(i)}/toolu_01.txt`, CANARY);
      }
      // Each has a run with rows, by which search finds it.
      const found = ids.map(() => mintRunId());
      for (const [i, id] of ids.entries()) row(h.dir, found[i] as string, { session: id });
      const rating = (id: string) => ({ ...(feedbackRecord(id, 1, "up", AT) as Row) });
      put(
        h.dir,
        "feedback/web.jsonl",
        jsonl(ids.map((id) => ({ ...rating(id), comment: CANARY }))),
      );
      const entry = { schemaVersion: 1, kind: "rater_disagreement", ts: AT, status: "open" };
      const quotes = ids.map((id) => {
        return { ...entry, id: reviewId(id), sourceRef: sourceRef(id), context: CANARY };
      });
      put(h.dir, "review/queue.jsonl", jsonl(quotes));

      /** What each door shows of each conversation. */
      const shown = async () => {
        const itemsOf = async (path: string) =>
          (JSON.parse((await get(path)).text) as { items: Row[] }).items;
        const served = async (pathOf: (id: string, i: number) => string) => {
          const out: boolean[] = [];
          for (const [i, id] of ids.entries()) {
            const { status, text } = await get(pathOf(id, i));
            expect([200, 403]).toContain(status);
            if (status === 403) expect(text).not.toContain(CANARY);
            out.push(status === 200);
          }
          return out;
        };
        const list = await rowsOf(h);
        const comments = await itemsOf(`/api/h/${h.id}/feedback`);
        const queue = (await itemsOf("/api/review")).filter((each) => each["harnessId"] === h.id);
        const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
        const mayFind = searchGate(deps, undefined);
        const read = new HarnessRead({ harnessDir: h.dir, hrn: h.id });
        const rows = await RUN_PROVIDER.list(read, { canReadContent: true });
        const refs = found.map((run) => rows.find(({ ref }) => ref.endsWith(run)));
        return {
          list: ids.map((id) => list.get(id)?.["hidden"] === undefined),
          page: await served((id) => `/api/h/${h.id}/sessions/${id}`),
          summary: await served((id) => rawOf(h, `sessions-index/${id}.json`)),
          proof: await served((id) => `/api/runs/${id}/proof?harness=${h.id}`),
          proofFile: await served((id) => rawOf(h, `proofs/e/${id}/turn-1.json`)),
          result: await served((_, i) => rawOf(h, `tool-results/${of(i)}/toolu_01.txt`)),
          comment: ids.map(
            (id) => comments.find((each) => each["sessionId"] === id)?.["comment"] === CANARY,
          ),
          quote: ids.map(
            (id) => queue.find((each) => each["id"] === reviewId(id))?.["context"] === CANARY,
          ),
          runRow: refs.map((each) => each?.contentTitle !== undefined),
          runName: refs.map((each) => {
            const { ref } = each as { ref: string };
            return (
              mayFind({ hrn: h.id, dir: h.dir }, { kind: "run", ref, contentTitle: "x" }) === true
            );
          }),
        };
      };
      const all = (kept: boolean) =>
        Object.fromEntries(
          "list page summary proof proofFile result comment quote runRow runName"
            .split(" ")
            .map((door) => [door, ties.map((tie) => !kept || tie === "nothing")]),
        );
      expect(await shown()).toEqual(all(false));
      if (how === "marked") await mark(h.dir, used);
      else await touch(h.dir, KEPT);
      expect(await shown()).toEqual(all(true));
    },
    60_000,
  );
});

describe("what a page and a list cost", () => {
  const TALK = sess(1);
  const kid = (i: number) => `sess_${(0xa000 + i).toString(16).padStart(16, "0")}`;
  /** A harness of rows and logs, and one marked run in a conversation that starts what is `kept`. */
  function harness(
    rows: readonly Row[],
    logs: Readonly<Record<string, readonly unknown[]>>,
    kept: string | undefined,
  ) {
    const dir = scratch();
    const marked = mintRunId();
    const people = { peopleProjection: [`home/person/${mintId("psn")}`] };
    const all = [...rows, { id: marked, session: MARKED_TALK, ...people }];
    const start = { state: "running", at: AT, trigger: { kind: "api" } };
    put(dir, "run/control/runs/000001.jsonl", jsonl(all.map((each) => ({ ...start, ...each }))));
    for (const [id, lines] of Object.entries(logs)) put(dir, `sessions/${id}.jsonl`, jsonl(lines));
    const child = kept !== undefined ? { childSessionId: kept } : {};
    put(dir, `sessions/${MARKED_TALK}.jsonl`, jsonl([logLine("sub_agent_start", child, AT)]));
    const marks = peopleMarksOf(
      { hangarRoot: scratch(), now: () => Date.parse(AT) },
      undefined,
      HRN,
      dir,
    );
    expect(marks.keepsSomething).toBe(true);
    return marks;
  }
  const MARKED_TALK = sess(2);
  const stamp = (run: string, parent?: string) =>
    logLine("run_stamp", { run, ...(parent !== undefined ? { parent } : {}) }, AT);

  const cases = [false, true].flatMap((kept) => [false, true].map((asPage) => ({ kept, asPage })));
  test.each(cases)(
    "grows with the turns of a conversation that jobs carried on: kept $kept, its page $asPage",
    async ({ kept, asPage }) => {
      const grows = await growth((turns) => {
        const runs = Array.from({ length: turns }, () => ({ run: mintRunId(), job: mintRunId() }));
        const marks = harness(
          runs.flatMap(({ run, job }, i) => {
            const execution = `run_${i.toString(16).padStart(16, "0")}`;
            return [
              { id: job, execution },
              { id: run, session: TALK, parent: job, execution },
            ];
          }),
          { [TALK]: [said, ...runs.map(({ run, job }) => stamp(run, job))] },
          kept ? TALK : undefined,
        );
        // The page asks of each run in it, and so does what is filed under each.
        return () => {
          const whys = asPage
            ? [marks.sessionWithheld(TALK), ...runs.map(({ run }) => marks.ranFor(run, new Map()))]
            : [marks.listRow(TALK, false)];
          expect([...new Set(whys)]).toEqual([kept ? "mark" : undefined]);
        };
      }, 60);
      expect(grows).toBeLessThan(IN_PROPORTION);
    },
    60_000,
  );

  test("grows with the decisions the runs of one conversation wait for", async () => {
    const grows = await growth((turns) => {
      const runs = Array.from({ length: turns }, () => mintRunId());
      const rows = runs.map((id) => ({ id, session: TALK }));
      const marks = harness(rows, { [TALK]: [said] }, undefined);
      return () => {
        const waiting = runs.map(() => marks.session(TALK, false));
        expect([...new Set(waiting)]).toEqual([undefined]);
      };
    }, 200);
    expect(grows).toBeLessThan(IN_PROPORTION);
  }, 60_000);

  test.each([false, true])(
    "grows with the executions one conversation ran in: kept %p",
    async (kept) => {
      const grows = await growth((turns) => {
        const ids = Array.from(
          { length: turns },
          (_, i) => `run_${(0xb000 + i).toString(16).padStart(16, "0")}`,
        );
        const runs = ids.map((execution) => ({ id: mintRunId(), session: TALK, execution }));
        const marks = harness(
          runs,
          { [TALK]: [...runs.map(({ id }) => stamp(id)), said] },
          kept ? TALK : undefined,
        );
        const rows = ids.map(
          (runId): RunLedgerEntry => ({
            runId,
            kind: "job",
            argv: ["crewhaus", "run", "crewhaus.yaml", "--resume", TALK],
            startedAt: AT,
            sessionId: TALK,
            logFile: `logs/${runId}.log`,
          }),
        );
        return () => {
          const hidden = runRowsShown(rows, marks).map((each) => each.hidden?.[0]);
          expect([...new Set(hidden)]).toEqual([kept ? "people" : undefined]);
        };
      }, 60);
      expect(grows).toBeLessThan(IN_PROPORTION);
    },
    60_000,
  );

  test.each(cases)(
    "grows with the sub-agents one conversation started: kept $kept, their pages $asPage",
    async ({ kept, asPage }) => {
      const grows = await growth((turns) => {
        const runs = Array.from({ length: turns }, () => ({ run: mintRunId(), sub: mintRunId() }));
        const logs: Record<string, readonly unknown[]> = {
          [TALK]: runs.flatMap(({ run, sub }, i) => [
            stamp(run),
            logLine("sub_agent_start", { childRunId: sub, childSessionId: kid(i) }, AT),
          ]),
        };
        for (const [i, { run, sub }] of runs.entries()) logs[kid(i)] = [stamp(sub, run), said];
        const marks = harness(
          runs.map(({ run }) => ({ id: run, session: TALK })),
          logs,
          kept ? TALK : undefined,
        );
        return () => {
          const whys = runs.map((_, i) =>
            asPage
              ? marks.sessionWithheld(kid(i), { lines: [], gaps: [], sessionRuns: [] })
              : marks.listRow(kid(i), false),
          );
          expect([...new Set(whys)]).toEqual([kept ? "mark" : undefined]);
        };
      }, 60);
      expect(grows).toBeLessThan(IN_PROPORTION);
    },
    60_000,
  );
});

test("words quoted of a conversation stay kept once nothing tells of it any more", async () => {
  const h = await home.harness("lists-swept");
  const [parent, child, plain, unsaid] = [mintRunId(), mintRunId(), mintRunId(), mintRunId()];
  row(h.dir, parent, { session: MARKED });
  row(h.dir, plain, { session: PLAIN });
  await mark(h.dir, parent);
  const started = { childRunId: child, childSessionId: CHILD };
  talk(h.dir, MARKED, [
    logLine("run_stamp", { run: parent }, AT),
    logLine("sub_agent_start", started, AT),
  ]);
  talk(h.dir, CHILD, [logLine("run_stamp", { run: child, parent }, AT), said]);
  talk(h.dir, PLAIN, [logLine("run_stamp", { run: plain }, AT), said]);
  // One of which a summary is left that says nothing started it.
  put(h.dir, `sessions-index/${LOGLESS}.json`, { summarizedAt: AT, runs: [{ run: unsaid }] });
  const all = [CHILD, PLAIN, LOGLESS];
  const sourceRef = (sessionId: string) => ({ sessionId, turn: 1 });
  const entry = { schemaVersion: 1, kind: "rater_disagreement", ts: AT, status: "open" };
  put(
    h.dir,
    "review/queue.jsonl",
    jsonl(
      all.map((session) => ({
        ...entry,
        id: reviewEntryId("rater_disagreement", sourceRef(session)),
        sourceRef: sourceRef(session),
        context: `${CANARY} said`,
      })),
    ),
  );
  put(h.dir, "datasets/_quarantine/mined.jsonl", jsonl(all.map((session) => mined(session))));
  const rating = (session: string) => ({ ...(feedbackRecord(session, 1, "up", AT) as Row) });
  put(h.dir, "feedback/web.jsonl", jsonl(all.map((s) => ({ ...rating(s), comment: CANARY }))));
  /** Which of the conversations' words each list shows. */
  const shown = async () => {
    const of = async (path: string, key: string, sessionOf: (item: Row) => unknown) => {
      const items = (JSON.parse((await get(path)).text) as Record<string, Row[]>)[key] as Row[];
      const mine = items.filter((item) => all.includes(String(sessionOf(item))));
      expect([path, mine.length]).toEqual([path, all.length]);
      return all.filter((session) =>
        mine.some((item) => sessionOf(item) === session && JSON.stringify(item).includes(CANARY)),
      );
    };
    return [
      await of(`/api/h/${h.id}/data/quarantine`, "entries", (item) => {
        return (item["metadata"] as Row)["sessionId"];
      }),
      await of(`/api/h/${h.id}/feedback`, "items", (item) => item["sessionId"]),
      await of("/api/review", "items", (item) => (item["sourceRef"] as Row)["sessionId"]),
    ];
  };
  const kept = Array(3).fill([PLAIN, LOGLESS]);
  expect(await shown()).toEqual(kept);
  // The sweep lets go of every transcript.
  rmSync(join(h.dir, ".crewhaus", "sessions"), { recursive: true });
  expect(await shown()).toEqual(kept);
  const file = rawOf(h, "datasets/_quarantine/mined.jsonl");
  expect((await get(file)).status).toBe(403);
  // A log that holds a rating alone tells no more of it, and one that holds what was said does.
  put(h.dir, `sessions/${CHILD}.jsonl`, jsonl([logLine("user_feedback", rating(CHILD), AT)]));
  expect(await shown()).toEqual(kept);
  put(h.dir, `sessions/${CHILD}.jsonl`, jsonl([said]));
  expect(await shown()).toEqual(Array(3).fill(all));
}, 60_000);

test("a list says so when whether a row it kept back used notes couldn't be told", async () => {
  const h = await home.harness("lists-unsure");
  await conversations(h.dir);
  // It says nothing of what started it.
  talk(h.dir, sess(6), [said]);
  const rating = (session: string) => ({
    ...(feedbackRecord(session, 1, "up", AT) as Row),
    comment: CANARY,
  });
  const quote = (...sessions: readonly string[]) => {
    put(h.dir, "feedback/web.jsonl", jsonl(sessions.map(rating)));
    put(h.dir, "datasets/_quarantine/mined.jsonl", jsonl(sessions.map((id) => mined(id))));
  };
  const lists = ["sessions", "feedback", "data/quarantine"];
  const { neither } = await readersOf(h);
  const said3 = async (ask: typeof neither = (path) => get(path)) => {
    const out: unknown[] = [];
    for (const list of lists) {
      const { note, unsure } = JSON.parse((await ask(`/api/h/${h.id}/${list}`)).text) as Row;
      out.push([note, unsure]);
    }
    return out;
  };
  const sure = [
    [null, undefined],
    [null, false],
    [null, false],
  ];
  quote(MARKED, TOUCHED, PLAIN, sess(6));
  expect(await said3()).toEqual(sure);
  // Nothing tells of the conversation they quote.
  quote(MARKED, sess(7));
  const left = [QUOTED_UNDETERMINED_NOTE, true];
  expect(await said3()).toEqual([sure[0], left, left]);
  // A line of another log that can't be read may have named what started one.
  quote(MARKED, sess(6));
  expect(await said3()).toEqual(sure);
  put(h.dir, `sessions/${sess(7)}.jsonl`, '{"kind":"run_stamp","payload":{\n');
  expect(await said3()).toEqual([[PEOPLE_UNPLACED_NOTE, undefined], left, left]);
  // One with no access to the content is told that, and no more.
  expect((await said3(neither)).slice(1)).toEqual(sure.slice(1));
}, 60_000);

test("a run and a file of a conversation that can't be placed are withheld, and a plain one's are served", async () => {
  const h = await home.harness("lists-untold");
  const [lost, plain, bare] = [mintRunId(), mintRunId(), mintRunId()];
  const [LOST, OTHER] = [sess(6), sess(7)];
  const stamp = (run: string) => logLine("run_stamp", { run }, AT);
  talk(h.dir, TOUCHED, [said]);
  talk(h.dir, LOST, [stamp(lost), said]);
  talk(h.dir, OTHER, [stamp(plain), said]);
  row(h.dir, lost, { session: LOST });
  row(h.dir, plain, { session: OTHER });
  // A run that names no conversation.
  row(h.dir, bare);
  await touch(h.dir, TOUCHED);
  const pagesOf = (run: string, session?: string): string[] => [
    `/api/v1/runs/${run}/inspect`,
    `/api/v1/runs/${run}/timeline`,
    `/api/v1/runs/${run}/raw`,
    `/api/v1/runs/${run}/export`,
    ...(session !== undefined ? [rawOf(h, `sessions/${session}.jsonl`)] : []),
  ];
  const { content } = await readersOf(h);
  const answers = async (paths: readonly string[]) => {
    const out: number[] = [];
    for (const path of paths) out.push((await content(path)).status);
    return out;
  };
  const [served, kept] = [Array(5).fill(200), Array(5).fill(403)];
  const whole = readFileSync(join(h.dir, ".crewhaus", "sessions", `${LOST}.jsonl`), "utf8");
  expect(await answers(pagesOf(lost, LOST))).toEqual(served);
  put(h.dir, `sessions/${LOST}.jsonl`, `{"kind":"run_stamp\n${jsonl([said])}`);
  expect(await answers(pagesOf(lost, LOST))).toEqual(kept);
  expect(await answers(pagesOf(bare))).toEqual(kept.slice(1));
  expect(await answers(pagesOf(plain, OTHER))).toEqual(served);
  put(h.dir, `sessions/${LOST}.jsonl`, whole);
  expect(await answers(pagesOf(lost, LOST))).toEqual(served);
  expect(await answers(pagesOf(bare))).toEqual(served.slice(1));
}, 60_000);

test("only the people check places a conversation itself", () => {
  const asks = readdirSync(import.meta.dir, { recursive: true, encoding: "utf8" })
    .filter((rel) => rel.endsWith(".ts") && !rel.endsWith(".test.ts"))
    .map((rel) => [rel.split("\\").join("/"), readFileSync(join(import.meta.dir, rel), "utf8")]);
  expect(asks.length).toBeGreaterThan(100);
  const naming = (word: string) =>
    asks.flatMap(([rel, text]) => ((text as string).includes(word) ? [rel] : [])).sort();
  expect(naming("touchedKeptBeforePlacing")).toEqual(["people-marks.ts", "sessions.ts"]);
  // Who else asks what the records say of a conversation goes through `touchedKept`.
  expect(naming("touchedKept(")).toEqual(["inspect.ts", "people-marks.ts", "sessions.ts"]);
});

test("an answer that has something else to note says both", async () => {
  const dir = scratch();
  await conversations(dir);
  const { hidden, said: noted } = quotedTextIn({
    entry: { id: HRN },
    harnessDir: dir,
    hangarRoot: scratch(),
    now: () => Date.parse(AT),
    authorize: () => ({ allow: true }),
  } as never);
  expect(noted("read up to the caps")).toEqual({ note: "read up to the caps", unsure: false });
  expect(hidden(sess(7))).toEqual(["people"]);
  const note = `read up to the caps. ${QUOTED_UNDETERMINED_NOTE}`;
  expect(noted("read up to the caps")).toEqual({ note, unsure: true });
});

test("only a rating that leaves something out has its conversation asked about", async () => {
  const dir = scratch();
  await conversations(dir);
  let asked: string[] = [];
  const plain = rated0(MARKED);
  const more: readonly Row[] = [
    { comment: "a word" },
    { correction: "a word" },
    { rater: "ada" },
    { id: "a b" },
    { source: "a word" },
    { runId: "a word" },
    { ts: "Nov 20 2026 10:00 GMT (a word)" },
  ];
  const hiddenOf = (record: Row): unknown => {
    asked = [];
    put(dir, "feedback/web.jsonl", jsonl([record]));
    const ctx = {
      entry: { id: HRN, specName: "x" },
      harnessDir: dir,
      hangarRoot: scratch(),
      now: () => {
        asked.push("read");
        return Date.parse(AT);
      },
      contain: (segments: readonly string[]) => join(dir, ...segments),
      authorize: () => ({ allow: true }),
    };
    return (feedback(ctx as never) as unknown as { items: Row[] }).items[0]?.["hidden"];
  };
  for (const each of [{}, { runId: mintRunId() }]) {
    expect([hiddenOf({ ...plain, ...each }), asked]).toEqual([undefined, []]);
  }
  for (const each of more) {
    expect([each, hiddenOf({ ...plain, ...each })]).toEqual([each, ["people"]]);
    expect(asked).not.toEqual([]);
  }
});

describe("the row of an execution", () => {
  const [FIRST, LATER, OTHER] = ["1", "2", "3"].map((n) => `run_00000000000000d${n}`) as [
    string,
    string,
    string,
  ];
  const entryOf = (runId: string, session: string): RunLedgerEntry => ({
    runId,
    kind: "job",
    argv: ["crewhaus", "run", "crewhaus.yaml", "--resume", session],
    startedAt: "2026-11-19T00:00:00.000Z",
    endedAt: "2026-11-19T01:00:00.000Z",
    sessionId: session,
    logFile: `logs/${runId}.log`,
  });
  /** One conversation that two executions carried on, the second marked, and a plain one. */
  async function twice(dir: string): Promise<void> {
    const [a, b, c] = [mintRunId(), mintRunId(), mintRunId()];
    talk(dir, MARKED, [logLine("run_stamp", { run: a }, AT), logLine("run_stamp", { run: b }, AT)]);
    talk(dir, PLAIN, [logLine("run_stamp", { run: c }, AT)]);
    row(dir, a, { session: MARKED, execution: FIRST });
    row(dir, b, { session: MARKED, execution: LATER });
    row(dir, c, { session: PLAIN, execution: OTHER });
    await mark(dir, b);
    appendRunLedger(dir, entryOf(FIRST, MARKED));
    appendRunLedger(dir, entryOf(LATER, MARKED));
    appendRunLedger(dir, entryOf(OTHER, PLAIN));
  }

  test("names no conversation that is kept from the caller, on every page that lists it", async () => {
    const h = await home.harness("lists-executions");
    await twice(h.dir);
    const served = "run_00000000000000d4";
    appendRunLedger(h.dir, { ...entryOf(served, MARKED), kind: "mcp-server" });
    row(h.dir, mintRunId(), { session: MARKED, execution: served });
    expect((await get(`/api/h/${h.id}/sessions/${MARKED}`)).status).toBe(403);
    const { blind } = await readersOf(h);
    const lists = ["runs", "proc", "dev", "mcp-servers"];
    const details = [FIRST, LATER].flatMap((id) => [`runs/${id}`, `runs/${id}/events`]);
    for (const [secret, pages] of [
      [home.session, [...lists, ...details]],
      [blind, lists],
    ] as const) {
      for (const page of pages) {
        const { status, text } = await get(`/api/h/${h.id}/${page}`, secret);
        expect([page, status, text.includes(MARKED)]).toEqual([page, 200, false]);
        expect(text).toContain('"hidden":["people"]');
        if (page !== "mcp-servers" && lists.includes(page)) expect(text).toContain(PLAIN);
      }
    }
    allow = true;
    try {
      for (const page of [...lists, ...details]) {
        expect([page, (await get(`/api/h/${h.id}/${page}`)).text.includes(MARKED)]).toEqual([
          page,
          true,
        ]);
      }
    } finally {
      allow = false;
    }
  }, 60_000);

  test("leaves out only what names one, and is itself where nothing is left out", async () => {
    const dir = scratch();
    await twice(dir);
    const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
    const marks = peopleMarksOf(deps, undefined, HRN, dir);
    const plain = entryOf(OTHER, PLAIN);
    // One whose command names a conversation and which has not said what it runs yet.
    const { sessionId: _session, ...unsaid } = entryOf(OTHER, MARKED);
    const mixed = { ...plain, argv: [...plain.argv, `--resume=${MARKED.toUpperCase()}`] };
    // And one whose output is kept from them, though the conversation it names is not.
    // Or that names none at all.
    const { sessionId: _none, ...silent } = { ...entryOf(LATER, PLAIN), argv: ["crewhaus"] };
    const [first, whole, before, both, output, mute] = runRowsShown(
      [entryOf(FIRST, MARKED), plain, unsaid, mixed, entryOf(LATER, PLAIN), silent],
      marks,
    );
    expect(mute).toEqual({ ...silent, hidden: ["people"] });
    const { sessionId: _first, ...rest } = entryOf(FIRST, MARKED);
    const bare = { argv: ["crewhaus", "run", "crewhaus.yaml"], hidden: ["people"] };
    expect(first).toEqual({ ...rest, ...bare });
    expect(whole).toBe(plain);
    const loud = { ...plain, argv: [...plain.argv, PLAIN.toUpperCase()] };
    expect(runRowsShown([loud], marks)[0]).toBe(loud);
    expect(before).toEqual({ ...unsaid, ...bare });
    expect(both).toEqual({ ...plain, hidden: ["people"] });
    // A command that is no list of words is shown whole or not at all.
    const odd = (runId: string, session: string, argv: unknown) => {
      const entry = { ...entryOf(runId, session), argv } as unknown as RunLedgerEntry;
      return { entry, shown: runRowsShown([entry], marks)[0] };
    };
    for (const argv of ["crewhaus run a --prompt hello", { 1: "--prompt", 2: "hello" }, 7]) {
      const { entry, shown } = odd(LATER, PLAIN, argv);
      const { sessionId: _, ...left } = entry;
      expect(shown).toEqual({ ...left, argv: [], hidden: ["people"] });
      const other = odd(OTHER, PLAIN, argv);
      expect(other.shown).toBe(other.entry);
    }
    for (const argv of [`crewhaus run --resume ${MARKED}`, { 1: "--resume", 2: MARKED }]) {
      const { shown } = odd(OTHER, PLAIN, argv);
      expect(shown).toEqual({ ...plain, argv: [], hidden: ["people"] });
    }
    expect(output).toEqual({ ...rest, ...bare, runId: LATER, logFile: `logs/${LATER}.log` });
  });

  test("nor does its live feed, whose state frames share one read of the records", async () => {
    const dir = scratch();
    await twice(dir);
    await touch(dir, TOUCHED);
    let [walks, reads] = [0, 0];
    const deps: PeopleMarkDeps = {
      hangarRoot: scratch(),
      now: () => Date.parse(AT),
      readStarters: (...args) => {
        walks += 1;
        return runStartersIn(...args);
      },
      readTouched: (...args) => {
        reads += 1;
        return readTouchedSessions(...args);
      },
    };
    const frame = (runId: string, sessionId: string) =>
      ({
        state: "running",
        runId,
        sessionId,
        forensics: { runId, exitCode: 1, tail: [`${sessionId} said`] },
      }) as unknown as SupervisorSnapshot;
    const reading = (content: boolean) =>
      ({
        canReadContent: () => content,
        peopleAllowed: () => false,
      }) as unknown as RequestAccess;
    const live = liveExecutionShown(deps, reading(true), HRN, dir, FIRST);
    for (let i = 0; i < 3; i += 1) {
      // It ran a conversation a marked run was in, so what it printed is kept too.
      const first = live.snapshot(frame(FIRST, MARKED));
      expect([first.sessionId, first.forensics?.tail]).toEqual([undefined, []]);
      const later = live.snapshot(frame(LATER, MARKED));
      expect([later.sessionId, later.forensics?.tail]).toEqual([undefined, []]);
      expect(live.snapshot(frame(OTHER, PLAIN))).toEqual(frame(OTHER, PLAIN));
    }
    expect([walks, reads]).toEqual([1, 1]);
    // What a failed run printed is content: without access to it, a frame says so.
    for (const access of [reading(false), undefined]) {
      const shown = liveExecutionShown(deps, access, HRN, dir, FIRST).snapshot(frame(OTHER, PLAIN));
      expect(shown.forensics as unknown).toEqual({
        runId: OTHER,
        exitCode: 1,
        tail: [],
        hidden: ["content"],
      });
    }
  });

  test("is served by nothing but what decides it", () => {
    /** Each source file that reads the supervisor's run ledger, and what it does with a row. */
    const readers: Readonly<Record<string, string>> = {
      "activity.ts": "counts and times",
      "harness-signals.ts": "exits, by run",
      "people-marks.ts": "when each ended",
      "runs.ts": "hands the readers on",
      "runtime-ops.ts": "shown",
      "server.ts": "shown",
      "v1/inspect.ts": "whether there is any",
    };
    const calls = (text: string, name: string) => text.split(`${name}(`).length - 1;
    const found = new Map<string, string>();
    for (const name of readdirSync(import.meta.dir, { recursive: true, encoding: "utf8" })) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts") || name.includes("__test__")) continue;
      const text = readFileSync(join(import.meta.dir, name), "utf8");
      if (/\b(?:readRunLedger|readRunLedgerView|runsView|readRunDetail)\(/.test(text)) {
        found.set(name.replaceAll("\\", "/"), text);
      }
    }
    expect([...found.keys()].sort()).toEqual(Object.keys(readers).sort());
    // Every list of rows that is answered goes through the one function, and so does a detail.
    const [server, panels] = [found.get("server.ts") ?? "", found.get("runtime-ops.ts") ?? ""];
    expect([calls(server, "runsView"), calls(server, "runRowsShown")]).toEqual([2, 2]);
    expect([calls(server, " runDetail"), calls(server, "detailShown")]).toEqual([1, 1]);
    expect([calls(panels, "ledgerRows"), calls(panels, "runRowsShown")]).toEqual([2, 1]);
  });
});

test("while Home has not caught up with a harness's runs, what it can't vouch for is kept back, and the list says why", () => {
  const dir = scratch();
  const run = mintRunId();
  const execution = "run_00000000000000d1";
  talk(dir, PLAIN, [logLine("run_stamp", { run }, AT), said]);
  row(dir, run, { session: PLAIN, execution });
  const ledgerRow: RunLedgerEntry = {
    runId: execution,
    kind: "interactive",
    argv: ["crewhaus", "run"],
    startedAt: AT,
    sessionId: PLAIN,
    logFile: "logs/x.log",
  };
  const read = () => {
    // Nothing saved of an earlier read.
    const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
    const list = sessionsListed(deps, undefined, HRN, dir, listSessions(dir, deps.now()), {
      content: true,
    });
    const [each] = runRowsShown([ledgerRow], peopleMarksOf(deps, undefined, HRN, dir));
    return [list.note, list.sessions[0]?.hidden, each?.sessionId, each?.hidden];
  };
  expect(read()).toEqual([null, undefined, PLAIN, undefined]);
  const more = Array.from({ length: READ_CAPS.maxLines + 1 }, () =>
    JSON.stringify({ id: mintRunId(), state: "succeeded", at: AT }),
  );
  const runs = join(dir, ".crewhaus", "run", "control", "runs", "000001.jsonl");
  appendFileSync(runs, `${more.join("\n")}\n`);
  expect(read()).toEqual([PEOPLE_UNVOUCHED_NOTE, ["people"], undefined, ["people"]]);
  // So does what is quoted from it.
  const deps = { hangarRoot: scratch(), now: () => Date.parse(AT) };
  const quoted = quotedTextOf(deps, undefined, { id: HRN, dir }, true);
  expect([quoted.hidden(PLAIN), quoted.unsure()]).toEqual([["people"], QUOTED_UNVOUCHED_NOTE]);
  // One that names no run is shown, and a list that keeps nothing back says nothing.
  rmSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
  talk(dir, LOGLESS, [said]);
  expect(read().slice(0, 2)).toEqual([null, undefined]);
}, 20_000); // folds five thousand lines
