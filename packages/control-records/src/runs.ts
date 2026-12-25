/**
 * The harness's run ledger, `.crewhaus/run/control/runs/`, and the rows a library writes
 * there for a run whose turn has not started yet: the work was accepted, and nothing in
 * the runtime has recorded it.
 *
 *  - {@link appendPreparingRun}: `queued`, then `preparing`, for one fresh id, naming
 *    what started it and the process holding it (`holder`: pid, host, start time). The
 *    run machine's entry states are `queued` and `running`, so a run that is prepared
 *    first enters queued; the runtime's later `running` row folds legally after it.
 *  - {@link settleUnstartedRun}: when that run's newest row is still `preparing`, the row
 *    that closes it. The runtime's own rows are never written after: a run it opened is
 *    the runtime's to end.
 *  - {@link recordRunSensitivity}: a stateless mark row saying what a run read (person refs,
 *    restricted evidence), so every reader serves the run at that sensitivity. A mark row
 *    changes no run's state: every reader of a run's newest row reads past it.
 *
 * Both are one or two appends with no process spawned and no socket, so a compiled daemon
 * can call them.
 */
import {
  CANONICAL_RUN_ID_RE,
  RUN_SENSITIVITY_FIELDS,
  type RunSensitivityField,
  canTransition,
  isRef,
} from "@crewhaus/control-contract";
import type { SafeFsFailure } from "@crewhaus/tool-safety/fs";
import { type LedgerRecord, append, foldStates, withLedgerLock } from "./ledger";
import { type Ledger, type RecordSource, runsLedger } from "./paths";
import { readPage } from "./tail";

/**
 * How many of the ledger's newest lines a settle or a sweep reads to find a run's newest
 * row. A run older than this is left as it is: a capped read can only decline to write.
 *
 * First consumers: {@link settleUnstartedRun} and the control plane's run sweep.
 */
export const RUN_ROW_PAGE_LINES = 256;

/** The process that holds an accepted run, in the lease's vocabulary. */
export type RunHolder = {
  readonly pid: number;
  readonly host: string;
  /** When the process started, ISO. */
  readonly startedAt: string;
};

export type PreparingRun = {
  readonly id: string;
  readonly at: string;
  readonly trigger: LedgerRecord;
  readonly holder: RunHolder;
};

/**
 * Append `queued`, then `preparing`, for `run.id`: two lines, each refused whole when it
 * is not under the row bound. The first failure is the answer; a run left `queued` is
 * still on record.
 *
 * First consumer: channel-adapter-base's `acceptInbound`.
 */
export function appendPreparingRun(
  ledger: Ledger,
  run: PreparingRun,
): { readonly ok: true } | SafeFsFailure {
  const base = { id: run.id, at: run.at, trigger: run.trigger, holder: run.holder };
  const queued = append(ledger, { ...base, state: "queued" });
  if (!queued.ok) return queued;
  const preparing = append(ledger, { ...base, state: "preparing" });
  return preparing.ok ? { ok: true } : preparing;
}

/**
 * The newest stateful row for each id among the ledger's newest {@link RUN_ROW_PAGE_LINES}
 * lines: a row without a string `state` (a sensitivity mark) is read past. A view: it
 * decides nothing on its own.
 *
 * First consumers: {@link settleUnstartedRun} and the control plane's run sweep.
 */
export function newestRunRows(source: RecordSource): ReadonlyMap<string, LedgerRecord> {
  const page = readPage(source, { limit: RUN_ROW_PAGE_LINES });
  const newest = new Map<string, LedgerRecord>();
  for (const item of page.items) {
    const id = item.record["id"];
    if (typeof item.record["state"] !== "string") continue;
    if (typeof id === "string" && !newest.has(id)) newest.set(id, item.record);
  }
  return newest;
}

/** The row that closes a run its turn never reached. */
export type UnstartedClose = {
  readonly state: "cancelled" | "failed" | "interrupted";
  /** When it is closed: asked under the ledger's lock, so a row's time follows its place. */
  readonly at: () => string;
  /** The fields the row carries beside `id`, `state`, `at` and `trigger`. */
  readonly fields: Readonly<Record<string, unknown>>;
};

export type SettleAnswer = { readonly ok: true; readonly settled: boolean } | SafeFsFailure;

/**
 * Close run `id` when its newest row is still `preparing`, under the ledger's lock with the
 * row read again there. `accept`, when given, is asked about that row too (the sweep's
 * holder check). A run whose newest row is anything else, or is not among the newest
 * lines, is left as it is (`settled: false`). The closing row keeps the run's `trigger`.
 *
 * First consumers: channel-adapter-base's `acceptInbound` and the control plane's run sweep.
 */
