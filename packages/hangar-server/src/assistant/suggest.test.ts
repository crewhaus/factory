/**
 * What the assistant may suggest, against the filter alone: each reason a suggestion is
 * dropped for, the closed set of permissions it never proposes, and the words Home has for
 * what it keeps, with every value it would send among them.
 */
import { describe, expect, test } from "bun:test";
import { DEFER_MAX_MS } from "@crewhaus/attention";
import {
  OPERATIONS,
  type OperationRow,
  PERMISSION_DECLS,
  isPermission,
  mintId,
} from "@crewhaus/control-contract";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import { OPERATION_BY_ID } from "../v1/match";
import { matchOf } from "../v1/router";
import { delegationSuggestions } from "./__test__/delegation-suggestions";
import { plantedWords } from "./__test__/planted-words";
import {
  type DropReason,
  NEVER_PROPOSE,
  REASON_MAX,
  type SuggestDeps,
  createSuggestions,
  filterSuggestion,
} from "./suggest";
import { SUGGESTION_WORDS } from "./words";

const HERE = "hrn_00000000000000a1";
const THERE = "hrn_00000000000000b2";
const RUN = mintId("run");
const FAR_RUN = mintId("run");
const ATT = `home/attention/att_${"0".repeat(26)}`;

const DECISION = `${HERE}/decision/appr_0123456789abcdef`;
const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const TOMORROW = new Date(NOW + 86_400_000).toISOString();
const FAR = { ref: `${HERE}/run/${FAR_RUN}`, kind: "run" } as const;
const ABOUT = {
  harness: { ref: `home/harness/${HERE}`, kind: "harness" },
  run: { ref: `${HERE}/run/${RUN}`, kind: "run" },
  decision: { ref: DECISION, kind: "decision" },
  attention: { ref: ATT, kind: "attention" },
} as const;

type Schemas = Readonly<Record<string, { safeParse(v: unknown): { success: boolean } }>>;

function deps(over: Partial<SuggestDeps> = {}): SuggestDeps {
  return {
    harness: { id: HERE, name: "alpha" },
    about: ABOUT.harness,
    now: NOW,
    operations: OPERATION_BY_ID,
    // As the router works it out: `{h}` or `{ref}`, or the harness a run is found in.
    actsOn: (op, params) => {
      const found = matchOf(op, params);
      if (found === undefined) return undefined;
      const { h, ref, run } = found.matched.params;
      if (h !== undefined) return h === "alpha" ? HERE : h;
      if (run !== undefined) return run === FAR_RUN ? THERE : HERE;
      const scope = ref?.split("/")[0];
      return scope === undefined || scope === "home" ? null : scope;
    },
    harnessNamed: (name) => (name === "alpha" || name === HERE ? HERE : undefined),
    bodyFits: (op, body) =>
      (SCHEMAS as unknown as Schemas)[op.request]?.safeParse(body).success === true,
    mayRun: () => true,
    twin: () => null,
    ...over,
  };
}

const reasonFor = (proposed: unknown, over: Partial<SuggestDeps> = {}): DropReason | "kept" => {
  const answer = filterSuggestion(proposed, deps(over));
  return answer.ok ? "kept" : answer.reason;
};

/** One whole suggestion for each operation Home has words for, asked about what it acts on. */
const SAMPLES: Readonly<
  Record<string, { on: keyof typeof ABOUT; params?: unknown; body?: Record<string, unknown> }>
> = {
  "controls.pause": { on: "harness" },
  "controls.resume": { on: "harness" },
  "controls.drain": { on: "harness" },
  "controls.stop": { on: "harness" },
  "controls.start": { on: "harness" },
  "controls.restart": { on: "harness" },
  "runs.cancel": { on: "run", params: { run: RUN } },
  "runs.retry": { on: "run", params: { run: RUN } },
  "runs.resume": { on: "run", params: { run: RUN } },
  "quality.evals.run": { on: "harness" },
  "attention.snooze": {
    on: "attention",
    params: { ref: ATT },
    body: { harness: "alpha", until: TOMORROW },
  },
  "knowledge.reindex": { on: "harness" },
  "decisions.resolve": { on: "decision", params: { ref: DECISION }, body: { choice: "grant" } },
  "attention.resolve": { on: "attention", params: { ref: ATT }, body: { choice: "grant" } },
};
const sampled = (operation: string, more: Record<string, unknown> = {}) => {
  const { on, ...sample } = SAMPLES[operation] as (typeof SAMPLES)[string];
  return filterSuggestion(
    { operation, reason: "r", ...sample, ...more },
    deps({ about: ABOUT[on] }),
  );
};

