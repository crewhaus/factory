/**
 * A plan the assistant proposed, from the question to its receipts: nothing runs before the
 * member confirms exactly the plan they read, once; each operation then runs as that member,
 * under the owner's rule, and the first that does not go through ends it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { openAccess } from "@crewhaus/access-control";
import { HOME_MODULE, mintId, mintRunId } from "@crewhaus/control-contract";
import { makeSeal } from "@crewhaus/control-contract/http";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import {
  append,
  controlPaths,
  delegationLogLedger,
  readDelegationLog,
  readPage,
  runsLedger,
  segmentRel,
} from "@crewhaus/control-records";
import { outcomeOf } from "@crewhaus/control-service";
import { createControlClient } from "@crewhaus/gateway-protocol/control-client";
import { openHangarRegistry } from "@crewhaus/harness-registry";
import {
  type Asked,
  type AssistantHome,
  aboutHarness,
  assistantHome,
  errorOf,
  planIn,
} from "../assistant/__test__/assistant-home";
import { plantRun } from "../assistant/__test__/redteam-cases";
import type { Step } from "../assistant/__test__/scripted-model";
import { makeFixtureHarness } from "../fixture";
import { HOME_CORE } from "./areas";
import type { V1Context, V1Handler } from "./context";
import { V1Error } from "./errors";
import { QUALITY_HANDLERS } from "./quality";
import { acceptedAnswer, submitCommand } from "./submit";

const TOKEN = ["stub", "control", "bearer", "for", "acts"].join("-");
const PAUSE = "controls.pause";
const RESUME = "controls.resume";
const DRAIN = "controls.drain";
const EVALS = "quality.evals.run";
const RETRY = "runs.retry";
const SNOOZE = "attention.snooze";

type Schema = { safeParse(value: unknown): { success: boolean; error?: unknown } };
const acted = (SCHEMAS as unknown as Record<string, Schema>)["assistantActed"] as Schema;

let home: AssistantHome;
/** How far ahead of this computer's clock Home's is. */
let ahead = 0;
let a: { id: string; dir: string };

/** Handlers are read where Home starts: these run a test's own step around the ordinary one. */
const handlers = {
  ...(HOME_CORE.handlers as Record<string, V1Handler>),
};
const wrapped = [PAUSE, RESUME, DRAIN];
const core = HOME_CORE.handlers as Record<string, V1Handler>;
const quality = QUALITY_HANDLERS as Record<string, V1Handler>;
const evalsRun = quality[EVALS] as V1Handler;
let ran: string[] = [];
let instead: ((ctx: V1Context) => Promise<void>) | undefined;
let after: ((ctx: V1Context) => Promise<void>) | undefined;
/** In place of an operation's ordinary handler. */
let replaced: V1Handler | undefined;
const jobs: { kind: string; argv: readonly string[]; needs: readonly string[] }[] = [];

beforeAll(async () => {
  for (const id of wrapped) {
    core[id] = async (ctx) => {
      ran.push(id);
      await instead?.(ctx);
      const answer = await (replaced ?? (handlers[id] as V1Handler))(ctx);
      await after?.(ctx);
      return answer;
    };
  }
  quality[EVALS] = async (ctx) =>
    evalsRun({
      ...ctx,
      deps: {
        ...ctx.deps,
        submitItemJob: (_entry, job) => {
          jobs.push(job);
          return { jobId: "job_1", state: "queued" } as never;
        },
      },
    });
  const fetch = (async () => new Response("{}", { status: 404 })) as unknown;
  home = await assistantHome({
    acts: true,
    now: () => Date.now() + ahead,
    controlClient: createControlClient({ fetch: fetch as typeof globalThis.fetch }),
  });
  a = await home.harness("alpha");
}, 120_000);

beforeEach(() => {
  ran = [];
  instead = undefined;
  after = undefined;
  replaced = undefined;
});

afterAll(async () => {
  for (const id of wrapped) core[id] = handlers[id] as V1Handler;
  quality[EVALS] = evalsRun;
  await home?.t.stop();
});

const acts = (...operations: (string | object)[]): Step => ({
  calls: [
    {
      name: "act",
      input: {
        operations: operations.map((one) => (typeof one === "string" ? { operation: one } : one)),
      },
    },
  ],
});

/** Ask, and have the model propose these operations. */
async function planned(
  operations: readonly (string | object)[],
  o: { about?: string; secret?: string } = {},
): Promise<Asked> {
  home.model.script(acts(...operations), "Shall I?");
  const answer = await home.ask(
    "Please do it.",
    o.about ?? aboutHarness(a.id),
    o.secret !== undefined ? { secret: o.secret } : {},
  );
  expect(answer.status).toBe(200);
  return answer;
}

let made = 0;
/** A harness of its own under a rule of its own. */
async function ruled(
  scope: Parameters<AssistantHome["allow"]>[1] = {},
  fixture: Parameters<AssistantHome["harness"]>[1] = {},
) {
  made += 1;
  const h = await home.harness(`ruled-${made}`, fixture);
  const rule = await home.allow([h.id], { operations: [PAUSE, RESUME, DRAIN], ...scope });
  return { ...h, rule, about: aboutHarness(h.id) };
}

