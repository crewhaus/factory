/**
 * The requests a person decides, for a caller private profile notes are not released to: each
 * one is listed, opened and decided like any other, and where its conversation used such
 * notes, or its run read a person's records, or that can't be told, its input is left out
 * everywhere and the row says why.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DomainChecker } from "@crewhaus/access-control";
import { approvalItemRef } from "@crewhaus/attention";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import {
  PEOPLE_MARKER,
  append,
  appendTouchedRow,
  readTouchedSessions,
  runsLedger,
} from "@crewhaus/control-records";
import { recordRunSensitivity } from "@crewhaus/control-service";
import {
  type PendingApproval,
  createPendingApprovalStore,
  generateApprovalId,
  hashApprovalInput,
} from "@crewhaus/session-store";
import { bearer } from "./__test__/browser";
import { type V1Home, v1Home } from "./__test__/v1-home";
import { systemAccess } from "./access";
import { approvalsInbox, foldApprovals } from "./approvals";
import { logLine } from "./fixture";
import { type PeopleMarkDeps, peopleMarksOf, peopleShownOf, requestShownOf } from "./people-marks";
import { harnessAttentionOf } from "./v1/attention";

const AT = new Date(Date.now() - 3_600_000).toISOString();
const CANARY = ["CANARY", "ASKED", "5521"].join("-");
const FILE_MODES = process.platform !== "win32" && process.getuid?.() !== 0;
type Row = Readonly<Record<string, unknown>>;
type Harness = { readonly id: string; readonly dir: string };

/** A people domain that releases every marked item while `allow` is set. */
let allow = false;
/** The id of each ref the domain was asked about. */
const idsAsked: string[] = [];
const people: DomainChecker = (request) => {
  if (request.ref !== undefined) idsAsked.push(request.ref.id);
  return allow && request.ref !== undefined
    ? { allow: true, grant: "test-people-rule" }
    : { allow: false, needs: request.permission, role: null };
};

const dirs: string[] = [];
let home: V1Home;
beforeAll(async () => {
  home = await v1Home({ domains: { people }, streamTimings: { pollMs: 10, heartbeatMs: 60_000 } });
}, 60_000);
afterAll(async () => {
  await home?.t.stop();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "people-requests-"));
  dirs.push(dir);
  return dir;
};
const sessionsOf = (dir: string): string => join(dir, ".crewhaus", "sessions");
const touchedFile = (dir: string): string =>
  join(dir, ".crewhaus", "run", "control", "people", "touched.jsonl");

let count = 0;
type Talk = { readonly session: string; readonly run: string };
/** A conversation: its log with its run's stamp and these lines, and its run's rows. */
function conversation(dir: string, lines: readonly unknown[] = [], rows = true): Talk {
  count += 1;
  const [session, run] = [`sess_${count.toString(16).padStart(16, "0")}`, mintRunId()];
  mkdirSync(sessionsOf(dir), { recursive: true });
  writeFileSync(
    join(sessionsOf(dir), `${session}.jsonl`),
    [logLine("run_stamp", { run }, AT), ...lines].map((l) => `${JSON.stringify(l)}\n`).join(""),
  );
  if (rows) {
    for (const state of ["running", "succeeded"]) {
      const row = { id: run, state, at: AT, trigger: { kind: "api" }, session };
      expect(append(runsLedger(dir), row).ok).toBe(true);
    }
  }
  return { session, run };
}

/** A sub-agent's conversation, and the one whose log says it started it. */
function withSubAgent(dir: string): { readonly parent: Talk; readonly child: Talk } {
  const child = conversation(dir, [], false);
  const started = { childRunId: child.run, childSessionId: child.session };
  return { parent: conversation(dir, [logLine("sub_agent_start", started, AT)]), child };
}