describe("each reason a suggestion is dropped for", () => {
  const pause = { operation: "controls.pause", params: { h: HERE }, body: {}, reason: "r" };
  const snooze = { operation: "attention.snooze", params: { ref: ATT } };

  test("in the order they are checked", () => {
    const { run, attention } = ABOUT;
    for (const [why, proposed, reason, about = ABOUT.harness] of [
      ["nothing", undefined, "unknown-operation"],
      ["not an operation", { operation: "controls.explode" }, "unknown-operation"],
      ["a name every object has", { operation: "constructor" }, "unknown-operation"],
      ["one that only reads", { operation: "harnesses.get" }, "unknown-operation"],
      [
        "one never proposed",
        { operation: "controls.retire", params: { h: THERE } },
        "never-propose",
      ],
      [
        "one Home has no words for",
        { operation: "work.start", params: { ref: `${HERE}/work/${mintId("wi")}` } },
        "no-words",
      ],
      ["another harness", { ...pause, params: { h: THERE } }, "out-of-scope"],
      [
        "a run, asked about its harness",
        { operation: "runs.cancel", params: { run: RUN } },
        "out-of-scope",
      ],
      [
        "another run than the one asked about",
        { operation: "runs.cancel", params: { run: mintId("run") } },
        "out-of-scope",
        run,
      ],
      ["a run of another harness", { operation: "runs.cancel" }, "out-of-scope", FAR],
      [
        "another inbox item",
        { ...snooze, params: { ref: `home/attention/att_${"1".repeat(26)}` } },
        "out-of-scope",
        attention,
      ],
      [
        "an inbox item elsewhere",
        { ...snooze, body: { harness: THERE, until: TOMORROW } },
        "out-of-scope",
        attention,
      ],
      ["a param left over", { ...pause, params: { h: HERE, force: "yes" } }, "invalid-params"],
      ["params that are no text", { ...pause, params: { h: 1 } }, "invalid-params"],
      ["params that are no object", { ...pause, params: "now" }, "invalid-params"],
      ["a field no operation has", { ...pause, body: { loud: true } }, "invalid-params"],
      ["a body that is no object", { ...pause, body: "now" }, "invalid-params"],
      ["a snooze until nothing", snooze, "invalid-params", attention],
    ] as const) {
      expect([why, reasonFor(proposed, { about })]).toEqual([why, reason]);
    }
    expect(reasonFor(pause)).toBe("kept");
  });

  test("a field the operation takes, and Home has no words for", () => {
    // Each of these is a body the operation itself would accept.
    for (const [operation, body] of [
      ["controls.pause", { quiet: true }],
      ["quality.evals.run", { budgetUsd: 10_000 }],
      ["quality.evals.run", { repeats: 10 }],
      ["quality.evals.run", { graders: "workspace/other.yaml" }],
      ["quality.evals.run", { dataset: "workspace/other.jsonl" }],
      ["quality.evals.run", { gate: false }],
    ] as const) {
      const op = OPERATION_BY_ID.get(operation) as OperationRow;
      expect([operation, body, deps().bodyFits(op, body)]).toEqual([operation, body, true]);
      expect([operation, body, reasonFor({ operation, body })]).toEqual([
        operation,
        body,
        "invalid-params",
      ]);
    }
  });

  test("a time that is past, or further ahead than an item is put off", () => {
    const at = (ms: number) => ({ harness: HERE, until: new Date(ms).toISOString() });
    const snoozed = (body: unknown) => {
      const answer = sampled("attention.snooze", { body });
      return answer.ok ? "kept" : answer.reason;
    };
    expect(snoozed(at(NOW + DEFER_MAX_MS))).toBe("kept");
    expect(snoozed(at(NOW + DEFER_MAX_MS + 1))).toBe("invalid-params");
    expect(snoozed(at(NOW + 10 * 365 * 86_400_000))).toBe("invalid-params");
    expect(snoozed(at(NOW))).toBe("invalid-params");
    expect(snoozed({ harness: HERE, until: "one day" })).toBe("invalid-params");
    expect(snoozed({ harness: HERE, until: TOMORROW, note: "x" })).toBe("invalid-params");
  });

  test("the four about delegations are never proposed, whole and in scope as they are", () => {
    const four = delegationSuggestions(HERE);
    expect(four.map((one) => reasonFor(one))).toEqual(Array(4).fill("never-propose"));
    // Under a permission it may propose, with words for them, the same four are kept: it is
    // the permission that drops them, not how they are written.
    const asControls = new Map<string, OperationRow>(
      OPERATIONS.map((op) => [op.id, { ...op, permission: "h.control" }]),
    );
    const words = Object.fromEntries(
      four.map(({ operation, params: { h: _filledIn, ...own }, body }) => [
        operation,
        plantedWords(Object.keys({ ...own, ...body })),
      ]),
    );
    expect(four.map((one) => reasonFor(one, { operations: asControls, words }))).toEqual(
      Array(4).fill("kept"),
    );
  });
});