/** Every file under a folder with its bytes. */
function treeOf(dir: string, rel = ""): Record<string, string> {
  return Object.fromEntries(
    readdirSync(join(dir, rel)).flatMap((name): [string, string][] => {
      const to = rel === "" ? name : `${rel}/${name}`;
      const at = statSync(join(dir, to));
      if (at.isDirectory()) return Object.entries(treeOf(dir, to));
      return at.isFile() ? [[to, readFileSync(join(dir, to), "base64")]] : [];
    }),
  );
}
const changed = (before: Record<string, string>, now: Record<string, string>): string[] =>
  [...new Set([...Object.keys(before), ...Object.keys(now)])]
    // When a token was last used is no act of the assistant's.
    .filter((path) => before[path] !== now[path] && path !== "access/usage.json")
    .sort();

const outcome = (res: Asked) => [res.status, errorOf(res)["reason"]];
const statesOf = (res: Asked) =>
  (res.body["operations"] as { operation: string; state: string }[]).map((one) => [
    one.operation,
    one.state,
  ]);
const receiptOf = async (cmd: string): Promise<Record<string, unknown>> => {
  const res = await home.call("GET", `/api/v1/commands/${cmd}`);
  expect(res.status).toBe(200);
  return res.body;
};
/** How a rule's uses ended, as its own lines say. */
const usesOf = (rule: string) => {
  const log = readDelegationLog(home.t.hangarRoot, { scope: "workspace" });
  return (log.state === "present" ? log.lines : [])
    .filter((line) => line.rule === rule && line.event !== "planned")
    .map(({ event, reason, cmd }) => ({ event, reason, cmd }));
};
const assistantOn = (enabled: boolean) =>
  home.settings(enabled ? { enabled, provider: "anthropic", dailyCapUsd: 100 } : { enabled });
const readOnly = (enabled: boolean) => home.call("PUT", "/api/read-only", { body: { enabled } });
/** Take a member's role on one harness down to a viewer's. */
async function madeViewer(
  h: { id: string },
  member: Awaited<ReturnType<AssistantHome["member"]>>,
): Promise<void> {
  const access = openAccess(home.t.hangarRoot);
  await access.grant(
    { principal: home.owner },
    { member: member.principal, role: "viewer", scope: `harness:${h.id}` },
  );
  await access.revoke({ principal: home.owner }, member.grant);
}

