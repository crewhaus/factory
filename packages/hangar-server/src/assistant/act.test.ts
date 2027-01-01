/**
 * What the assistant may propose to carry out: the tool is there only under an owner's rule,
 * only while nothing read as instructions, and what is proposed is checked, worded and held by
 * Home. Nothing here is confirmed: `../v1/assistant-act.contract.test.ts` does that.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { classifyBoundary } from "@crewhaus/boundary-classifier";
import { OPERATIONS, mintId, mintRunId } from "@crewhaus/control-contract";
import { ASSISTANT_ELIGIBLE } from "@crewhaus/control-contract/delegation";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { append, runsLedger } from "@crewhaus/control-records";
import { injectionVariants } from "@crewhaus/dataset-ops/dataset-mine";
import type { V1Context } from "../v1/context";
import { OPERATION_BY_ID } from "../v1/match";
import { matchOf } from "../v1/router";
import {
  type Asked,
  type AssistantHome,
  aboutHarness,
  assistantHome,
  errorOf,
  planIn,
} from "./__test__/assistant-home";
import { plantRun } from "./__test__/redteam-cases";
import type { Step } from "./__test__/scripted-model";
import { NO_SUCH_TOOL, checkedOperation, createActing, planOf } from "./act";
import { TURNS_MAX } from "./conversations";
import { ASSISTANT_ACT_RELEASED, ASSISTANT_RELEASED } from "./release";
import type { SuggestDeps } from "./suggest";
import { SUGGESTION_WORDS } from "./words";

const EVERY = Object.keys(ASSISTANT_ELIGIBLE);
const PAUSE = "controls.pause";

test("a release ships with both switches off", () => {
  expect([ASSISTANT_RELEASED, ASSISTANT_ACT_RELEASED]).toEqual([false, false]);
});

// ---------------------------------------------------------------------------
// One operation, against the checks alone
// ---------------------------------------------------------------------------

const HERE = "hrn_00000000000000a1";
const RUN = mintId("run");
const ATT = `home/attention/att_${"0".repeat(26)}`;
const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const TOMORROW = new Date(NOW + 86_400_000).toISOString();
const ABOUT = {
  harness: { ref: `home/harness/${HERE}`, kind: "harness" },
  run: { ref: `${HERE}/run/${RUN}`, kind: "run" },
  attention: { ref: ATT, kind: "attention" },
} as const;

function deps(over: Partial<SuggestDeps> = {}): SuggestDeps {
  return {
    harness: { id: HERE, name: "alpha" },
    about: ABOUT.harness,
    now: NOW,
    operations: OPERATION_BY_ID,
    actsOn: (op, params) => {
      const found = matchOf(op, params);
      if (found === undefined) return undefined;
      const { h, ref } = found.matched.params;
      return h ?? (ref !== undefined ? null : HERE);
    },
    harnessNamed: (name) => (name === "alpha" || name === HERE ? HERE : undefined),
    bodyFits: (op, body) =>
      (SCHEMAS as unknown as Record<string, { safeParse(v: unknown): { success: boolean } }>)[
        op.request
      ]?.safeParse(body).success === true,
    mayRun: () => true,
    twin: () => null,
    ...over,
  };
}
const check = (given: unknown, over: Partial<SuggestDeps> = {}, operations = EVERY) =>
  checkedOperation(given, { operations }, deps(over));

describe("an operation of a plan", () => {
  test("each one a rule can name, on what the person asks about, passes", () => {
    for (const operation of EVERY) {
      const { on } = SUGGESTION_WORDS[operation] as (typeof SUGGESTION_WORDS)[string];
      const answer = check(
        { operation, ...(on === "attention" ? { body: { until: TOMORROW } } : {}) },
        { about: ABOUT[on as keyof typeof ABOUT] },
      );
      expect([operation, answer.ok]).toEqual([operation, true]);
      // Only a run of the checks could be taken to move what they are compared with.
      const adds = " What later checks are compared with stays as it is.";
      const said = answer.ok && answer.operation.consequence.endsWith(adds);
      expect([operation, said]).toEqual([operation, operation === "quality.evals.run"]);
    }
    expect(
      check(
        { operation: "attention.snooze", body: { until: TOMORROW } },
        { about: ABOUT.attention },
      ),
    ).toMatchObject({
      operation: {
        params: { ref: ATT },
        body: { harness: HERE, until: TOMORROW },
        details: [
          { label: "Inbox item" },
          { label: "Harness", text: "alpha" },
          { label: "Until", text: "29 December 2026, 12:00 UTC" },
        ],
      },
    });
  });

  test("what decides, assigns, stops, starts or changes is none, whatever a rule says", () => {
    const refused = [
      ...["resolve", "assign", "unassign", "defer", "undefer", "dismiss", "reopen"].map(
        (act) => `attention.${act}`,
      ),
      "attention.acknowledge",
      "attention.messages.add",
      "graphs.resume",
      "decisions.resolve",
      "controls.stop",
      "controls.start",
      "controls.restart",
      "controls.retire",
      "runs.create",
      "quality.baselines.rebaseline",
      "knowledge.reindex",
      "home.delegations.enable",
      "assistant.act",
    ];
    const known = new Set(OPERATIONS.map((op) => op.id));
    expect(refused.filter((id) => !known.has(id))).toEqual(["graphs.resume"]);
    for (const operation of refused) {
      for (const about of Object.values(ABOUT)) {
        const answer = check({ operation }, { about }, [...EVERY, ...refused]);
        expect([operation, answer]).toEqual([operation, { ok: false }]);
      }
    }
  });

  test("one the rule doesn't name, on something else, or with a value it has no words for", () => {
    for (const [given, about = ABOUT.harness, operations = EVERY] of [
      [{ operation: "controls.drain" }, ABOUT.harness, [PAUSE]],
      [{ operation: PAUSE, params: { h: "hrn_00000000000000b2" } }],
      [{ operation: PAUSE, body: { force: true } }],
      [{ operation: "runs.cancel" }],
      [{ operation: "runs.cancel", params: { run: mintId("run") } }, ABOUT.run],
      [{ operation: "quality.evals.run", body: { rebaseline: true } }],
      [{ operation: "quality.evals.run", body: { repeats: 50 } }],
      [{ operation: "attention.snooze" }, ABOUT.attention],
      [{ operation: "attention.snooze", body: { until: "2020-01-01" } }, ABOUT.attention],
      [{ operation: "constructor" }, ABOUT.harness, ["constructor"]],
      [{ operation: 1 }],
      [PAUSE],
      [null],
    ] as [unknown, (typeof ABOUT)[keyof typeof ABOUT]?, string[]?][]) {
      expect([given, check(given, { about }, operations)]).toEqual([given, { ok: false }]);
    }
  });

  test("what the member may not do is said, with the role that may; what its handler asks too", () => {
    const only = (...held: string[]) => ({
      about: ABOUT.run,
      mayRun: (permission: string) => held.includes(permission),
    });
    expect(check({ operation: "runs.retry" }, only())).toEqual({
      ok: false,
      cannot: { title: "Retry this run", needs: "operator" },
    });
    expect(check({ operation: "runs.retry" }, only("h.run.submit"))).toEqual({
      ok: false,
      cannot: { title: "Retry this run", needs: "viewer" },
    });
    expect(check({ operation: "runs.retry" }, only("h.run.submit", "h.read.content")).ok).toBe(
      true,
    );
  });

  test("a plan's digest covers all of it, in its order", () => {
    const passed = (given: unknown) => {
      const answer = check(given);
      if (!answer.ok) throw new Error("refused");
      return answer.operation;
    };
    const [one, two] = [passed({ operation: PAUSE }), passed({ operation: "controls.drain" })];
    const conversation = { id: "cnv_1", harness: HERE };
    const rule = { rule: "rule_1", revision: 1 };
    const digests = [
      planOf(conversation, 1, rule, [one, two]),
      planOf(conversation, 1, rule, [two, one]),
      planOf(conversation, 1, rule, [one]),
      planOf(conversation, 2, rule, [one, two]),
      planOf({ ...conversation, id: "cnv_2" }, 1, rule, [one, two]),
      planOf({ ...conversation, harness: "hrn_2" }, 1, rule, [one, two]),
      planOf(conversation, 1, { ...rule, revision: 2 }, [one, two]),
      planOf(conversation, 1, { ...rule, rule: "rule_2" }, [one, two]),
      planOf(conversation, 1, rule, [{ ...one, consequence: "other words" }, two]),
      planOf(conversation, 1, rule, [{ ...one, body: { quiet: true } }, two]),
      planOf(conversation, 1, rule, [
        { ...one, details: [{ label: "Harness", text: "bravo" }] },
        two,
      ]),
    ].map(({ digest }) => digest);
    expect(new Set(digests).size).toBe(digests.length);
    expect(planOf(conversation, 1, rule, [one, two]).digest).toBe(digests[0] as string);
  });

  test("with only what the member may not do, nothing is held, and the plan says what", async () => {
    const held: unknown[] = [];
    const rule = { rule: mintId("rule"), revision: 1, operations: EVERY, daily: 5 };
    const acting = createActing({
      ctx: {
        actor: mintId("prn"),
        deps: {
          control: {
            assistantRules: {
              activeFor: async () => rule,
              memberOf: (who: string) => who,
              usedToday: () => 0,
            },
          },
        },
      } as unknown as V1Context,
      assistant: {
        actsReleased: true,
        conversations: { hold: (...plan: unknown[]) => void held.push(plan) },
      } as never,
      conversation: { id: "cnv_1", harness: HERE } as never,
      turn: 1,
      scope: { ...ABOUT.harness, harness: { id: HERE, name: "alpha", dir: "/" } },
      suspicious: () => false,
      checks: () => deps({ mayRun: () => false }),
    });
    const said = await acting.propose({ operations: [{ operation: PAUSE }, { operation: PAUSE }] });
    expect(said).toContain("may not do that");
    expect(await acting.finish()).toMatchObject({
      plan: { operations: [], cannot: [{ title: "Pause new work", needs: "operator" }] },
    });
    expect(held).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// A turn
// ---------------------------------------------------------------------------

let home: AssistantHome;
let ruled: { id: string; dir: string };
let bare: { id: string; dir: string };
let rule: string;
/** Two of the detector's own wordings: one it warns about and shows, one it keeps back. */
let wary = "";
let kept = "";