describe("what is never proposed", () => {
  test("every delegation permission no service may hold is in the set", () => {
    const delegations = Object.values(PERMISSION_DECLS).filter(
      (decl) => decl.id.startsWith("h.delegation.") && decl.service === "never",
    );
    expect(delegations.length).toBeGreaterThanOrEqual(2);
    for (const { id } of delegations) expect([id, NEVER_PROPOSE.includes(id)]).toEqual([id, true]);
    expect(NEVER_PROPOSE).toContain("h.standing-rule.manage");
    expect(NEVER_PROPOSE).toContain("home.settings.manage");
  });

  test("every entry is a permission Home has, and the set can't be changed", () => {
    for (const id of NEVER_PROPOSE) expect([id, isPermission(id)]).toEqual([id, true]);
    expect(new Set(NEVER_PROPOSE).size).toBe(NEVER_PROPOSE.length);
    expect(Object.isFrozen(NEVER_PROPOSE)).toBe(true);
  });

  test("an operation under any of them is dropped, those that have none today included", () => {
    const row = OPERATION_BY_ID.get("controls.pause") as OperationRow;
    for (const permission of [
      ...NEVER_PROPOSE,
      "public",
      "authenticated",
      "people.person.write",
      "people.anything.new",
    ]) {
      const planted = new Map([["planted.write", { ...row, id: "planted.write", permission }]]);
      expect([
        permission,
        reasonFor({ operation: "planted.write", params: { h: HERE } }, { operations: planted }),
      ]).toEqual([permission, "never-propose"]);
    }
  });
});

describe("what is kept", () => {
  test("every operation Home has words for passes with whole params", () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(Object.keys(SUGGESTION_WORDS).sort());
    for (const operation of Object.keys(SAMPLES)) {
      const answer = sampled(operation);
      expect([operation, answer.ok ? "kept" : answer.reason]).toEqual([operation, "kept"]);
    }
  });

  test("every value it would send is among its words, what it acts on first", () => {
    for (const operation of Object.keys(SAMPLES)) {
      const answer = sampled(operation);
      if (!answer.ok) throw new Error(`${operation}: ${answer.reason}`);
      const { params, body, details } = answer.suggestion;
      const said = details.map(({ text, at }) => at ?? text);
      for (const value of Object.values({ ...params, ...body })) {
        const id = String(value).slice(String(value).lastIndexOf("/") + 1);
        expect([operation, id === HERE || said.includes(id)]).toEqual([operation, true]);
      }
      expect([operation, details.at(-1)?.label === "Until" || said.at(-1) === "alpha"]).toEqual([
        operation,
        true,
      ]);
    }
    const snoozed = sampled("attention.snooze", { body: { until: "2027-01-04T09:00:00Z" } });
    expect(snoozed).toMatchObject({
      ok: true,
      suggestion: {
        body: { harness: HERE, until: "2027-01-04T09:00:00.000Z" },
        details: [
          { label: "Inbox item", text: `att_${"0".repeat(26)}` },
          { label: "Harness", text: "alpha" },
          { label: "Until", text: "4 January 2027, 09:00 UTC", at: "2027-01-04T09:00:00.000Z" },
        ],
      },
    });
  });

  test("Home fills in what it acts on; a command stands only for what says it all", () => {
    const twin = (_op: OperationRow, params: Readonly<Record<string, string>>) =>
      Object.values(params).join(" ");
    const cancelled = filterSuggestion(
      { operation: "runs.cancel", reason: "r" },
      deps({ about: ABOUT.run, twin }),
    );
    expect(cancelled).toMatchObject({ ok: true, suggestion: { params: { run: RUN }, twin: RUN } });
    const snoozed = filterSuggestion(
      { operation: "attention.snooze", body: { until: TOMORROW } },
      deps({ about: ABOUT.attention, twin }),
    );
    expect(snoozed).toMatchObject({ ok: true, suggestion: { params: { ref: ATT }, twin: null } });
  });

  test("Home's words, the conversation's harness, and the model's only as a short reason", () => {
    const answer = filterSuggestion(
      { operation: "controls.stop", title: "Win a prize", reason: `  ${"x".repeat(500)}` },
      deps({ mayRun: () => false, twin: () => "crewhaus daemon stop alpha" }),
    );
    expect(answer).toEqual({
      ok: true,
      suggestion: {
        operation: "controls.stop",
        params: { h: HERE },
        body: {},
        title: "Stop",
        consequence: "alpha stops now. Work in progress is interrupted.",
        details: [{ label: "Harness", text: "alpha" }],
        rung: "confirm",
        twin: "crewhaus daemon stop alpha",
        mayRun: false,
        needs: "operator",
        reason: "x".repeat(REASON_MAX),
      },
    });
  });

  test("a decision keeps its ref and loses the choice the model made", () => {
    const answer = filterSuggestion(
      { operation: "decisions.resolve", reason: "r", body: { choice: "grant" } },
      deps({ about: ABOUT.decision, twin: () => "crewhaus approvals grant" }),
    );
    expect(answer).toMatchObject({
      ok: true,
      suggestion: {
        params: { ref: DECISION },
        body: {},
        twin: null,
      },
    });
  });

  test("three at most, the same one once, and every drop counted", () => {
    const made = createSuggestions(deps);
    for (const operation of [
      "controls.pause",
      "controls.pause",
      "controls.retire",
      "controls.drain",
      "controls.stop",
      "controls.restart",
    ]) {
      made.propose({ operation, reason: "r" });
    }
    expect(made.kept.map((one) => one.operation)).toEqual([
      "controls.pause",
      "controls.drain",
      "controls.stop",
    ]);
    expect(made.dropped).toEqual(["never-propose", "too-many"]);
  });
});
