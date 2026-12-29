/**
 * The record of what the assistant was used for: what a line holds and never holds, and the
 * daily caps it is read for. The day is faked; nothing waits.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AssistantHome,
  aboutHarness,
  assistantHome,
  errorOf,
} from "./__test__/assistant-home";
import {
  type UsageEnd,
  type UsageLedger,
  capReached,
  openUsageLedger,
  usagePrincipal,
} from "./usage";

const DAY = Date.parse("2026-12-20T12:00:00.000Z");
const ANA = "prn_01jc0000000000000000000001";
const BEN = "prn_01jc0000000000000000000002";
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function ledger() {
  const root = mkdtempSync(join(tmpdir(), "assistant-usage-"));
  roots.push(root);
  const state = { at: DAY, warned: [] as string[] };
  const usage = openUsageLedger(root, {
    now: () => state.at,
    onWarn: (line) => void state.warned.push(line),
  });
  return { root, state, usage, file: join(root, "assistant", "usage", "000001.jsonl") };
}

const turn = (id: string, principal = ANA) => ({
  id,
  principal,
  scope: "home/harness/hrn_00000000000000a1",
  provider: "anthropic",
  model: "m",
});
function answered(usage: UsageLedger, id: string, cost: number | null, principal = ANA): void {
  expect(usage.started(turn(id, principal))).toBe(true);
  const end: UsageEnd = {
    ...turn(id, principal),
    usage: { in: 10, out: 1, costUsdMicros: cost },
    pieces: 1,
    withheld: 0,
    warned: 0,
    toolCalls: 0,
    suggestions: 0,
    dropped: 0,
    outcome: "answered",
  };
  expect(usage.ended(end)).toBe(true);
}

describe("what today adds up to", () => {
  test("a priced answer by its cost, any other as one of unknown cost, each member's own", () => {
    const { usage } = ledger();
    expect(usage.usedToday(ANA)).toEqual({ costUsdMicros: 0, unpricedAnswers: 0 });
    answered(usage, "c/1", 400);
    answered(usage, "c/2", 600);
    answered(usage, "c/3", null);
    answered(usage, "d/1", 5_000, BEN);
    expect(usage.usedToday(ANA)).toEqual({ costUsdMicros: 1_000, unpricedAnswers: 1 });
    expect(usage.usedToday(BEN)).toEqual({ costUsdMicros: 5_000, unpricedAnswers: 0 });
  });

  test("one that started and never ended counts, as unknown", () => {
    const { usage } = ledger();
    usage.started(turn("c/1"));
    expect(usage.usedToday(ANA)).toEqual({ costUsdMicros: 0, unpricedAnswers: 1 });
  });

  test("a new day (UTC) starts at nothing, and yesterday is read no further", () => {
    const { usage, state } = ledger();
    for (let i = 0; i < 700; i += 1) answered(usage, `c/${i}`, 1);
    expect(usage.usedToday(ANA)?.costUsdMicros).toBe(700);
    state.at = Date.parse("2026-12-21T00:00:00.000Z");
    expect(usage.usedToday(ANA)).toEqual({ costUsdMicros: 0, unpricedAnswers: 0 });
    answered(usage, "e/1", 7);
    expect(usage.usedToday(ANA)).toEqual({ costUsdMicros: 7, unpricedAnswers: 0 });
  });

  test("a damaged line of today counts as an answer of unknown cost; an older one as none", () => {
    const { usage, state, file } = ledger();
    answered(usage, "c/1", 100);
    appendFileSync(file, "{torn\n");
    expect(usage.usedToday(ANA)).toEqual({ costUsdMicros: 100, unpricedAnswers: 1 });
    state.at += 86_400_000;
    answered(usage, "c/2", 5);
    answered(usage, "c/3", 5);
    // Newer lines of today stand after it, and nothing says it is of today: it is counted
    // until a line of the day before is met.
    expect(usage.usedToday(ANA)).toEqual({ costUsdMicros: 10, unpricedAnswers: 1 });
    state.at += 86_400_000;
    answered(usage, "c/4", 5);
    expect(usage.usedToday(ANA)).toEqual({ costUsdMicros: 5, unpricedAnswers: 0 });
  });

  test("lines that cannot be opened: nothing is said of today", () => {
    const { usage, file } = ledger();
    answered(usage, "c/1", 100);
    renameSync(file, `${file}.away`);
    mkdirSync(file);
    expect(usage.usedToday(ANA)).toBeUndefined();
  });

  test("asking what was used makes no folder", () => {
    const { usage, root } = ledger();
    usage.usedToday(ANA);
    expect(existsSync(join(root, "assistant"))).toBe(false);
  });

  test("the caps: dollars over priced answers, a count over the others", () => {
    const caps = { dailyCapUsd: 0.01, dailyCapAnswers: 2 };
    for (const [costUsdMicros, unpricedAnswers, reached] of [
      [9_999, 1, false],
      [10_000, 0, true],
      [0, 2, true],
    ] as const) {
      expect(capReached({ costUsdMicros, unpricedAnswers }, caps)).toBe(reached);
    }
  });

  test("Home's own key is named `home`, never as this computer's user", () => {
    expect(usagePrincipal({ principal: "local:sam@laptop", actor: null, via: "bootstrap" })).toBe(
      "home",
    );
    expect(usagePrincipal({ principal: ANA, actor: null, via: "bootstrap" })).toBe(ANA);
  });
});

describe("through a question", () => {
  let home: AssistantHome;
  let a: { id: string; dir: string };
  let shift = 0;
  const file = (): string => join(home.t.hangarRoot, "assistant", "usage", "000001.jsonl");
  const lines = (): Record<string, unknown>[] =>
    existsSync(file())
      ? readFileSync(file(), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];

  beforeAll(async () => {
    home = await assistantHome({ now: () => Date.now() + shift });
    a = await home.harness("alpha");
  }, 60_000);
  beforeEach(() => {
    rmSync(join(home.t.hangarRoot, "assistant"), { recursive: true, force: true });
    home.model.is = { state: "ready", provider: "anthropic", model: "claude-sonnet-5" };
    home.model.usage = { inputTokens: 1_000, outputTokens: 100 };
  });
  afterAll(async () => {
    await home?.t.stop();
  });

  test("two lines, only their closed fields, nothing anyone wrote; readable by the owner alone", async () => {
    home.model.script(
      {
        calls: [
          {
            name: "suggest",
            input: { operation: "controls.pause", reason: "REASON-CANARY" },
          },
          { name: "harnesses_get" },
        ],
      },
      "ANSWER-CANARY",
    );
    const res = await home.ask("QUESTION-CANARY?", aboutHarness(a.id));
    expect(res.status).toBe(200);
    const [started, ended, ...more] = lines();
    expect(more).toEqual([]);
    const id = `${String(res.body["conversation"])}/1`;
    const common = {
      v: 1,
      id,
      principal: home.owner,
      scope: aboutHarness(a.id),
      provider: "anthropic",
      model: "claude-sonnet-5",
    };
    expect(started).toEqual({ ...common, at: started?.["at"], state: "started" });
    expect(ended).toEqual({
      ...common,
      at: ended?.["at"],
      state: "ended",
      usage: { in: 2_000, out: 200, costUsdMicros: expect.any(Number) },
      pieces: 3,
      withheld: 0,
      warned: 0,
      toolCalls: 2,
      suggestions: 1,
      dropped: 0,
      outcome: "answered",
    });
    const text = readFileSync(file(), "utf8");
    for (const canary of ["QUESTION", "ANSWER", "REASON"]) expect(text).not.toContain(canary);
    if (process.platform !== "win32") {
      expect(statSync(file()).mode & 0o777).toBe(0o600);
      expect(statSync(join(file(), "..")).mode & 0o777).toBe(0o700);
    }
  });

  test("a model that fails after it was asked: counted, and its words go nowhere", async () => {
    home.model.script(() => {
      throw new Error("PROVIDER-CANARY said no");
    });
    const res = await home.ask("Why?", aboutHarness(a.id));
    expect([res.status, errorOf(res)["reason"]]).toEqual([503, "model_failed"]);
    expect(errorOf(res)["message"]).toBe("The model didn't answer.");
    expect(JSON.stringify([res.body, home.t.warnings])).not.toContain("PROVIDER-CANARY");
    expect(home.t.warnings.join("\n")).toContain("did not answer: Error");
    expect(lines().at(-1)).toMatchObject({
      state: "ended",
      outcome: "failed",
      usage: { costUsdMicros: null },
    });
    const status = await home.call("GET", "/api/v1/assistant");
    expect(status.body["usedToday"]).toEqual({ costUsdMicros: 0, unpricedAnswers: 1 });
  });

  test("a model with no known price costs an unknown amount, never nothing", async () => {
    home.model.is = { state: "ready", provider: "anthropic", model: "a-model-nobody-priced" };
    home.model.script("ok");
    const res = await home.ask("Why?", aboutHarness(a.id));
    expect((res.body["usage"] as Record<string, unknown>)["costUsdMicros"]).toBeNull();
    expect(res.body["usedToday"]).toEqual({ costUsdMicros: 0, unpricedAnswers: 1 });
    // The same for a provider that does not say what an answer used.
    home.model.is = { state: "ready", provider: "anthropic", model: "claude-sonnet-5" };
    home.model.usage = undefined;
    home.model.script("ok");
    expect((await home.ask("Why?", aboutHarness(a.id))).body["usedToday"]).toEqual({
      costUsdMicros: 0,
      unpricedAnswers: 2,
    });
  });

  test("both caps, and the day after", async () => {
    try {
      expect((await home.settings({ dailyCapUsd: 0.01, dailyCapAnswers: 1 })).status).toBe(200);
      // Each call costs more than a cent, so the second call of one long answer is never made.
      home.model.usage = { inputTokens: 100_000, outputTokens: 1_000 };
      home.model.script({ calls: [{ name: "harnesses_get" }] }, "never said");
      const long = await home.ask("Tell me everything.", aboutHarness(a.id));
      expect([long.status, errorOf(long)["reason"], errorOf(long)["message"]]).toEqual([
        429,
        "daily_limit",
        "You've reached today's limit.",
      ]);
      expect(home.model.requests).toHaveLength(1);
      expect(lines().at(-1)).toMatchObject({ outcome: "capped" });
      home.model.script("never said");
      expect((await home.ask("And now?", aboutHarness(a.id))).status).toBe(429);
      expect(home.model.requests).toHaveLength(0);
      shift += 86_400_000;
      home.model.usage = undefined;
      home.model.script("ok");
      const tomorrow = await home.call("POST", "/api/v1/assistant/turns", {
        body: { question: "And today?", about: aboutHarness(a.id) },
        secret: home.t.token,
      });
      expect(tomorrow.status).toBe(200);
      home.model.script("never said");
      const again = await home.call("POST", "/api/v1/assistant/turns", {
        body: { question: "Again?", about: aboutHarness(a.id) },
        secret: home.t.token,
      });
      expect([again.status, home.model.requests.length]).toEqual([429, 0]);
    } finally {
      shift = 0;
      await home.settings({ dailyCapUsd: 100, dailyCapAnswers: 500 });
    }
  });

  test("a day whose lines cannot be read, or written, asks no model", async () => {
    home.model.script("ok");
    expect((await home.ask("Why?", aboutHarness(a.id))).status).toBe(200);
    renameSync(file(), `${file()}.away`);
    mkdirSync(file());
    home.model.script("never said");
    const unread = await home.ask("Why?", aboutHarness(a.id));
    expect([unread.status, errorOf(unread)["reason"]]).toEqual([503, "usage_unrecorded"]);
    expect(home.model.requests).toHaveLength(0);
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    rmSync(join(home.t.hangarRoot, "assistant"), { recursive: true });
    mkdirSync(join(home.t.hangarRoot, "assistant"), { mode: 0o500 });
    try {
      const unwritten = await home.ask("Why?", aboutHarness(a.id));
      expect([unwritten.status, errorOf(unwritten)["reason"]]).toEqual([503, "usage_unrecorded"]);
      expect(home.model.requests).toHaveLength(0);
    } finally {
      chmodSync(join(home.t.hangarRoot, "assistant"), 0o700);
    }
  });
});
