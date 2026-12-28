/**
 * `invoke`: one read of the versioned API in process, for a member Home already knows. It
 * serves reads and nothing else, decided on the access records as they stand at that read;
 * nothing about a person is in an answer, whoever asks; and what it answers is masked like
 * any other answer.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { openAccess } from "@crewhaus/access-control";
import { OPERATIONS, mintRunId } from "@crewhaus/control-contract";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { currentRequestAccess } from "../access";
import { HOME_CORE } from "./areas";
import type { V1Context, V1Deps, V1Handler } from "./context";
import { HOME_HANDLERS } from "./home";
import { OPERATION_BY_ID } from "./match";
import { INVOKABLE_POSTS, createV1Router, matchOf, notARead } from "./router";

type Handlers = Record<string, V1Handler>;
const spends = (HOME_HANDLERS as Handlers)["home.spend"] as V1Handler;
const core = HOME_CORE.handlers as Handlers;
const healths = core["harnesses.health"] as V1Handler;
/** What `harnesses.health` answers instead of the truth, when a test says so. */
let health: ((ctx: V1Context) => { body: unknown; scrubDir?: string }) | undefined;
let lent: V1Context | undefined;

let home: V1Home;
let a: { id: string; dir: string };
let b: { id: string; dir: string };

/** Built from parts: no credential-shaped literal is committed. */
const VALUE = ["Zt4", "mQ8w", "Rv2N", "x6Lp"].join("");
const PERSON = `home/person/${"psn_01jc0000000000000000000001"}`;

beforeAll(async () => {
  // Handlers are read where Home starts: this one lends the context of whoever asks.
  (HOME_HANDLERS as Handlers)["home.spend"] = async (ctx) => {
    lent = ctx;
    return await spends(ctx);
  };
  core["harnesses.health"] = async (ctx) =>
    health === undefined ? await healths(ctx) : { status: 200, ...health(ctx) };
  // A people domain that releases everything to everyone it is asked about.
  home = await v1Home({ domains: { people: () => ({ allow: true, grant: "people" }) } });
  a = await home.harness("alpha", { envLines: [`EDGE_SECRET=${VALUE}`] });
  b = await home.harness("bravo");
}, 60_000);

afterAll(async () => {
  (HOME_HANDLERS as Handlers)["home.spend"] = spends;
  core["harnesses.health"] = healths;
  await home?.t.stop();
});

/** `invoke` as the caller with this secret (the owner by default). */
async function as(secret?: string): Promise<V1Context["invoke"]> {
  lent = undefined;
  const res = await home.call("GET", "/api/v1/spend", secret !== undefined ? { secret } : {});
  expect(res.status).toBe(200);
  return (lent as unknown as V1Context).invoke;
}
const read = (operation: string, params: Record<string, string> = {}, more = {}) => ({
  operation,
  params,
  withholdPeople: true as const,
  ...more,
});