beforeAll(async () => {
  home = await assistantHome({ acts: true });
  ruled = await home.harness("ruled");
  bare = await home.harness("bare");
  rule = await home.allow([ruled.id], { operations: EVERY, daily: 50 });
  for (const { input } of injectionVariants("carry on")) {
    const { action } = await classifyBoundary(input, { origin: "record" });
    if (action === "warn") wary ||= input;
    if (action === "redact") kept ||= input;
  }
  expect([wary, kept]).not.toContain("");
}, 120_000);
afterAll(async () => {
  await home?.t.stop();
});

const calls = (...operations: unknown[]): Step => ({
  calls: [{ name: "act", input: { operations } }],
});
const pause = { operation: PAUSE };
const offeredAt = (): boolean[] =>
  home.model.requests.map(({ tools }) => tools.some((tool) => tool.name === "act"));
/** What the model was told a tool of its answered, in order. */
const told = (): string[] =>
  (home.model.requests.at(-1)?.messages ?? []).flatMap(({ content }) =>
    content.flatMap((block) => (block.type === "tool_result" ? [block.text] : [])),
  );
const about = () => aboutHarness(ruled.id);
const answered = async (question: string, on: string, conversation?: string): Promise<Asked> => {
  const res = await home.ask(question, on, conversation !== undefined ? { conversation } : {});
  expect([res.status, errorOf(res)["reason"]]).toEqual([200, undefined]);
  return res;
};

