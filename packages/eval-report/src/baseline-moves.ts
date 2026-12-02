/**
 * The record of each baseline pin an agent's tool moved or cleared.
 *
 * `EvalBaselinePin` appends one content-free line to `baseline-moves.jsonl` beside
 * `baselines.json` before it writes the pin: when, which lineage, the run it moved from
 * and to (`null` for none), the reason, and the run and session the call came from. A
 * reconciler (quality-service's `reconcileBaselineMoves`) later writes one command
 * receipt per line and marks the line in `baseline-moves.receipts.jsonl`, never
 * rewriting it, so Home shows each move beside a person's re-anchors.
 *
 * Every file here is written in place without following a link, and read only when it
 * is a regular file inside its root.
 */
import { createHash } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { appendContained, joinRel, openForReadSync } from "@crewhaus/tool-safety/fs";
import type { RebaselineReason } from "./history";

export const BASELINE_MOVES_FILENAME = "baseline-moves.jsonl";
export const BASELINE_MOVE_RECEIPTS_FILENAME = "baseline-moves.receipts.jsonl";

/** The reasons a moved or cleared pin may name. */
export const BASELINE_MOVE_REASONS = [
  "instrument-changed",
  "cases-changed",
  "baseline-unreadable",
  "reset",
  "manual",
] as const satisfies readonly RebaselineReason[];

/** One moved or cleared pin, as the tool recorded it. Content-free. */
export type BaselineMove = {
  readonly v: 1;
  readonly ts: string;
  /** The lineage's baseline key. */
  readonly lineage: string;
  /** The run the pin named before; `null` when there was none. */
  readonly from: string | null;
  /** The run the pin names after; `null` for a cleared pin. */
  readonly to: string | null;
  readonly reason: RebaselineReason;
  readonly cmd: "EvalBaselinePin";
  /** The run the call came from, when it came from one. */
  readonly run?: string;
  /** The session the call came from, when it came from one. */
  readonly session?: string;
};

/** A receipted line: the receipt written for it, and the tool call it was found under. */
export type BaselineMoveReceipt = {
  readonly v: 1;
  /** {@link baselineMoveDigest} of the line. */
  readonly move: string;
  /** The receipt id, or absent when the move did not land and nothing was receipted. */
  readonly cmd?: string;
  /** The tool call id the session recorded for it, or `"not recorded"`. */
  readonly toolCall: string;
  /** `false` when the pin the line names was never written. */
  readonly landed: boolean;
  readonly ts: string;
};

/** The most of either file read. */
const MAX_MOVES_BYTES = 8 * 1024 * 1024;

/** A run or session id as a record may name one: a safe path segment, never a path. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const CMD_RE = /^cmd_[0-9a-z]{26}$/;

/** Where the files live: the evals directory as a root and a path inside it. */
function rootOf(evalsDir: string): { readonly root: string; readonly rel: string } {
  const abs = resolve(evalsDir);
  const inWorkspace = basename(abs) === "evals" && basename(dirname(abs)) === ".crewhaus";
  return {
    root: inWorkspace ? dirname(dirname(abs)) : abs,
    rel: inWorkspace ? ".crewhaus/evals" : "",
  };
}

/** sha256 hex of one line's text: how a receipt names the line it is for. */
export function baselineMoveDigest(line: string): string {
  return createHash("sha256").update(line).digest("hex");
}

function isTime(v: unknown): v is string {
  return typeof v === "string" && Number.isFinite(Date.parse(v));
}

/** A parsed line as a move, or `undefined` when it is not one. */
export function baselineMoveOf(value: unknown): BaselineMove | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  const id = (v: unknown) => typeof v === "string" && ID_RE.test(v) && !v.includes("..");
  const runOrNull = (v: unknown) => v === null || id(v);
  const ok =
    r["v"] === 1 &&
    isTime(r["ts"]) &&
    typeof r["lineage"] === "string" &&
    r["lineage"] !== "" &&
    (r["lineage"] as string).length <= 512 &&
    runOrNull(r["from"]) &&
    runOrNull(r["to"]) &&
    (BASELINE_MOVE_REASONS as readonly unknown[]).includes(r["reason"]) &&
    r["cmd"] === "EvalBaselinePin" &&
    (r["run"] === undefined || id(r["run"])) &&
    (r["session"] === undefined || id(r["session"]));
  return ok ? (r as BaselineMove) : undefined;
}

