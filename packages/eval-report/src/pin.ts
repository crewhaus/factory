/**
 * The one way a run becomes a baseline.
 *
 * A pin says "future runs are held to this one", so a run that measured
 * nothing cannot be one. Every path that pins — `crewhaus eval`'s automatic
 * pin, `eval-report baseline set`, Hangar and the `EvalBaselinePin` tool — goes
 * through {@link pinRun}, so they refuse the same runs for the same reasons.
 * `setBaseline` stays the file writer underneath and has no opinion.
 *
 * Refusing returns a value; the writer's own failures (`HistoryWriteError`,
 * `ReportError`) still throw, because a caller answers those differently.
 *
 * A row written before `errorCount`/`measuredCount` existed cannot be told
 * from a clean one, so an old row is refused only for `partial` or for having
 * no samples. A regrade or a preview of another run is never a baseline.
 *
 * A pin that replaces one measured with a different instrument records the
 * re-anchor (`rebaselined`): the caller's reason when it gives one, otherwise
 * `manual`, with the run the replaced pin named and the command that pinned.
 *
 * A pin that replaces one measured with a protected criterion this run
 * changes (its digest moved, or it is gone or unprotected; the index row
 * carries the digests, see `./protected-criteria`) needs the harness's owner:
 * the caller's `ownerCheck`, refused (`protected`) when it is absent or says
 * no, and marked `protectedChange` when it allows it. A person's pin also reads
 * both runs' results ({@link protectedPinChanges}): a run that leaves out a case
 * inside a protected criterion's scope, or measures one differently, is the
 * owner's to pin the same way, and so is a pin whose replaced run's results
 * cannot be read while it lists protected criteria.
 *
 * What an agent's tool cleared stays the baseline of a run that judges itself, until a run
 * passes against it, the tool sets a run measured the same way, or a person sets a new one
 * ({@link clearedPinOf}, from the record of the tool's moves). `crewhaus eval` compares and
 * gates such a run against the cleared pin. Every path that pins by itself is held here too:
 * the run is pinned only when it passed against the cleared one or was measured like it, and
 * otherwise refused (`reanchor`), naming `crewhaus eval --rebaseline --reason <code>`. A
 * person's own pin, and a re-anchor, are not held: the cleared pin is the one they replace,
 * for the owner check and the mark. Each caller says which it is ({@link PinRunOptions}).
 *
 * A pin is written only over the one it was decided against, and refused (`changed`) when
 * another is there by then.
 */
import { join } from "node:path";
import type { EvalRunSummary } from "@crewhaus/eval-runner";
import { openForReadSync } from "@crewhaus/tool-safety/fs";
import {
  BASELINE_MOVES_FILENAME,
  type MoveRecord,
  appendBaselineHoldEnded,
  newestLinesOf,
  readMoveRecord,
} from "./baseline-moves";
import { protectedChanges as summaryProtectedChanges } from "./comparability";
import {
  BASELINES_FILENAME,
  type BaselineEntry,
  DEFAULT_EVALS_DIR,
  INDEX_FILENAME,
  type PinSeen,
  type RebaselineReason,
  type RunIndexEntry,
  baselineKeyFor,
  isPinSeen,
  latestRunIndexEntries,
  lineageOfEntry,
  parseRunIndex,
  pinnedUnder,
  setBaseline,
} from "./history";
import { instrumentChanges, instrumentOf } from "./instrument";
import { protectedDigestChanges } from "./protected-criteria";

/** Why a run says nothing about the spec it ran. */
export type MeasurementProblem = "partial" | "all_errored" | "nothing_measured";