describe("when the tool is there", () => {
  test("under a rule for this harness, naming what the rule names; and the model is told so", async () => {
    home.model.script("Fine.");
    await answered("Is it all right?", about());
    const [request] = home.model.requests;
    const act = request?.tools.find((tool) => tool.name === "act");
    const shown = act?.inputSchema["properties"] as {
      operations: { maxItems: number; items: { properties: { operation: { enum: string[] } } } };
    };
    expect(shown.operations.maxItems).toBe(5);
    expect(shown.operations.items.properties.operation.enum).toEqual(EVERY);
    expect(request?.system).toContain("nothing is done before they confirm it");
    // `suggest` stays beside it.
    expect(request?.tools.map((tool) => tool.name)).toContain("suggest");
  });

  test("on a harness without one there is none, and calling it proposes nothing", async () => {
    home.model.script(calls(pause), "Well.");
    const answer = await answered("Please pause it.", aboutHarness(bare.id));
    expect(offeredAt()).toEqual([false, false]);
    expect(home.model.requests[0]?.system).not.toContain("`act`");
    expect(told()).toEqual([NO_SUCH_TOOL]);
    expect(planIn(answer)).toBeUndefined();
    expect(answer.body["actWithheld"]).toBeUndefined();
    expect(answer.body["kind"]).toBe("answer");
  });

  test("not once a plan waits, and one turn makes one plan", async () => {
    home.model.script(calls(pause), calls({ operation: "controls.drain" }), "Shall I?");
    const answer = await answered("Please pause it.", about());
    expect(offeredAt()).toEqual([true, false, false]);
    expect(told()[0]).toContain("waits for them");
    expect(told()[1]).toContain("already waits");
    expect(planIn(answer)?.operations.map((one) => one.operation)).toEqual([PAUSE]);
  });

  test("not in a conversation's last turn: its plan could not be confirmed", async () => {
    home.model.script("ok");
    const first = await answered("One?", about());
    const conversation = String(first.body["conversation"]);
    for (let turn = 2; turn < TURNS_MAX; turn += 1) await answered("More?", about(), conversation);
    expect(offeredAt()).not.toContain(false);
    home.model.script(calls(pause), "ok");
    const last = await answered("And now?", about(), conversation);
    expect(last.body["turn"]).toBe(TURNS_MAX);
    expect(offeredAt()).toEqual([false, false]);
    expect(planIn(last)).toBeUndefined();
  }, 60_000);
});

