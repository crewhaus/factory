/**
 * The record of each baseline pin an agent's tool moved or cleared.
 *
 * `EvalBaselinePin` appends one content-free line to `baseline-moves.jsonl` beside
 * `baselines.json` before it writes the pin: when, which lineage, the run it moved from
 * and to (`null` for none), the reason, and the run and session the call came from. Once
 * the pin write has ended, it appends an outcome line to the same file: the move line's
 * digest, and whether its pin landed. A pin made on a lineage held to a run the record
 * names (`pinRun`) adds a line that names the lineage and the new run. A reconciler (quality-service's
 * `reconcileBaselineMoves`) later writes one command receipt per move that landed and
 * marks the line in `baseline-moves.receipts.jsonl`, never rewriting it, so Home shows
 * each move beside a person's re-anchors.
 *
 * Every file here is written in place without following a link, and read only when it
 * is a regular file inside its root. Both are read from their newest end: a file over
 * the read limit gives its newest whole lines, and says that older ones were left out.
 * A line is added on a line of its own, whatever the file ends in.
 */
import { createHash } from "node:crypto";
import { closeSync, lstatSync, readSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { appendContained, joinRel, openForReadFd } from "@crewhaus/tool-safety/fs";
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
  /** When the pin it moved from was made, as that pin says. */
  readonly pinnedAt?: string;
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

/** How a recorded move ended: an outcome line, naming its move line by digest. */
export type BaselineMoveOutcome = {
  readonly v: 1;
  /** {@link baselineMoveDigest} of the move's line. */
  readonly outcome: string;
  /** Whether the pin the move names was written (or, for a clear, removed). */
  readonly landed: boolean;
  readonly ts: string;
};

/** The end of a hold: a run was pinned on a lineage the record had held to another. */
type BaselineHoldEnded = {
  readonly v: 1;
  /** The lineage's baseline key. */
  readonly holdEnded: string;
  /** The run that was pinned. */
  readonly run: string;
  /** When the pin was made, as the pin says. */
  readonly ts: string;
};

/** The most of the moves file read: its newest lines. */
const MAX_MOVES_BYTES = 8 * 1024 * 1024;

/**
 * The most of the receipts file read. It covers the moves window: the shortest move line
 * is about 120 bytes and the longest receipt about 310, so four times the moves window
 * holds one receipt for every line in it.
 */
const MAX_RECEIPTS_BYTES = 4 * MAX_MOVES_BYTES;

/**
 * The longest lineage key a move may name. A key holds a dataset's name, which is free
 * text, and one line stays far inside the window that is read.
 */
const MAX_LINEAGE_CHARS = 64 * 1024;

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

function isLineage(v: unknown): v is string {
  return typeof v === "string" && v !== "" && v.length <= MAX_LINEAGE_CHARS;
}

/** Whether a move may name this run or session: a safe id, never a path. */
export function isBaselineMoveId(v: unknown): v is string {
  return typeof v === "string" && ID_RE.test(v) && !v.includes("..");
}

/** A parsed line as a move, or `undefined` when it is not one. */
export function baselineMoveOf(value: unknown): BaselineMove | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  const runOrNull = (v: unknown) => v === null || isBaselineMoveId(v);
  const ok =
    r["v"] === 1 &&
    isTime(r["ts"]) &&
    isLineage(r["lineage"]) &&
    runOrNull(r["from"]) &&
    runOrNull(r["to"]) &&
    (r["pinnedAt"] === undefined || isTime(r["pinnedAt"])) &&
    (BASELINE_MOVE_REASONS as readonly unknown[]).includes(r["reason"]) &&
    r["cmd"] === "EvalBaselinePin" &&
    (r["run"] === undefined || isBaselineMoveId(r["run"])) &&
    (r["session"] === undefined || isBaselineMoveId(r["session"]));
  return ok ? (r as BaselineMove) : undefined;
}

