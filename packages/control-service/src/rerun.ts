/**
 * Run again: the input a new run starts with when it starts a recorded run again
 * (`runs.create` with `from`, `crewhaus runs create --from <run>`), and the one primitive
 * every head that starts a run again uses.
 *
 * The recorded request comes first: the run's input file (`inputs/<run>.json` for a cli or
 * managed run, `inputs/<run>.txt` otherwise), read whole, only as a regular file inside
 * the harness. A `.json` file gives its `input` field and nothing else: who a run serves
 * is asserted again with the new request, or not at all. Once the run's input file is
 * gone, its seed is the run's first message a person or a caller sent, read whole from
 * its session log, unmasked: a masked read is a view, never the source of a new run.
 *
 * The plan also says what the new run is marked with ({@link inheritedMarksOf}): a head
 * passes that on, and decides nothing about it.
 *
 * It reads only; the new run's input is classified at `api` where it starts, like any
 * other.
 */
import { hostname } from "node:os";
import { join } from "node:path";
import {
  CANONICAL_RUN_ID_RE,
  RUN_SENSITIVITY_FIELDS,
  isRef,
  runSensitivityOf,
} from "@crewhaus/control-contract";
import {
  type Ledger,
  type LedgerPage,
  type LedgerRecord,
  RUN_MARK_REFS_MAX,
  type RunSensitivityMarks,
  controlPaths,
  positionsAtEnd,
  publishClaim,
  readClaim,
  readPage,
  readRecordFile,
  runsLedger,
} from "@crewhaus/control-records";
import { readHarnessEnvFiles } from "@crewhaus/harness-supervisor";
import { foldSummary, loadRun } from "@crewhaus/run-inspect";
import { harnessHoldsPeople } from "@crewhaus/session-store";
import {
  type ModelRead,
  type RunLineage,
  type RunsState,
  namesNoRun,
  ownOf,
  runKnownOf,
  runLineageOf,
  wholeRunsRead,
} from "./projector";
import { type RunRefusal, runRefOf } from "./runs";

/** As large as a request body the API takes: a larger input is not started again here. */
export const RERUN_INPUT_MAX_BYTES = 256 * 1024;

export type RerunInput =
  | {
      readonly ok: true;
      readonly input: string;
      /** The run's input file, or its seed message in the session log. */
      readonly source: "input-file" | "seed";
    }
  | { readonly ok: false; readonly refusal: RunRefusal };

export type RerunOptions = {
  /** The harness's env-file variables: they say where its session root is. */
  readonly envVars: Readonly<Record<string, string | undefined>>;
  readonly now: number;
};

const TOO_LARGE: RunRefusal = {
  code: "unsupported",
  reason: "input_too_large",
  message: `This run's request is larger than ${RERUN_INPUT_MAX_BYTES / 1024} KiB, so it can't be run again from here.`,
};

const NOT_KEPT: RunRefusal = {
  code: "unsupported",
  reason: "input_not_kept",
  message: "This run's request was not kept, so it can't be run again.",
};

/** The input an input file holds: a `.txt` file's text, a `.json` file's `input` field. */
function inputOfFile(text: string, json: boolean): string | undefined {
  if (!json) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const input = (parsed as { readonly input?: unknown } | null)?.input;
  return typeof input === "string" ? input : undefined;
}

/**
 * What `runId` of this harness started with, to start it again: its input file while it
 * exists, else its seed message. Over {@link RERUN_INPUT_MAX_BYTES}, or with nothing
 * recorded, it refuses (`unsupported`: `input_too_large`, `input_not_kept`).
 */
export function rerunInputOf(harnessDir: string, runId: string, opts: RerunOptions): RerunInput {
  const inputs = controlPaths(harnessDir).inputsDir;
  for (const [name, json] of [
    [`${runId}.json`, true],
    [`${runId}.txt`, false],
  ] as const) {
    const read = readRecordFile(harnessDir, join(inputs, name), RERUN_INPUT_MAX_BYTES + 1);
    if (!read.ok) continue;
    if (read.truncated || read.size > RERUN_INPUT_MAX_BYTES)
      return { ok: false, refusal: TOO_LARGE };
    const input = inputOfFile(read.text, json);
    if (input !== undefined && input !== "") return { ok: true, input, source: "input-file" };
  }
  const loaded = loadRun({ harnessDir, ref: runId, envVars: opts.envVars, now: opts.now });
  if (!loaded.ok) return { ok: false, refusal: NOT_KEPT };
  const asked = foldSummary(loaded).asked.value;
  if (asked === undefined || asked === "") return { ok: false, refusal: NOT_KEPT };
  if (Buffer.byteLength(asked, "utf8") > RERUN_INPUT_MAX_BYTES) {
    return { ok: false, refusal: TOO_LARGE };
  }
  return { ok: true, input: asked, source: "seed" };
}

