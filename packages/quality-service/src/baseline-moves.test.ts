/**
 * The receipts for the baseline moves an agent's tool recorded: one per line, as
 * `sys:runtime`, naming the run, the session, the tool call and the reason; none on a
 * second pass; and none for a move whose pin was never written. A move is decided by its
 * outcome, and by the pins only once its grace period is over.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendBaselineMove,
  appendBaselineMoveOutcome,
  appendBaselineMoveReceipt,
  readBaselineMoveReceipts,
} from "@crewhaus/eval-report";
import {
  BASELINE_MOVE_GRACE_MS,
  type BaselineMoveRequest,
  hasUnreceiptedMoves,
  reconcileBaselineMoves,
} from "./baseline-moves";

const DIRS: string[] = [];
afterAll(() => {
  for (const dir of DIRS) rmSync(dir, { recursive: true, force: true });
});

const RUN = "run_00000000000000c1";
const SESSION = "sess_00000000000000c1";
const AT = "2026-11-20T10:00:00.000Z";
/** The clock at `ms` after the moves these tests record. */
const clockAt = (ms: number) => () => Date.parse(AT) + ms;
const DECIDED = clockAt(BASELINE_MOVE_GRACE_MS);

function harness(pins: Record<string, { runId: string }>): { dir: string; evals: string } {
  const dir = mkdtempSync(join(tmpdir(), "baseline-moves-"));
  DIRS.push(dir);
  const evals = join(dir, ".crewhaus", "evals");
  mkdirSync(evals, { recursive: true });
  writeFileSync(join(evals, "baselines.json"), JSON.stringify(pins));
  return { dir, evals };
}

/** A submit that records each request and answers a receipt, replaying a repeated key. */
function recorder() {
  const requests: BaselineMoveRequest[] = [];
  const byKey = new Map<string, string>();
  let n = 0;
  return {
    requests,
    submit: async (
      request: BaselineMoveRequest,
      effect: (receipt: { readonly id: string }) => Promise<unknown>,
    ) => {
      const seen = byKey.get(request.idempotency);
      if (seen !== undefined) return { ok: true, receipt: { id: seen } };
      requests.push(request);
      n += 1;
      const id = `cmd_${String(n).padStart(26, "0")}`;
      byKey.set(request.idempotency, id);
      await effect({ id });
      return { ok: true, receipt: { id } };
    },
  };
}

describe("reconcileBaselineMoves", () => {
  test("a cleared pin gets one receipt naming the run, the session, the tool call and the reason", async () => {
    const { dir, evals } = harness({ "shop::other": { runId: "r9" } });
    mkdirSync(join(dir, ".crewhaus", "sessions"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "sessions", `${SESSION}.jsonl`),
      `${JSON.stringify({
        version: 1,
        kind: "assistant_message",
        ts: Date.parse(AT) - 1000,
        payload: {
          content: [{ type: "tool_use", id: "toolu_01abc", name: "EvalBaselinePin", input: {} }],
        },
      })}\n`,
    );
    const appended = appendBaselineMove(evals, {
      v: 1,
      ts: AT,
      lineage: "shop::smoke",
      from: "r1",
      to: null,
      reason: "reset",
      cmd: "EvalBaselinePin",
      run: RUN,
      session: SESSION,
    });
    expect(appended.ok).toBe(true);
    expect(hasUnreceiptedMoves(dir)).toBe(true);
    const { requests, submit } = recorder();
    const first = await reconcileBaselineMoves(dir, submit, {
      target: "home/harness/x",
      now: DECIDED,
    });
    expect(first).toEqual({ receipted: 1, notLanded: 0, left: 0 });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      kind: "quality.baselines.pin",
      actor: "sys:runtime",
      via: "system",
      ledger: { harness: dir },
      body: {
        run: RUN,
        session: SESSION,
        toolCall: "toolu_01abc",
        reason: "reset",
        from: "r1",
        to: null,
      },
    });
    const marks = readBaselineMoveReceipts(evals).receipts;
    expect([...marks.values()].map((m) => [m.cmd, m.toolCall, m.landed])).toEqual([
      ["cmd_00000000000000000000000001", "toolu_01abc", true],
    ]);
    expect(hasUnreceiptedMoves(dir)).toBe(false);
    // The line itself is never rewritten.
    expect(readFileSync(join(evals, "baseline-moves.jsonl"), "utf8").split("\n")).toHaveLength(2);
    const second = await reconcileBaselineMoves(dir, submit, { now: DECIDED });
    expect(second).toEqual({ receipted: 0, notLanded: 0, left: 0 });
    expect(requests).toHaveLength(1);
  });

  test("a move whose pin was never written is marked, with no receipt", async () => {
    const { dir, evals } = harness({ "shop::smoke": { runId: "r1" } });
    appendBaselineMove(evals, {
      v: 1,
      ts: AT,
      lineage: "shop::smoke",
      from: "r1",
      to: "r2",
      reason: "manual",
      cmd: "EvalBaselinePin",
    });
    const { requests, submit } = recorder();
    const out = await reconcileBaselineMoves(dir, submit, { now: DECIDED });
    expect(out).toEqual({ receipted: 0, notLanded: 1, left: 0 });
    expect(requests).toEqual([]);
    const [mark] = [...readBaselineMoveReceipts(evals).receipts.values()];
    expect(mark?.landed).toBe(false);
    expect(mark?.toolCall).toBe("not recorded");
  });

  test("a submit that is refused leaves the line for the next pass", async () => {
    const { dir, evals } = harness({});
    appendBaselineMove(evals, {
      v: 1,
      ts: AT,
      lineage: "shop::smoke",
      from: "r1",
      to: null,
      reason: "manual",
      cmd: "EvalBaselinePin",
    });
    const out = await reconcileBaselineMoves(dir, async () => ({ ok: false }), { now: DECIDED });
    expect(out.left).toBe(1);
    expect(hasUnreceiptedMoves(dir)).toBe(true);
  });
});

