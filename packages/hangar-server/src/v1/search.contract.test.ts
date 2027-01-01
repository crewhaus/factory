/**
 * `search.query`: one search over the harnesses its caller may read. Runs, decisions, work
 * items and criteria are found beside what a harness knows; a reader without content gets
 * names; and what a reader may not see has no part in a hit, a count, a facet, a page or how
 * their own hits are ranked.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { append, appendTouchedRow, controlPaths, runsLedger } from "@crewhaus/control-records";
import { recordRunSensitivity } from "@crewhaus/control-service";
import { HarnessRead } from "@crewhaus/knowledge-index";
import { createMemoryStore } from "@crewhaus/memory-store";
import { openWorkStore } from "@crewhaus/tool-work/work-items";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { RUN_PROVIDER } from "../search-providers";
import { _resetKnowledgePassesForTest, knowledgePass } from "./knowledge-index-sweep";

type Hit = {
  kind: string;
  ref: string;
  title: string;
  snippet?: { text: string };
  source: { harness: string };
};
type Answer = {
  items: Hit[];
  total: number;
  next?: string;
  facets: Record<string, Record<string, number>>;
  coverage: { kinds: string[]; namesOnly: string[] };
  empty?: { reason: string };
};

const canary = (name: string): string => ["CANARY", name, "7731"].join("").toLowerCase();

/** What no reader but the right one may meet, a word each. */
const WORDS = {
  personal: canary("personalfact"),
  tenant: canary("tenantfact"),
  peopleSession: canary("peoplesession"),
  peopleTool: canary("peopletool"),
  other: canary("otherharness"),
  hidden: canary("hiddenharness"),
  touched: canary("touchedsession"),
} as const;

const SESSION = "sess_00000000000000a1";
const PEOPLE_SESSION = "sess_00000000000000a2";
const TOUCHED_SESSION = "sess_00000000000000a3";
const APPROVAL = "appr_00000000000000a1";
const PEOPLE_APPROVAL = "appr_00000000000000a2";

let home: V1Home;
let a: { id: string; dir: string };
let b: { id: string; dir: string };
let hidden: { id: string; dir: string };
const run = mintRunId();
const peopleRun = mintRunId();

const approval = (id: string, over: Record<string, unknown>) => ({
  id,
  createdAt: "2026-12-01T00:00:00.000Z",
  inputHash: `hash-${id}`,
  surface: "daemon",
  runId: run,
  sessionId: SESSION,
  toolName: "Bash",
  input: { command: `echo ${canary("toolinput")}` },
  ...over,
});