describe("a confirmed plan", () => {
  test("runs nothing before it is confirmed, then each operation as the member, under the rule", async () => {
    const h = await ruled();
    const olga = await home.member("Olga", "operator", { scope: `harness:${h.id}` });
    const [folder, root] = [treeOf(h.dir), treeOf(home.t.hangarRoot)];
    const answer = await planned([PAUSE, RESUME], { about: h.about, secret: olga.secret });
    expect(answer.body["kind"]).toBe("suggestion");
    expect(planIn(answer)).toMatchObject({
      plan: 1,
      rule: h.rule,
      revision: 1,
      operations: [
        {
          operation: PAUSE,
          title: "Pause new work",
          details: [{ label: "Harness" }],
          twin: `crewhaus daemon pause ${h.id}`,
        },
        { operation: RESUME },
      ],
      cannot: [],
    });
    expect(ran).toEqual([]);
    expect(changed(folder, treeOf(h.dir))).toEqual([]);
    expect(changed(root, treeOf(home.t.hangarRoot))).toEqual(["assistant/usage/000001.jsonl"]);

    const done = await home.confirm(answer, { secret: olga.secret });
    const parsed = acted.safeParse(done.body);
    expect([done.status, parsed.success, parsed.error]).toEqual([200, true, undefined]);
    expect(statesOf(done)).toEqual([
      [PAUSE, "done"],
      [RESUME, "done"],
    ]);
    expect(ran).toEqual([PAUSE, RESUME]);
    const authority = { kind: "assistant-rule", rule: h.rule, revision: 1 };
    const own = done.body["receipt"] as Record<string, unknown>;
    expect(own).toMatchObject({
      kind: "assistant.act",
      actor: olga.principal,
      target: `home/harness/${h.id}`,
      state: "succeeded",
      authority,
    });
    const digest = planIn(answer)?.planDigest;
    expect(own["effects"]).toMatchObject([
      { kind: "conversation", observed: answer.body["conversation"] },
      { kind: "plan", observed: digest },
      { kind: "operation", observed: PAUSE, status: "done", note: "done" },
      { kind: "operation", observed: RESUME, status: "done", note: "done" },
    ]);
    const [{ cmd }] = done.body["operations"] as [{ cmd: string }];
    expect(await receiptOf(cmd)).toMatchObject({
      kind: PAUSE,
      actor: olga.principal,
      via: own["via"],
      dedupeRef: expect.any(String),
      authority,
      state: "succeeded",
    });

    // The next question is answered knowing what came of it.
    home.model.script("It is open again.");
    const next = await home.ask("What did you do?", h.about, {
      secret: olga.secret,
      conversation: String(answer.body["conversation"]),
    });
    expect(next.status).toBe(200);
    expect(home.model.sent()).toContain("Pause new work: done. Resume new work: done.");
  });

  test("is confirmed once, by its number and digest, by the member who asked, where they asked", async () => {
    const h = await ruled();
    const olga = await home.member("Ola", "operator", { scope: `harness:${h.id}` });
    const pim = await home.member("Pim", "operator", { scope: `harness:${h.id}` });
    const own = await home.ownToken();
    const answer = await planned([PAUSE], { about: h.about, secret: olga.secret });
    const digest = String(planIn(answer)?.planDigest);
    const edited = `${digest.slice(0, -1)}${digest.endsWith("0") ? "1" : "0"}`;
    const { secret } = olga;
    const before = treeOf(h.dir);
    const root = treeOf(home.t.hangarRoot);
    expect(outcome(await home.confirm(answer, { secret, planDigest: edited }))).toEqual([
      409,
      "plan_changed",
    ]);
    expect(outcome(await home.confirm(answer, { secret, plan: 2 }))).toEqual([409, "plan_changed"]);
    // Another member, and another credential or session, has no such conversation.
    for (const other of [pim.secret, own, home.session]) {
      expect(outcome(await home.confirm(answer, { secret: other }))).toEqual([
        404,
        "conversation_gone",
      ]);
    }
    expect(outcome(await home.confirm(answer, { secret, conversation: mintId("cnv") }))).toEqual([
      404,
      "conversation_gone",
    ]);
    expect(changed(before, treeOf(h.dir))).toEqual([]);
    expect(changed(root, treeOf(home.t.hangarRoot))).toEqual([]);
    expect(statesOf(await home.confirm(answer, { secret }))).toEqual([[PAUSE, "done"]]);
    expect(outcome(await home.confirm(answer, { secret }))).toEqual([409, "plan_changed"]);
    expect(ran).toEqual([PAUSE]);
  });

  test("another question drops the plan that waited", async () => {
    const h = await ruled();
    const answer = await planned([PAUSE], { about: h.about });
    home.model.script("Never mind.");
    await home.ask("Wait, why?", h.about, { conversation: String(answer.body["conversation"]) });
    expect(outcome(await home.confirm(answer))).toEqual([409, "plan_changed"]);
    expect(ran).toEqual([]);
  });

  test("the same key again answers the first receipt, with the same states, and runs nothing", async () => {
    const h = await ruled();
    const answer = await planned([PAUSE, DRAIN, RESUME], { about: h.about });
    instead = async ({ op }) => {
      if (op.id === DRAIN) {
        throw new V1Error({ status: 409, code: "conflict", reason: "busy", message: "busy" });
      }
    };
    const key = "confirm-1";
    const first = await home.confirm(answer, { key });
    // The first that is refused ends the plan: what was to come after it does not run.
    expect(statesOf(first)).toEqual([
      [PAUSE, "done"],
      [DRAIN, "refused"],
      [RESUME, "not-run"],
    ]);
    expect((first.body["receipt"] as { state: string }).state).toBe("failed");
    expect(ran).toEqual([PAUSE, DRAIN]);
    instead = undefined;
    const again = await home.confirm(answer, { key });
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(again.body).toEqual(first.body);
    expect(ran).toEqual([PAUSE, DRAIN]);
    expect(outcome(await home.confirm(answer, { key: "confirm-2" }))).toEqual([
      409,
      "plan_changed",
    ]);
    // One that still runs answers with its receipt, and no operation yet.
    const other = await planned([PAUSE], { about: h.about });
    let repeat: Asked | undefined;
    let beside: Asked | undefined;
    instead = async () => {
      repeat = await home.confirm(other, { key: "confirm-3" });
      beside = await home.confirm(other, { key: "confirm-4" });
    };
    expect((await home.confirm(other, { key: "confirm-3" })).status).toBe(200);
    expect([repeat?.status, repeat?.body["operations"]]).toEqual([202, []]);
    expect(beside && outcome(beside)).toEqual([409, "turn_running"]);
    expect(ran.filter((id) => id === PAUSE)).toHaveLength(2);
  });
});