export type PinRefusal = {
  /**
   * `regrade`: the run graded another run's recorded answers (a regrade or a
   * preview). `protected`: the pin it would replace was measured with a
   * protected criterion this run changes, and the harness's owner did not
   * allow it. `receipt`: the command receipt a re-anchor is made under could
   * not be written, so the pin was not either. `reanchor`: the caller pins only
   * a run measured like the pin it replaces, or like the one an agent's tool
   * cleared, and this one was measured differently or cannot be compared.
   * `changed`: the pin it was decided against is not the one there now.
   */
  readonly code:
    | MeasurementProblem
    | "lineage_mismatch"
    | "regrade"
    | "protected"
    | "receipt"
    | "reanchor"
    | "changed";
  readonly reason: string;
};

/** The owner's answer to a pin that changes a protected criterion. */
export type PinOwnerCheck = () =>
  | { readonly ok: true; readonly principal?: string }
  | { readonly ok: false; readonly reason: string };

export type PinOptions = {
  /** The lineage the caller means to pin. A run from another one is refused. */
  readonly lineageKey?: string;
  /** The re-anchor this pin records, when the caller re-anchors on purpose. */
  readonly rebaselined?: BaselineEntry["rebaselined"];
  /**
   * What is pinning (`crewhaus eval`, `EvalBaselinePin`, …), recorded on a
   * `manual` re-anchor mark.
   */
  readonly cmd?: string;
  /** The command receipt this pin is made under, recorded on a `manual` re-anchor mark. */
  readonly receipt?: string;
  /**
   * Pin only a run measured verifiably like the pin it replaces: an instrument
   * field that differs, or is recorded on one side only, refuses the pin, and so
   * does a graders config (`gradersHash`) recorded on neither side (`reanchor`,
   * {@link sameInstrumentRefusal}); the file is untouched.
   */
  readonly sameInstrumentOnly?: boolean;
  /**
   * The pin this one would replace. {@link pinRun} reads it from the file;
   * a caller of {@link pinFromIndexEntry} passes the one it read.
   */
  readonly replaced?: BaselineEntry;
  /**
   * Asked only when the pin would replace one measured with a protected
   * criterion this run changes (its digest moved, or it is gone or
   * unprotected). Absent, or answering no, refuses the pin (`protected`).
   */
  readonly ownerCheck?: PinOwnerCheck;
  /**
   * What else this pin changes about a protected criterion, beside the digests the
   * index rows record: {@link protectedPinChanges}'s answer, or `"from-results"` for
   * {@link pinRun} to compute it from the two runs' results under its evals dir. A
   * non-empty list is treated like a moved digest: the owner is asked. While the baseline
   * before it cannot be told, {@link pinRun} computes it whatever is given here.
   */
  readonly protectedChanges?: readonly string[] | "from-results";
};

/** What {@link pinRun} takes: {@link PinOptions}, and the caller's stated choice. */
export type PinRunOptions = PinOptions & {
  /**
   * What a lineage whose pin an agent's tool cleared is held to. `"hold"`, for a path
   * that pins by itself: only a run measured like the cleared pin is pinned, unless the
   * caller re-anchors (`rebaselined`). `"replace"`, for a person's own pin: the cleared
   * pin is the one this pin replaces.
   */
  readonly clearedPin: "hold" | "replace";
  /**
   * The run this one has just passed the gate against, when it has: a lineage held to that
   * run takes this one, also when an instrument field is recorded on one side only.
   */
  readonly passedAgainst?: string;
  /**
   * The live pin the caller planned on, `null` for none: with another there now, or none,
   * the pin is refused (`changed`).
   */
  readonly over?: PinSeen;
};

export type { RebaselineReason };

/** The most of `index.jsonl` read for a cleared run's row: its newest rows. */
const MAX_PIN_INDEX_BYTES = 64 * 1024 * 1024;

/** The largest run summary a pin reads to compare protected criteria. */
const MAX_PIN_SUMMARY_BYTES = 64 * 1024 * 1024;