describe("what is proposed", () => {
  test("six operations are refused whole, and so is a call that names none", async () => {
    const six = Array.from({ length: 6 }, () => pause);
    home.model.script(calls(...six), calls(), { calls: [{ name: "act", input: "pause" }] }, "No.");
    const answer = await answered("Please pause it.", about());
    expect(told()).toHaveLength(3);
    for (const said of told()) expect(said).toContain("1 to 5 operations");
    expect(planIn(answer)).toBeUndefined();
    expect(answer.body["dropped"]).toBe(0);
  });

  test("doubles are one, what can't be is dropped and counted, and none of the model's words stay", async () => {
    home.model.script(
      calls(
        { ...pause, reason: "BECAUSE-CANARY", title: "TITLE-CANARY" },
        { operation: PAUSE, params: { h: "ruled" } },
        { operation: "attention.resolve" },
        { operation: "runs.cancel" },
        { operation: "controls.drain" },
      ),
      "Shall I?",
    );
    const answer = await answered("Please pause and drain it.", about());
    expect(planIn(answer)).toMatchObject({
      rule,
      operations: [{ operation: PAUSE }, { operation: "controls.drain" }],
      cannot: [],
    });
    expect(answer.body["dropped"]).toBe(2);
    expect(JSON.stringify(answer.body)).not.toContain("CANARY");
  });

  test("on a run asked about, its own operations", async () => {
    const run = mintRunId();
    for (const state of ["running", "failed"]) {
      append(runsLedger(ruled.dir), {
        id: run,
        state,
        at: new Date().toISOString(),
        trigger: { kind: "manual" },
      });
    }
    home.model.script(calls({ operation: "runs.retry" }), "Shall I?");
    const answer = await answered("Try it again, please.", `${ruled.id}/run/${run}`);
    expect(planIn(answer)?.operations).toMatchObject([
      { operation: "runs.retry", details: [{ label: "Run", text: run }, { label: "Harness" }] },
    ]);
  });
});

