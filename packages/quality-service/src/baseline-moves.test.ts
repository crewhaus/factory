/**
 * The receipts for the baseline moves an agent's tool recorded: one per line, as
 * `sys:runtime`, naming the run, the session, the tool call and the reason; none on a
 * second pass; and none for a move whose pin was never written.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendBaselineMove, readBaselineMoveReceipts } from "@crewhaus/eval-report";
import {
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
    const first = await reconcileBaselineMoves(dir, submit, { target: "home/harness/x" });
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
    const second = await reconcileBaselineMoves(dir, submit);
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
    const out = await reconcileBaselineMoves(dir, submit);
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
    const out = await reconcileBaselineMoves(dir, async () => ({ ok: false }));
    expect(out.left).toBe(1);
    expect(hasUnreceiptedMoves(dir)).toBe(true);
  });
});