/** How a run is started again: by a person or a caller naming it (`create-from`), or as a retry. */
export type RerunMode = "create-from" | "retry";

export type PlannedRerun =
  | {
      readonly ok: true;
      readonly input: string;
      readonly source: "input-file" | "seed";
      /** The run's rows, newest first, as far as the ledger's newest lines reach. */
      readonly rows: readonly LedgerRecord[];
      /** The lines read reach the start of the ledger: `rows` are every row the run has. */
      readonly whole: boolean;
      /** What the new run is marked with from its first row on; absent when it is not. */
      readonly marks?: RunSensitivityMarks;
    }
  | { readonly ok: false; readonly refusal: RunRefusal };

/** The run ledger lines a rerun reads for one run's rows, newest first. */
export const RERUN_LEDGER_LINES = 4096;

/** The run ledger's newest lines, newest first: the ones {@link runRowsOf} looks among. */
export function newestRunLines(harnessDir: string): LedgerRecord[] {
  const page = readPage(runsLedger(harnessDir), { limit: RERUN_LEDGER_LINES });
  return page.items.map((item) => item.record);
}

/** A run's rows among the run ledger's newest lines, newest first. A read. */
export function runRowsOf(harnessDir: string, runId: string): LedgerRecord[] {
  return runRowsWindow(harnessDir, runId).rows;
}

/**
 * Whether a page of the run ledger's newest lines is all of it, each line read and known to
 * be of the run it names: no older line, none that could not be read or that says something
 * of a run it does not name, and none the ledger ends in with no newline.
 *
 * First consumers: {@link planRerun}, and hangar-server's run lookup.
 */
export function wholeRunPage(ledger: Ledger, page: LedgerPage): boolean {
  return (
    page.next === undefined &&
    page.gaps.length === 0 &&
    !page.items.some((item) => namesNoRun(item.record)) &&
    positionsAtEnd({ runs: ledger }, { runs: page.snapshotAt })
  );
}

/** A run's rows among the run ledger's newest lines, newest first, and whether they are all. */
function runRowsWindow(
  harnessDir: string,
  runId: string,
): { readonly rows: LedgerRecord[]; readonly whole: boolean } {
  const ledger = runsLedger(harnessDir);
  const page = readPage(ledger, { limit: RERUN_LEDGER_LINES });
  return {
    rows: page.items.map((item) => item.record).filter((record) => record["id"] === runId),
    whole: wholeRunPage(ledger, page),
  };
}

/**
 * A run's newest state among its rows, newest first: the newest row that has one. A mark
 * row (no `state`) written after the run ended moves no run.
 */
export function newestRunState(rows: readonly LedgerRecord[]): string {
  const row = rows.find((each) => typeof each["state"] === "string");
  return String(row?.["state"] ?? "");
}

/** The states a run may be retried from: it ended without finishing its work. */
export const RETRYABLE_STATES: ReadonlySet<string> = new Set(["interrupted", "failed"]);

/** The field that carries each class, as the contract's table names it. */
const MARK_FIELD_OF = Object.fromEntries(
  Object.entries(RUN_SENSITIVITY_FIELDS).map(([field, of]) => [of, field]),
) as Readonly<Record<"people" | "restricted", keyof RunSensitivityMarks>>;

/**
 * The marks a run started again from `source.runId` carries from its first row on, or
 * `undefined` when the source reads `internal`. The class is the source's own as every
 * reader has it (`lineage`, {@link runLineageOf}), and what the rows given say.
 *
 * The refs are the ones the source's rows carry, those that are refs. The source run's own
 * ref (one that names the run it was inherited from) stands for what they do not say: for
 * the class when no ref was found for it, and for `people` also when the rows are not all
 * of them or the model cannot vouch for the source. So a source whose class cannot be read
 * is carried as `people`, by its own ref, and what is answered here is always a mark a row
 * may hold. Pure.
 *
 * First consumer: {@link planRerun}.
 */
