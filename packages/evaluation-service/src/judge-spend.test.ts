/**
 * The `evaluation:` judge in a budgeted run reserves its call on the run's
 * spend meter and settles it there, beside the run's own calls, so the run's
 * cap and the harness's period count it before it is sent. A gate that blocks
 * (`retry`, `halt`, `escalate`) never serves an answer whose judge call the
 * budget refused: the run ends with exit 33. A judge waiting for room stops
 * waiting on the turn's stop, and a blocking gate stopped there never serves
 * the ungraded answer: a terminal timer ends the run as `timeout`, and a host
 * stop ends it as stopped. The same holds for a stop that lands while the
 * judge's call is in flight: the stop rides on the call, and a verdict that
 * lands after it is discarded.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { EXIT_CODES } from "@crewhaus/errors";
import { createRunContext } from "@crewhaus/run-context";
import { openPeriodSpendMeter, runChatLoop, spendMeterOf } from "@crewhaus/runtime-core";
import { scriptedJudge, tempDirs } from "./__fixtures__/helpers";
import { scriptedModel } from "./__fixtures__/loop";
import { buildRunEvaluation } from "./evaluation";

const dirs = tempDirs();
afterEach(() => dirs.cleanup());

/** Every line of the harness's monthly period ledgers. */
function ledgerLines(harness: string): Array<Record<string, unknown>> {
  const budget = join(harness, ".crewhaus", "run", "control", "budget");
  const out: Array<Record<string, unknown>> = [];
  if (!existsSync(budget)) return out;
  for (const period of readdirSync(budget).filter((p) => p.startsWith("month-"))) {
    for (const seg of readdirSync(join(budget, period))) {
      for (const line of readFileSync(join(budget, period, seg), "utf8").split("\n")) {
        if (line !== "") out.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
  }
  return out;
}

describe("the evaluation judge in a budgeted run", () => {
  test("reserves and settles its call on the run's spend meter and the harness's period", async () => {
    const harness = dirs.make();
    const { adapter: judge, requests } = scriptedJudge(() => ({
      score: 5,
      rationale: "good",
      criterion_scores: { criteria: 5 },
    }));
    const evaluation = buildRunEvaluation(
      {
        grader: { type: "llm_judge", criteria: "answers the question" },
        threshold: 0.7,
        onFail: "retry",
        maxRetries: 1,
      },
      "claude-haiku-4-5",
      { judgeAdapter: judge },
    );
    const runContext = createRunContext();
    await runChatLoop({
      model: "claude-sonnet-4-6",
      instructions: "answer",
      _adapter: scriptedModel([[{ type: "text", text: "14 days." }]]) as never,
      tools: [],
      evaluation,
      budget: {
        usdMicros: 5_000_000,
        onExceed: { kind: "stop" },
        period: { every: "month", usdMicros: 100_000_000 },
      },
      spendLedgerRoot: harness,
      singleTurn: true,
      seedMessages: [{ role: "user", content: "how long is the refund window?" }],
      installSigintHandler: false,
      spinner: false,
      stdout: () => {},
      persistSession: false,
      runContext,
    });
    expect(requests).toHaveLength(1);
    const lines = ledgerLines(harness);
    const judgeIds = lines
      .filter((l) => l["op"] === "reserve" && String(l["id"]).startsWith("rsv_judge_"))
      .map((l) => l["id"]);
    expect(judgeIds).toHaveLength(1);
    expect(lines.find((l) => l["op"] === "reserve" && l["id"] === judgeIds[0])).toMatchObject({
      role: "judge",
      model: "claude-haiku-4-5",
    });
    expect(lines.filter((l) => l["op"] === "settle" && l["id"] === judgeIds[0])).toHaveLength(1);
    // The run's call and the judge's: 10 in + 5 out on Sonnet (105) and 1000 in + 100 out on Haiku (1500).
    expect(spendMeterOf(runContext)?.snapshot()).toMatchObject({
      spentMicros: 105 + 1_500,
      activeReservations: 0,
    });
  });
});

/** One turn answering `text` on Sonnet (10 in + 5 out: 105 micros), graded by a judge that fails it. */
async function gatedRun(opts: {
  readonly onFail: "retry" | "halt" | "escalate" | "note";
  readonly runCapMicros: number;
  readonly periodCapMicros?: number;
}): Promise<{ out?: string; err?: unknown; judgeRequests: number }> {
  const harness = dirs.make();
  const { adapter: judge, requests } = scriptedJudge(() => ({
    score: 1,
    rationale: "wrong",
    criterion_scores: { criteria: 1 },
  }));
  const evaluation = buildRunEvaluation(
    {
      grader: { type: "llm_judge", criteria: "answers the question" },
      threshold: 0.7,
      onFail: opts.onFail,
      maxRetries: 1,
    },
    "claude-haiku-4-5",
    { judgeAdapter: judge },
  );
  try {
    const out = await runChatLoop({
      model: "claude-sonnet-4-6",
      instructions: "answer",
      _adapter: scriptedModel([
        [{ type: "text", text: "UNGRADED" }],
        [{ type: "text", text: "UNGRADED" }],
      ]) as never,
      tools: [],
      evaluation,
      budget: {
        usdMicros: opts.runCapMicros,
        onExceed: { kind: "stop" },
        ...(opts.periodCapMicros !== undefined
          ? { period: { every: "month" as const, usdMicros: opts.periodCapMicros } }
          : {}),
      },
      spendLedgerRoot: harness,
      singleTurn: true,
      seedMessages: [{ role: "user", content: "q" }],
      installSigintHandler: false,
      spinner: false,
      stdout: () => {},
      persistSession: false,
      runContext: createRunContext(),
    });
    return { out, judgeRequests: requests.length };
  } catch (err) {
    return { err, judgeRequests: requests.length };
  }
}

describe("a blocking evaluation gate whose judge call the budget refuses", () => {
  for (const onFail of ["retry", "halt", "escalate"] as const) {
    for (const [label, caps] of [
      ["the run's cap", { runCapMicros: 100 }],
      ["the period's cap", { runCapMicros: 5_000_000, periodCapMicros: 105 }],
    ] as const) {
      test(`on_fail ${onFail}, ${label}: the run ends with exit 33 and the answer is not served`, async () => {
        const r = await gatedRun({ onFail, ...caps });
        expect(r.out).toBeUndefined();
        expect(r.judgeRequests).toBe(0);
        expect(r.err).toMatchObject({
          name: "RunFailedError",
          report: { class: "crewhaus_budget", exitCode: 33 },
        });
        expect(String((r.err as { report: { detail: string } }).report.detail)).toContain(
          "before the evaluation of turn 1",
        );
      });
    }
  }

  test("on_fail note leaves the turn ungraded, as for any judge error", async () => {
    const r = await gatedRun({ onFail: "note", runCapMicros: 100 });
    expect(r.err).toBeUndefined();
    expect(r.out).toBe("UNGRADED");
    expect(r.judgeRequests).toBe(0);
  });

  test("with room to spare, the judge grades and the halt gate stops the run", async () => {
    const r = await gatedRun({ onFail: "halt", runCapMicros: 5_000_000 });
    expect(r.judgeRequests).toBe(1);
    expect(r.err).toMatchObject({ report: { class: "evaluation" } });
  });
});

/**
 * A single-turn run on Sonnet whose call streams "hi", graded by a judge that
 * would fail it (score 1) under `onFail`. While the run's call streams, another
 * holder reserves the whole period and holds it until the test releases it, so
 * the judge waits for room. The stream's only await is that holder's ledger
 * write: the run's own call completes and settles before any trigger fires,
 * and a stop lands in the judge's wait (or at the gate before it).
 */
async function waitingJudgeRun(opts: {
  readonly onFail: "retry" | "halt" | "escalate" | "note";
  readonly turnTimeoutMs?: number;
  readonly deadlineMs?: number;
  /** Abort the run context this long after the run's call has answered. */
  readonly abortAfterResponseMs?: number;
}): Promise<{
  readonly out?: string;
  readonly err?: unknown;
  readonly judgeRequests: number;
  readonly sawResponse: boolean;
  readonly lines: Array<Record<string, unknown>>;
}> {
  const harness = dirs.make();
  const period = { every: "month" as const, usdMicros: 1_000_000 };
  const { adapter: judge, requests } = scriptedJudge(() => ({
    score: 1,
    rationale: "wrong",
    criterion_scores: { criteria: 1 },
  }));
  const evaluation = buildRunEvaluation(
    {
      grader: { type: "llm_judge", criteria: "x" },
      threshold: 0.7,
      onFail: opts.onFail,
      maxRetries: 0,
    },
    "claude-haiku-4-5",
    { judgeAdapter: judge },
  );
  const other = openPeriodSpendMeter({ period, root: harness });
  const stop = new AbortController();
  const adapter = {
    providerId: "anthropic",
    features: {
      caching: false,
      tool_use: true,
      vision: false,
      thinking: false,
      web_search: false,
    },
    estimateTokens: () => 0,
    stream() {
      return (async function* () {
        yield { kind: "message_start", usage: { input: 10, output: 0 } };
        yield { kind: "content_block_start", index: 0, block: { type: "text", text: "" } };
        yield {
          kind: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "hi" },
        };
        yield { kind: "content_block_stop", index: 0 };
        await other.reserve("elsewhere", 1_000_000);
        yield { kind: "message_delta", stopReason: "end_turn", usage: { input: 10, output: 5 } };
        yield { kind: "message_stop" };
      })();
    },
  };
  const runContext = createRunContext({ abortSignal: stop.signal });
  let sawResponse = false;
  const unsubscribe = runContext.eventBus.subscribe((e) => {
    if (e.kind !== "model_response") return;
    sawResponse = true;
    const after = opts.abortAfterResponseMs;
    if (after !== undefined) setTimeout(() => stop.abort(), after);
  });
  let out: string | undefined;
  let err: unknown;
  try {
    out = await runChatLoop({
      model: "claude-sonnet-4-6",
      instructions: "a",
      maxTokens: 100,
      _adapter: adapter as never,
      tools: [],
      evaluation,
      budget: { usdMicros: 900_000, onExceed: { kind: "stop" }, period },
      spendLedgerRoot: harness,
      singleTurn: true,
      seedMessages: [{ role: "user", content: "q" }],
      installSigintHandler: false,
      spinner: false,
      stdout: () => {},
      persistSession: false,
      runContext,
      ...(opts.turnTimeoutMs !== undefined ? { turnTimeoutMs: opts.turnTimeoutMs } : {}),
      ...(opts.deadlineMs !== undefined ? { deadlineMs: opts.deadlineMs } : {}),
    });
  } catch (caught) {
    err = caught;
  }
  unsubscribe();
  // Read while the other holder still holds: the run ended without waiting for it.
  const lines = ledgerLines(harness);
  const result = { out, err, judgeRequests: requests.length, sawResponse, lines };
  await other.release("elsewhere");
  return result;
}

/** The run's call answered and settled, the judge sent nothing, and the other holder still holds. */
function expectStoppedInTheJudgesWait(r: Awaited<ReturnType<typeof waitingJudgeRun>>): void {
  expect(r.sawResponse).toBe(true);
  const runSettles = r.lines.filter(
    (l) =>
      l["op"] === "settle" &&
      !String(l["id"]).startsWith("rsv_judge_") &&
      !String(l["id"]).includes("elsewhere"),
  );
  expect(runSettles).toHaveLength(1);
  expect(
    r.lines.filter((l) => l["op"] === "reserve" && String(l["id"]).includes("elsewhere")),
  ).toHaveLength(1);
  expect(
    r.lines.filter((l) => l["op"] !== "reserve" && String(l["id"]).includes("elsewhere")),
  ).toEqual([]);
  expect(r.judgeRequests).toBe(0);
  expect(r.lines.filter((l) => String(l["id"]).startsWith("rsv_judge_"))).toEqual([]);
}

describe("a judge waiting for room on the period", () => {
  test("stops waiting when the turn stops, and sends nothing", async () => {
    const r = await waitingJudgeRun({ onFail: "halt", abortAfterResponseMs: 50 });
    // The stop ends the run: the ungraded answer is never its result.
    expect(r.out).toBeUndefined();
    expect(r.err).toMatchObject({ name: "AbortError" });
    expectStoppedInTheJudgesWait(r);
  });
});

describe("a blocking gate whose judge is stopped while it waits for room", () => {
  // The timers below are triggers, never asserted durations: each fires after
  // the run's call has settled, while the judge waits on the other holder.
  for (const [label, timer] of [
    ["the turn timeout", { turnTimeoutMs: 400 }],
    ["the run deadline", { deadlineMs: 400 }],
  ] as const) {
    test(`on_fail halt, ${label}: the run ends as a timeout, never with the answer`, async () => {
      const r = await waitingJudgeRun({ onFail: "halt", ...timer });
      expect(r.out).toBeUndefined();
      expect(r.err).toMatchObject({
        name: "RunFailedError",
        report: { class: "timeout", exitCode: EXIT_CODES.timeout },
      });
      expectStoppedInTheJudgesWait(r);
    });
  }

  test("on_fail note, the turn timeout: a terminal timer still ends the run as a timeout", async () => {
    const r = await waitingJudgeRun({ onFail: "note", turnTimeoutMs: 400 });
    expect(r.out).toBeUndefined();
    expect(r.err).toMatchObject({ report: { class: "timeout" } });
    expectStoppedInTheJudgesWait(r);
  });

  for (const onFail of ["halt", "retry", "escalate"] as const) {
    test(`on_fail ${onFail}, a host stop: the run ends as stopped, never with the answer`, async () => {
      const r = await waitingJudgeRun({ onFail, abortAfterResponseMs: 50 });
      expect(r.out).toBeUndefined();
      expect(r.err).toMatchObject({ name: "AbortError" });
      expectStoppedInTheJudgesWait(r);
    });
  }

  test("on_fail note, a host stop: the ungraded answer stands, as a note gate never blocks", async () => {
    const r = await waitingJudgeRun({ onFail: "note", abortAfterResponseMs: 50 });
    expect(r.err).toBeUndefined();
    expect(r.out).toBe("hi");
    expectStoppedInTheJudgesWait(r);
  });
});

/**
 * A run whose judge call is in flight when a stop lands: the judge's stream
 * waits for the stop it is handed on its request, then either answers anyway
 * (`late`: a provider that does not cancel, whose verdict passes) or ends as a
 * cancelled call does (`cancelled`). With no signal on the request it waits a
 * fixed trigger instead. No budget is involved.
 */
async function inFlightJudgeRun(opts: {
  readonly onFail: "halt" | "note";
  readonly judge: "late" | "cancelled";
  readonly turnTimeoutMs?: number;
  readonly deadlineMs?: number;
  /** Abort the run context once the judge's call is in flight. */
  readonly hostStop?: true;
}): Promise<{
  readonly out?: string;
  readonly err?: unknown;
  readonly judgeRequests: number;
  readonly judgeSignals: number;
}> {
  const { adapter: inner, requests } = scriptedJudge(() => ({
    score: 5,
    rationale: "good",
    criterion_scores: { criteria: 5 },
  }));
  const stop = new AbortController();
  let judgeSignals = 0;
  const judge = {
    ...inner,
    stream(req: Parameters<typeof inner.stream>[0]) {
      const signal = (req as { signal?: AbortSignal }).signal;
      if (signal !== undefined) judgeSignals += 1;
      const answer = inner.stream(req);
      return (async function* () {
        if (opts.hostStop === true) stop.abort();
        await (signal !== undefined
          ? new Promise<void>((resolve) => {
              if (signal.aborted) resolve();
              else signal.addEventListener("abort", () => resolve(), { once: true });
            })
          : new Promise<void>((resolve) => setTimeout(resolve, 1_000)));
        if (opts.judge === "cancelled") {
          const cancelled = new Error("the request was cancelled");
          cancelled.name = "AbortError";
          throw cancelled;
        }
        yield* answer;
      })();
    },
  };
  const evaluation = buildRunEvaluation(
    {
      grader: { type: "llm_judge", criteria: "x" },
      threshold: 0.7,
      onFail: opts.onFail,
      maxRetries: 0,
    },
    "claude-haiku-4-5",
    { judgeAdapter: judge as never },
  );
  let out: string | undefined;
  let err: unknown;
  try {
    out = await runChatLoop({
      model: "claude-sonnet-4-6",
      instructions: "a",
      maxTokens: 100,
      _adapter: scriptedModel([[{ type: "text", text: "hi" }]]) as never,
      tools: [],
      evaluation,
      singleTurn: true,
      seedMessages: [{ role: "user", content: "q" }],
      installSigintHandler: false,
      spinner: false,
      stdout: () => {},
      persistSession: false,
      runContext: createRunContext({ abortSignal: stop.signal }),
      ...(opts.turnTimeoutMs !== undefined ? { turnTimeoutMs: opts.turnTimeoutMs } : {}),
      ...(opts.deadlineMs !== undefined ? { deadlineMs: opts.deadlineMs } : {}),
    });
  } catch (caught) {
    err = caught;
  }
  return { out, err, judgeRequests: requests.length, judgeSignals };
}

describe("a stop that lands while the judge's call is in flight", () => {
  // The timers are triggers, never asserted durations: each fires while the
  // judge's stream waits.
  for (const onFail of ["halt", "note"] as const) {
    for (const [label, timer] of [
      ["the turn timeout", { turnTimeoutMs: 200 }],
      ["the run deadline", { deadlineMs: 200 }],
    ] as const) {
      test(`on_fail ${onFail}, ${label}: a verdict that lands late is discarded, and the run ends as a timeout`, async () => {
        const r = await inFlightJudgeRun({ onFail, judge: "late", ...timer });
        expect(r.judgeRequests).toBe(1);
        expect(r.out).toBeUndefined();
        expect(r.err).toMatchObject({
          name: "RunFailedError",
          report: { class: "timeout", exitCode: EXIT_CODES.timeout },
        });
      });
    }
  }

  test("the stop rides on the judge's request, and a cancelled call ends the run as a timeout", async () => {
    const r = await inFlightJudgeRun({ onFail: "halt", judge: "cancelled", turnTimeoutMs: 200 });
    expect(r.judgeRequests).toBe(1);
    expect(r.judgeSignals).toBe(1);
    expect(r.out).toBeUndefined();
    expect(r.err).toMatchObject({ name: "RunFailedError", report: { class: "timeout" } });
  });

  test("on_fail halt, a host stop: a cancelled judge call ends the run as stopped", async () => {
    const r = await inFlightJudgeRun({ onFail: "halt", judge: "cancelled", hostStop: true });
    expect(r.judgeSignals).toBe(1);
    expect(r.out).toBeUndefined();
    expect(r.err).toMatchObject({ name: "AbortError" });
  });
});
