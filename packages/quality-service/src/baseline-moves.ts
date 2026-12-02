/**
 * Receipts for the baseline pins an agent's tool moved or cleared.
 *
 * `EvalBaselinePin` records each move in `.crewhaus/evals/baseline-moves.jsonl` before
 * it writes the pin (eval-report's `appendBaselineMove`). A writer's pass, and Home's
 * sweep, then writes one `quality.baselines.pin` command receipt per line not receipted
 * yet, as `sys:runtime`, through the caller's own `commands.submit`, and marks the line
 * in `baseline-moves.receipts.jsonl`; the line itself is never rewritten. A line whose
 * pin was never written (the lineage is not pinned where the line says, and no later
 * line moved it on) is marked as not landed, with no receipt: nothing moved.
 *
 * The tool call the move was made by is read from the session's own event log, when the
 * line names a session and its log is in the harness's default sessions folder; else it
 * is "not recorded". Every read is contained and only from a regular file.
 */
import { join } from "node:path";
import { SESSION_ID_RE } from "@crewhaus/control-contract";
import {
  type BaselineMove,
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
  readonly now?: () => number;
};

export type ReconciledMoves = {
  /** Lines given a receipt now. */
  readonly receipted: number;
  /** Lines marked as not landed (their pin was never written). */
  readonly notLanded: number;
  /** Lines left for the next pass (the submit or the mark failed). */
  readonly left: number;
};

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
 * One receipt per baseline move not receipted yet, then its mark. Safe to run from more
 * than one writer at once: each line's receipt is submitted under a key the line names,
 * so a second submit replays the first.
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
  const { receipts, unreadable } = readBaselineMoveReceipts(evalsDir);
  // A mark file that cannot be read is no proof of what is unreceipted: wait.
  if (unreadable !== undefined) return { ...out, left: moves.length };
  const open = moves.filter((m) => !receipts.has(m.digest));
  if (open.length === 0) return out;
  const pins = pinnedNow(harnessDir);
  if (pins === undefined) return { ...out, left: open.length };
  const now = opts.now ?? Date.now;
  for (const { move, digest } of open) {
    const index = moves.findIndex((m) => m.digest === digest);
    const later = moves.slice(index + 1).some((m) => m.move.lineage === move.lineage);
    const current = pins.get(move.lineage);
    const landed = later || (move.to === null ? current === undefined : current === move.to);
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

/** Whether a harness has a baseline move with no receipt yet: a sweep's cheap test. */
export function hasUnreceiptedMoves(harnessDir: string): boolean {
  const evalsDir = join(harnessDir, EVALS_REL);
  const { moves } = readBaselineMoves(evalsDir);
  if (moves.length === 0) return false;
  const { receipts } = readBaselineMoveReceipts(evalsDir);
  return moves.some((m) => !receipts.has(m.digest));
}