/** One recorded move on `shop::smoke`; its digest. */
function record(
  evals: string,
  from: string | null,
  to: string | null,
  opts: { ts?: string; lineage?: string; landed?: boolean } = {},
): string {
  const ts = opts.ts ?? AT;
  const appended = appendBaselineMove(evals, {
    v: 1,
    ts,
    lineage: opts.lineage ?? "shop::smoke",
    from,
    to,
    reason: "manual",
    cmd: "EvalBaselinePin",
  });
  if (!appended.ok) throw new Error(appended.reason);
  if (opts.landed !== undefined) {
    appendBaselineMoveOutcome(evals, { move: appended.digest, landed: opts.landed, ts });
  }
  return appended.digest;
}
const pinTo = (evals: string, pins: Record<string, { runId: string }>) =>
  writeFileSync(join(evals, "baselines.json"), JSON.stringify(pins));
const landedOf = (evals: string, digest: string) =>
  readBaselineMoveReceipts(evals).receipts.get(digest)?.landed;

describe("a move is receipted when its pin landed", () => {
  test("a refused move gets no receipt when a later one on the lineage landed", async () => {
    const { dir, evals } = harness({ "shop::smoke": { runId: "z" } });
    const a = record(evals, "x", "y", { landed: false });
    const b = record(evals, "x", "z", { landed: true });
    const { requests, submit } = recorder();
    const out = await reconcileBaselineMoves(dir, submit, { now: clockAt(0) });
    expect(out).toEqual({ receipted: 1, notLanded: 1, left: 0 });
    expect(requests.map((r) => [r.kind, r.body["from"], r.body["to"]])).toEqual([
      ["quality.baselines.pin", "x", "z"],
    ]);
    expect([landedOf(evals, a), landedOf(evals, b)]).toEqual([false, true]);
  });

  test("a move with no outcome yet is left, then receipted once when it landed", async () => {
    const { dir, evals } = harness({ "shop::smoke": { runId: "x" } });
    const digest = record(evals, "x", "y");
    const { requests, submit } = recorder();
    const now = clockAt(BASELINE_MOVE_GRACE_MS - 1);
    const early = await reconcileBaselineMoves(dir, submit, { now });
    expect(early).toEqual({ receipted: 0, notLanded: 0, left: 1 });
    expect(existsSync(join(evals, "baseline-moves.receipts.jsonl"))).toBe(false);
    expect(requests).toEqual([]);
    expect(hasUnreceiptedMoves(dir)).toBe(true);
    pinTo(evals, { "shop::smoke": { runId: "y" } });
    appendBaselineMoveOutcome(evals, { move: digest, landed: true, ts: AT });
    expect(await reconcileBaselineMoves(dir, submit, { now })).toMatchObject({ receipted: 1 });
    expect(await reconcileBaselineMoves(dir, submit, { now })).toEqual({
      receipted: 0,
      notLanded: 0,
      left: 0,
    });
    expect(requests).toHaveLength(1);
    expect(hasUnreceiptedMoves(dir)).toBe(false);
  });

  test("after the grace period with no pin it is marked, and an outcome that arrives late is receipted once", async () => {
    const { dir, evals } = harness({ "shop::smoke": { runId: "x" } });
    const digest = record(evals, "x", "y");
    const { requests, submit } = recorder();
    const first = await reconcileBaselineMoves(dir, submit, { now: DECIDED });
    expect(first).toEqual({ receipted: 0, notLanded: 1, left: 0 });
    expect(landedOf(evals, digest)).toBe(false);
    expect(hasUnreceiptedMoves(dir)).toBe(false);
    appendBaselineMoveOutcome(evals, { move: digest, landed: true, ts: AT });
    expect(hasUnreceiptedMoves(dir)).toBe(true);
    const late = await reconcileBaselineMoves(dir, submit, { now: DECIDED });
    expect(late).toEqual({ receipted: 1, notLanded: 0, left: 0 });
    expect(landedOf(evals, digest)).toBe(true);
    await reconcileBaselineMoves(dir, submit, { now: DECIDED });
    expect(requests).toHaveLength(1);
  });

  test("with no outcome, the pins decide after the grace period", async () => {
    const dayAhead = new Date(Date.parse(AT) + 86_400_000).toISOString();
    const rows: ReadonlyArray<
      [string, string | null, Record<string, { runId: string }>, [string | null, string][], boolean]
    > = [
      ["pinned where it says", "y", { "shop::smoke": { runId: "y" } }, [], true],
      ["cleared, and nothing pinned", null, {}, [], true],
      ["cleared, and still pinned", null, { "shop::smoke": { runId: "x" } }, [], false],
      ["a later line moved on from it", "y", { "shop::smoke": { runId: "z" } }, [["y", "z"]], true],
      [
        "a later line moved on from elsewhere",
        "y",
        { "shop::smoke": { runId: "z" } },
        [["x", "z"]],
        false,
      ],
    ];
    for (const [name, to, pins, later, landed] of rows) {
      for (const ts of [AT, dayAhead]) {
        const { dir, evals } = harness(pins);
        const digest = record(evals, "x", to, { ts });
        for (const [from, next] of later) record(evals, from, next, { landed: true });
        await reconcileBaselineMoves(dir, recorder().submit, { now: DECIDED });
        expect([name, ts, landedOf(evals, digest)]).toEqual([name, ts, landed]);
      }
    }
  });

  test("an earlier line, or one on another lineage, moved nothing on", async () => {
    const { dir, evals } = harness({ "shop::smoke": { runId: "x" } });
    record(evals, "y", "x", { landed: true });
    const digest = record(evals, "x", "y");
    record(evals, "y", "z", { lineage: "shop::other", landed: true });
    await reconcileBaselineMoves(dir, recorder().submit, { now: DECIDED });
    expect(landedOf(evals, digest)).toBe(false);
  });

  test("pins that cannot be read leave only the lines that need them", async () => {
    const { dir, evals } = harness({});
    writeFileSync(join(evals, "baselines.json"), "{ not json");
    const told = record(evals, "x", "y", { landed: true });
    const untold = record(evals, "y", "z");
    const { requests, submit } = recorder();
    const out = await reconcileBaselineMoves(dir, submit, { now: DECIDED });
    expect(out).toEqual({ receipted: 1, notLanded: 0, left: 1 });
    expect(requests).toHaveLength(1);
    expect([landedOf(evals, told), landedOf(evals, untold)]).toEqual([true, undefined]);
  });
});