/**
 * Whether the file does not end in a line end, or that cannot be told: what is added then
 * starts with one. A blank line is no line to any reader here.
 */
function needsLineEnd(root: string, rel: string): boolean {
  const opened = openForReadFd(root, rel, { maxBytes: "in-parts", followLeafSymlink: false });
  if (!opened.ok) return opened.code !== "not-found";
  try {
    const { size } = opened.stats;
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    return readSync(opened.fd, last, 0, 1, size - 1) !== 1 || last[0] !== 0x0a;
  } catch {
    return true;
  } finally {
    closeSync(opened.fd);
  }
}

/**
 * Append one line to a file here (0600 on first use), never through a link, and never onto
 * the end of a line that was cut short.
 */
function appendLine(
  evalsDir: string,
  name: string,
  line: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const { root, rel } = rootOf(evalsDir);
  const at = joinRel(rel, name);
  const appended = appendContained(root, at, `${needsLineEnd(root, at) ? "\n" : ""}${line}\n`, {
    createParents: true,
    mode: 0o600,
    hardLinks: "refuse",
  });
  return appended.ok ? { ok: true } : { ok: false, reason: appended.reason };
}

/**
 * Append one move, creating the file (0600) on first use. Never through a link, never
 * to a file with another name. Answers the line's digest, which its outcome names, or
 * why it was not written: a move {@link baselineMoveOf} would not read back is refused.
 */
export function appendBaselineMove(
  evalsDir: string,
  move: BaselineMove,
):
  | { readonly ok: true; readonly digest: string }
  | { readonly ok: false; readonly reason: string } {
  if (baselineMoveOf(move) === undefined) {
    return { ok: false, reason: "the record cannot hold a move that names these runs or lineage" };
  }
  const line = JSON.stringify(move);
  const appended = appendLine(evalsDir, BASELINE_MOVES_FILENAME, line);
  return appended.ok ? { ok: true, digest: baselineMoveDigest(line) } : appended;
}

/** Record how the move whose line has this digest ended. Never through a link. */
export function appendBaselineMoveOutcome(
  evalsDir: string,
  outcome: { readonly move: string; readonly landed: boolean; readonly ts: string },
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const line: BaselineMoveOutcome = {
    v: 1,
    outcome: outcome.move,
    landed: outcome.landed,
    ts: outcome.ts,
  };
  return appendLine(evalsDir, BASELINE_MOVES_FILENAME, JSON.stringify(line));
}

/** Record that `run` was pinned on a held lineage. A line that would not be read back is refused. */
export function appendBaselineHoldEnded(
  evalsDir: string,
  ended: { readonly lineage: string; readonly run: string; readonly ts: string },
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const line: BaselineHoldEnded = { v: 1, holdEnded: ended.lineage, run: ended.run, ts: ended.ts };
  if (holdEndedOf(line) === undefined) {
    return { ok: false, reason: "the record cannot hold a pin that names this run or lineage" };
  }
  return appendLine(evalsDir, BASELINE_MOVES_FILENAME, JSON.stringify(line));
}

/** A parsed line as the end of a hold, or `undefined` when it is no such line. */
function holdEndedOf(value: unknown): BaselineHoldEnded | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  const ok =
    r["v"] === 1 && isLineage(r["holdEnded"]) && isBaselineMoveId(r["run"]) && isTime(r["ts"]);
  return ok ? (r as BaselineHoldEnded) : undefined;
}

/** A parsed line as an outcome, or `undefined` when it is not one. */
function outcomeOf(value: unknown): BaselineMoveOutcome | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  const ok =
    r["v"] === 1 &&
    typeof r["outcome"] === "string" &&
    DIGEST_RE.test(r["outcome"]) &&
    typeof r["landed"] === "boolean" &&
    isTime(r["ts"]);
  return ok ? (r as BaselineMoveOutcome) : undefined;
}