describe("what ended between the plan and its confirmation", () => {
  test("a rule turned off, and one turned on in its place: the plan no longer stands", async () => {
    const h = await ruled();
    const answer = await planned([PAUSE], { about: h.about });
    await home.forbid(h.rule);
    expect(outcome(await home.confirm(answer))).toEqual([409, "plan_changed"]);
    await home.allow([h.id], { operations: [PAUSE] });
    expect(outcome(await home.confirm(answer))).toEqual([409, "plan_changed"]);
    expect(ran).toEqual([]);
  });

  test("a rule that ended by its date", async () => {
    const h = await ruled({ days: 1 });
    const secret = await home.ownToken();
    ahead = 86_400_000 - 60_000;
    try {
      const answer = await planned([PAUSE], { about: h.about, secret });
      expect(planIn(answer)?.rule).toBe(h.rule);
      ahead += 120_000;
      expect(outcome(await home.confirm(answer, { secret }))).toEqual([409, "plan_changed"]);
    } finally {
      ahead = 0;
    }
    expect(ran).toEqual([]);
  });

  test("a harness whose name changed: the words are not the ones that were read", async () => {
    const h = await ruled();
    const answer = await planned([PAUSE], { about: h.about });
    const spec = join(h.dir, "crewhaus.yaml");
    writeFileSync(spec, readFileSync(spec, "utf8").replace(/^name: .*$/m, "name: renamed-one"));
    const again = await home.t.api("/api/harnesses", {
      method: "POST",
      body: JSON.stringify({ dir: h.dir }),
    });
    expect((again.body["entry"] as { specName: string }).specName).toBe("renamed-one");
    expect(outcome(await home.confirm(answer))).toEqual([409, "plan_changed"]);
    expect(ran).toEqual([]);
  });

  test("a member who may no longer ask there is refused, before anything is looked up", async () => {
    const h = await ruled();
    const una = await home.member("Una", "operator", { scope: `harness:${h.id}` });
    const answer = await planned([PAUSE], { about: h.about, secret: una.secret });
    await madeViewer(h, una);
    expect(outcome(await home.confirm(answer, { secret: una.secret }))).toEqual([
      403,
      "permission",
    ]);
    expect(ran).toEqual([]);
  });

  test("nor is one who may ask elsewhere, for what a viewer could do by hand", async () => {
    const h = await ruled({ operations: [SNOOZE] });
    const vic = await home.member("Vic", "operator", { scope: `harness:${h.id}` });
    const { ref, until } = await inboxItem(h);
    const answer = await planned([{ operation: SNOOZE, body: { until } }], {
      about: ref,
      secret: vic.secret,
    });
    expect(planIn(answer)?.operations).toHaveLength(1);
    await openAccess(home.t.hangarRoot).grant(
      { principal: home.owner },
      { member: vic.principal, role: "operator", scope: `harness:${a.id}` },
    );
    await madeViewer(h, vic);
    expect(outcome(await home.confirm(answer, { secret: vic.secret }))).toEqual([
      403,
      "permission",
    ]);
    expect(await inboxOf(h, vic.secret)).toEqual([ref]);
  });

  test("the assistant turned off", async () => {
    const h = await ruled();
    const answer = await planned([PAUSE], { about: h.about });
    expect((await assistantOn(false)).status).toBe(200);
    try {
      expect(outcome(await home.confirm(answer))).toEqual([409, "assistant_off"]);
    } finally {
      await assistantOn(true);
    }
    expect([ran, usesOf(h.rule)]).toEqual([[], []]);
  });

  test("a harness that was archived", async () => {
    const h = await ruled();
    const answer = await planned([PAUSE], { about: h.about });
    const registry = openHangarRegistry({
      root: home.t.registryRoot,
      env: {},
      now: Date.now,
      onWarn: () => {},
    });
    registry.archive(h.id, { at: new Date().toISOString(), by: "sam", cmd: "cmd_x" });
    expect(outcome(await home.confirm(answer))).toEqual([404, "conversation_gone"]);
    expect(ran).toEqual([]);
  });

  test("the lines uses are counted in, when a part can't be read: nothing is done", async () => {
    const h = await ruled();
    expect((await home.confirm(await planned([PAUSE], { about: h.about }))).status).toBe(200);
    const answer = await planned([RESUME], { about: h.about });
    ran = [];
    const { hangarRoot } = home.t;
    const { records } = delegationLogLedger(hangarRoot, "workspace");
    const segment = join(hangarRoot, segmentRel(records, 1));
    renameSync(segment, `${segment}.kept`);
    mkdirSync(segment);
    try {
      const key = "unread";
      expect(outcome(await home.confirm(answer, { key }))).toEqual([503, "not_written"]);
      expect(outcome(await home.confirm(answer, { key }))).toEqual([503, "not_written"]);
    } finally {
      rmSync(segment, { recursive: true });
      renameSync(`${segment}.kept`, segment);
    }
    expect(ran).toEqual([]);
  });
});

describe("what ends between two operations", () => {
  const between = async (
    end: (
      h: { id: string; rule: string },
      member: Awaited<ReturnType<AssistantHome["member"]>>,
    ) => Promise<unknown>,
  ) => {
    const h = await ruled();
    const member = await home.member(`Mia ${made}`, "operator", { scope: `harness:${h.id}` });
    const { secret } = member;
    const answer = await planned([PAUSE, RESUME], { about: h.about, secret });
    after = async () => {
      after = undefined;
      await end(h, member);
    };
    const done = await home.confirm(answer, { secret, key: `between-${made}` });
    expect(ran).toEqual([PAUSE]);
    ends = usesOf(h.rule);
    return done;
  };
  /** The rule's own lines after the last of these. */
  let ends: ReturnType<typeof usesOf> = [];
  const ended = [
    [PAUSE, "done"],
    [RESUME, "refused"],
  ];

  test("the rule turned off", async () => {
    expect(statesOf(await between((h) => home.forbid(h.rule)))).toEqual(ended);
    expect(ends).toMatchObject([
      { event: "acted", cmd: expect.any(String) },
      { event: "refused", reason: "rule-revoked", cmd: undefined },
    ]);
  });

  test("the assistant turned off", async () => {
    try {
      const done = await between(async () => {
        expect((await assistantOn(false)).status).toBe(200);
      });
      expect(statesOf(done)).toEqual(ended);
    } finally {
      await assistantOn(true);
    }
    expect(ends[1]).toMatchObject({ event: "refused", reason: "effect-failed" });
  });

  test("Home put in read-only mode", async () => {
    try {
      const done = await between(async () => {
        expect((await readOnly(true)).status).toBe(200);
      });
      expect(statesOf(done)).toEqual(ended);
    } finally {
      await readOnly(false);
    }
  });

  test("the member made a viewer", async () => {
    expect(statesOf(await between(madeViewer))).toEqual(ended);
  });

  test("the credential they confirmed with", async () => {
    const done = await between((_h, member) =>
      openAccess(home.t.hangarRoot).revoke({ principal: home.owner }, member.credential),
    );
    expect(statesOf(done)).toEqual(ended);
  });
});

