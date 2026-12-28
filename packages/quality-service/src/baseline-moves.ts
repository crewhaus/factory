/**
 * Receipts for the baseline pins an agent's tool moved or cleared.
 *
 * `EvalBaselinePin` records each move in `.crewhaus/evals/baseline-moves.jsonl` before
 * it writes the pin (eval-report's `appendBaselineMove`), and how it ended once the write
 * has (`appendBaselineMoveOutcome`). A writer's pass, and Home's sweep, then writes one
 * `quality.baselines.pin` command receipt per move that landed and is not receipted yet,
 * as `sys:runtime`, through the caller's own `commands.submit`, and marks the line in
 * `baseline-moves.receipts.jsonl`; the line itself is never rewritten. A move that did not
 * land is marked so, with no receipt: nothing moved.
 *
 * A line with no outcome is left alone for {@link BASELINE_MOVE_GRACE_MS}, while its pin
 * may still be on its way. After that it landed when the lineage is pinned where the line
 * says, or a later line on the lineage moved on from there. An outcome that says landed
 * and arrives after a line was marked as not landed still gets the move its receipt.
 *
 * The tool call the move was made by is read from the session's own event log, when the
 * line names a session and its log is in the harness's default sessions folder; else it
 * is "not recorded". Every read is contained and only from a regular file.
 */
import { join } from "node:path";
import { SESSION_ID_RE } from "@crewhaus/control-contract";
import {
  type BaselineMove,
  type BaselineMoveReceiptsRead,
  type RecordedBaselineMove,
  appendBaselineMoveReceipt,
  readBaselineMoveReceipts,
  readBaselineMoves,
} from "@crewhaus/eval-report";
import { openForReadSync } from "@crewhaus/tool-safety/fs";

/** What the reconciler asks the caller's command service to write. */
export type BaselineMoveRequest = {
  readonly kind: "quality.baselines.pin";
  readonly actor: "sys:runtime";
  readonly target?: string;
  readonly ledger: { readonly harness: string };
  readonly via: "system";
  readonly body: Readonly<Record<string, unknown>>;
  /** One key per line: a second pass over the same line is a replay, never a second receipt. */
  readonly idempotency: string;
};

/** The caller's `commands.submit` (the control service's, as the CLI and Home hold it). */
export type BaselineMoveSubmit = (
  request: BaselineMoveRequest,
  effect: (receipt: { readonly id: string }) => Promise<{
    readonly settle: { readonly state: "succeeded" };
    readonly value: true;
  }>,
) => Promise<{ readonly ok: boolean; readonly receipt?: { readonly id: string } }>;

export type ReconcileMovesOptions = {
  /** The receipt's target ref (`home/harness/<hrn_>`); absent, the receipt names itself. */
  readonly target?: string;
  /** The clock the grace period is read against and marks are stamped with. */
  readonly now?: () => number;
};

export type ReconciledMoves = {
  /** Lines given a receipt now. */
  readonly receipted: number;
  /** Lines marked as not landed (their pin was never written). */
  readonly notLanded: number;
  /**
   * Lines left for the next pass: with no outcome yet and inside the grace period, or
   * the pins, the submit or the mark failed.
   */
  readonly left: number;
};

/**
 * How long a line with no outcome is left before the pins decide it: time for the tool
 * to write its pin and say how that ended.
 */
export const BASELINE_MOVE_GRACE_MS = 10 * 60_000;

const EVALS_REL = join(".crewhaus", "evals");
const MAX_PINS_BYTES = 8 * 1024 * 1024;
const MAX_SESSION_LOG_BYTES = 32 * 1024 * 1024;

/** The runs each lineage is pinned to now, read whole and contained; `undefined` when unreadable. */
function pinnedNow(harnessDir: string): Map<string, string> | undefined {
  const read = openForReadSync(harnessDir, join(EVALS_REL, "baselines.json"), {
    maxBytes: MAX_PINS_BYTES,
    followLeafSymlink: false,
  });
  if (!read.ok) return read.code === "not-found" ? new Map() : undefined;
  if (read.truncated) return undefined;
  try {
    const file = JSON.parse(read.text) as Record<string, { runId?: unknown }>;
    const out = new Map<string, string>();
    for (const [key, entry] of Object.entries(file ?? {})) {
      if (typeof entry?.runId === "string") out.set(key, entry.runId);
    }
    return out;
  } catch {
    return undefined;
  }
}

/**
 * The id of the newest `EvalBaselinePin` tool call the session recorded at or before
 * `ts`, or `"not recorded"`.
 */
export function toolCallOf(harnessDir: string, move: BaselineMove): string {
  const session = move.session;
  if (session === undefined || !SESSION_ID_RE.test(session)) return "not recorded";
  const read = openForReadSync(harnessDir, join(".crewhaus", "sessions", `${session}.jsonl`), {
    maxBytes: MAX_SESSION_LOG_BYTES,
    followLeafSymlink: false,
  });
  if (!read.ok) return "not recorded";
  const at = Date.parse(move.ts);
  let found: string | undefined;
  for (const line of read.text.split("\n")) {
    if (!line.includes("EvalBaselinePin")) continue;
    let event: { kind?: unknown; ts?: unknown; payload?: { content?: unknown } };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      continue;
    }
    if (event.kind !== "assistant_message") continue;
    const ts = typeof event.ts === "number" ? event.ts : Date.parse(String(event.ts ?? ""));
    if (Number.isFinite(ts) && Number.isFinite(at) && ts > at) continue;
    const content = event.payload?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<{ type?: unknown; name?: unknown; id?: unknown }>) {
      if (
        block.type === "tool_use" &&
        block.name === "EvalBaselinePin" &&
        typeof block.id === "string" &&
        /^[A-Za-z0-9_-]{1,128}$/.test(block.id)
      ) {
        found = block.id;
      }
    }
  }
  return found ?? "not recorded";
}