export type NewestLines = {
  /** Whole, non-blank lines, oldest first; `[]` when there is no file. */
  readonly lines: string[];
  /** The file is larger than the limit: lines before these were not read. */
  readonly olderLeftOut: boolean;
  /** Why the file could not be read, when it could not. */
  readonly unreadable?: string;
};

/**
 * The newest whole lines of a JSONL file under the evals directory, at most `maxBytes`
 * of them: contained, a regular file, never waiting. A cut read starts one byte early
 * and drops everything through the first line end, so a cut that falls between two lines
 * keeps every whole line after it.
 */
export function newestLinesOf(
  evalsDir: string,
  name: string,
  maxBytes: number,
  followLeafSymlink = false,
): NewestLines {
  const { root, rel } = rootOf(evalsDir);
  const opened = openForReadFd(root, joinRel(rel, name), {
    maxBytes: "in-parts",
    followLeafSymlink,
  });
  if (!opened.ok) {
    return opened.code === "not-found"
      ? { lines: [], olderLeftOut: false }
      : { lines: [], olderLeftOut: false, unreadable: opened.reason };
  }
  try {
    const size = opened.stats.size;
    const start = Math.max(0, size - maxBytes - 1);
    const buf = Buffer.alloc(size - start);
    let read = 0;
    while (read < buf.length) {
      const got = readSync(opened.fd, buf, read, buf.length - read, start + read);
      if (got === 0) break;
      read += got;
    }
    const cut = start > 0;
    let from = 0;
    if (cut) {
      const end = buf.subarray(0, read).indexOf(0x0a);
      from = end === -1 ? read : end + 1;
    }
    const text = buf.subarray(from, read).toString("utf8");
    return { lines: text.split("\n").filter((line) => line.trim() !== ""), olderLeftOut: cut };
  } catch {
    return { lines: [], olderLeftOut: false, unreadable: `"${name}" could not be read` };
  } finally {
    closeSync(opened.fd);
  }
}

/** One recorded move, as the file holds it. */
export type RecordedBaselineMove = {
  readonly move: BaselineMove;
  /** {@link baselineMoveDigest} of its line. */
  readonly digest: string;
  /** What its outcome line says; absent when it has none. */
  readonly landed?: boolean;
};

export type BaselineMovesRead = {
  readonly moves: ReadonlyArray<RecordedBaselineMove>;
  /** Lines that are nothing this record holds, by count: never shown. */
  readonly skipped: number;
  /** The file is over the read limit: moves older than these were not read. */
  readonly olderLeftOut: boolean;
  /** Why the file could not be read, when it could not. */
  readonly unreadable?: string;
};

/** The record as {@link readMoveRecord} reads it: each part with its place in the file. */
export type MoveRecord = {
  readonly moves: ReadonlyArray<
    RecordedBaselineMove & {
      /** The move line's position among the lines read. */
      readonly at: number;
    }
  >;
  readonly holdsEnded: ReadonlyArray<BaselineHoldEnded & { readonly at: number }>;
  /**
   * The newest line that may be about any lineage: one that could not be read as anything
   * this record holds, or says a move landed that is not among the lines read. -1 for none.
   */
  readonly unclearAt: number;
  readonly skipped: number;
  readonly olderLeftOut: boolean;
  readonly unreadable?: string;
};

/** Whether nothing at all is at `path`, not even a link. */
function nothingAt(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (err) {
    return (err as { code?: unknown }).code === "ENOENT";
  }
}

/**
 * The newest lines of the record, oldest first. An outcome that says a move landed stands
 * over one that says it did not. A read: nothing is written.
 */