/** A run id that names a directory under the evals dir: one safe segment, never a path. */
const PIN_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A run's `results.json` under `evalsDir`: contained, a regular file, whole; else `undefined`. */
function pinSummaryOf(evalsDir: string, runId: string): EvalRunSummary | undefined {
  if (!PIN_RUN_ID_RE.test(runId) || runId.includes("..")) return undefined;
  const read = openForReadSync(evalsDir, join(runId, "results.json"), {
    maxBytes: MAX_PIN_SUMMARY_BYTES,
    followLeafSymlink: false,
  });
  if (!read.ok || read.truncated) return undefined;
  try {
    const v = JSON.parse(read.text) as Partial<EvalRunSummary>;
    return typeof v === "object" &&
      v !== null &&
      Array.isArray(v.samples) &&
      typeof v.config === "object" &&
      v.config !== null
      ? (v as EvalRunSummary)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a pin follows on a lineage that is held to a run, when that cannot be told
 * ({@link clearedPinOf} answers `unknown`). `runId`: the run the record names, when it
 * names one.
 */
export type UntoldPin = { readonly known: false; readonly runId?: string };

/** Said of a baseline nobody can read: what it protected counts as protected. */
export const UNTOLD_BAR = "what the baseline before it protected cannot be read";

/**
 * What pinning `entry` over `replaced` changes about a protected criterion, read from
 * both runs' results under `evalsDir` (each realpath-contained, a regular file, capped):
 * eval-report's `protectedChanges` (a protected criterion gone, changed or measured
 * differently, and cases inside its scope the run no longer holds). When the replaced
 * pin lists protected criteria and either run's results cannot be read, the answer
 * says so, and the owner is asked. Empty when nothing is replaced, the run is the one
 * pinned, or nothing protected changes.
 *
 * Over a baseline that cannot be told ({@link UntoldPin}), what the named run protected is
 * read from its results. When they cannot be read, or no run is named, the answer is
 * {@link UNTOLD_BAR} alone.
 */
export function protectedPinChanges(
  evalsDir: string,
  entry: Pick<RunIndexEntry, "runId">,
  replaced: Pick<BaselineEntry, "runId" | "protectedCriteria"> | UntoldPin | undefined,
): string[] {
  if (replaced === undefined || replaced.runId === entry.runId) return [];
  const untold = "known" in replaced;
  const was = replaced.runId !== undefined ? pinSummaryOf(evalsDir, replaced.runId) : undefined;
  const now = pinSummaryOf(evalsDir, entry.runId);
  if (was === undefined && untold) return [UNTOLD_BAR];
  const listed = untold
    ? (was?.config.criteria ?? []).filter((c) => c.protected === true)
    : (replaced.protectedCriteria ?? []);
  const listsProtected = listed.length > 0;
  if (was === undefined) {
    return listsProtected ? ["the replaced run's results cannot be read"] : [];
  }
  if (now === undefined) {
    return listsProtected ? [`run ${entry.runId}'s results cannot be read`] : [];
  }
  return summaryProtectedChanges(was, now);
}

export type PinOutcome =
  | {
      readonly ok: true;
      readonly pin: BaselineEntry;
      /**
       * `false` when the pin follows a baseline that could not be read to compare how the two
       * were measured, so its `manual` mark says nothing about the instrument.
       */
      readonly instrumentCompared?: false;
    }
  | { readonly ok: false; readonly refusal: PinRefusal };

/** What is wrong with this run as a measurement, if anything. */
export function measurementProblem(entry: RunIndexEntry): MeasurementProblem | undefined {
  if (entry.partial === true) return "partial";
  if (entry.errorCount !== undefined && entry.errorCount === entry.sampleCount) {
    return "all_errored";
  }
  if (entry.measuredCount === 0 || entry.sampleCount === 0) return "nothing_measured";
  return undefined;
}

/** Why this run cannot be pinned, or `undefined` when it can. */
export function pinRefusal(entry: RunIndexEntry, opts: PinOptions = {}): PinRefusal | undefined {
  if (entry.purpose !== undefined) {
    return {
      code: "regrade",
      reason: `run ${entry.runId} is a ${entry.purpose} of run ${entry.regradeOf ?? "(unknown)"} — it graded recorded answers, so it measured no run of the agent and cannot be a baseline.`,
    };
  }
  const problem = measurementProblem(entry);
  if (problem === "partial") {
    return {
      code: problem,
      reason: `run ${entry.runId} is a partial (budget-aborted) run — its unexecuted samples were recorded as failures, so a baseline seeded from it would make every later regression read as a recovery.`,
    };
  }
  if (opts.lineageKey !== undefined) {
    const rowKey = baselineKeyFor(lineageOfEntry(entry));
    if (rowKey !== opts.lineageKey) {
      return {
        code: "lineage_mismatch",
        reason: `run ${entry.runId} belongs to lineage ${rowKey}, not ${opts.lineageKey} — pinning it here would overwrite a different lineage's baseline with a run that did not measure it`,
      };
    }
  }
  if (problem === "all_errored") {
    return {
      code: problem,
      reason: `in run ${entry.runId} every case errored, so it says nothing about the spec — a baseline seeded from it would make every later run read as a recovery.`,
    };
  }
  if (problem === "nothing_measured") {
    return {
      code: problem,
      reason: `run ${entry.runId} measured nothing — no case produced a verdict about the spec, so a baseline seeded from it would hold later runs to nothing.`,
    };
  }
  return undefined;
}

/**
 * The pin this run would get, built from the run's own recorded columns, or
 * the refusal. Writes nothing. `ts` is the caller's: the automatic pin and the
 * tool use the run's own time, a person's pin uses the clock.
 */
export function pinFromIndexEntry(
  entry: RunIndexEntry,
  ts: string,
  opts: PinOptions = {},
): PinOutcome {
  const refusal = pinRefusal(entry, opts);
  if (refusal !== undefined) return { ok: false, refusal };
  // A protected criterion the replaced pin was measured with, changed here,
  // is the owner's to re-anchor over, whichever path pins, and whichever row
  // of a run it is: a later row of the pinned run that records other digests
  // changes them just the same.
  const replaced = opts.replaced;
  const digests =
    replaced !== undefined
      ? protectedDigestChanges(replaced.protectedCriteria, entry.protectedCriteria)
      : [];
  const extra = Array.isArray(opts.protectedChanges) ? opts.protectedChanges : [];
  const moved = [...digests, ...extra.filter((reason) => !digests.includes(reason))];
  let rebaselined = opts.rebaselined;
  if (moved.length > 0) {
    const check = opts.ownerCheck?.() ?? {
      ok: false as const,
      reason: "no owner check was made for this pin",
    };
    if (!check.ok) {
      return {
        ok: false,
        refusal: {
          code: "protected",
          reason: `run ${entry.runId} changes what the pinned run ${replaced?.runId ?? opts.rebaselined?.from ?? "(not known)"} was measured with: ${moved.join("; ")} — re-anchoring over a protected criterion needs this harness's owner (${check.reason}); the owner re-anchors with \`crewhaus eval --rebaseline --reason <code>\``,
        },
      };
    }
    rebaselined = {
      ...(rebaselined ?? { from: replaced?.runId, reason: "manual", cmd: opts.cmd ?? "unknown" }),
      protectedChange: true,
      ...(check.principal !== undefined ? { by: check.principal } : {}),
    };
  }
  return {
    ok: true,
    pin: {
      specName: entry.specName,
      datasetName: entry.datasetName,
      runId: entry.runId,
      ...(entry.specSource !== undefined ? { specSource: entry.specSource } : {}),
      outDir: entry.outDir,
      datasetHash: entry.datasetHash,
      ...(entry.gradersHash !== undefined ? { gradersHash: entry.gradersHash } : {}),
      ...(entry.judgeModel !== undefined ? { judgeModel: entry.judgeModel } : {}),
      ...(entry.p95LatencyMs !== undefined ? { p95LatencyMs: entry.p95LatencyMs } : {}),
      ...(entry.costUsd !== undefined ? { costUsd: entry.costUsd } : {}),
      ...(entry.armId !== undefined ? { armId: entry.armId } : {}),
      ...(entry.routing !== undefined ? { routing: entry.routing } : {}),
      ...(entry.policyVersion !== undefined ? { policyVersion: entry.policyVersion } : {}),
      ...(entry.armsDigest !== undefined ? { armsDigest: entry.armsDigest } : {}),
      ...(entry.calibrationDigest !== undefined
        ? { calibrationDigest: entry.calibrationDigest }
        : {}),
      ...(entry.pluginsDigest !== undefined ? { pluginsDigest: entry.pluginsDigest } : {}),
      ...(entry.protectedCriteria !== undefined
        ? { protectedCriteria: entry.protectedCriteria }
        : {}),
      ...(rebaselined !== undefined ? { rebaselined } : {}),
      ts,
    },
  };
}

/**
 * The re-anchor mark for pinning `entry` over `replaced`: `manual`, naming the
 * replaced run, when the two were measured with different instruments
 * ({@link instrumentChanges}, unverified fields left out), else `undefined`.
 */
export function manualRebaseline(
  replaced: BaselineEntry | undefined,
  entry: RunIndexEntry,
  cmd: string,
): BaselineEntry["rebaselined"] {
  if (replaced === undefined || replaced.runId === entry.runId) return undefined;
  const changed = instrumentChanges(replaced, entry).filter((c) => c.unverified !== true);
  return changed.length > 0 ? { from: replaced.runId, reason: "manual", cmd } : undefined;
}

/**
 * How `entry` was measured differently from `replaced`, by name: every field
 * {@link instrumentChanges} reports, a field recorded on one side only named as such,
 * and `gradersHash, not recorded` when neither side records a graders config.
 */
function differingFields(entry: RunIndexEntry, replaced: BaselineEntry | undefined): string[] {
  const changed = replaced === undefined ? [] : instrumentChanges(replaced, entry);
  const named = changed.map((c) =>
    c.unverified === true ? `${c.field}, recorded on one side only` : c.field,
  );
  if (
    replaced !== undefined &&
    instrumentOf(replaced).gradersHash === undefined &&
    instrumentOf(entry).gradersHash === undefined
  ) {
    named.push("gradersHash, not recorded");
  }
  return named;
}

/**
 * Why a caller that pins only same-instrument runs refuses this one, naming the fields
 * that differ.
 */
export function reanchorRefusal(
  entry: RunIndexEntry,
  replaced: BaselineEntry | undefined,
): PinRefusal {
  const named = differingFields(entry, replaced);
  return {
    code: "reanchor",
    reason: `run ${entry.runId} was measured differently from the pinned run ${replaced?.runId ?? "(none)"}${named.length > 0 ? ` (${named.join("; ")})` : ""} — moving the baseline onto it is a re-anchor, which a person makes: \`crewhaus eval --rebaseline --reason <code>\``,
  };
}

/**
 * The refusal for pinning `entry` over `replaced` when only a run measured
 * verifiably like the pinned one may replace it: `undefined` when nothing is
 * replaced or it is the same run, else a `reanchor` refusal when any instrument
 * field differs or is recorded on one side only ({@link instrumentChanges},
 * unverified fields included), or when the graders config (`gradersHash`) is
 * recorded on neither side: a match is verified only on what both sides record.
 */
export function sameInstrumentRefusal(
  entry: RunIndexEntry,
  replaced: BaselineEntry | undefined,
): PinRefusal | undefined {
  if (replaced === undefined || replaced.runId === entry.runId) return undefined;
  // Decided on the recorded instrument: an empty or non-string graders hash is not recorded.
  if (
    instrumentOf(replaced).gradersHash === undefined ||
    instrumentOf(entry).gradersHash === undefined
  ) {
    return reanchorRefusal(entry, replaced);
  }
  return instrumentChanges(replaced, entry).length > 0
    ? reanchorRefusal(entry, replaced)
    : undefined;
}

/** What a lineage with no live pin is held to ({@link clearedPinOf}). */
export type ClearedPin =
  /** The record of the tool's moves names no run for the lineage. */
  | { readonly state: "none" }
  /**
   * The newest run the record says was its baseline: the tool cleared it or, with `lost`,
   * its pin is gone from `baselines.json` with no clear on record.
   */
  | { readonly state: "cleared"; readonly pin: BaselineEntry; readonly lost?: true }
  /** It cannot be told. `run`: the run the record names, when it names one. */
  | { readonly state: "unknown"; readonly run?: string; readonly lost?: true };

/** The newest lines of the run index. A link that stays inside the root is followed, as the tool's reader does. */
const indexLinesOf = (evalsDir: string) =>
  newestLinesOf(evalsDir, INDEX_FILENAME, MAX_PIN_INDEX_BYTES, true);

/** Whether the index, read whole, holds runs, and none of the lineage but `run`. */
function noOtherRunOn(evalsDir: string, key: string, run: string | undefined): boolean {
  const { lines, olderLeftOut, unreadable } = indexLinesOf(evalsDir);
  const rows = parseRunIndex(lines.join("\n"));
  return (
    unreadable === undefined &&
    !olderLeftOut &&
    rows.length > 0 &&
    rows.length === lines.length &&
    rows.every((row) => row.runId === run || baselineKeyFor(lineageOfEntry(row)) !== key)
  );
}

/** A run the record says was a lineage's baseline, and where its line stands. */
type NamedRun = {
  readonly run: string;
  readonly at: number;
  readonly pinnedAt?: string;
  readonly lost?: true;
};

/** The newest run `record` says was the lineage's baseline, by the place of its line. */
function newestNamed(record: MoveRecord, key: string): NamedRun | undefined {
  let newest: NamedRun | undefined;
  for (const { move, landed, at } of record.moves) {
    if (move.lineage !== key || landed === false) continue;
    if (move.to !== null) {
      if (landed === true) newest = { run: move.to, at, lost: true };
    } else if (move.from !== null) {
      const { pinnedAt } = move;
      newest = { run: move.from, at, ...(pinnedAt !== undefined ? { pinnedAt } : {}) };
    }
  }
  for (const { holdEnded, run, ts, at } of record.holdsEnded) {
    if (holdEnded !== key || at < (newest?.at ?? 0)) continue;
    newest = { run, at, pinnedAt: ts, lost: true };
  }
  return newest;
}

/**
 * What the lineage under `key` is held to, asked only when it has no live pin: the newest
 * run the record of the tool's moves says was its baseline. That is the run a landed `set`
 * pinned, the run a pin that followed a hold named, or the run a `clear` took away. It is
 * held to that run whatever took its pin out of `baselines.json`: a clear, another writer's
 * change of the file, or a person's edit.
 *
 * A move that did not land names nothing. One with no outcome names nothing when it is a
 * `set`, and the run it took away when it is a `clear`. Moves that overlap are taken in the
 * order their lines were written. The pin is built from the run's index row.
 *
 * `none` when the whole record was read and names no run for the lineage. `unknown` when
 * the named run has no row or cannot be a pin; when a line newer than the one that names it
 * cannot be read; and when no line names one and the record was not read whole, unless only
 * single lines could not be read and the index, read whole, holds no other run of the
 * lineage. A harness with no record is `none`, and its index is not opened.
 *
 * `entries` is the run index when the caller has read it already. `run` is the run being
 * judged, which the index may hold already.
 */
export function clearedPinOf(
  evalsDir: string,
  key: string,
  entries?: ReadonlyArray<RunIndexEntry>,
  run?: string,
): ClearedPin {
  const record = readMoveRecord(evalsDir);
  const named = newestNamed(record, key);
  if (named === undefined) {
    const read = record.unreadable === undefined && !record.olderLeftOut;
    const clear = record.unclearAt === -1 || noOtherRunOn(evalsDir, key, run);
    return { state: read && clear ? "none" : "unknown" };
  }
  if (record.unclearAt > named.at) return { state: "unknown" };
  const lost = named.lost === true ? { lost: true as const } : {};
  const rows = entries ?? parseRunIndex(indexLinesOf(evalsDir).lines.join("\n"));
  const row = latestRunIndexEntries([...rows]).find((e) => e.runId === named.run);
  const built =
    row !== undefined
      ? pinFromIndexEntry(row, named.pinnedAt ?? row.ts, { lineageKey: key })
      : undefined;
  return built?.ok === true
    ? { state: "cleared", pin: built.pin, ...lost }
    : { state: "unknown", run: named.run, ...lost };
}

/**
 * What a pin follows while a held lineage cannot be told, for {@link protectedPinChanges}.
 *
 * First consumers: {@link pinRun}, and Home's pin, which asks before anything is recorded.
 */
export function untoldPinOf(held: Extract<ClearedPin, { readonly state: "unknown" }>): UntoldPin {
  return { known: false, ...(held.run !== undefined ? { runId: held.run } : {}) };
}

/** The lineages the record of the tool's moves names, each once. */
export function recordedLineages(evalsDir: string): string[] {
  const { moves, holdsEnded } = readMoveRecord(evalsDir);
  return [...new Set([...moves.map((m) => m.move.lineage), ...holdsEnded.map((h) => h.holdEnded)])];
}

/** Why a held lineage has no live pin, in a few words. */
export function heldBecause(held: {
  readonly state: string;
  readonly run?: string;
  readonly lost?: true;
}): string {
  if (held.lost === true) return `its pin is gone from ${BASELINES_FILENAME}`;
  return held.state === "unknown" && held.run === undefined
    ? `${BASELINE_MOVES_FILENAME} could not be read whole`
    : "cleared by the tool";
}

/**
 * Why a path that pins by itself does not pin `entry` on a lineage held to `cleared`:
 * `undefined` when nothing holds it, or the run was measured verifiably like the cleared
 * pin ({@link sameInstrumentRefusal}) or is the cleared run itself.
 */
export function clearedPinRefusal(
  entry: RunIndexEntry,
  cleared: ClearedPin,
): PinRefusal | undefined {
  if (cleared.state === "none") return undefined;
  let why: string;
  if (cleared.state === "cleared") {
    if (sameInstrumentRefusal(entry, cleared.pin) === undefined) return undefined;
    why = `run ${entry.runId} was measured differently from run ${cleared.pin.runId}: ${differingFields(entry, cleared.pin).join("; ")}`;
  } else if (cleared.run !== undefined) {
    why = `run ${cleared.run} cannot be read to compare instruments`;
  } else {
    why = "what the tool cleared here is not known";
  }
  return {
    code: "reanchor",
    reason: `${heldBecause(cleared)}; re-anchor with \`crewhaus eval --rebaseline --reason <code>\` (${why})`,
  };
}

/** The refusal of a pin whose lineage is not pinned any more as it was decided against. */
function changedRefusal(entry: RunIndexEntry): PinOutcome {
  return {
    ok: false,
    refusal: {
      code: "changed",
      reason: `the baseline moved before run ${entry.runId} could be pinned: another pin is there now, or none, and nothing was written`,
    },
  };
}

/**
 * Pin this run, or refuse before touching the file. The only path to
 * `setBaseline` outside tests.
 *
 * On a lineage with no live pin, `opts.clearedPin` says what the run the lineage is held to
 * ({@link clearedPinOf}) means to this caller; anything but `"replace"` holds the lineage to
 * it. A pin made there is added to the record of the tool's moves, so the lineage is held to
 * the new run from then on. While that run, or what it protected, cannot be told, it counts
 * as protected: the owner is asked, whoever pins and whatever `protectedChanges` says.
 */
export function pinRun(
  entry: RunIndexEntry,
  ts: string,
  evalsDir: string | undefined,
  opts: PinRunOptions,
): PinOutcome {
  const dir = evalsDir ?? DEFAULT_EVALS_DIR;
  const refusal = pinRefusal(entry, opts);
  if (refusal !== undefined) return { ok: false, refusal };
  const key = baselineKeyFor(lineageOfEntry(entry));
  // Read as the write below reads the file, which writes only over this pin.
  const live = pinnedUnder(key, dir);
  if (opts.over !== undefined && !isPinSeen(live, opts.over)) return changedRefusal(entry);
  // With no live pin, the run the lineage is held to is what this pin follows.
  const cleared: ClearedPin =
    live === undefined ? clearedPinOf(dir, key, undefined, entry.runId) : { state: "none" };
  const passed = cleared.state === "cleared" && cleared.pin.runId === opts.passedAgainst;
  if (opts.clearedPin !== "replace" && opts.rebaselined === undefined && !passed) {
    const held = clearedPinRefusal(entry, cleared);
    if (held !== undefined) return { ok: false, refusal: held };
  }
  const replaced = cleared.state === "cleared" ? cleared.pin : live;
  // A cleared run the record names and the index cannot show: named, never compared.
  const clearedRun = cleared.state === "unknown" ? cleared.run : undefined;
  let pinOpts: PinOptions = replaced !== undefined ? { ...opts, replaced } : opts;
  if (cleared.state === "unknown") {
    const told = Array.isArray(opts.protectedChanges) ? opts.protectedChanges : [];
    const untold = protectedPinChanges(dir, entry, untoldPinOf(cleared));
    pinOpts = { ...pinOpts, protectedChanges: [...new Set([...told, ...untold])] };
  } else if (opts.protectedChanges === "from-results") {
    pinOpts = { ...pinOpts, protectedChanges: protectedPinChanges(dir, entry, replaced) };
  }
  if (opts.rebaselined === undefined) {
    if (opts.sameInstrumentOnly === true) {
      const refused = sameInstrumentRefusal(entry, replaced);
      if (refused !== undefined) return { ok: false, refusal: refused };
    }
    const cmd = opts.cmd ?? "unknown";
    const mark =
      clearedRun !== undefined && clearedRun !== entry.runId
        ? { from: clearedRun, reason: "manual" as const, cmd }
        : manualRebaseline(replaced, entry, cmd);
    if (mark !== undefined) {
      pinOpts = {
        ...pinOpts,
        rebaselined: { ...mark, ...(opts.receipt !== undefined ? { receipt: opts.receipt } : {}) },
      };
    }
  } else {
    // A re-anchor of a cleared lineage names the run that was cleared.
    const from = cleared.state === "cleared" ? cleared.pin.runId : clearedRun;
    if (from !== undefined) pinOpts = { ...pinOpts, rebaselined: { ...opts.rebaselined, from } };
  }
  const outcome = pinFromIndexEntry(entry, ts, pinOpts);
  if (!outcome.ok) return outcome;
  if (!setBaseline(outcome.pin, dir, live ?? null)) return changedRefusal(entry);
  if (cleared.state !== "none") {
    try {
      appendBaselineHoldEnded(dir, { lineage: key, run: entry.runId, ts });
    } catch {
      // The pin is written and stands; without the line the record names the run before it.
    }
  }
  return cleared.state === "unknown" && clearedRun !== entry.runId
    ? { ...outcome, instrumentCompared: false }
    : outcome;
}
