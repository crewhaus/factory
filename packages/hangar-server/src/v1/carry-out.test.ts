/**
 * `carryOut`: one operation a member confirmed, through the router's own checks and its
 * ordinary handler, as that member. It serves the few operations a rule can name, on the one
 * harness the plan is about, and nobody but `assistant.act` is handed it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openAccess } from "@crewhaus/access-control";
import { type CommandReceipt, OPERATIONS, mintId, mintRunId } from "@crewhaus/control-contract";
import { ASSISTANT_ELIGIBLE } from "@crewhaus/control-contract/delegation";
import { append, controlPaths, runsLedger } from "@crewhaus/control-records";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { HOME_AREAS } from "./areas";
import type { CarryOut, V1Context, V1Deps, V1Handler } from "./context";
import { createV1Router } from "./router";

type Handlers = Record<string, V1Handler>;
let home: V1Home;
let a: { id: string; dir: string };
let b: { id: string; dir: string };
let lent: V1Context | undefined;
/** Every operation whose handler ran, and those that were handed `carryOut`. */
const ran: string[] = [];
const handed = new Set<string>();
const originals = HOME_AREAS.map((area) => ({ ...(area.handlers as Handlers | undefined) }));

beforeAll(async () => {
  // Handlers are read where Home starts: each says that it ran, and what it was handed.
  for (const area of HOME_AREAS) {
    const own = (area.handlers ?? {}) as Handlers;
    for (const [id, handler] of Object.entries(own)) {
      own[id] = async (ctx) => {
        ran.push(id);
        if (ctx.carryOut !== undefined) handed.add(id);
        if (id === "assistant.act") lent = ctx;
        return await handler(ctx);
      };
    }
  }
  home = await v1Home();
  a = await home.harness("alpha");
  b = await home.harness("bravo");
}, 60_000);

afterAll(async () => {
  HOME_AREAS.forEach((area, i) => Object.assign(area.handlers ?? {}, originals[i]));
  await home?.t.stop();
});

const rule = mintId("rule");
const authority = { kind: "assistant-rule", rule, revision: 3 } as const;
let sent = 0;

/** `carryOut` as the caller with this secret (the owner by default). */
async function as(secret?: string) {
  lent = undefined;
  // It answers 501, since no release lets the assistant act: only its context is wanted.
  const res = await home.call("POST", `/api/v1/assistant/turns/${mintId("cnv")}/act`, {
    body: { plan: 1, planDigest: "0".repeat(64) },
    ...(secret !== undefined ? { secret } : {}),
  });
  expect(res.status).toBe(501);
  const carryOut = (lent as unknown as V1Context).carryOut as NonNullable<V1Context["carryOut"]>;
  ran.splice(0);
  return (operation: string, over: Partial<CarryOut> = {}) => {
    sent += 1;
    return carryOut({
      operation,
      params: { h: a.id },
      body: {},
      authority,
      onlyHarness: a.id,
      idempotency: `test:${sent}`,
      ...over,
    });
  };
}
const receiptOf = async (id: string | undefined): Promise<CommandReceipt> => {
  const res = await home.call("GET", `/api/v1/commands/${id}`);
  expect(res.status).toBe(200);
  return res.body as unknown as CommandReceipt;
};