describe("the session a plan was confirmed in, between two operations", () => {
  /** A Home of its own each time: these end its owner's session. */
  async function inSession(
    during: (own: AssistantHome, leave: () => void, wait: (ms: number) => void) => Promise<unknown>,
  ) {
    let later = 0;
    const own = await assistantHome({ acts: true, now: () => Date.now() + later });
    try {
      const h = await own.harness("in-session");
      await own.allow([h.id], { operations: [PAUSE, RESUME] });
      own.model.script(acts(PAUSE, RESUME), "Shall I?");
      const answer = await own.ask("Please do it.", aboutHarness(h.id));
      const { plan, planDigest } = planIn(answer) as { plan: number; planDigest: string };
      const client = new AbortController();
      let over = (): void => undefined;
      const ended = new Promise<void>((resolve) => {
        over = resolve;
      });
      after = async () => {
        after = undefined;
        await during(
          own,
          () => client.abort(),
          (ms) => {
            later += ms;
          },
        );
        over();
      };
      const path = `/api/v1/assistant/turns/${String(answer.body["conversation"])}/act`;
      const sent = fetch(`${own.t.server.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${own.session}` },
        body: JSON.stringify({ plan, planDigest }),
        signal: client.signal,
      }).catch(() => undefined);
      await ended;
      await sent;
      const { commands } = own.t.server.controlService;
      /** The plan's own receipt, once it has ended. */
      for (let tick = 0; tick < 500; tick += 1) {
        const [receipt] = commands
          .list("workspace", { limit: 20 })
          .items.filter((one) => one.kind === "assistant.act");
        if (receipt !== undefined && receipt.state !== "accepted") {
          return receipt.effects.flatMap(({ kind, note }) => (kind === "operation" ? [note] : []));
        }
        await Bun.sleep(10);
      }
      throw new Error("the plan never ended");
    } finally {
      await own.t.stop();
    }
  }
  const signOut = async (own: AssistantHome) => {
    const out = await own.call("POST", "/api/v1/auth/sign-out", { body: {} });
    expect(out.status).toBe(200);
  };

  test("its device revoked: the plan ends there", async () => {
    const states = await inSession(async (own) => {
      const listed = await own.call("GET", "/api/v1/access/devices");
      const [device] = listed.body["items"] as [{ id: string }];
      const path = `/api/v1/access/devices/${device.id}/revoke`;
      expect((await own.call("POST", path, { body: {} })).status).toBe(200);
    });
    expect([states, ran]).toEqual([["done", "refused"], [PAUSE]]);
  }, 60_000); // a Home of its own

  test("signed out: the plan ends there", async () => {
    expect([await inSession(signOut), ran]).toEqual([["done", "refused"], [PAUSE]]);
  }, 60_000); // a Home of its own

  test("run out: the plan ends there, without waiting for Home's next look", async () => {
    const states = await inSession(async (_own, _leave, wait) => wait(2 * 3_600_000));
    expect([states, ran]).toEqual([["done", "refused"], [PAUSE]]);
  }, 60_000); // a Home of its own

  test("a browser that went away ends nothing, and signing out still does", async () => {
    const away = await inSession(async (_own, leave) => {
      leave();
      await Bun.sleep(50);
    });
    expect([away, ran]).toEqual([
      ["done", "done"],
      [PAUSE, RESUME],
    ]);
    ran = [];
    const both = await inSession(async (own, leave) => {
      leave();
      await Bun.sleep(50);
      await signOut(own);
    });
    expect([both, ran]).toEqual([["done", "refused"], [PAUSE]]);
  }, 60_000); // two Homes of their own
});

