/**
 * The record of an agent's baseline moves: an outcome line names its move and is never
 * taken for one, both files are read from their newest end with whole lines only, and a
 * file that is a link or a special file is unreadable at once.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BASELINE_MOVES_FILENAME,
  BASELINE_MOVE_RECEIPTS_FILENAME,
  type BaselineMove,
  appendBaselineHoldEnded,
  appendBaselineMove,
  appendBaselineMoveOutcome,
  appendBaselineMoveReceipt,
  baselineMoveDigest,
  readBaselineMoveReceipts,
  readBaselineMoves,
} from "./baseline-moves";

const ROOTS: string[] = [];
function evalsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "crewhaus-moves-"));
  ROOTS.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of ROOTS) rmSync(dir, { recursive: true, force: true });
});

const MIB = 1024 * 1024;
const WINDOW = 8 * MIB;
const TS = "2026-11-20T10:00:00.000Z";
const move = (from: string | null, to: string | null, lineage = "shop::smoke"): BaselineMove => ({
  v: 1,
  ts: TS,
  lineage,
  from,
  to,
  reason: "manual",
  cmd: "EvalBaselinePin",
});
function append(dir: string, m: BaselineMove): string {
  const out = appendBaselineMove(dir, m);
  if (!out.ok) throw new Error(out.reason);
  return out.digest;
}

describe("how a move ended", () => {
  test("an outcome line is no move and is not skipped, and the move keeps its digest", () => {
    const dir = evalsDir();
    const digest = append(dir, move("r1", "r2"));
    expect(digest).toBe(baselineMoveDigest(JSON.stringify(move("r1", "r2"))));
    const [before] = readBaselineMoves(dir).moves;
    expect(before).toEqual({ move: move("r1", "r2"), digest });
    expect(appendBaselineMoveOutcome(dir, { move: digest, landed: true, ts: TS })).toEqual({
      ok: true,
    });
    const read = readBaselineMoves(dir);
    expect(read).toEqual({
      moves: [{ move: move("r1", "r2"), digest, landed: true }],
      skipped: 0,
      olderLeftOut: false,
    });
  });

  test("an outcome that says a move landed stands over one that says not, and one that names no line is ignored", () => {
    const dir = evalsDir();
    const digest = append(dir, move("r1", null));
    appendBaselineMoveOutcome(dir, { move: "0".repeat(64), landed: true, ts: TS });
    appendBaselineMoveOutcome(dir, { move: digest, landed: false, ts: TS });
    expect(readBaselineMoves(dir).moves.map((m) => m.landed)).toEqual([false]);
    // Two calls in one millisecond may record the same line, and one of them landed.
    appendBaselineMoveOutcome(dir, { move: digest, landed: true, ts: TS });
    appendBaselineMoveOutcome(dir, { move: digest, landed: false, ts: TS });
    const read = readBaselineMoves(dir);
    expect(read.moves.map((m) => m.landed)).toEqual([true]);
    expect(read.skipped).toBe(0);
  });

  test("an outcome of another shape is skipped, and says nothing about the move", () => {
    const dir = evalsDir();
    const digest = append(dir, move("r1", "r2"));
    const bad = [
      { v: 2, outcome: digest, landed: true, ts: TS },
      { v: 1, outcome: digest.slice(1), landed: true, ts: TS },
      { v: 1, outcome: digest, landed: "yes", ts: TS },
      { v: 1, outcome: digest, landed: true, ts: "then" },
    ];
    for (const line of bad) {
      appendFileSync(join(dir, BASELINE_MOVES_FILENAME), `${JSON.stringify(line)}\n`);
    }
    const read = readBaselineMoves(dir);
    expect(read.skipped).toBe(bad.length);
    expect(read.moves).toEqual([{ move: move("r1", "r2"), digest }]);
  });

  test("a receipt for a landed move stands over an earlier one that says it did not", () => {
    const dir = evalsDir();
    const base = { v: 1, move: "a".repeat(64), toolCall: "not recorded", ts: TS } as const;
    const cmd = `cmd_${"1".padStart(26, "0")}`;
    appendBaselineMoveReceipt(dir, { ...base, landed: false });
    appendBaselineMoveReceipt(dir, { ...base, landed: true, cmd });
    appendBaselineMoveReceipt(dir, { ...base, landed: false });
    const read = readBaselineMoveReceipts(dir);
    expect(read.receipts.get(base.move)).toEqual({ ...base, landed: true, cmd });
    expect([read.olderLeftOut, read.oldestTs]).toEqual([false, TS]);
  });
});

describe("a line is added on a line of its own", () => {
  test("after a line that was cut short, a move, its outcome and a receipt are each read back", () => {
    const dir = evalsDir();
    const path = join(dir, BASELINE_MOVES_FILENAME);
    writeFileSync(path, '{"v":1,"ts":"2026-11');
    const digest = append(dir, move("r1", null));
    appendBaselineMoveOutcome(dir, { move: digest, landed: true, ts: TS });
    const read = readBaselineMoves(dir);
    expect(read.moves).toEqual([{ move: move("r1", null), digest, landed: true }]);
    expect(read.skipped).toBe(1);
    const receipts = join(dir, BASELINE_MOVE_RECEIPTS_FILENAME);
    writeFileSync(receipts, '{"v":1');
    const receipt = {
      v: 1,
      move: digest,
      toolCall: "not recorded",
      landed: false,
      ts: TS,
    } as const;
    appendBaselineMoveReceipt(dir, receipt);
    expect(readBaselineMoveReceipts(dir).receipts.get(digest)).toEqual(receipt);
  });

  test("a file that ends in a line end, or is empty, gains no blank line", () => {
    const dir = evalsDir();
    const path = join(dir, BASELINE_MOVES_FILENAME);
    writeFileSync(path, "");
    append(dir, move("r1", "r2"));
    append(dir, move("r2", null));
    expect(readFileSync(path, "utf8")).toBe(
      `${JSON.stringify(move("r1", "r2"))}\n${JSON.stringify(move("r2", null))}\n`,
    );
  });
});

describe("a move is written only when it can be read back", () => {
  test("a long lineage is recorded, and one past the limit is refused", () => {
    const dir = evalsDir();
    append(dir, move("r1", null, `shop::${"d".repeat(520)}`));
    expect(readBaselineMoves(dir)).toMatchObject({
      moves: [{ digest: expect.any(String) }],
      skipped: 0,
    });
    const before = readFileSync(join(dir, BASELINE_MOVES_FILENAME), "utf8");
    const refused = appendBaselineMove(dir, move("r1", null, "d".repeat(64 * 1024 + 1)));
    expect(!refused.ok && refused.reason).toContain("the record cannot hold");
    expect(readFileSync(join(dir, BASELINE_MOVES_FILENAME), "utf8")).toBe(before);
  });

  test("a move that names a run no record may name is refused, and writes nothing", () => {
    const dir = evalsDir();
    for (const bad of [
      move("../r1", null),
      { ...move("r1", null), run: "job:42" },
      { ...move("r1", null), pinnedAt: "then" },
    ]) {
      expect(appendBaselineMove(dir, bad).ok).toBe(false);
    }
    expect(existsSync(join(dir, BASELINE_MOVES_FILENAME))).toBe(false);
  });
});

describe("the end of a hold", () => {
  test("is read back as no move and is not skipped, and one no record may hold is refused", () => {
    const dir = evalsDir();
    const good = { lineage: "shop::smoke", run: "run_b", ts: TS };
    expect(appendBaselineHoldEnded(dir, good).ok).toBe(true);
    for (const bad of [{ run: "../r1" }, { lineage: "" }, { ts: "then" }]) {
      expect(appendBaselineHoldEnded(dir, { ...good, ...bad }).ok).toBe(false);
    }
    expect(readBaselineMoves(dir)).toEqual({ moves: [], skipped: 0, olderLeftOut: false });
    expect(
      readFileSync(join(dir, BASELINE_MOVES_FILENAME), "utf8").trim().split("\n"),
    ).toHaveLength(1);
  });
});

describe("the newest lines are read", () => {
  test("past the limit the last line is read, and older lines are said to be left out", () => {
    const dir = evalsDir();
    const path = join(dir, BASELINE_MOVES_FILENAME);
    append(dir, move("r0", "r1"));
    truncateSync(path, WINDOW + 10);
    appendFileSync(path, "\n");
    append(dir, move("r1", null));
    const read = readBaselineMoves(dir);
    expect(read.olderLeftOut).toBe(true);
    expect(read.moves.map((m) => m.move.to)).toEqual([null]);
    // A small file is read whole.
    const small = evalsDir();
    append(small, move("r0", "r1"));
    append(small, move("r1", null));
    expect(readBaselineMoves(small).moves).toHaveLength(2);
    expect(readBaselineMoves(small).olderLeftOut).toBe(false);
  });

  /** A file whose last `tail` bytes start at the first move's line. */
  function cutAt(tail: number): string {
    const dir = evalsDir();
    const path = join(dir, BASELINE_MOVES_FILENAME);
    const head = `${"x".repeat(99)}\n`;
    const last = `\n${JSON.stringify(move("r2", null))}\n`;
    writeFileSync(path, `${head}${JSON.stringify(move("r1", "r2"))}\n`);
    truncateSync(path, head.length + tail - last.length);
    appendFileSync(path, last);
    expect(statSync(path).size).toBe(head.length + tail);
    return dir;
  }

  test("a cut that falls exactly between two lines keeps the whole line after it", () => {
    const whole = readBaselineMoves(cutAt(WINDOW));
    expect(whole.olderLeftOut).toBe(true);
    expect(whole.moves.map((m) => [m.move.from, m.move.to])).toEqual([
      ["r1", "r2"],
      ["r2", null],
    ]);
    // One byte into the line, the line is partial and is dropped.
    const partial = readBaselineMoves(cutAt(WINDOW + 1));
    expect(partial.moves.map((m) => m.move.from)).toEqual(["r2"]);
  });

  test("a cut window with no line end holds no line", () => {
    const dir = evalsDir();
    append(dir, move("r1", "r2"));
    truncateSync(join(dir, BASELINE_MOVES_FILENAME), 2 * WINDOW);
    expect(readBaselineMoves(dir)).toEqual({ moves: [], skipped: 0, olderLeftOut: true });
  });

  test("the receipts window is four times the moves window, and names its oldest receipt", () => {
    const dir = evalsDir();
    const path = join(dir, BASELINE_MOVE_RECEIPTS_FILENAME);
    const receipt = (c: string, ts: string) =>
      ({ v: 1, move: c.repeat(64), toolCall: "not recorded", landed: false, ts }) as const;
    appendBaselineMoveReceipt(dir, receipt("a", "2026-11-01T00:00:00.000Z"));
    truncateSync(path, 4 * WINDOW - 4096);
    appendFileSync(path, "\n");
    appendBaselineMoveReceipt(dir, receipt("b", "2026-11-02T00:00:00.000Z"));
    const held = readBaselineMoveReceipts(dir);
    expect([held.olderLeftOut, held.receipts.size]).toEqual([false, 2]);
    truncateSync(path, 4 * WINDOW + 10);
    appendFileSync(path, "\n");
    appendBaselineMoveReceipt(dir, receipt("c", "2026-11-03T00:00:00.000Z"));
    const cut = readBaselineMoveReceipts(dir);
    expect([...cut.receipts.keys()]).toEqual(["b".repeat(64), "c".repeat(64)]);
    expect([cut.olderLeftOut, cut.oldestTs]).toEqual([true, "2026-11-02T00:00:00.000Z"]);
  });

  test("a link is unreadable, and no file is no moves", () => {
    const dir = evalsDir();
    expect(readBaselineMoves(dir)).toEqual({ moves: [], skipped: 0, olderLeftOut: false });
    const elsewhere = join(dir, "elsewhere.jsonl");
    writeFileSync(elsewhere, `${JSON.stringify(move("r1", null))}\n`);
    symlinkSync(elsewhere, join(dir, BASELINE_MOVES_FILENAME));
    const read = readBaselineMoves(dir);
    expect(read.moves).toEqual([]);
    expect(read.unreadable).toBeString();
  });

  test("a folder that leads out of the project and holds no record is no record", () => {
    const root = evalsDir();
    const shared = evalsDir();
    mkdirSync(join(shared, "evals"));
    symlinkSync(shared, join(root, ".crewhaus"));
    const evals = join(root, ".crewhaus", "evals");
    expect(readBaselineMoves(evals).unreadable).toBeUndefined();
    // With a file there, it is one that cannot be read.
    writeFileSync(join(shared, "evals", BASELINE_MOVES_FILENAME), "");
    expect(readBaselineMoves(evals).unreadable).toBeString();
  });

  test.skipIf(process.platform === "win32")("a FIFO is unreadable, at once", () => {
    const dir = evalsDir();
    for (const name of [BASELINE_MOVES_FILENAME, BASELINE_MOVE_RECEIPTS_FILENAME]) {
      expect(Bun.spawnSync(["mkfifo", join(dir, name)]).exitCode).toBe(0);
    }
    expect(readBaselineMoves(dir).unreadable).toBeString();
    expect(readBaselineMoveReceipts(dir).unreadable).toBeString();
  });
});