describe("what it serves", () => {
  test("a read answers as the same request does", async () => {
    const invoke = await as();
    for (const [operation, path] of [
      ["harnesses.get", `/api/v1/harnesses/${a.id}`],
      ["specs.get", `/api/v1/harnesses/${a.id}/spec`],
      ["runs.list", `/api/v1/harnesses/${a.id}/runs`],
    ] as const) {
      const answer = await invoke(read(operation, { h: a.id }));
      const asked = await home.call("GET", path);
      expect([operation, asked.status]).toEqual([operation, 200]);
      expect(answer).toMatchObject({ ok: true, status: 200 });
      const {
        snapshotAt: _was,
        asOf: _then,
        ...inProcess
      } = (answer as { body: object }).body as Record<string, unknown>;
      const { snapshotAt: _is, asOf: _now, ...onTheWire } = asked.body;
      expect(inProcess).toEqual(onTheWire);
    }
  });

  test("a ref is its three segments, and the row has to be the one named", async () => {
    const invoke = await as();
    const about = `home/harness/${a.id}`;
    expect(await invoke(read("refs.resolve", { ref: about }))).toMatchObject({ ok: true });
    const op = OPERATION_BY_ID.get("runs.get");
    if (op === undefined) throw new Error("runs.get");
    const run = mintRunId();
    expect(matchOf(op, { run })?.segments).toEqual(["api", "v1", "runs", run]);
    for (const [why, params] of [
      ["missing", {}],
      ["left over", { run, h: a.id }],
      ["two segments", { run: `${run}/inspect` }],
      ["not a run", { run: "alpha" }],
      ["climbing", { run: ".." }],
      ["empty", { run: "" }],
    ] as const) {
      expect([why, matchOf(op, params)]).toEqual([why, undefined]);
      expect([why, await invoke(read("runs.get", params))]).toMatchObject([
        why,
        { ok: false, status: 400, reason: "params" },
      ]);
    }
  });

  test("a query it does not take, and a body it does not take, are refused", async () => {
    const invoke = await as();
    expect(
      await invoke(read("runs.list", { h: a.id }, { query: { limit: "2", sort: "name" } })),
    ).toMatchObject({ ok: false, status: 400, reason: "unknown_fields" });
    expect(await invoke(read("search.query", {}, { body: { q: "x", raw: true } }))).toMatchObject({
      ok: false,
      status: 400,
      reason: "unknown_fields",
    });
    expect(await invoke(read("search.query", {}, { body: { q: "alpha" } }))).toMatchObject({
      ok: true,
    });
  });

  test("a read said to be about one harness is about no other", async () => {
    const invoke = await as();
    const here = { onlyHarness: a.id };
    expect(await invoke(read("harnesses.get", { h: a.id }, here))).toMatchObject({ ok: true });
    expect(await invoke(read("harnesses.get", { h: b.id }, here))).toMatchObject({
      ok: false,
      status: 404,
      reason: "other_harness",
    });
  });
});

describe("what it never serves", () => {
  const written = (): number => {
    const dir = join(a.dir, ".crewhaus", "run", "control", "commands");
    try {
      return readdirSync(dir).length;
    } catch {
      return 0;
    }
  };

  test("every operation that writes a receipt is refused, and nothing runs", async () => {
    const invoke = await as();
    const before = written();
    const writing = OPERATIONS.filter((op) => op.receipt !== "none");
    expect(writing.length).toBeGreaterThan(60);
    for (const { id } of writing) {
      expect([id, await invoke(read(id, { h: a.id }))]).toMatchObject([
        id,
        { ok: false, status: 403, reason: "writes_receipt" },
      ]);
    }
    expect(written()).toBe(before);
  });

  test("one that writes no receipt and is no read is refused with its reason", async () => {
    const invoke = await as();
    for (const [operation, reason] of [
      ["access.scopedTokens.mint", "no_permission_of_its_own"],
      ["auth.refresh", "no_permission_of_its_own"],
      ["me.get", "no_permission_of_its_own"],
      ["runs.events", "streams"],
      ["authority.preview", "not_a_read"],
      ["assistant.ask", "not_a_read"],
      ["nothing.here", "no_operation"],
    ] as const) {
      expect([operation, await invoke(read(operation))]).toMatchObject([
        operation,
        { ok: false, reason },
      ]);
    }
    // What is left is GET rows, and one POST by name.
    const served = OPERATIONS.filter((op) => notARead(op) === undefined);
    expect(served.filter((op) => op.method !== "GET").map((op) => op.id)).toEqual([
      ...INVOKABLE_POSTS,
    ]);
  });

  test("what the caller may not read, it is not read for them", async () => {
    const olga = await home.member("Olga", "operator", { scope: `harness:${a.id}` });
    const invoke = await as(olga.secret);
    expect(await invoke(read("harnesses.get", { h: a.id }))).toMatchObject({ ok: true });
    expect(await invoke(read("harnesses.get", { h: b.id }))).toMatchObject({
      ok: false,
      status: 403,
      reason: "permission",
    });
    expect(await invoke(read("exports.list", { h: a.id }))).toMatchObject({
      ok: false,
      status: 403,
      reason: "permission",
    });
  });

  test("a grant revoked between two reads refuses the second", async () => {
    const rae = await home.member("Rae", "viewer", { scope: `harness:${a.id}` });
    const invoke = await as(rae.secret);
    expect(await invoke(read("harnesses.get", { h: a.id }))).toMatchObject({ ok: true });
    const revoked = await openAccess(home.t.hangarRoot).revoke(
      { principal: home.owner },
      rae.grant,
    );
    expect(revoked.ok).toBe(true);
    expect(await invoke(read("harnesses.get", { h: a.id }))).toMatchObject({
      ok: false,
      status: 403,
      reason: "permission",
    });
  });

  test("a Home that lends no view of its access records serves no read", async () => {
    const same = (text: string): string => text;
    const router = createV1Router({
      onWarn: () => undefined,
      fleetScrub: () => same,
    } as unknown as V1Deps);
    const caller = { principal: home.owner, actor: null, via: "bootstrap" } as const;
    expect(await router.invoke({ caller, ...read("harnesses.get", { h: a.id }) })).toMatchObject({
      ok: false,
      status: 503,
      reason: "no_view",
    });
  });
});