/**
 * The recorded moves still to be decided or receipted: those with no receipt, and those
 * marked as not landed whose outcome says they did.
 *
 * A receipt is written after its line. So when older receipts were left out of the read,
 * only a line newer than the oldest receipt read is known to have none; any other is
 * taken as receipted.
 */
function openMoves(
  moves: ReadonlyArray<RecordedBaselineMove>,
  read: BaselineMoveReceiptsRead,
): RecordedBaselineMove[] {
  const oldest = read.oldestTs === undefined ? Number.POSITIVE_INFINITY : Date.parse(read.oldestTs);
  return moves.filter((m) => {
    const receipt = read.receipts.get(m.digest);
    if (receipt !== undefined) return !receipt.landed && m.landed === true;
    return !read.olderLeftOut || Date.parse(m.move.ts) > oldest;
  });
}

/** The newest position in `moves` that moved each lineage on from each pin (or from none). */
function movedOnFrom(
  moves: ReadonlyArray<RecordedBaselineMove>,
): (lineage: string, from: string | null) => number {
  const last = new Map<string, number>();
  const id = (lineage: string, from: string | null) => JSON.stringify([lineage, from]);
  moves.forEach(({ move }, i) => last.set(id(move.lineage, move.from), i));
  return (lineage, from) => last.get(id(lineage, from)) ?? -1;
}

/**
 * One receipt per baseline move that landed and is not receipted yet, then its mark.
 * Safe to run from more than one writer at once, and beside the tool: each line's receipt
 * is submitted under a key the line names, so a second submit replays the first, and a
 * line whose pin may still be on its way is left.
 */
export async function reconcileBaselineMoves(
  harnessDir: string,
  submit: BaselineMoveSubmit,
  opts: ReconcileMovesOptions = {},
): Promise<ReconciledMoves> {
  const evalsDir = join(harnessDir, EVALS_REL);
  const out = { receipted: 0, notLanded: 0, left: 0 };
  const { moves } = readBaselineMoves(evalsDir);
  if (moves.length === 0) return out;
  const receipts = readBaselineMoveReceipts(evalsDir);
  // A mark file that cannot be read is no proof of what is unreceipted: wait.
  if (receipts.unreadable !== undefined) return { ...out, left: moves.length };
  const open = openMoves(moves, receipts);
  if (open.length === 0) return out;
  const now = opts.now ?? Date.now;
  const at = now();
  const pins = pinnedNow(harnessDir);
  const lastFrom = movedOnFrom(moves);
  const position = new Map(moves.map((m, i) => [m.digest, i]));
  for (const { move, digest, landed: ended } of open) {
    let landed: boolean;
    if (ended !== undefined) {
      landed = ended;
    } else if (Math.abs(at - Date.parse(move.ts)) < BASELINE_MOVE_GRACE_MS || pins === undefined) {
      // Its pin may still be on its way, or what is pinned cannot be read: not decided yet.
      out.left += 1;
      continue;
    } else {
      const current = pins.get(move.lineage) ?? null;
      landed =
        current === move.to || lastFrom(move.lineage, move.to) > (position.get(digest) ?? -1);
    }
    const toolCall = toolCallOf(harnessDir, move);
    const ts = new Date(now()).toISOString();
    if (!landed) {
      const marked = appendBaselineMoveReceipt(evalsDir, {
        v: 1,
        move: digest,
        toolCall,
        landed: false,
        ts,
      });
      if (marked.ok) out.notLanded += 1;
      else out.left += 1;
      continue;
    }
    let answer: Awaited<ReturnType<BaselineMoveSubmit>>;
    try {
      answer = await submit(
        {
          kind: "quality.baselines.pin",
          actor: "sys:runtime",
          ...(opts.target !== undefined ? { target: opts.target } : {}),
          ledger: { harness: harnessDir },
          via: "system",
          body: {
            ...(move.run !== undefined ? { run: move.run } : {}),
            ...(move.session !== undefined ? { session: move.session } : {}),
            toolCall,
            reason: move.reason,
            from: move.from,
            to: move.to,
          },
          idempotency: `baseline-move-${digest.slice(0, 48)}`,
        },
        async () => ({ settle: { state: "succeeded" }, value: true }),
      );
    } catch {
      out.left += 1;
      continue;
    }
    if (!answer.ok || answer.receipt === undefined) {
      out.left += 1;
      continue;
    }
    const marked = appendBaselineMoveReceipt(evalsDir, {
      v: 1,
      move: digest,
      cmd: answer.receipt.id,
      toolCall,
      landed: true,
      ts,
    });
    if (marked.ok) out.receipted += 1;
    else out.left += 1;
  }
  return out;
}

/** Whether a harness has a baseline move the reconciler still has to settle: a sweep's cheap test. */
export function hasUnreceiptedMoves(harnessDir: string): boolean {
  const evalsDir = join(harnessDir, EVALS_REL);
  const { moves } = readBaselineMoves(evalsDir);
  if (moves.length === 0) return false;
  return openMoves(moves, readBaselineMoveReceipts(evalsDir)).length > 0;
}