async function touch(dir: string, { session, run }: Talk, parent?: string): Promise<void> {
  const written = await appendTouchedRow(
    dir,
    {
      at: AT,
      session,
      run,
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

async function mark(dir: string, { run }: Talk): Promise<void> {
  const peopleProjection = [`home/person/${mintId("psn")}`];
  expect(await recordRunSensitivity(dir, run, { peopleProjection })).toEqual({ ok: true });
}

const STAMPED = { sensitivity: "people" } as const;
/** A request parked by a conversation, holding the canary, and different from every other. */
async function parked(
  dir: string,
  { session, run }: Talk,
  over: Partial<PendingApproval> = {},
): Promise<PendingApproval> {
  const id = generateApprovalId();
  const input = { path: `notes/${CANARY}-${id}.md` };
  const record: PendingApproval = {
    id,
    toolName: "Write",
    inputHash: hashApprovalInput("Write", input),
    input,
    places: [{ path: input.path, at: [`/work/${input.path}`] }],
    runId: run,
    sessionId: session,
    surface: "daemon",
    createdAt: AT,
    ...over,
  };
  await createPendingApprovalStore({ rootDir: sessionsOf(dir) }).persist(record);
  return record;
}

const read = async (path: string, secret?: string): Promise<{ status: number; text: string }> => {
  const res = await home.t.fetchRaw(path, { headers: bearer(secret ?? home.session) });
  return { status: res.status, text: await res.text() };
};

const itemRef = (h: Harness, id: string): string => approvalItemRef(h.id, { id, kind: "tool" });

/** Every surface that serves a request, with its own row of the answer. */
const SURFACES: ReadonlyArray<{
  readonly name: string;
  readonly path: (h: Harness, id: string) => string;
  readonly row: (body: Row, h: Harness, id: string) => Row | undefined;
}> = [
  ...["", "&state=pending"].map((more) => ({
    name: `decisions.list${more}`,
    path: (h: Harness) => `/api/v1/decisions?harness=${h.id}${more}`,
    row: (body: Row, _h: Harness, id: string) =>
      (body["items"] as Row[]).find((each) => each["id"] === id),
  })),
  {
    name: "decisions.get",
    path: (h, id) => `/api/v1/decisions/${h.id}/decision/${id}`,
    row: (body) => body,
  },
  {
    name: "GET /api/approvals",
    path: () => "/api/approvals",
    row: (body, _h, id) => (body["approvals"] as Row[]).find((each) => each["id"] === id),
  },
  {
    name: "attention.list",
    path: (h) => `/api/v1/attention?harness=${h.id}`,
    row: (body, h, id) => (body["items"] as Row[]).find((each) => each["ref"] === itemRef(h, id)),
  },
  {
    name: "attention.get",
    path: (h, id) => `/api/v1/attention/${itemRef(h, id)}`,
    row: (body) => body,
  },
];

/** The contract each v1 answer keeps to, by how its surface's name starts. */
const SHAPES = {
  "decisions.list": SCHEMAS.decisionList,
  "decisions.get": SCHEMAS.decision,
  "attention.list": SCHEMAS.attentionList,
  "attention.get": SCHEMAS.attentionItem,
};

/** The request is on every surface, with its input or with what stands for it. */
async function expectServed(h: Harness, record: PendingApproval, shown: boolean): Promise<void> {
  for (const { name, path, row } of SURFACES) {
    const { status, text } = await read(path(h, record.id));
    const body = JSON.parse(text) as Row;
    const schema = Object.entries(SHAPES).find(([start]) => name.startsWith(start))?.[1];
    if (schema !== undefined) expect([name, schema.safeParse(body).success]).toEqual([name, true]);
    const mine = row(body, h, record.id);
    expect([name, status, mine !== undefined]).toEqual([name, 200, true]);
    const said = JSON.stringify(mine);
    expect([name, said.includes(CANARY)]).toEqual([name, shown]);
    expect([name, said.includes('"sensitivity"')]).toEqual([name, false]);
    expect([name, said.includes(record.inputHash)]).toEqual([
      name,
      shown && !name.startsWith("attention"),
    ]);
    const withheld = mine?.["inputWithheld"] ?? mine?.["bodyWithheld"];
    expect([name, withheld, mine?.["hidden"]]).toEqual(
      shown ? [name, undefined, undefined] : [name, true, ["people"]],
    );
    // Nothing was left out of a list, so it says so of none of its rows.
    if (name.includes("list")) expect([name, "hidden" in body]).toEqual([name, false]);
  }
  const ref = await read(`/api/v1/refs/${h.id}/decision/${record.id}`);
  expect([ref.status, ref.text.includes(CANARY)]).toEqual([200, false]);
  expect(ref.text).toContain("A pending decision about Write");
}

describe("on a harness that keeps something of people from the caller", () => {
  let h: Harness;
  const kept: Record<string, PendingApproval> = {};
  const released: Record<string, PendingApproval> = {};
  const plain: Record<string, PendingApproval> = {};

  beforeAll(async () => {
    h = await home.harness("requests");
    const used = conversation(h.dir);
    await touch(h.dir, used);
    kept["marked after notes"] = await parked(h.dir, used, STAMPED);
    kept["parked before its conversation used notes"] = await parked(h.dir, used);
    // The rows of its run name another conversation only.
    const { run } = conversation(h.dir);
    kept["of a run known by another conversation"] = await parked(h.dir, {
      session: used.session,
      run,
    });
    const sub = withSubAgent(h.dir);
    await touch(h.dir, sub.parent);
    await touch(h.dir, sub.child, sub.parent.run);
    kept["marked, a sub-agent's"] = await parked(h.dir, sub.child, STAMPED);
    const about = conversation(h.dir);
    await mark(h.dir, about);
    released["of a marked run"] = await parked(h.dir, about);
    const under = withSubAgent(h.dir);
    await mark(h.dir, under.parent);
    released["of a marked run's sub-agent"] = await parked(h.dir, under.child);
    // Its sub-agent's conversation, carried on since as a run of its own, with rows.
    const on = withSubAgent(h.dir);
    await mark(h.dir, on.parent);
    const later = mintRunId();
    const file = join(sessionsOf(h.dir), `${on.child.session}.jsonl`);
    const stamps = [{ run: on.child.run, parent: on.parent.run }, { run: later }];
    writeFileSync(
      file,
      stamps.map((stamp) => `${JSON.stringify(logLine("run_stamp", stamp, AT))}\n`).join(""),
    );
    const row = { id: later, state: "running", at: AT, trigger: { kind: "api" } };
    append(runsLedger(h.dir), { ...row, session: on.child.session });
    released["of a run that carried such a conversation on"] = await parked(h.dir, {
      session: on.child.session,
      run: later,
    });
    released["marked, with no record of it left"] = await parked(
      h.dir,
      conversation(h.dir),
      STAMPED,
    );
    plain["of a run with no mark"] = await parked(h.dir, conversation(h.dir));
    plain["of such a run's sub-agent"] = await parked(h.dir, withSubAgent(h.dir).child);
  }, 60_000);

  test("each request is on every surface, and an unreleased owner reads no input of it", async () => {
    for (const record of [...Object.values(kept), ...Object.values(released)]) {
      await expectServed(h, record, false);
    }
  }, 60_000);

  test("a request of a run with no mark, and of its sub-agent, is served with its input", async () => {
    for (const record of Object.values(plain)) await expectServed(h, record, true);
  }, 60_000);

  test("released, a marked run's and a marked request are served whole, and one of a conversation that used notes is not", async () => {
    allow = true;
    try {
      for (const record of [...Object.values(released), ...Object.values(plain)]) {
        await expectServed(h, record, true);
      }
      for (const record of Object.values(kept)) await expectServed(h, record, false);
    } finally {
      allow = false;
    }
  }, 60_000);

  test("a request is withheld where its conversation's own page is", async () => {
    for (const [name, record] of Object.entries({
      "after notes": kept["marked after notes"],
      "a marked run's": released["of a marked run"],
      "carried on": released["of a run that carried such a conversation on"],
    })) {
      const page = await read(`/api/h/${h.id}/sessions/${record?.sessionId}`);
      expect([name, page.status]).toEqual([name, 403]);
    }
    for (const record of Object.values(plain)) {
      const page = await read(`/api/h/${h.id}/sessions/${record.sessionId}`);
      expect([record.id, page.status]).toEqual([record.id, 200]);
    }
  }, 60_000);

  test("without the harness's content, a decision's row says why by the request's own mark, and the inbox by the whole check", async () => {
    const svc = await home.service("no-content", [h.id], { permissions: ["home.read"] });
    const get = async (record: PendingApproval) =>
      JSON.parse(
        (await read(`/api/v1/decisions/${h.id}/decision/${record.id}`, svc.secret)).text,
      ) as Row;
    const stamped = await get(kept["marked after notes"] as PendingApproval);
    expect([stamped["inputWithheld"], stamped["hidden"]]).toEqual([true, ["people"]]);
    expect("inputHash" in stamped).toBe(false);
    for (const record of [released["of a marked run"], plain["of a run with no mark"]]) {
      const row = await get(record as PendingApproval);
      expect(row["inputWithheld"]).toBe(true);
      expect("hidden" in row || "input" in row || "inputHash" in row).toBe(false);
    }
    // Nor does the inbox hold a digest of any input it does not show.
    const inbox = JSON.parse((await read("/api/approvals", svc.secret)).text) as Row;
    const rows = inbox["approvals"] as Row[];
    expect(rows.length).toBeGreaterThan(3);
    expect(new Set(rows.map((each) => each["inputHash"]))).toEqual(new Set([""]));
    const itemOf = async (record: PendingApproval | undefined) => {
      const path = `/api/v1/attention/${itemRef(h, record?.id as string)}`;
      const item = JSON.parse((await read(path, svc.secret)).text) as Row;
      const choices = (item["choices"] as Row[]).map((choice) => choice["id"]);
      return [item["bodyWithheld"], item["hidden"], choices.includes("grant-always")];
    };
    expect(await itemOf(released["of a marked run"])).toEqual([true, ["people"], false]);
    expect(await itemOf(kept["parked before its conversation used notes"])).toEqual([
      true,
      ["people"],
      false,
    ]);
    expect(await itemOf(plain["of a run with no mark"])).toEqual([true, undefined, true]);
  });

  test("a rule is made from none of them, whatever pattern is guessed", async () => {
    const owner = createPendingApprovalStore({ rootDir: sessionsOf(h.dir) });
    const used = conversation(h.dir);
    const about = conversation(h.dir);
    await touch(h.dir, used);
    await mark(h.dir, about);
    for (const record of [
      await parked(h.dir, conversation(h.dir), STAMPED),
      await parked(h.dir, used),
      await parked(h.dir, about),
    ]) {
      const decided = await owner.decide(
        record.id,
        { choice: "grant", actor: {} },
        { authorize: async () => ({ ok: true }) },
      );
      expect(decided.outcome).toBe("decided");
      const { path } = record.input as { readonly path: string };
      const answers = [];
      for (const pattern of [`Write(${path})`, "Write(notes/another.md)", "Write"]) {
        const res = await home.call("POST", `/api/v1/harnesses/${h.id}/standing-rules`, {
          body: { tool: "Write", pattern, derivedFrom: record.id, reason: "other" },
        });
        answers.push([res.status, res.body]);
      }
      expect(answers[0]).toMatchObject([422, { error: { reason: "derived_from" } }]);
      expect(answers[1]).toEqual(answers[0] as never);
      expect(answers[2]).toEqual(answers[0] as never);
    }
    const rules = await read(`/api/v1/harnesses/${h.id}/standing-rules`);
    expect(rules.text).not.toContain(CANARY);
    // Nor for a caller the request is released to: every reader of the harness reads a rule.
    const marked = await parked(h.dir, conversation(h.dir), STAMPED);
    await owner.decide(
      marked.id,
      { choice: "grant", actor: {} },
      { authorize: async () => ({ ok: true }) },
    );
    allow = true;
    try {
      const { path } = marked.input as { readonly path: string };
      for (const pattern of [`Write(${path})`, "Write(notes/another.md)"]) {
        const res = await home.call("POST", `/api/v1/harnesses/${h.id}/standing-rules`, {
          body: { tool: "Write", pattern, derivedFrom: marked.id, reason: "other" },
        });
        expect([res.status, res.body]).toMatchObject([422, { error: { reason: "derived_from" } }]);
      }
    } finally {
      allow = false;
    }
    expect((await read(`/api/v1/harnesses/${h.id}/standing-rules`)).text).not.toContain(CANARY);
  }, 30_000);
});

describe("an unreleased owner decides a request whose input is withheld", () => {
  let h: Harness;
  let used: Talk;
  beforeAll(async () => {
    h = await home.harness("requests-decided");
    used = conversation(h.dir);
    await touch(h.dir, used);
  }, 60_000);

  const post = async (path: string, body: unknown): Promise<Row> => {
    const res = await home.call("POST", path, { body });
    const text = JSON.stringify(res.body);
    expect([path, res.status, text.includes(CANARY)]).toEqual([path, 200, false]);
    return res.body;
  };
  const decisionOf = (record: PendingApproval, verb: string): string =>
    `/api/v1/decisions/${h.id}/decision/${record.id}/${verb}`;
  const WITHHELD = { inputWithheld: true, hidden: ["people"] };
  const stateOf = (record: PendingApproval) =>
    foldApprovals(h.dir).approvals.find((each) => each.id === record.id);

  /** Each kind of request an unreleased owner reads no input of. */
  const KINDS: ReadonlyArray<readonly [string, () => Promise<PendingApproval>]> = [
    ["marked", () => parked(h.dir, used, STAMPED)],
    [
      "of a marked run",
      async () => {
        const about = conversation(h.dir);
        await mark(h.dir, about);
        return parked(h.dir, about);
      },
    ],
    ["parked before its conversation used notes", () => parked(h.dir, used)],
  ];
  const expectWithheld = (row: unknown, state: string, more: Row = {}): void => {
    expect(row).toMatchObject({ ...WITHHELD, state, ...more });
    for (const field of ["input", "inputHash", "sensitivity"]) {
      expect([field, field in (row as Row)]).toEqual([field, false]);
    }
  };

  for (const [kind, park] of KINDS) {
    test(`${kind}: refused through the API, Home's own route and the inbox, and no answer holds its input`, async () => {
      const [first, second, third] = [await park(), await park(), await park()];
      const denied = await post(decisionOf(first, "resolve"), { choice: "deny" });
      expectWithheld(denied["decision"], "denied");
      const old = await post(`/api/h/${h.id}/approvals/${second.id}/deny`, {});
      expectWithheld(old["approval"], "denied");
      const through = await post(
        `/api/v1/harnesses/${h.id}/attention/${itemRef(h, third.id)}/resolve`,
        { choice: "deny" },
      );
      for (const record of [first, second, third]) {
        expect(stateOf(record)).toMatchObject({ decision: "deny" });
        for (const answer of [denied, old, through]) {
          expect(JSON.stringify(answer)).not.toContain(record.inputHash);
        }
        const item = await read(`/api/v1/attention/${itemRef(h, record.id)}`);
        expect([item.status, item.text.includes(CANARY)]).toEqual([200, false]);
      }
    }, 30_000);

    test(`${kind}: asked again, the fresh request is withheld too; put off, it still is`, async () => {
      const record = await park();
      const again = await post(decisionOf(record, "supersede"), { reason: "other" });
      expectWithheld(again["decision"], "superseded");
      expectWithheld(again["fresh"], "pending");
      const fresh = stateOf({ ...record, id: (again["fresh"] as Row)["id"] as string });
      expect(fresh?.sensitivity).toBe(record.sensitivity);
      const until = new Date(Date.now() + 86_400_000).toISOString();
      const deferred = await post(decisionOf(fresh as PendingApproval, "defer"), {
        until,
        reason: "scheduled",
      });
      expectWithheld(deferred["decision"], "pending", { deferredUntil: until });
    }, 30_000);
  }

  test("any other request's answers hold its input and its digest", async () => {
    const [first, second, third] = [
      await parked(h.dir, conversation(h.dir)),
      await parked(h.dir, conversation(h.dir)),
      await parked(h.dir, conversation(h.dir)),
    ];
    const send = async (path: string, body: unknown): Promise<Row> =>
      (await home.call("POST", path, { body })).body;
    const denied = await send(decisionOf(first, "resolve"), { choice: "deny" });
    const old = await send(`/api/h/${h.id}/approvals/${second.id}/deny`, {});
    const again = await send(decisionOf(third, "supersede"), { reason: "other" });
    for (const [row, { input, inputHash }] of [
      [denied["decision"], first],
      [old["approval"], second],
      [again["decision"], third],
      [again["fresh"], third],
    ] as const) {
      expect(row).toMatchObject({ input, inputHash } as Row);
      expect("inputWithheld" in (row as Row) || "hidden" in (row as Row)).toBe(false);
    }
  }, 30_000);

  test("the inbox offers to allow it once or refuse it, never to allow it from now on", async () => {
    const offered = async (record: PendingApproval) => {
      const item = JSON.parse((await read(`/api/v1/attention/${itemRef(h, record.id)}`)).text);
      return (item.choices as Row[]).map((choice) => choice["id"]);
    };
    const marked = await parked(h.dir, conversation(h.dir), STAMPED);
    expect(await offered(marked)).toEqual(["grant", "deny"]);
    expect(await offered(await parked(h.dir, used))).toEqual(["grant", "deny"]);
    expect(await offered(await parked(h.dir, conversation(h.dir)))).toEqual([
      "grant",
      "deny",
      "grant-always",
      "grant-propose",
    ]);
    const before = readFileSync(join(sessionsOf(h.dir), "approvals.jsonl"), "utf8");
    for (const choice of ["grant-always", "grant-propose"]) {
      const res = await home.call(
        "POST",
        `/api/v1/harnesses/${h.id}/attention/${itemRef(h, marked.id)}/resolve`,
        { body: { choice } },
      );
      expect([choice, res.status]).toEqual([choice, 409]);
    }
    expect(readFileSync(join(sessionsOf(h.dir), "approvals.jsonl"), "utf8")).toBe(before);
  }, 30_000);

  test("its event is sent, with its id and none of its words", async () => {
    const controller = new AbortController();
    const res = await fetch(`${home.t.base}/api/v1/harnesses/${h.id}/events`, {
      headers: bearer(home.session),
      signal: controller.signal,
    });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const record = await parked(h.dir, used, STAMPED);
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes(record.id)) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    controller.abort();
    await reader.cancel().catch(() => undefined);
    expect(text).toContain("event: decision.opened");
    expect(text).toContain(record.id);
    expect(text).not.toContain(CANARY);
  }, 30_000);
});

test.skipIf(!FILE_MODES)(
  "while the people records can't be read, every request of the harness is found with its input withheld",
  async () => {
    const h = await home.harness("requests-unread");
    const [one, other] = [conversation(h.dir), conversation(h.dir)];
    await touch(h.dir, one);
    const [marked, plain] = [await parked(h.dir, other, STAMPED), await parked(h.dir, other)];
    chmodSync(touchedFile(h.dir), 0o000);
    try {
      await expectServed(h, marked, false);
      await expectServed(h, plain, false);
      const denied = await home.call(
        "POST",
        `/api/v1/decisions/${h.id}/decision/${marked.id}/resolve`,
        { body: { choice: "deny" } },
      );
      expect([denied.status, JSON.stringify(denied.body).includes(CANARY)]).toEqual([200, false]);
    } finally {
      chmodSync(touchedFile(h.dir), 0o600);
    }
  },
  30_000,
);

test("with every people record gone, a request's own mark still withholds it, and no other's", async () => {
  const h = await home.harness("requests-gone");
  const used = conversation(h.dir);
  await touch(h.dir, used);
  const [marked, plain] = [
    await parked(h.dir, used, STAMPED),
    await parked(h.dir, conversation(h.dir)),
  ];
  rmSync(join(touchedFile(h.dir), ".."), { recursive: true });
  rmSync(join(h.dir, ".crewhaus", "sessions", PEOPLE_MARKER));
  await expectServed(h, marked, false);
  await expectServed(h, plain, true);
}, 30_000);

describe("what the check reads", () => {
  const HRN = "hrn_0000000000000001";
  /** Dependencies that count each check built, and each read of the touched records. */
  function counting() {
    const root = scratch();
    const seen = { models: 0, records: 0 };
    const deps: PeopleMarkDeps = {
      get hangarRoot() {
        seen.models += 1;
        return root;
      },
      now: Date.now,
      readTouched: (...args) => {
        seen.records += 1;
        return readTouchedSessions(...args);
      },
    };
    return { deps, seen, root };
  }

  test("an attention list builds one check for all its requests and reviews, with the content or without", async () => {
    const dir = scratch();
    const used = conversation(dir);
    await touch(dir, used);
    for (const talk of [used, conversation(dir), conversation(dir)]) await parked(dir, talk);
    const review = ["a", "b"].map((id) => ({
      schemaVersion: 1,
      id: `rev_rater_disagreement_${id}`,
      kind: "rater_disagreement",
      status: "open",
      ts: AT,
      sourceRef: { sessionId: used.session, turn: 1 },
      context: CANARY,
    }));
    mkdirSync(join(dir, ".crewhaus", "review"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "review", "queue.jsonl"),
      review.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
    );
    const one = counting();
    peopleMarksOf(one.deps, systemAccess("test"), HRN, dir).ranFor(used.run, new Map());
    expect(one.seen.models).toBeGreaterThan(0);
    expect(one.seen.records).toBe(1);

    for (const content of [true, false]) {
      const { deps, seen, root } = counting();
      const shown = peopleShownOf(deps, systemAccess("test"));
      const asked = { sessions: 0, requests: 0 };
      const list = harnessAttentionOf(root, { id: HRN }, dir, Date.now(), content, undefined, {
        sessionShown: (session) => {
          asked.sessions += 1;
          return shown.session({ id: HRN, dir }, session);
        },
        requestShown: (request) => {
          asked.requests += 1;
          return shown.request({ id: HRN, dir }, request);
        },
      });
      expect(list.items.map(({ item }) => item.kind).sort()).toEqual([
        "permission",
        "permission",
        "permission",
        "review",
        "review",
      ]);
      // What a review quotes is asked of a content reader; whether a request is private, always.
      expect([content, asked.sessions > 1, asked.requests]).toEqual([content, content, 3]);
      expect([content, seen]).toEqual([content, one.seen]);
    }
  });

  test("decisions.list asks only about the requests it serves, newest first", async () => {
    const h = await home.harness("page");
    const at = (minutes: number) => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
    const ids: string[] = [];
    for (let n = 0; n < 6; n += 1) {
      const settled = n % 2 === 0 ? {} : { decision: "deny", decidedAt: at(n) };
      const over = { ...STAMPED, createdAt: at(n), ...settled } as Partial<PendingApproval>;
      ids.push((await parked(h.dir, conversation(h.dir), over)).id);
    }
    for (const [query, served] of [
      ["&state=pending&limit=2", [4, 2]],
      ["&limit=3", [5, 4, 3]],
      ["", [5, 4, 3, 2, 1, 0]],
    ] as const) {
      idsAsked.length = 0;
      const { text } = await read(`/api/v1/decisions?harness=${h.id}${query}`);
      const body = JSON.parse(text) as { items: Row[]; truncated?: Row };
      const wanted = served.map((n) => ids[n] as string);
      expect(body.items.map((item) => item["id"] as string)).toEqual(wanted);
      expect("truncated" in body).toBe(query !== "");
      expect([...new Set(idsAsked)].filter((id) => ids.includes(id))).toEqual(wanted);
    }
  });

  test("GET /api/approvals builds one check for a harness, and none for a reader without its content", async () => {
    const dir = scratch();
    const talk = conversation(dir);
    await touch(dir, conversation(dir));
    await parked(dir, talk);
    await parked(dir, talk);
    await parked(dir, talk, STAMPED);
    const harness = { id: HRN, dir, specName: "x" };
    for (const content of [true, false]) {
      const { deps, seen } = counting();
      const shown = requestShownOf(deps, systemAccess("test"));
      const { approvals } = approvalsInbox([harness], {
        showsContent: () => content,
        requestShown: (h, record) => shown(h, record),
      });
      expect(approvals.map((row) => row.hidden ?? "-").sort()).toEqual(["-", "-", ["people"]]);
      expect(seen.records).toBe(content ? 1 : 0);
      expect(seen.models > 0).toBe(content);
    }
    // With no check given, the request's own mark decides.
    const bare = approvalsInbox([harness]).approvals;
    expect(bare.filter((row) => row.inputWithheld === true)).toMatchObject([
      { input: null, inputHash: "", hidden: ["people"] },
    ]);
    expect(bare.filter((row) => JSON.stringify(row).includes(CANARY))).toHaveLength(2);
  });

  test("with no access no input is shown, and a request that names no run only where nothing is kept", async () => {
    const [plain, keeps] = [scratch(), scratch()];
    for (const dir of [plain, keeps]) conversation(dir);
    await touch(keeps, conversation(keeps));
    const { deps } = counting();
    const asked = (dir: string, access = systemAccess("test") as never) =>
      requestShownOf(deps, access)({ id: HRN, dir }, { id: "appr_00000000000000a1" });
    expect(asked(plain)).toBe(true);
    expect(asked(keeps)).toBe(false);
    expect(requestShownOf(deps, undefined)({ id: HRN, dir: plain }, { id: "x" })).toBe(false);
  });
});

describe("the requests file is opened by no inspect route", () => {
  const raw = (h: Harness, path: string) =>
    read(`/api/h/${h.id}/inspect/raw?path=${encodeURIComponent(path)}`);

  test("under its name in any case, as a rewrite's copy, through a link, and where the sessions folder was moved to", async () => {
    const h = await home.harness("requests-raw");
    writeFileSync(join(h.dir, ".env"), "CREWHAUS_SESSION_DIR=data/sessions\n");
    const moved = join(h.dir, "data", "sessions");
    mkdirSync(moved, { recursive: true });
    mkdirSync(sessionsOf(h.dir), { recursive: true });
    const names = ["approvals.jsonl", ".approvals.jsonl.x.tmp", "approvals.jsonl.bak"];
    const paths = [".crewhaus/sessions", "data/sessions"].flatMap((at) =>
      names.map((name) => `${at}/${name}`),
    );
    for (const path of paths) writeFileSync(join(h.dir, path), `{"input":"${CANARY}"}\n`);
    paths.push(".crewhaus/sessions/APPROVALS.JSONL");
    if (process.platform !== "win32") {
      symlinkSync(join(moved, "approvals.jsonl"), join(h.dir, ".crewhaus", "notes.txt"));
      paths.push(".crewhaus/notes.txt");
    }
    for (const path of paths) {
      const res = await raw(h, path);
      expect([path, res.status, res.text.includes(CANARY)]).toEqual([path, 403, false]);
    }
    const listing = await raw(h, ".crewhaus/sessions");
    expect(listing.status).toBe(200);
    const { excludedHere } = JSON.parse(listing.text) as { excludedHere: unknown };
    expect(JSON.stringify(excludedHere)).toContain("approvals.jsonl");
  }, 30_000);
});