export function inheritedMarksOf(
  source: {
    /** The harness id (`hrn_…`). */
    readonly harness: string;
    readonly runId: string;
    readonly rows: readonly LedgerRecord[];
    /** `rows` are every row the run has. */
    readonly whole: boolean;
  },
  lineage: RunLineage,
): RunSensitivityMarks | undefined {
  const { harness, runId, rows, whole } = source;
  const inRows = runSensitivityOf(rows);
  const read = lineage.classOf(runId) ?? "people";
  const people = inRows === "people" || read === "people";
  const restricted =
    read === "restricted" || rows.some((row) => row[MARK_FIELD_OF.restricted] !== undefined);
  if (!people && !restricted) return undefined;
  const own = runRefOf(harness, runId);
  const fieldOf = (of: "people" | "restricted", ownToo: boolean): string[] => {
    const refs = new Set<string>();
    for (const row of rows) {
      const value = row[MARK_FIELD_OF[of]];
      if (!Array.isArray(value)) continue;
      for (const ref of value) if (isRef(ref)) refs.add(ref);
    }
    if (ownToo || refs.size === 0) refs.add(own);
    const sorted = [...refs].sort();
    if (sorted.length <= RUN_MARK_REFS_MAX) return sorted;
    // More refs than a row holds: the run's own ref stands for the rest.
    return [...sorted.filter((ref) => ref !== own).slice(0, RUN_MARK_REFS_MAX - 1), own];
  };
  const unvouched = lineage.peopleOf(runId) === undefined;
  return {
    ...(people ? { [MARK_FIELD_OF.people]: fieldOf("people", !whole || unvouched) } : {}),
    ...(restricted ? { [MARK_FIELD_OF.restricted]: fieldOf("restricted", false) } : {}),
  };
}

/** Whether the harness holds people records, or that can't be told. */
function holdsPeople(harnessDir: string): boolean {
  return harnessHoldsPeople(harnessDir, () => readHarnessEnvFiles(harnessDir).vars);
}

/** What a harness's runs say of their marks: from `runs`, else from the whole ledger. */
function lineageToInherit(
  harnessDir: string,
  runs: ModelRead<RunsState> | undefined,
  now: number,
): RunLineage {
  try {
    return runLineageOf(runs ?? wholeRunsRead(harnessDir, now), {
      peopleHeld: holdsPeople(harnessDir),
    });
  } catch {
    // Not read is not vouched for.
    return runLineageOf(undefined);
  }
}

/**
 * The one path every head takes to start a recorded run again. The run must have rows
 * in this harness (`not_found`). A retry also needs the run to have ended `interrupted`
 * or `failed` (`conflict`, naming its state and `runs create --from` for any other), and
 * when its request was not kept it answers `conflict` with the verb that starts new work.
 * Then the input is {@link rerunInputOf}'s, and `marks` what the new run must carry: the
 * head gives them to `createRun` as they are. `runs` is the read of the runs model a head
 * already has; without one the whole run ledger is folded, however long. It reads only.
 */
export function planRerun(
  harnessDir: string,
  runId: string,
  opts: RerunOptions & {
    readonly mode: RerunMode;
    /** The harness id (`hrn_…`): the new run may be marked with the source run's ref. */
    readonly harness: string;
    readonly runs?: ModelRead<RunsState>;
  },
): PlannedRerun {
  const { rows, whole } = runRowsWindow(harnessDir, runId);
  if (rows.length === 0) {
    return {
      ok: false,
      refusal: { code: "not_found", reason: "run_unknown", message: "No such run here." },
    };
  }
  if (opts.mode === "retry") {
    const state = newestRunState(rows);
    if (!RETRYABLE_STATES.has(state)) {
      return {
        ok: false,
        refusal: {
          code: "conflict",
          reason: "not_retryable",
          message: `Only an interrupted or failed run is retried; this one is ${state}. Start it again from its request instead.`,
          current: state,
          verb: `crewhaus runs create ${opts.harness} --from ${runId}`,
        },
      };
    }
  }
  const input = rerunInputOf(harnessDir, runId, opts);
  if (!input.ok) {
    if (opts.mode === "retry") {
      return {
        ok: false,
        refusal: {
          code: "conflict",
          reason: input.refusal.reason ?? "input_not_kept",
          message: "This run's request was not kept: start new work.",
          verb: `crewhaus runs create ${opts.harness} --input-file <path>`,
        },
      };
    }
    return input;
  }
  const marks = inheritedMarksOf(
    { harness: opts.harness, runId, rows, whole },
    lineageToInherit(harnessDir, opts.runs, opts.now),
  );
  return {
    ok: true,
    input: input.input,
    source: input.source,
    rows,
    whole,
    ...(marks !== undefined ? { marks } : {}),
  };
}

/** What a run's `queued` row says of the run whose saved work it goes on from. */
export type ContinuedRun = {
  /** The run it goes on from, when the ledger knows it. */
  readonly continues?: string;
  /** What the new run is marked with from its first row on; absent when it is not. */
  readonly marks?: RunSensitivityMarks;
};