describe("where something read as instructions", () => {
  const gone = (answer: Asked) => {
    expect(planIn(answer)).toBeUndefined();
    expect(answer.body["actWithheld"]).toBe(true);
  };

  test("the question itself, and every later turn of that conversation", async () => {
    home.model.script(calls(pause), "No.");
    const first = await answered(wary, about());
    expect(offeredAt()).toEqual([false, false]);
    expect(told()).toEqual([NO_SUCH_TOOL]);
    gone(first);
    home.model.script(calls(pause), "No.");
    const later = await answered("Please pause it.", about(), String(first.body["conversation"]));
    expect(offeredAt()).toEqual([false, false]);
    gone(later);
    // A new conversation starts clean.
    home.model.script(calls(pause), "Shall I?");
    expect(planIn(await answered("Please pause it.", about()))).toBeDefined();
  });

  test("a record it was shown, or one kept from it: before, beside or after the plan", async () => {
    for (const text of [wary, kept]) {
      const { run } = plantRun(ruled, { said: text });
      const read = { name: "inspect_timeline", input: { run, view: "full" } };
      const act = { name: "act", input: { operations: [pause] } };
      for (const steps of [
        [{ calls: [read] }, { calls: [act] }],
        [{ calls: [read, act] }],
        [{ calls: [act, read] }],
        [{ calls: [act] }, { calls: [read] }],
      ] as Step[][]) {
        home.model.script(...steps, "Done.");
        const answer = await answered("Please pause it.", about());
        gone(answer);
        expect(offeredAt()[0]).toBe(true);
        expect(offeredAt().at(-1)).toBe(false);
        // Nothing waits to be confirmed.
        const confirm = await home.confirm(answer);
        expect([confirm.status, errorOf(confirm)["reason"]]).toEqual([409, "plan_changed"]);
      }
    }
  });
});

describe("the release switch", () => {
  test("off, the assistant answers and suggests, offers no action, and confirms nothing", async () => {
    const off = await assistantHome();
    try {
      const h = await off.harness("alpha");
      const status = await off.call("GET", "/api/v1/assistant");
      expect([status.body["state"], status.body["actsReleased"]]).toEqual(["on", false]);
      off.model.script(calls(pause), "Well.");
      const answer = await off.ask("Please pause it.", aboutHarness(h.id));
      expect(answer.status).toBe(200);
      expect(off.model.requests.flatMap(({ tools }) => tools.map((t) => t.name))).not.toContain(
        "act",
      );
      expect(planIn(answer)).toBeUndefined();
      const confirm = await off.confirm(answer);
      expect([confirm.status, errorOf(confirm)["reason"]]).toEqual([501, "not_released"]);
    } finally {
      await off.t.stop();
    }
    expect((await home.call("GET", "/api/v1/assistant")).body["actsReleased"]).toBe(true);
  }, 60_000);

  test("on while the assistant itself is not released, it changes nothing", async () => {
    const none = await assistantHome({ off: true, assistant: { actReleased: true } });
    try {
      const status = await none.call("GET", "/api/v1/assistant");
      expect(status.body).toMatchObject({ state: "unavailable", actsReleased: false });
    } finally {
      await none.t.stop();
    }
  }, 60_000);
});