export function readMoveRecord(evalsDir: string): MoveRecord {
  const read = newestLinesOf(evalsDir, BASELINE_MOVES_FILENAME, MAX_MOVES_BYTES);
  const { lines, olderLeftOut } = read;
  // An evals directory that cannot be read as the project's own, and holds no such file,
  // has no record: the tool writes none there.
  const unreadable =
    read.unreadable !== undefined && nothingAt(join(evalsDir, BASELINE_MOVES_FILENAME))
      ? undefined
      : read.unreadable;
  const found: { move: BaselineMove; digest: string; at: number }[] = [];
  const outcomes = new Map<string, { landed: boolean; at: number }>();
  const holdsEnded: (BaselineHoldEnded & { at: number })[] = [];
  let skipped = 0;
  let unclearAt = -1;
  lines.forEach((line, at) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = undefined;
    }
    const move = baselineMoveOf(parsed);
    if (move !== undefined) {
      found.push({ move, digest: baselineMoveDigest(line), at });
      return;
    }
    const ended = outcomeOf(parsed);
    if (ended !== undefined) {
      const landed = ended.landed || outcomes.get(ended.outcome)?.landed === true;
      outcomes.set(ended.outcome, { landed, at });
      return;
    }
    const hold = holdEndedOf(parsed);
    if (hold !== undefined) {
      holdsEnded.push({ ...hold, at });
      return;
    }
    skipped += 1;
    unclearAt = at;
  });
  const named = new Set(found.map((m) => m.digest));
  for (const [digest, { landed, at }] of outcomes) {
    if (landed && !named.has(digest)) unclearAt = Math.max(unclearAt, at);
  }
  return {
    moves: found.map((m) => {
      const landed = outcomes.get(m.digest)?.landed;
      return landed === undefined ? m : { ...m, landed };
    }),
    holdsEnded,
    unclearAt,
    skipped,
    olderLeftOut,
    ...(unreadable !== undefined ? { unreadable } : {}),
  };
}

/** The newest recorded moves, oldest first, each with how it ended ({@link readMoveRecord}). */
export function readBaselineMoves(evalsDir: string): BaselineMovesRead {
  const { moves, skipped, olderLeftOut, unreadable } = readMoveRecord(evalsDir);
  return {
    moves: moves.map(({ move, digest, landed }) => ({
      move,
      digest,
      ...(landed !== undefined ? { landed } : {}),
    })),
    skipped,
    olderLeftOut,
    ...(unreadable !== undefined ? { unreadable } : {}),
  };
}

export type BaselineMoveReceiptsRead = {
  readonly receipts: ReadonlyMap<string, BaselineMoveReceipt>;
  /** The file is over the read limit: receipts older than these were not read. */
  readonly olderLeftOut: boolean;
  /** When the oldest receipt read was written; absent when none was read. */
  readonly oldestTs?: string;
  /** Why the file could not be read, when it could not. */
  readonly unreadable?: string;
};

/**
 * The newest receipts written for moves, by the digest of the line each one is for: the
 * first one for a line, except that one for a landed move stands over a `landed: false` one.
 */
export function readBaselineMoveReceipts(evalsDir: string): BaselineMoveReceiptsRead {
  const { lines, olderLeftOut, unreadable } = newestLinesOf(
    evalsDir,
    BASELINE_MOVE_RECEIPTS_FILENAME,
    MAX_RECEIPTS_BYTES,
  );
  const receipts = new Map<string, BaselineMoveReceipt>();
  let oldestTs: string | undefined;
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
    const receipt = r as unknown as BaselineMoveReceipt;
    oldestTs ??= receipt.ts;
    const held = receipts.get(receipt.move);
    if (held === undefined || (!held.landed && receipt.landed)) receipts.set(receipt.move, receipt);
  }
  return {
    receipts,
    olderLeftOut,
    ...(oldestTs !== undefined ? { oldestTs } : {}),
    ...(unreadable !== undefined ? { unreadable } : {}),
  };
}

/** Mark one move receipted. Never through a link. */
export function appendBaselineMoveReceipt(
  evalsDir: string,
  receipt: BaselineMoveReceipt,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  return appendLine(evalsDir, BASELINE_MOVE_RECEIPTS_FILENAME, JSON.stringify(receipt));
}