describe("a record that ends in a line cut short", () => {
  test("a clear recorded after it is receipted once", async () => {
    const { dir, evals } = harness({});
    writeFileSync(join(evals, "baseline-moves.jsonl"), '{"v":1,"ts":"2026-11');
    record(evals, "x", null, { landed: true });
    const { requests, submit } = recorder();
    for (const receipted of [1, 0]) {
      const out = await reconcileBaselineMoves(dir, submit, { now: DECIDED });
      expect(out).toEqual({ receipted, notLanded: 0, left: 0 });
    }
    expect(requests.map((r) => [r.body["from"], r.body["to"]])).toEqual([["x", null]]);
  });
});

describe("the newest moves are settled, each at most once", () => {
  const MIB = 1024 * 1024;

  test("the last line of a moves file past the read limit is receipted once", async () => {
    const { dir, evals } = harness({});
    const path = join(evals, "baseline-moves.jsonl");
    writeFileSync(path, "");
    truncateSync(path, 8 * MIB + 1);
    appendFileSync(path, "\n");
    record(evals, "x", null, { landed: true });
    const { requests, submit } = recorder();
    expect(await reconcileBaselineMoves(dir, submit, { now: DECIDED })).toMatchObject({
      receipted: 1,
    });
    await reconcileBaselineMoves(dir, submit, { now: DECIDED });
    expect(requests.map((r) => r.body["to"])).toEqual([null]);
  });

  test("past the receipts read, only a line newer than the oldest receipt read is open", async () => {
    const { dir, evals } = harness({});
    const at = (minutes: number) => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
    const path = join(evals, "baseline-moves.receipts.jsonl");
    writeFileSync(path, "");
    truncateSync(path, 32 * MIB + 1);
    appendFileSync(path, "\n");
    record(evals, "a", "b", { ts: at(0), landed: true });
    const newer = record(evals, "b", "c", { ts: at(20), landed: true });
    // No receipt in what was read: nothing is known to be without one.
    const { requests, submit } = recorder();
    expect(hasUnreceiptedMoves(dir)).toBe(false);
    appendBaselineMoveReceipt(evals, {
      v: 1,
      move: "0".repeat(64),
      toolCall: "not recorded",
      landed: false,
      ts: at(10),
    });
    const out = await reconcileBaselineMoves(dir, submit, { now: DECIDED });
    expect(out).toEqual({ receipted: 1, notLanded: 0, left: 0 });
    expect(requests.map((r) => r.body["from"])).toEqual(["b"]);
    expect([...readBaselineMoveReceipts(evals).receipts.keys()]).toEqual(["0".repeat(64), newer]);
  });
});