describe("what its answers leave out", () => {
  test("an item about a person, for the owner too", async () => {
    const item = { ref: PERSON, sensitivity: "people", name: "PEOPLE-CANARY" };
    health = () => ({ body: { harness: a.id, items: [item, { ref: "kept" }] } });
    try {
      // The handler's own answer does hold the planted item.
      const asked = await home.call("GET", `/api/v1/harnesses/${a.id}/health`);
      expect(JSON.stringify(asked.body)).toContain("PEOPLE-CANARY");
      const invoke = await as();
      const answer = await invoke(read("harnesses.health", { h: a.id }));
      expect(answer).toMatchObject({
        ok: true,
        body: { items: [{ ref: "kept" }], hidden: ["people"] },
      });
      expect(JSON.stringify(answer)).not.toContain("PEOPLE-CANARY");
    } finally {
      health = undefined;
    }
  });

  test("a handler that asks whether a person's record is released hears no", async () => {
    const heard: unknown[] = [];
    health = ({ access }) => {
      heard.push([
        access.peopleAllowed({ ref: PERSON }),
        access.authorize("people.derived.read").allow,
        currentRequestAccess()?.peopleAllowed({ ref: PERSON }),
      ]);
      return { body: { harness: a.id } };
    };
    try {
      await home.call("GET", `/api/v1/harnesses/${a.id}/health`);
      const invoke = await as();
      expect(await invoke(read("harnesses.health", { h: a.id }))).toMatchObject({ ok: true });
    } finally {
      health = undefined;
    }
    // Over the wire the domain decides; in process, nobody is released to.
    expect(heard).toEqual([
      [true, true, true],
      [false, false, false],
    ]);
  });

  test("Home's computer, to a caller who does not manage its settings, and nothing beside it", async () => {
    const paused = await home.call("POST", `/api/v1/harnesses/${a.id}/controls/pause`, {
      body: {},
    });
    const { receipt } = paused.body as { receipt: { id: string } };
    const olga = await home.member("Olga2", "operator", { scope: `harness:${a.id}` });
    const theirs = { executor: { host: "prod-db.example" } };
    health = () => ({ body: { harness: a.id, receipt, item: theirs } });
    try {
      for (const [secret, host] of [
        [olga.secret, "this Home's computer"],
        [undefined, hostname()],
      ] as const) {
        const invoke = await as(secret);
        for (const [operation, params] of [
          ["harnesses.health", { h: a.id }],
          ["commands.get", { cmd: receipt.id }],
          ["commands.list", { h: a.id }],
        ] as const) {
          const answer = await invoke(read(operation, params));
          expect([operation, answer.ok]).toEqual([operation, true]);
          const text = JSON.stringify(answer);
          expect([operation, host, text.includes(`"host":"${host}"`)]).toEqual([
            operation,
            host,
            true,
          ]);
          if (secret !== undefined) expect(text).not.toContain(hostname());
          if (operation === "harnesses.health") {
            expect(answer).toMatchObject({ body: { item: theirs } });
          }
        }
      }
    } finally {
      health = undefined;
    }
  });

  test("a credential, by its name and by its value", async () => {
    health = () => ({
      body: { harness: a.id, api_key: "anything", recovery: `it said ${VALUE}` },
      scrubDir: a.dir,
    });
    try {
      const invoke = await as();
      const answer = await invoke(read("harnesses.health", { h: a.id }));
      expect(answer).toMatchObject({ ok: true, body: { api_key: "[redacted]" } });
      expect(JSON.stringify(answer)).not.toContain(VALUE);
    } finally {
      health = undefined;
    }
  });
});