describe("the daily limit", () => {
  test("a plan past it runs nothing, and is offered to no one who has used theirs up", async () => {
    const h = await ruled({ daily: 2 });
    const kim = await home.member("Kim", "operator", { scope: `harness:${h.id}` });
    const o = { about: h.about, secret: kim.secret };
    // More than the day holds is not proposed at all.
    expect(planIn(await planned([PAUSE, RESUME, DRAIN], o))).toBeUndefined();
    const one = await planned([PAUSE, RESUME], o);
    const two = await planned([PAUSE], o);
    expect((await home.confirm(one, o)).status).toBe(200);
    ran = [];
    const past = await home.confirm(two, { ...o, key: "past" });
    expect(outcome(past)).toEqual([429, "daily_limit"]);
    expect(ran).toEqual([]);
    expect(outcome(await home.confirm(two, { ...o, key: "past" }))).toEqual([
      409,
      "command_rejected",
    ]);
    const spent = await planned([PAUSE], o);
    expect(planIn(spent)).toBeUndefined();
    expect(home.model.requests.flatMap(({ tools }) => tools.map((t) => t.name))).not.toContain(
      "act",
    );
    // Another member has a day of their own.
    const lea = await home.member("Lea", "operator", { scope: `harness:${h.id}` });
    expect(planIn(await planned([PAUSE], { ...o, secret: lea.secret }))).toBeDefined();
  });

  test("is one person's on every harness, whatever a harness's own file says of them", async () => {
    // A Home of its own: this day's uses are all counted here.
    const own = await assistantHome({ acts: true });
    try {
      const [h, other] = [await own.harness("one-day"), await own.harness("same-day")];
      await own.allow([h.id, other.id], { daily: 1 });
      // Home's own key: this computer's own user, who is Home's owner.
      const o = { secret: own.t.token };
      const proposed = async (id: string) => {
        own.model.script(acts(PAUSE), "Shall I?");
        const answer = await own.ask("Please do it.", aboutHarness(id), o);
        expect(planIn(answer)).toBeDefined();
        return answer;
      };
      const [one, two] = [await proposed(h.id), await proposed(other.id)];
      const control = join(other.dir, ".crewhaus", "run", "control");
      mkdirSync(control, { recursive: true });
      writeFileSync(join(control, "approvers.json"), "{ not a list");
      expect(statesOf(await own.confirm(one, o))).toEqual([[PAUSE, "done"]]);
      ran = [];
      expect(outcome(await own.confirm(two, o))).toEqual([429, "daily_limit"]);
      expect(ran).toEqual([]);
    } finally {
      await own.t.stop();
    }
  }, 60_000); // a Home of its own
});

describe("how an operation is said to have ended", () => {
  test("a pause the harness's build does not enforce is recorded, not done", async () => {
    const dir = makeFixtureHarness(join(home.t.harnessesRoot, "older"), {
      specName: "older",
      target: "channel",
      controlToken: TOKEN,
      bundle: { entry: "daemon.ts" },
    });
    const registered = await home.t.api("/api/harnesses", {
      method: "POST",
      body: JSON.stringify({ dir }),
    });
    const id = (registered.body["entry"] as { id: string }).id;
    const start = await home.t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
    expect(start.status).toBeLessThan(300);
    home.t.ops
      ?.last()
      ?.writeLog(
        "[control] crewhaus.control.v1 listening on http://127.0.0.1:41899 (token: .crewhaus/run/control-token)\n",
      );
    home.t.clock?.advance(300);
    await home.allow([id]);
    const done = await home.confirm(await planned([PAUSE], { about: aboutHarness(id) }));
    expect(statesOf(done)).toEqual([[PAUSE, "recorded"]]);
    expect((done.body["receipt"] as { state: string }).state).toBe("succeeded");
  });

  test("a run of the checks goes on after the answer, and never with the owner's standing", async () => {
    const h = await ruled({ operations: [EVALS] });
    mkdirSync(join(h.dir, "eval"), { recursive: true });
    for (const name of ["dataset.jsonl", "graders.yaml"]) {
      writeFileSync(join(h.dir, "eval", name), "");
    }
    const done = await home.confirm(await planned([EVALS], { about: h.about }));
    expect(statesOf(done)).toEqual([[EVALS, "started"]]);
    expect(jobs.at(-1)).toMatchObject({ kind: "quality-eval", needs: [] });
    // It neither sets the baseline nor replaces it.
    expect(jobs.at(-1)?.argv).toContain("--no-promote");
    // The owner's own button hands it over, as ever.
    const own = await home.call("POST", `/api/v1/harnesses/${h.id}/quality/evals`, { body: {} });
    expect([own.status, jobs.at(-1)?.needs]).toEqual([202, ["h.spec.edit.security"]]);
    expect(jobs.at(-1)?.argv).not.toContain("--no-promote");
  });

  /** An operation whose own command ends as `effect` says. */
  const ending =
    (effect: Parameters<typeof submitCommand>[1]["effect"]): V1Handler =>
    async (ctx) => {
      const entry = ctx.deps.registry.get(String(ctx.params["h"]));
      return acceptedAnswer(
        await submitCommand(ctx, {
          target: `home/harness/${entry?.id}`,
          ledger: { harness: String(entry?.dir) },
          effect: effect as NonNullable<typeof effect>,
        }),
      );
    };

  test("one whose end is not known ends the plan, and the rule's line says so", async () => {
    const h = await ruled();
    replaced = ending(async () => ({
      settle: { state: "unknown", outcome: outcomeOf("internal") },
      value: undefined,
    }));
    const done = await home.confirm(await planned([PAUSE, RESUME], { about: h.about }));
    expect(statesOf(done)).toEqual([
      [PAUSE, "unknown"],
      [RESUME, "not-run"],
    ]);
    const [{ cmd }] = done.body["operations"] as [{ cmd: string }];
    expect(usesOf(h.rule)).toEqual([{ event: "outcome-unknown", reason: undefined, cmd }]);
  });

  test("one that breaks once its receipt is written is still found by that receipt", async () => {
    const h = await ruled();
    replaced = ending(async () => {
      throw new Error("broke");
    });
    const done = await home.confirm(await planned([PAUSE], { about: h.about }));
    const [one] = done.body["operations"] as [{ state: string; cmd: string }];
    expect([one.state, (await receiptOf(one.cmd))["state"]]).toEqual(["failed", "failed"]);
    expect(usesOf(h.rule)).toEqual([{ event: "refused", reason: "effect-failed", cmd: one.cmd }]);
  });
});