export async function settleUnstartedRun(
  ledger: Ledger,
  id: string,
  close: UnstartedClose,
  accept?: (row: LedgerRecord) => boolean,
): Promise<SettleAnswer> {
  if (!canTransition("run", "preparing", close.state)) return { ok: true, settled: false };
  const answer = await withLedgerLock(ledger, (lockedAppend): SettleAnswer => {
    const row = newestRunRows(ledger).get(id);
    if (row === undefined || row["state"] !== "preparing") return { ok: true, settled: false };
    if (accept !== undefined && !accept(row)) return { ok: true, settled: false };
    const written = lockedAppend({
      ...close.fields,
      id,
      state: close.state,
      at: close.at(),
      ...(row["trigger"] !== undefined ? { trigger: row["trigger"] } : {}),
    });
    return written.ok ? { ok: true, settled: true } : written;
  });
  return answer;
}

/** What a run read, as its sensitivity marks: person refs, and refs of restricted evidence. */
export type RunSensitivityMarks = {
  readonly peopleProjection?: readonly string[];
  readonly restrictedEvidence?: readonly string[];
};

/**
 * At most this many refs per mark row, so one row stays far under the row bound.
 *
 * First consumer: {@link recordRunSensitivity}.
 */
export const RUN_MARK_REFS_MAX = 256;

export type RunMarkAnswer =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly refused: "run-id" | "unknown-run" | "empty" | "ref";
      readonly reason: string;
    }
  | SafeFsFailure;

/** A run's marks as the fields a row carries them in, or why they are not marks. */
export type RunMarkFields =
  | {
      readonly ok: true;
      /** Each field with its refs sorted and once each; a field with no ref is left out. */
      readonly fields: Readonly<Partial<Record<RunSensitivityField, readonly string[]>>>;
    }
  | { readonly ok: false; readonly refused: "empty" | "ref"; readonly reason: string };

/**
 * `marks` as the fields of control-contract's `RUN_SENSITIVITY_FIELDS` a run row carries:
 * each a list of at most {@link RUN_MARK_REFS_MAX} refs, sorted, each ref once. Refused:
 * a value that is not such a list (`ref`), and marks with no ref at all (`empty`). Pure.
 *
 * First consumers: {@link recordRunSensitivity}, and the writers of a new run's `queued`
 * row, which carry the marks a re-run inherits from its first row on.
 */
export function runMarkFieldsOf(marks: RunSensitivityMarks): RunMarkFields {
  const fields: Partial<Record<RunSensitivityField, string[]>> = {};
  for (const field of Object.keys(RUN_SENSITIVITY_FIELDS) as RunSensitivityField[]) {
    const refs = (marks as Readonly<Record<string, unknown>>)[field];
    if (refs === undefined) continue;
    if (
      !Array.isArray(refs) ||
      refs.length > RUN_MARK_REFS_MAX ||
      !refs.every((ref) => typeof ref === "string" && isRef(ref))
    ) {
      return { ok: false, refused: "ref", reason: `${field} is not a list of refs` };
    }
    if (refs.length > 0) fields[field] = [...new Set(refs as string[])].sort();
  }
  if (Object.keys(fields).length === 0) {
    return { ok: false, refused: "empty", reason: "no ref to mark the run with" };
  }
  return { ok: true, fields };
}

/**
 * Mark run `runId` with what it read: one stateless row `{id, at, mark: "sensitivity",
 * peopleProjection?, restrictedEvidence?}` appended to the harness's run ledger, under its
 * lock. The row has no `state`, so it moves no run; a run's sensitivity is the most
 * sensitive mark any of its rows carries, and marks are never served. The fields written
 * are those of control-contract's `RUN_SENSITIVITY_FIELDS`, and nothing else.
 *
 * Refused, with the reason and nothing written: an id that is not a canonical run id
 * (`run-id`), a run the ledger does not hold (`unknown-run`), a call with no ref
 * (`empty`), and a value that is not a list of at most {@link RUN_MARK_REFS_MAX} refs
 * (`ref`).
 *
 * First consumer: the runtime's people seam, which marks each run that used a person's
 * profile notes with their refs (`peopleProjection`). Nothing in this release writes
 * `restrictedEvidence` yet.
 */
export async function recordRunSensitivity(
  harnessDir: string,
  runId: string,
  marks: RunSensitivityMarks,
  options: { readonly now?: () => number } = {},
): Promise<RunMarkAnswer> {
  if (!CANONICAL_RUN_ID_RE.test(runId)) {
    return { ok: false, refused: "run-id", reason: "not a canonical run id" };
  }
  const checked = runMarkFieldsOf(marks);
  if (!checked.ok) return checked;
  const fields = checked.fields;
  const ledger = runsLedger(harnessDir);
  const answer = await withLedgerLock<RunMarkAnswer>(ledger, (lockedAppend) => {
    const fold = foldStates(ledger);
    if (!fold.ok) {
      return fold.code === "not-found"
        ? { ok: false, refused: "unknown-run", reason: "the run ledger holds no such run" }
        : fold;
    }
    if (!fold.objects.has(runId)) {
      return { ok: false, refused: "unknown-run", reason: "the run ledger holds no such run" };
    }
    // Stamped where it is written: the lock and the fold above may have taken a while.
    const at = new Date(options.now?.() ?? Date.now()).toISOString();
    const written = lockedAppend({ id: runId, at, mark: "sensitivity", ...fields });
    return written.ok ? { ok: true } : written;
  });
  return answer;
}