function write(dir: string, rel: string, value: unknown): void {
  const path = join(dir, ".crewhaus", rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
}

const session = (id: string, name: string) => ({
  id,
  name,
  model: "m",
  target: "cli",
  updatedAt: "2026-12-01T00:00:00.000Z",
});

function runRow(dir: string, id: string, over: Record<string, unknown>): void {
  const at = "2026-12-01T00:00:00.000Z";
  const written = append(runsLedger(dir), {
    id,
    state: "running",
    at,
    trigger: { kind: "api" },
    ...over,
  });
  if (!written.ok) throw new Error("row not written");
}

const facts = (dir: string, root = ".crewhaus", spec = "search-a") =>
  createMemoryStore({ specName: spec, rootDir: join(dir, root, "memories") });

const passAll = (over: object = {}) =>
  knowledgePass({
    hangarRoot: home.t.hangarRoot,
    harnesses: [a, b, hidden],
    now: Date.now(),
    warn: (message) => {
      throw new Error(message);
    },
    ...over,
  });

const find = async (body: Record<string, unknown>, secret?: string): Promise<Answer> => {
  const res = await home.call("POST", "/api/v1/search", {
    body,
    ...(secret !== undefined ? { secret } : {}),
  });
  expect([JSON.stringify(body), res.status]).toEqual([JSON.stringify(body), 200]);
  expect(SCHEMAS.searchAnswer.safeParse(res.body).success).toBe(true);
  return res.body as unknown as Answer;
};

beforeAll(async () => {
  _resetKnowledgePassesForTest();
  home = await v1Home();
  a = await home.harness("search-a", {
    sessions: [
      session(SESSION, "quarterly refunds review"),
      session(PEOPLE_SESSION, `quarterly ${WORDS.peopleSession}`),
      session(TOUCHED_SESSION, `quarterly ${WORDS.touched}`),
    ],
    approvals: [
      approval(APPROVAL, { toolName: "SendInvoice", sessionId: SESSION, runId: run }),
      approval(PEOPLE_APPROVAL, {
        toolName: WORDS.peopleTool,
        runId: peopleRun,
        sessionId: PEOPLE_SESSION,
      }),
    ],
  });
  b = await home.harness("search-b", { sessions: [session(SESSION, `refunds ${WORDS.other}`)] });
  hidden = await home.harness("search-hidden", {
    sessions: [session(SESSION, `refunds ${WORDS.hidden}`)],
  });
  const hide = await home.t.api(`/api/h/${hidden.id}/visibility`, {
    method: "PUT",
    body: JSON.stringify({ hidden: true }),
  });
  expect(hide.status).toBe(200);

  await facts(a.dir).remember("Refunds over fifty need a manager", ["refunds"]);
  const personal = await facts(a.dir).remember(`Refunds go to ${WORDS.personal}`, []);
  await facts(a.dir).annotate(personal.id, { category: "person" });
  await facts(a.dir, join(".crewhaus", "tenants", "acme")).remember(
    `Refunds for ${WORDS.tenant}`,
    [],
  );
  for (let i = 0; i < 8; i++) {
    await facts(b.dir, ".crewhaus", "search-b").remember(`Refunds ${WORDS.other} rule ${i}`, []);
  }
  await openWorkStore(a.dir).create(
    { title: "Speed up refunds import", kind: "fix", goal: "Refunds import in a minute." },
    { by: home.owner, via: "home", role: "person" },
  );
  write(
    a.dir,
    join("..", "eval", "graders.yaml"),
    "combine: all\ngraders:\n  - name: exact\n    type: exact_match\ncriteria:\n  - id: refunds-polite\n    description: Refunds answers stay polite\n    severity: high\n    measured_by: [exact]\n",
  );
  runRow(a.dir, run, { session: SESSION });
  runRow(a.dir, peopleRun, { session: PEOPLE_SESSION });
  expect(
    await recordRunSensitivity(a.dir, peopleRun, {
      peopleProjection: [`home/person/${mintId("psn")}`],
    }),
  ).toEqual({ ok: true });
  expect(
    await appendTouchedRow(
      a.dir,
      {
        at: "2026-12-01T00:00:00.000Z",
        session: TOUCHED_SESSION,
        grant: mintId("pgr"),
        rev: 1,
        slot: "person",
        purpose: "support",
        domains: ["work"],
        claims: 1,
      },
      { sessionRoot: join(a.dir, ".crewhaus", "sessions") },
    ),
  ).toBe(true);
  await passAll();
}, 120_000);
afterAll(() => home?.t.stop());

describe("what a search finds", () => {
  test("a run by its conversation's name and a decision by its tool, for a reader of content", async () => {
    const byName = await find({ q: "quarterly refunds review", kinds: ["run"] });
    expect(byName.items.map((hit) => hit.ref)).toEqual([`${a.id}/run/${run}`]);
    expect(byName.items[0]?.title).toBe("quarterly refunds review");
    const byTool = await find({ q: "SendInvoice" });
    expect(byTool.items.map((hit) => hit.ref)).toEqual([`${a.id}/decision/${APPROVAL}`]);
    // What the tool was called with is in no answer, whoever asks.
    expect((await find({ q: canary("toolinput") })).total).toBe(0);
  });

  test("the same two by their ids, with no words of content, for a reader without it", async () => {
    const reader = await home.service("names-only", [a.id], { permissions: ["home.read"] });
    for (const [q, ref] of [
      [run, `${a.id}/run/${run}`],
      [APPROVAL, `${a.id}/decision/${APPROVAL}`],
    ] as const) {
      const answer = await find({ q }, reader.secret);
      expect(answer.items.map((hit) => hit.ref)).toEqual([ref]);
      expect(answer.items[0]?.snippet).toBeUndefined();
      expect(answer.items[0]?.title).toMatch(/^(Run|Decision) \w{6} · /);
    }
    for (const q of ["SendInvoice", "manager"]) {
      const answer = await find({ q }, reader.secret);
      expect([q, answer.total, JSON.stringify(answer.facets)]).toEqual([
        q,
        0,
        '{"kind":{},"harness":{},"status":{}}',
      ]);
    }
  });

  test("a work item and a criterion, and the answer names every kind it covers", async () => {
    const answer = await find({ q: "refunds" });
    const kinds = new Set(answer.items.map((hit) => hit.kind));
    expect([kinds.has("work"), kinds.has("criterion"), kinds.has("facts")]).toEqual([
      true,
      true,
      true,
    ]);
    expect(answer.coverage.kinds).toEqual(
      expect.arrayContaining(["run", "decision", "work", "criterion"]),
    );
  });

  test("only the kinds and the harness that were asked for", async () => {
    const answer = await find({ q: "refunds", kinds: ["facts"], harness: "search-b" });
    expect(answer.total).toBe(8);
    expect(Object.keys(answer.facets["harness"] ?? {})).toEqual([b.id]);
    expect(Object.keys(answer.facets["kind"] ?? {})).toEqual(["facts"]);
  });
});

describe("what a reader may not see", () => {
  const everywhere = (answer: Answer): string => {
    const at = answer.next;
    const decoded = at === undefined ? "" : Buffer.from(at, "base64url").toString("utf8");
    return `${JSON.stringify(answer)}${decoded}`.toLowerCase();
  };

  test("no part of an answer holds it, whatever is asked", async () => {
    const operator = await home.member("only-a", "operator", { scope: `harness:${a.id}` });
    const service = await home.service("no-content", [a.id], { permissions: ["home.read"] });
    for (const [who, secret, kept] of [
      ["the owner", undefined, ["personal", "peopleSession", "peopleTool", "hidden", "touched"]],
      ["an operator on one harness", operator.secret, Object.keys(WORDS)],
      ["a reader without content", service.secret, Object.keys(WORDS)],
    ] as const) {
      for (const q of [
        "refunds",
        "quarterly",
        ...Object.values(WORDS),
        peopleRun,
        PEOPLE_APPROVAL,
      ]) {
        const answer = await find({ q, limit: 3 }, secret);
        const said = everywhere(answer);
        for (const name of kept) {
          const word = WORDS[name as keyof typeof WORDS];
          expect(`${who} · ${q} · ${word}: ${said.includes(word)}`).toBe(
            `${who} · ${q} · ${word}: false`,
          );
        }
        if (who !== "the owner") {
          expect(`${who} · ${q}: ${said.includes(b.id)}`).toBe(`${who} · ${q}: false`);
        }
      }
    }
  }, 60_000);

  test("a hidden harness answers only when it is asked for", async () => {
    expect((await find({ q: WORDS.hidden })).total).toBe(0);
    const asked = await find({ q: WORDS.hidden, includeHidden: true });
    expect(asked.items.map((hit) => hit.source.harness)).toEqual([hidden.id]);
  });

  test("a harness the caller may not read answers as one that is not there", async () => {
    const operator = await home.member("not-b", "operator", { scope: `harness:${a.id}` });
    const theirs = await find({ q: "refunds", harness: b.id }, operator.secret);
    const none = await find({ q: "refunds", harness: "hrn_00000000000000ff" }, operator.secret);
    expect(theirs).toEqual(none);
    expect(theirs.total).toBe(0);
  });

  test("one harness's hits are ranked the same with and without what is withheld", async () => {
    const operator = await home.member("ranked-a", "operator", { scope: `harness:${a.id}` });
    const theirs = await find({ q: "refunds quarterly", limit: 100 }, operator.secret);
    const ofA = (await find({ q: "refunds quarterly", limit: 100 })).items.filter(
      (hit) => hit.source.harness === a.id,
    );
    expect(theirs.items.map((hit) => hit.ref)).toEqual(ofA.map((hit) => hit.ref));
    expect(theirs.total).toBe(theirs.items.length);
  });

  test("a mark newer than the index is kept too: from the hits, the count and the facets", async () => {
    const late = await home.harness("search-late", {
      sessions: [session(SESSION, "latecomer review")],
      approvals: [approval(APPROVAL, { toolName: "LateTool", runId: "run_00000000000000a0" })],
    });
    const lateRun = mintRunId();
    runRow(late.dir, lateRun, { session: SESSION });
    await knowledgePass({
      hangarRoot: home.t.hangarRoot,
      harnesses: [late],
      now: Date.now(),
      warn: () => {},
    });
    const before = await find({ q: "latecomer" });
    expect(before.items.map((hit) => hit.kind).sort()).toEqual(["run", "session"]);
    expect((await find({ q: "LateTool" })).total).toBe(1);
    expect(
      await recordRunSensitivity(late.dir, lateRun, {
        peopleProjection: [`home/person/${mintId("psn")}`],
      }),
    ).toEqual({ ok: true });
    // No pass since: the index still lists both.
    for (const q of ["latecomer", "LateTool", lateRun]) {
      const after = await find({ q });
      expect([q, after.total, JSON.stringify(after.facets)]).toEqual([
        q,
        0,
        '{"kind":{},"harness":{},"status":{}}',
      ]);
    }
  });

  test("a run is not named by a conversation that is kept from its reader, before and after a pass", async () => {
    const name = canary("keptname");
    const [marked, noted] = ["sess_00000000000000b1", "sess_00000000000000b2"];
    const h = await home.harness("search-names", {
      sessions: [session(marked, name), session(noted, name), session(SESSION, "plain talk")],
    });
    const created = await openWorkStore(h.dir).create(
      { title: "Tidy the ledger", kind: "fix", goal: "Tidy." },
      { by: home.owner, via: "home", role: "person" },
    );
    if (!created.ok) throw new Error("no work item");
    const [first, second, third, own, worked] = Array.from({ length: 5 }, () => mintRunId()) as [
      string,
      string,
      string,
      string,
      string,
    ];
    runRow(h.dir, first, { session: marked });
    runRow(h.dir, second, { session: marked });
    runRow(h.dir, third, { session: noted });
    runRow(h.dir, own, { session: SESSION });
    runRow(h.dir, worked, { session: noted, workItem: created.item.id });
    const pass = () =>
      knowledgePass({
        hangarRoot: home.t.hangarRoot,
        harnesses: [h],
        now: Date.now(),
        warn: () => {},
      });
    const ask = (q: string) => find({ q, harness: h.id, limit: 100 });
    await pass();
    expect((await ask(name)).items.length).toBeGreaterThan(0);
    expect(
      await recordRunSensitivity(h.dir, first, {
        peopleProjection: [`home/person/${mintId("psn")}`],
      }),
    ).toEqual({ ok: true });
    const touched = await appendTouchedRow(
      h.dir,
      {
        at: "2026-12-01T00:00:00.000Z",
        session: noted,
        grant: mintId("pgr"),
        rev: 1,
        slot: "person",
        purpose: "support",
        domains: ["work"],
        claims: 1,
      },
      { sessionRoot: join(h.dir, ".crewhaus", "sessions") },
    );
    expect(touched).toBe(true);
    // The row alone makes the runs' rows old.
    const file = controlPaths(h.dir).peopleTouchedFile;
    const marks = RUN_PROVIDER.marks?.(new HarnessRead({ harnessDir: h.dir, hrn: h.id }));
    expect(marks?.[file]).toMatch(/^\d+:/);
    for (const when of ["before the next pass", "after it"]) {
      const none = await ask(name);
      expect([when, none.total, JSON.stringify(none.facets)]).toEqual([
        when,
        0,
        '{"kind":{},"harness":{},"status":{}}',
      ]);
      for (const q of [first, second, third, own, "running", `running ${name}`]) {
        expect([when, q, everywhere(await ask(q)).includes(name)]).toEqual([when, q, false]);
      }
      // The marked run is not found; the others are, by id and state.
      const runs = async (q: string) =>
        (await ask(q)).items.filter((hit) => hit.kind === "run").map((hit) => hit.ref);
      expect([when, (await runs(second)).length]).toEqual([when, 1]);
      const byState = await runs("running");
      expect([when, byState.length]).toEqual([when, 4]);
      const titles = new Map(
        (await ask("running")).items.map((hit) => [hit.ref.split("/").at(-1), hit.title]),
      );
      expect([when, titles.get(second)]).toEqual([when, `Run ${second.slice(-6)} · running`]);
      expect([when, titles.get(own)]).toEqual([when, "plain talk"]);
      if (when === "before the next pass") {
        // The name in the query changes no place: it is not one of the words the runs have.
        const kept = (refs: readonly string[]) => refs.filter((ref) => !ref.endsWith(own));
        expect(kept(await runs(`running ${name}`))).toEqual(kept(byState));
        expect((await pass()).built).toEqual([h.id]);
      } else {
        // A work item's title is the harness's own, and stays.
        expect(titles.get(worked)).toBe("Tidy the ledger");
      }
    }
  }, 30_000);
});

test("a query is bounded, and one that is refused is not repeated back", async () => {
  const word = canary("toolong");
  for (const body of [
    { q: "" },
    { q: word.repeat(60) },
    { q: "a", limit: 101 },
    { q: "a", kinds: [word] },
    { q: "a", [word]: true },
  ]) {
    const res = await home.call("POST", "/api/v1/search", { body });
    expect(res.status).toBe(400);
    if (!(word in body)) expect(JSON.stringify(res.body)).not.toContain(word);
  }
});