describe("what it runs", () => {
  test("an operation as the member, its receipt naming them and the rule", async () => {
    const olga = await home.member("Olga", "operator", { scope: `harness:${a.id}` });
    const carryOut = await as(olga.secret);
    const answer = await carryOut("controls.pause", { idempotency: "cmd_x:0" });
    expect(answer).toEqual({
      status: 200,
      receipt: { id: expect.any(String), state: "succeeded", effects: expect.any(Array) },
    });
    const receipt = await receiptOf(answer.receipt?.id);
    expect(receipt).toMatchObject({
      kind: "controls.pause",
      actor: olga.principal,
      credentialRef: olga.credential,
      via: "sdk",
      authority,
    });
    // The same button pressed by hand names no rule.
    const byHand = await home.call("POST", `/api/v1/harnesses/${a.id}/controls/pause`, {
      body: {},
      secret: olga.secret,
    });
    expect((byHand.body["receipt"] as CommandReceipt).authority).toBeUndefined();
    // The same idempotency value again is the same command.
    expect((await carryOut("controls.pause", { idempotency: "cmd_x:0" })).receipt?.id).toBe(
      receipt.id,
    );
  });

  test("one refused before a receipt was written answers why and nothing else", async () => {
    const carryOut = await as();
    const run = mintRunId();
    append(runsLedger(a.dir), {
      id: run,
      state: "running",
      at: new Date().toISOString(),
      trigger: { kind: "manual" },
    });
    append(runsLedger(a.dir), { id: run, state: "succeeded", at: new Date().toISOString() });
    // A run that ended well is not started again.
    const answer = await carryOut("runs.retry", { params: { run } });
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(Object.keys(answer).sort()).toEqual(["refused", "status"]);
    expect(ran).toEqual(["runs.retry"]);
  });

  test("resuming settles no decision: a run that waits for one is refused", async () => {
    const carryOut = await as();
    const run = mintRunId();
    const sessionId = "sess_00000000000000ca";
    const at = new Date().toISOString();
    const by = { by: home.owner };
    for (const state of ["queued", "preparing", "running", "waiting-for-approval"]) {
      append(runsLedger(a.dir), { id: run, state, at, trigger: { kind: "api" }, ...by });
    }
    const inputs = join(a.dir, controlPaths(a.dir).inputsDir);
    mkdirSync(inputs, { recursive: true });
    const input = JSON.stringify({ v: 1, run, input: "x" });
    writeFileSync(join(inputs, `${run}.json`), input, { mode: 0o600 });
    const sessions = join(a.dir, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    const approval = {
      id: "appr_0123456789abcdef",
      toolName: "SendMessage",
      inputHash: "hash-carry",
      input: {},
      runId: run,
      sessionId,
      surface: "daemon",
      createdAt: at,
    };
    writeFileSync(join(sessions, "approvals.jsonl"), `${JSON.stringify(approval)}\n`);
    expect(await carryOut("runs.resume", { params: { run } })).toEqual({
      status: 409,
      refused: { code: "conflict", reason: "decision_pending" },
    });
  });
});

describe("what it never runs", () => {
  test("every operation no rule can name, and no handler runs for one", async () => {
    const carryOut = await as();
    const others = OPERATIONS.filter((op) => !Object.hasOwn(ASSISTANT_ELIGIBLE, op.id));
    expect(others.length).toBeGreaterThan(150);
    for (const { id } of others) {
      expect([id, await carryOut(id)]).toEqual([
        id,
        { status: 403, refused: { code: "forbidden", reason: "not_eligible" } },
      ]);
    }
    for (const id of ["graphs.resume", "constructor", ""]) {
      expect((await carryOut(id)).refused?.reason).toBe("not_eligible");
    }
    expect(ran).toEqual([]);
  });

  test("anything under another kind of rule", async () => {
    const carryOut = await as();
    const answer = await carryOut("controls.pause", {
      authority: { kind: "delegation", rule, revision: 1 },
    });
    expect(answer.refused?.reason).toBe("not_eligible");
    expect(ran).toEqual([]);
  });

  test("anything on another harness, also where the body names it", async () => {
    const carryOut = await as();
    const until = new Date(Date.now() + 86_400_000).toISOString();
    const ref = `home/attention/att_${"0".repeat(26)}`;
    for (const [operation, over] of [
      ["controls.pause", { params: { h: b.id } }],
      ["controls.pause", { params: { h: "bravo" } }],
      ["attention.snooze", { params: { ref }, body: { harness: b.id, until } }],
      ["attention.snooze", { params: { ref }, body: { harness: "bravo", until } }],
      ["attention.snooze", { params: { ref }, body: { until } }],
    ] as const) {
      expect([operation, await carryOut(operation, over)]).toEqual([
        operation,
        { status: 404, refused: { code: "not_found", reason: "other_harness" } },
      ]);
    }
    expect(ran).toEqual([]);
    // On its own harness the snooze reaches its handler, which finds no such item.
    const own = await carryOut("attention.snooze", {
      params: { ref },
      body: { harness: "alpha", until },
    });
    expect([own.status, ran]).toEqual([404, ["attention.snooze"]]);
  });

  test("values and a body the operation does not take", async () => {
    const carryOut = await as();
    expect((await carryOut("controls.pause", { params: {} })).refused?.reason).toBe("params");
    expect((await carryOut("controls.pause", { body: { force: true } })).refused?.reason).toBe(
      "unknown_fields",
    );
    expect(ran).toEqual([]);
  });

  test("what the member may not do now, though they could when their request came", async () => {
    const rae = await home.member("Rae", "operator", { scope: `harness:${a.id}` });
    const carryOut = await as(rae.secret);
    expect((await carryOut("controls.resume")).status).toBe(200);
    const revoked = await openAccess(home.t.hangarRoot).revoke(
      { principal: home.owner },
      rae.grant,
    );
    expect(revoked.ok).toBe(true);
    ran.splice(0);
    expect((await carryOut("controls.resume")).refused).toEqual({
      code: "forbidden",
      reason: "permission",
    });
    expect(ran).toEqual([]);
  });

  test("anything, while Home is in read-only mode", async () => {
    const carryOut = await as();
    const readOnly = (enabled: boolean) =>
      home.call("PUT", "/api/read-only", { body: { enabled } });
    expect((await readOnly(true)).status).toBe(200);
    ran.splice(0);
    try {
      expect(await carryOut("controls.pause")).toEqual({
        status: 403,
        refused: { code: "read_only", reason: "read_only" },
      });
      expect(ran).toEqual([]);
    } finally {
      await readOnly(false);
    }
    expect((await carryOut("controls.pause")).status).toBe(200);
  });

  test("anything, where Home lends no view of its access records", async () => {
    const same = (text: string): string => text;
    const router = createV1Router({
      onWarn: () => undefined,
      fleetScrub: () => same,
    } as unknown as V1Deps);
    const answer = await router.carryOut({
      caller: { principal: home.owner, actor: null, via: "bootstrap" } as never,
      operation: "controls.pause",
      params: { h: a.id },
      body: {},
      authority,
      onlyHarness: a.id,
      idempotency: "test",
    });
    expect(answer).toEqual({
      status: 503,
      refused: { code: "unavailable", reason: "no_view" },
    });
  });
});

test("only the handler of assistant.act is handed it", async () => {
  await as();
  let read = 0;
  for (const op of OPERATIONS) {
    if (op.method !== "GET" || "stream" in op) continue;
    const path = op.path.replace("{h}", a.id);
    if (path.includes("{")) continue;
    await home.call("GET", path);
    read += 1;
  }
  expect(read).toBeGreaterThan(50);
  for (const verb of ["pause", "resume"]) {
    await home.call("POST", `/api/v1/harnesses/${a.id}/controls/${verb}`, { body: {} });
  }
  // What it runs is not handed it either.
  await (await as())("controls.pause");
  expect(ran).toContain("controls.pause");
  expect([...handed]).toEqual(["assistant.act"]);
}, 60_000); // every read of a Home of its own