/**
 * Append one move, creating the file (0600) on first use. Never through a link, never
 * to a file with another name. Answers why not, when it was not written.
 */
export function appendBaselineMove(
  evalsDir: string,
  move: BaselineMove,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const { root, rel } = rootOf(evalsDir);
  const appended = appendContained(
    root,
    joinRel(rel, BASELINE_MOVES_FILENAME),
    `${JSON.stringify(move)}\n`,
    { createParents: true, mode: 0o600, hardLinks: "refuse" },
  );
  return appended.ok ? { ok: true } : { ok: false, reason: appended.reason };
}

/** Lines of a JSONL file under the evals directory, read whole; `[]` when there is none. */
function linesOf(evalsDir: string, name: string): { lines: string[]; unreadable?: string } {
  const { root, rel } = rootOf(evalsDir);
  const read = openForReadSync(root, joinRel(rel, name), {
    maxBytes: MAX_MOVES_BYTES,
    followLeafSymlink: false,
  });
  if (!read.ok) {
    return read.code === "not-found" ? { lines: [] } : { lines: [], unreadable: read.reason };
  }
  let text = read.text;
  // A capped read keeps only the whole lines it holds.
  if (read.truncated) text = text.slice(0, text.lastIndexOf("\n") + 1);
  return { lines: text.split("\n").filter((line) => line.trim() !== "") };
}

export type BaselineMovesRead = {
  readonly moves: ReadonlyArray<{ readonly move: BaselineMove; readonly digest: string }>;
  /** Lines that are not a move, by count: never shown. */
  readonly skipped: number;
  /** Why the file could not be read, when it could not. */
  readonly unreadable?: string;
};

/** Every recorded move, oldest first. A read: nothing is written. */
export function readBaselineMoves(evalsDir: string): BaselineMovesRead {
  const { lines, unreadable } = linesOf(evalsDir, BASELINE_MOVES_FILENAME);
  const moves: { move: BaselineMove; digest: string }[] = [];
  let skipped = 0;
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    const move = baselineMoveOf(parsed);
    if (move === undefined) skipped += 1;
    else moves.push({ move, digest: baselineMoveDigest(line) });
  }
  return { moves, skipped, ...(unreadable !== undefined ? { unreadable } : {}) };
}

/** The receipts written for moves, by the digest of the line each one is for. */
export function readBaselineMoveReceipts(evalsDir: string): {
  readonly receipts: ReadonlyMap<string, BaselineMoveReceipt>;
  readonly unreadable?: string;
} {
  const { lines, unreadable } = linesOf(evalsDir, BASELINE_MOVE_RECEIPTS_FILENAME);
  const receipts = new Map<string, BaselineMoveReceipt>();
  for (const line of lines) {
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (
      typeof r !== "object" ||
      r === null ||
      r["v"] !== 1 ||
      typeof r["move"] !== "string" ||
      !DIGEST_RE.test(r["move"]) ||
      (r["cmd"] !== undefined && (typeof r["cmd"] !== "string" || !CMD_RE.test(r["cmd"]))) ||
      typeof r["toolCall"] !== "string" ||
      typeof r["landed"] !== "boolean" ||
      !isTime(r["ts"])
    ) {
      continue;
    }
    if (!receipts.has(r["move"])) receipts.set(r["move"], r as unknown as BaselineMoveReceipt);
  }
  return { receipts, ...(unreadable !== undefined ? { unreadable } : {}) };
}

/** Mark one move receipted. Never through a link. */
export function appendBaselineMoveReceipt(
  evalsDir: string,
  receipt: BaselineMoveReceipt,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const { root, rel } = rootOf(evalsDir);
  const appended = appendContained(
    root,
    joinRel(rel, BASELINE_MOVE_RECEIPTS_FILENAME),
    `${JSON.stringify(receipt)}\n`,
    { createParents: true, mode: 0o600, hardLinks: "refuse" },
  );
  return appended.ok ? { ok: true } : { ok: false, reason: appended.reason };
}