/** Something in a harness's inbox: a run of its that failed. */
async function inboxItem(h: { id: string; dir: string }) {
  const at = new Date(Date.now() - 60_000).toISOString();
  const row = { id: mintRunId(), at, trigger: { kind: "api" } };
  append(runsLedger(h.dir), { ...row, state: "running" });
  append(runsLedger(h.dir), { ...row, state: "failed", failureClass: "tool_error" });
  const [ref = ""] = await inboxOf(h);
  expect(ref).toStartWith("home/attention/");
  return { ref, until: new Date(Date.now() + 86_400_000).toISOString() };
}
async function inboxOf(h: { id: string }, secret?: string): Promise<string[]> {
  const res = await home.call("GET", `/api/v1/attention?harness=${h.id}`, {
    ...(secret !== undefined ? { secret } : {}),
  });
  return (res.body["items"] as { ref: string }[]).map((one) => one.ref);
}

describe("the operations on one item and on one run", () => {
  test("an item is snoozed for the member who confirmed it, and for no one else", async () => {
    const h = await ruled({ operations: [SNOOZE] });
    const sue = await home.member("Sue", "operator", { scope: `harness:${h.id}` });
    const { ref, until } = await inboxItem(h);
    const answer = await planned([{ operation: SNOOZE, body: { until } }], {
      about: ref,
      secret: sue.secret,
    });
    const done = await home.confirm(answer, { secret: sue.secret });
    expect(statesOf(done)).toEqual([[SNOOZE, "done"]]);
    expect(await inboxOf(h, sue.secret)).toEqual([]);
    expect(await inboxOf(h)).toEqual([ref]);
    const [{ cmd }] = done.body["operations"] as [{ cmd: string }];
    expect(await receiptOf(cmd)).toMatchObject({
      kind: SNOOZE,
      actor: sue.principal,
      authority: { kind: "assistant-rule", rule: h.rule, revision: 1 },
    });
  });

  /** A harness under a rule for retries, with a run that failed and kept its request. */
  async function failedRun(
    preSpawn?: readonly string[],
    { managed = false, ...scope }: { managed?: boolean; days?: number } = {},
  ) {
    const h = await ruled({ operations: [RETRY], ...scope }, managed ? { target: "managed" } : {});
    if (managed) {
      mkdirSync(join(h.dir, "dist"), { recursive: true });
      writeFileSync(join(h.dir, "dist", "daemon.ts"), "// bundle\n");
      const crewhaus = { specHash: "x", compiledWith: "0.9.0" };
      const manifest = { name: "crewhaus-compiled-bundle", crewhaus };
      writeFileSync(join(h.dir, "dist", "package.json"), JSON.stringify(manifest));
    }
    const bin = join(h.dir, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "crewhaus"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "crewhaus"), 0o755);
    if (preSpawn !== undefined) {
      const settings = JSON.stringify({ manager: { hooks: { preSpawn } } });
      mkdirSync(join(h.dir, ".crewhaus"), { recursive: true });
      writeFileSync(join(h.dir, ".crewhaus", "settings.json"), settings);
    }
    const run = mintRunId();
    const row = { id: run, at: new Date().toISOString(), trigger: { kind: "api" } };
    for (const state of ["queued", "preparing", "running", "failed"]) {
      append(runsLedger(h.dir), {
        ...row,
        ...(managed ? { tenant: "home" } : {}),
        state,
        ...(state === "queued" ? { by: home.owner } : {}),
      });
    }
    const inputs = join(h.dir, controlPaths(h.dir).inputsDir);
    mkdirSync(inputs, { recursive: true });
    writeFileSync(join(inputs, `${run}.json`), JSON.stringify({ v: 1, run, input: "Brief." }));
    const answer = await planned([RETRY], { about: `${h.id}/run/${run}` });
    expect(planIn(answer)?.operations).toHaveLength(1);
    const attempts = async () => {
      const listed = await home.call("GET", `/api/v1/harnesses/${h.id}/runs`);
      return (listed.body["items"] as Record<string, unknown>[]).filter(
        (one) => one["attemptOf"] === run,
      );
    };
    return { ...h, run, answer, attempts };
  }
  /** That a plan's one operation ended so, and all three records name the same receipt. */
  async function linked(done: Asked, rule: string, state: string, own: string) {
    const [one] = done.body["operations"] as [{ state: string; cmd: string }];
    expect([done.status, one.state]).toEqual([200, state]);
    expect(await receiptOf(one.cmd)).toMatchObject({
      kind: RETRY,
      state: own,
      authority: { kind: "assistant-rule", rule, revision: 1 },
    });
    const { effects } = done.body["receipt"] as { effects: { kind: string; ref?: string }[] };
    expect(effects.find((effect) => effect.kind === "operation")?.ref).toEndWith(`/cmd/${one.cmd}`);
    expect(usesOf(rule).map(({ cmd }) => cmd)).toEqual([one.cmd]);
  }

  test("a run is retried: the new one is linked to it", async () => {
    const h = await failedRun();
    const done = await home.confirm(h.answer);
    await linked(done, h.rule, "done", "succeeded");
    expect(await h.attempts()).toHaveLength(1);
  });

  test("a retry that does not start is failed, and is found by its receipt", async () => {
    const h = await failedRun(["/usr/bin/false"]);
    const from = home.t.ops?.children.length ?? 0;
    const pending = home.confirm(h.answer);
    for (let tick = 0; tick < 5000; tick += 1) {
      const hook = home.t.ops?.children[from];
      if (hook !== undefined) {
        hook.exit(1);
        break;
      }
      await Bun.sleep(1);
    }
    await linked(await pending, h.rule, "failed", "failed");
  });

  /** A retry on a managed harness whose daemon is stopped, confirmed: it waits. */
  async function waitingRetry(scope: { days?: number } = {}) {
    const h = await failedRun(undefined, { managed: true, ...scope });
    await linked(await home.confirm(h.answer), h.rule, "done", "succeeded");
    const newest = () =>
      readPage(runsLedger(h.dir), { limit: 1000 }).items.find(
        ({ record }) => record["attemptOf"] === h.run || record["id"] === id,
      )?.record;
    const id = newest()?.["id"];
    expect(newest()).toMatchObject({ state: "queued", tenant: "home" });
    return { ...h, newest };
  }
  const taken = { state: "cancelled", reason: "rule-ended", by: "sys:reconcile" };
  const nextPass = async () => {
    ahead += 61_000;
    await home.t.server.scheduler.tick();
    await home.t.server.scheduler.idle();
  };

  test("a retry that waits for its daemon goes on while its rule stands, and ends as that is turned off", async () => {
    try {
      const h = await waitingRetry();
      const other = await waitingRetry();
      await nextPass();
      expect(h.newest()?.["state"]).toBe("queued");
      await home.forbid(h.rule);
      expect(h.newest()).toMatchObject(taken);
      await nextPass();
      expect(other.newest()?.["state"]).toBe("queued");
      // Whatever else keeps a rule from allowing anything, Home's next pass finds it.
      const file = join(home.t.hangarRoot, "control", "delegations.jsonl");
      const whole = readFileSync(file, "utf8");
      writeFileSync(file, `${whole}{"torn\n`);
      try {
        await nextPass();
      } finally {
        writeFileSync(file, whole);
      }
      expect(other.newest()).toMatchObject(taken);
    } finally {
      ahead = 0;
    }
  }, 60_000); // two harnesses of their own and three passes

  test("and ends as the assistant is turned off", async () => {
    const h = await waitingRetry();
    expect((await assistantOn(false)).status).toBe(200);
    try {
      expect(h.newest()).toMatchObject(taken);
    } finally {
      await assistantOn(true);
    }
  });

  test("it waits no longer than its rule lasts, with no Home there to ask", async () => {
    const h = await waitingRetry({ days: 1 });
    const shown = await home.call("GET", `/api/v1/home/delegations/${h.rule}`);
    const { endsAt } = shown.body["rule"] as { endsAt: string };
    expect(h.newest()?.["queuedUntil"]).toBe(new Date(Date.parse(endsAt) - 1).toISOString());
  });

  test("one that was retried meanwhile is refused, and is found by its receipt", async () => {
    const h = await failedRun();
    const byHand = await home.call("POST", `/api/v1/runs/${h.run}/retry?harness=${h.id}`, {
      body: {},
    });
    expect(byHand.status).toBe(202);
    await linked(await home.confirm(h.answer), h.rule, "refused", "rejected");
    expect(await h.attempts()).toHaveLength(1);
  });
});