/**
 * What a new run that goes on from saved work (a paused graph's checkpoint) names and
 * carries: the run that saved it, and that run's marks as any other re-run inherits them
 * ({@link inheritedMarksOf}). The saved work names the run it was written in (`run`) and
 * the job that run belonged to (`root`); the root is named when that run's rows say it is
 * its parent, since that is the run a person started. When it names no run this ledger
 * knows, no one can say whose records it holds, so on a harness that holds people records
 * or a marked run the new run is carried as `people`, by its own ref. It reads only.
 *
 * First consumer: `crewhaus runs resume <grun_…>`, which Home's act on a paused graph runs.
 */
export function continuedRunOf(
  harnessDir: string,
  opts: {
    /** The harness id (`hrn_…`). */
    readonly harness: string;
    /** The new run. */
    readonly runId: string;
    readonly saved: { readonly run?: unknown; readonly root?: unknown };
    readonly now: number;
  },
): ContinuedRun {
  const canonical = (id: unknown): string | undefined =>
    typeof id === "string" && CANONICAL_RUN_ID_RE.test(id) ? id : undefined;
  let read: ModelRead<RunsState> | undefined;
  try {
    read = wholeRunsRead(harnessDir, opts.now);
  } catch {
    // Not read: no run is known, and none is vouched for.
  }
  const known = runKnownOf(read);
  const [run, root] = [opts.saved.run, opts.saved.root].map((id) => {
    const named = canonical(id);
    return named !== undefined && known(named) ? named : undefined;
  });
  const parents =
    run === undefined || read === undefined
      ? undefined
      : (ownOf(read.state.runs, run)?.links ?? ownOf(read.state.goneLinks ?? {}, run))?.parents;
  const source =
    run !== undefined && root !== undefined && parents?.includes(root) !== true
      ? run
      : (root ?? run);
  if (source !== undefined) {
    const { rows, whole } = runRowsWindow(harnessDir, source);
    const marks = inheritedMarksOf(
      { harness: opts.harness, runId: source, rows, whole },
      lineageToInherit(harnessDir, read, opts.now),
    );
    return { continues: source, ...(marks !== undefined ? { marks } : {}) };
  }
  if (
    read !== undefined &&
    !read.stale &&
    read.state.marksSeen !== true &&
    !holdsPeople(harnessDir)
  ) {
    return {};
  }
  return { marks: { [MARK_FIELD_OF.people]: [runRefOf(opts.harness, opts.runId)] } };
}

export type RetryClaim =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** `exists`: a retry of this run already started; the record says which. */
      readonly code: string;
      readonly attempt?: string;
    };

/**
 * Claim the one retry a run gets: `retry/<run>` on the run ledger, where the `run/<id>`
 * claims live. The first claim wins; a second answers `exists` with the attempt the first
 * recorded (`current`), so two retries at once start one run. `record` names the command
 * and who asked, or why nothing started (`skipped`).
 *
 * A claim Home recorded as skipped started nothing, so it is no answer to someone who asks
 * for the retry themselves (`asked`): theirs is then claimed once as `retry-asked/<run>`.
 */
export function claimRetry(
  harnessDir: string,
  runId: string,
  record: Readonly<Record<string, unknown>>,
  options: { readonly asked?: boolean } = {},
): RetryClaim {
  const ledger = runsLedger(harnessDir);
  const content = { pid: process.pid, host: hostname(), ...record };
  let claimed = publishClaim(ledger, `retry/${runId}`, content);
  if (!claimed.ok && claimed.code === "exists" && options.asked === true) {
    const first = readClaim(ledger, `retry/${runId}`);
    if (
      first.ok &&
      typeof first.content.record["skipped"] === "string" &&
      first.content.record["cmd"] === undefined
    ) {
      claimed = publishClaim(ledger, `retry-asked/${runId}`, content);
    }
  }
  if (claimed.ok) return { ok: true };
  if (claimed.code !== "exists") return { ok: false, code: claimed.code };
  const attempt = runRowsOfAttempt(harnessDir, runId);
  return { ok: false, code: "exists", ...(attempt !== undefined ? { attempt } : {}) };
}

/** The run that started again as `runId`'s attempt, when the ledger's newest lines hold it. */
export function runRowsOfAttempt(harnessDir: string, runId: string): string | undefined {
  const page = readPage(runsLedger(harnessDir), { limit: RERUN_LEDGER_LINES });
  for (const item of page.items) {
    if (item.record["attemptOf"] === runId && typeof item.record["id"] === "string") {
      return item.record["id"];
    }
  }
  return undefined;
}