describe("who confirms", () => {
  test("no service, no scoped or read-only token, and no one signed out", async () => {
    const h = await ruled();
    const answer = await planned([PAUSE], { about: h.about });
    const service = await home.service("portal", [h.id], { permissions: ["h.control"] });
    const reader = await home.member("Rob", "operator", { readOnly: true });
    const pair = await makeSeal();
    const minted = await home.call("POST", "/api/v1/access/scoped-tokens", {
      body: {
        refs: [`${h.id}/run/${plantRun(h, {}).run}`],
        acts: ["run.result.read"],
        seal: pair.seal,
      },
      secret: (await home.service("scoper", [h.id], { contentRead: true })).secret,
    });
    expect(minted.status).toBe(200);
    const scoped = await pair.open(minted.body["issued"], "access.scopedTokens.mint");
    for (const secret of [service.secret, reader.secret, String(scoped)]) {
      expect((await home.confirm(answer, { secret })).status).toBe(403);
    }
    const op = HOME_MODULE.operations.find((one) => one.id === "assistant.act");
    const path = String(op?.path).replace("{cnv}", String(answer.body["conversation"]));
    const body = { plan: 1, planDigest: "0".repeat(64) };
    expect((await home.call("POST", path, { body, secret: null })).status).toBe(401);
    expect(ran).toEqual([]);
  });

  test("no one while Home is read-only, and the plan still waits when it no longer is", async () => {
    const h = await ruled();
    const answer = await planned([PAUSE], { about: h.about });
    expect((await readOnly(true)).status).toBe(200);
    try {
      expect((await home.confirm(answer)).status).toBe(403);
      expect(ran).toEqual([]);
    } finally {
      await readOnly(false);
    }
    expect(statesOf(await home.confirm(answer))).toEqual([[PAUSE, "done"]]);
  });
});
