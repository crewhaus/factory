/**
 * Read-only eval views over `@crewhaus/eval-report`'s on-disk history:
 * `index.jsonl` (latest entry per runId), `baselines.json`, and the per-run
 * output dirs. Every path is built from validated ids under the harness's
 * `.crewhaus/evals` — the index's recorded absolute `outDir` is deliberately
 * NOT followed (it goes stale on relocation and points outside the allowed
 * root); the run dir is re-rooted under the harness instead.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { criterionByGrader, gradersConfigHash } from "@crewhaus/eval-grader";
import {
  BASELINES_FILENAME,
  type BaselinesFile,
  INDEX_FILENAME,
  type MeasurementProblem,
  type PinRefusal,
  type RunIndexEntry,
  type RunStats,
  type SampleRow,
  type SampleVerdict,
  lineageOfEntry,
  lookupBaseline,
  measurementProblem,
  pinRefusal,
  runStatsOf,
  sampleRowsOf,
} from "@crewhaus/eval-report";
import { parseGraders, readGradersText } from "./checks-file";
import { MAX_JSONL_LINES, OPT_RUN_ID_RE, RUN_ID_RE, SAFE_SEGMENT_RE } from "./constants";
import { MAX_TEXT_BYTES } from "./constants";
import {
  type EvalIndexRead,
  latestRunsOf,
  readEvalIndexLatest,
  readEvalIndexWhole,
  readPinnedBaselines,
} from "./eval-files";
import { type LaunchOffer, launchOffers } from "./eval-inputs";
import { type Withheld, baselinesOf, runRowOf, runRowsOf, wordsFor } from "./evals-fields";
import { readJsonCapped, readJsonlCapped, readTextCapped } from "./jsonl";
import { resolveInside } from "./safety";

export function isRunId(id: string): boolean {
  return RUN_ID_RE.test(id);
}

/** Optimizer run ids are `opt_<hex clock>`; nothing writes `run_` there. */
export function isOptRunId(id: string): boolean {
  return OPT_RUN_ID_RE.test(id);
}

const evalsDirOf = (harnessDir: string): string => join(harnessDir, ".crewhaus", "evals");

/** Names the history file and nothing else: no parser text, no absolute path. */
const unreadableNote = (file: string): string =>
  `Couldn't read the eval history: .crewhaus/evals/${file} is not readable.`;

/** An index row, plus why it cannot be a baseline when it cannot. */
export type EvalsViewRun = RunIndexEntry & { readonly pinRefusal?: string };

/**
 * What the console says about a run that cannot be a baseline. `pinRefusal`'s own
 * sentence is written for tools and the CLI, which keep it; this is the same
 * refusal for someone reading a table, in a row that already names the run.
 */
const PIN_REFUSAL_COPY: Readonly<Record<PinRefusal["code"], string>> = {
  partial: "Stopped at its budget, so it can't be a baseline.",
  all_errored: "Every case errored, so it can't be a baseline.",
  nothing_measured: "No case got a verdict, so it can't be a baseline.",
  lineage_mismatch: "It measured something else, so it can't be this baseline.",
  regrade: "It graded another run's answers again, so it can't be a baseline.",
  protected: "It changes a protected check, so only the owner can make it the baseline.",
  receipt: "Its record could not be written, so the baseline was kept.",
  reanchor: "It was measured differently, so moving the baseline onto it is a person's call.",
  changed: "The baseline moved before this run could be pinned.",
};

export type EvalsView = {
  readonly runs: readonly EvalsViewRun[];
  readonly baselines: BaselinesFile;
  /** Why the history could not be read. A read failure is not "no evals". */
  readonly unreadable: string | null;
  /** Whether an eval can start here, and what to say when it cannot. */
  readonly launch: LaunchOffer;
};

/**
 * Run-history rows + pinned baselines, and an honest word when unreadable. To compute with
 * in this process, never to answer with: the baselines are the file's own, folders of this
 * computer included. An answer takes {@link evalsAnswerOf}.
 */
export function evalsView(harnessDir: string): EvalsView {
  const evalsDir = evalsDirOf(harnessDir);
  let runs: RunIndexEntry[] = [];
  let baselines: BaselinesFile = {};
  let unreadable: string | null = null;
  try {
    runs = readEvalIndexLatest(evalsDir);
  } catch {
    unreadable = unreadableNote(INDEX_FILENAME);
  }
  try {
    baselines = readPinnedBaselines(evalsDir);
  } catch {
    unreadable ??= unreadableNote(BASELINES_FILENAME);
  }
  // Newest first for the run-history table.
  runs.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  return {
    runs: runs.map((run) => {
      const refusal = pinRefusal(run);
      return refusal === undefined ? run : { ...run, pinRefusal: PIN_REFUSAL_COPY[refusal.code] };
    }),
    baselines,
    unreadable,
    launch: launchOffers(harnessDir).eval,
  };
}

/**
 * The history as Home serves it: each run and each baseline by its typed fields. Whatever
 * answers with a part of {@link evalsView} takes that part from here.
 *
 * First consumers: `GET /api/h/:id/evals`, and the advisor's trend and reports.
 */
export function evalsAnswerOf(view: EvalsView) {
  return {
    runs: view.runs.flatMap((run) => {
      const row = runRowOf(run);
      if (row === undefined) return [];
      return [run.pinRefusal === undefined ? row : { ...row, pinRefusal: run.pinRefusal }];
    }),
    baselines: baselinesOf(view.baselines),
    unreadable: view.unreadable,
    launch: view.launch,
  };
}

export type EvalRunView = {
  readonly runId: string;
  /** Sample dirs present under the run dir. */
  readonly sampleIds: readonly string[];
  /** The run's figures, read from the real records. */
  readonly stats: RunStats;
  /** One row per sample, joined to its directory once, here. Its `note`, a grader's reason
   *  or an error's text, is `""` for a reader without content access. */
  readonly rows: readonly SampleRow[];
  /** Which access shows what this view leaves out; `null` when nothing is. */
  readonly withheld: Withheld | null;
};

/**
 * A run's parsed `results.json`, or `null` when it is absent, torn, past the cap or
 * not a regular file: the read never waits on a named pipe or a device.
 */
function readRunSummary(runDir: string): unknown {
  return readJsonCapped(join(runDir, "results.json")) ?? null;
}

/**
 * One run's figures, rows and sample ids. RunId is shape-validated and re-rooted. `content`
 * is whether the caller may read what was recorded in words; without it, each note is left out.
 */
export function evalRunView(
  harnessDir: string,
  runId: string,
  opts: { readonly content?: boolean } = {},
): EvalRunView | undefined {
  if (!isRunId(runId)) return undefined;
  const runDir = resolveInside(harnessDir, [".crewhaus", "evals", runId]);
  if (runDir === undefined || !existsSync(runDir)) return undefined;
  // Absent or torn results still leave the sample list to render.
  const summary = readRunSummary(runDir);
  const sampleIds: string[] = [];
  try {
    for (const entry of readdirSync(runDir).sort()) {
      if (!SAFE_SEGMENT_RE.test(entry)) continue;
      try {
        if (statSync(join(runDir, entry)).isDirectory()) sampleIds.push(entry);
      } catch {
        // vanished mid-scan
      }
    }
  } catch {
    // unreadable run dir — empty sample list
  }
  // The run's own index line (a resumed run's newest one), for what results.json
  // does not carry. Its recorded `outDir` is never followed.
  let row: RunIndexEntry | undefined;
  try {
    row = readEvalIndexLatest(evalsDirOf(harnessDir)).find((e) => e.runId === runId);
  } catch {
    row = undefined;
  }
  const words = wordsFor(opts.content === true);
  const rows = runRowsOf(sampleRowsOf(summary, sampleIds), words);
  return {
    runId,
    sampleIds,
    stats: runStatsOf(summary, row),
    rows,
    withheld: words.withheld(),
  };
}

/**
 * The criterion each of a case's checks measures, told from the checks file as it is now,
 * and only when it still measures what the run measured with. It is the criterion a check
 * measures today: a title, a description or a plain enforced criterion can have changed
 * since the run, and none of these is part of what a run records.
 */
export type SampleCriteria = {
  /** `current`: the bindings hold. Any other state says why none can be told, in `note`. */
  readonly state: "current" | "changed" | "unrecorded" | "unreadable";
  /** Empty when `current`. */
  readonly note: string;
  /** Whether the caller may change a criterion here; `false` unless `current`. */
  readonly mayEdit: boolean;
  /** One entry for each recorded check a criterion measures with. A check with none has none. */
  readonly bindings: ReadonlyArray<{
    readonly grader: string;
    readonly id: string;
    readonly title: string;
  }>;
};

export type EvalSampleView = {
  readonly runId: string;
  readonly sampleId: string;
  /** What the run page says about this sample: the same join, so the two agree.
   *  `null` when the run recorded nothing about it. */
  readonly verdict: SampleVerdict | null;
  /** Why, in the run's own words. An errored sample's error lands here. */
  readonly note: string;
  readonly grades: unknown;
  readonly criteria: SampleCriteria;
  readonly meta: unknown;
  /** Transcript lines, capped + torn-tolerant. */
  readonly transcript: readonly unknown[];
  readonly transcriptTruncated: boolean;
  /** The sample's trace events (`events.jsonl`), capped + torn-tolerant. */
  readonly events: readonly unknown[];
  readonly eventsTruncated: boolean;
};

const plainField = (record: unknown, key: string): unknown =>
  typeof record === "object" && record !== null
    ? (record as Record<string, unknown>)[key]
    : undefined;

const textField = (record: unknown, key: string): string | undefined => {
  const value = plainField(record, key);
  return typeof value === "string" ? value : undefined;
};

/** The names of the checks a sample's `grades.json` records, each once. */
function gradedBy(grades: unknown): readonly string[] {
  const rows = plainField(grades, "perGrader");
  if (!Array.isArray(rows)) return [];
  return [
    ...new Set(
      rows.flatMap((row) => {
        const name = textField(row, "name");
        return name === undefined ? [] : [name];
      }),
    ),
  ];
}

/** How each reason no criterion can be told ends. */
const NOT_TOLD = "so Home can't say which criterion each one measured.";

/** {@link SampleCriteria} for one sample, from its run's parsed results and its grades. */
function sampleCriteriaOf(
  harnessDir: string,
  summary: unknown,
  grades: unknown,
  mayEdit: boolean,
): SampleCriteria {
  const none = (state: SampleCriteria["state"], note: string): SampleCriteria => ({
    state,
    note,
    mayEdit: false,
    bindings: [],
  });
  if (typeof summary !== "object" || summary === null || Array.isArray(summary)) {
    return none("unreadable", `Couldn't read this run's results, ${NOT_TOLD}`);
  }
  const recorded = textField(plainField(summary, "config"), "gradersHash");
  if (recorded === undefined) {
    return none(
      "unrecorded",
      `This run didn't record which version of the checks it used, ${NOT_TOLD}`,
    );
  }
  const checks = readGradersText(harnessDir);
  const config = checks.state === "present" ? parseGraders(checks.value) : undefined;
  if (config === undefined) {
    return none("unreadable", `Couldn't read the checks, ${NOT_TOLD}`);
  }
  if (gradersConfigHash(config) !== recorded) {
    return none(
      "changed",
      `The checks changed since this run, ${NOT_TOLD} Run the checks again to see.`,
    );
  }
  const bound = criterionByGrader(config);
  return {
    state: "current",
    note: "",
    mayEdit,
    // A list, never an object keyed by the check's name: a name is free text.
    bindings: gradedBy(grades).flatMap((grader) => {
      const criterion = bound.get(grader);
      return criterion === undefined
        ? []
        : [{ grader, id: criterion.id, title: criterion.title ?? criterion.id }];
    }),
  };
}

/**
 * This directory's row from the run's own join. A sample its run has no word on
 * (a torn results file, a repeat run's extra trial) falls back to what its own
 * `meta.json` recorded, so a crash never reads as a graded failure.
 */
function sampleVerdictOf(
  summary: unknown,
  sampleId: string,
  grades: unknown,
  meta: unknown,
): Pick<EvalSampleView, "verdict" | "note"> {
  const row = sampleRowsOf(summary, [sampleId]).find((r) => r.dir === sampleId);
  if (row !== undefined && row.verdict !== "unknown") {
    return { verdict: row.verdict, note: row.note };
  }
  const failure = textField(meta, "error") ?? textField(meta, "graderError");
  if (failure !== undefined) return { verdict: "error", note: failure };
  return { verdict: null, note: textField(plainField(grades, "overall"), "rationale") ?? "" };
}

/**
 * Per-sample artifacts (grades.json, meta.json, capped transcript lines), and the criterion
 * each of its checks measures. `mayEditCriteria` is whether the caller may change one.
 */
export function evalSampleView(
  harnessDir: string,
  runId: string,
  sampleId: string,
  opts: { readonly mayEditCriteria?: boolean } = {},
): EvalSampleView | undefined {
  if (!isRunId(runId) || !SAFE_SEGMENT_RE.test(sampleId)) return undefined;
  const runDir = resolveInside(harnessDir, [".crewhaus", "evals", runId]);
  const sampleDir = resolveInside(harnessDir, [".crewhaus", "evals", runId, sampleId]);
  if (runDir === undefined || sampleDir === undefined || !existsSync(sampleDir)) return undefined;
  const readJson = (name: string): unknown => {
    try {
      const { text } = readTextCapped(join(sampleDir, name), MAX_TEXT_BYTES);
      return text === "" ? null : (JSON.parse(text) as unknown);
    } catch {
      return null;
    }
  };
  const transcript = readJsonlCapped(join(sampleDir, "transcript.jsonl"), MAX_JSONL_LINES);
  // Contained per file: a link out of the harness reads as no events.
  const eventsPath = resolveInside(harnessDir, [
    ".crewhaus",
    "evals",
    runId,
    sampleId,
    "events.jsonl",
  ]);
  const events =
    eventsPath === undefined
      ? { objects: [] as unknown[], truncated: false }
      : readJsonlCapped(eventsPath, MAX_JSONL_LINES);
  const grades = readJson("grades.json");
  const meta = readJson("meta.json");
  const summary = readRunSummary(runDir);
  return {
    runId,
    sampleId,
    ...sampleVerdictOf(summary, sampleId, grades, meta),
    grades,
    criteria: sampleCriteriaOf(harnessDir, summary, grades, opts.mayEditCriteria === true),
    meta,
    transcript: transcript.objects,
    transcriptTruncated: transcript.truncated,
    events: events.objects,
    eventsTruncated: events.truncated,
  };
}

export type EvalHealthState = "healthy" | "regressed" | "not_measured";

export type EvalHealth = {
  readonly state: EvalHealthState;
  readonly note: string;
  /**
   * The history is there and was not read, or its newest run was not (`state` is then that of
   * the runs before it): what it said before still stands.
   */
  readonly unreadable?: true;
};

const PROBLEM_NOTE: Readonly<Record<MeasurementProblem, string>> = {
  partial: "the latest run stopped at its budget",
  all_errored: "every case in the latest run errored",
  nothing_measured: "the latest run measured nothing",
};

/**
 * Does the newest run still meet the pinned baseline? Baselines record the
 * pinned RUN (not a pass rate), so the baseline's own figure comes from the run
 * index. Both are read with resumed runs collapsed, so a resumed baseline's
 * newest figure is the one that counts. No runs, no baseline or an unreadable
 * history is `not_measured`: nothing says the harness is healthy. A history that was not
 * read to its newest run says so (`unreadable`).
 */
export function evalHealth(evalsDir: string, specName: string): EvalHealth {
  let index: EvalIndexRead;
  try {
    index = readEvalIndexWhole(evalsDir);
  } catch {
    return notRead(INDEX_FILENAME);
  }
  const health = healthOfRuns(latestRunsOf(index.rows), evalsDir, specName);
  return index.torn ? { ...health, unreadable: true } : health;
}

const notMeasured = (note: string): EvalHealth => ({ state: "not_measured", note });
const notRead = (file: string): EvalHealth => ({
  ...notMeasured(unreadableNote(file)),
  unreadable: true,
});

/** {@link evalHealth} of these runs, each once. */
function healthOfRuns(
  rows: readonly RunIndexEntry[],
  evalsDir: string,
  specName: string,
): EvalHealth {
  if (rows.length === 0) return notMeasured("no eval runs recorded");
  let latest = rows[0] as RunIndexEntry;
  for (const e of rows) {
    if (e.ts > latest.ts) latest = e;
  }
  // 0.6.0 §6.1 — resolve through the SHARED lineage reader: a routed or
  // arm-pinned run keys `spec::dataset::<arm|routed>`, and hand-rolling the
  // legacy two-segment key here would report "no baseline pinned" for every
  // routed harness.
  let base: ReturnType<typeof lookupBaseline>["entry"];
  try {
    base = lookupBaseline(readPinnedBaselines(evalsDir), {
      ...lineageOfEntry(latest),
      specName,
    }).entry;
  } catch {
    return notRead(BASELINES_FILENAME);
  }
  if (base === undefined) return notMeasured("no baseline pinned");
  const baseRunId = base.runId;
  const baseRun = rows.find((e) => e.runId === baseRunId);
  if (baseRun === undefined) return notMeasured("baseline run missing from index");
  const problem = measurementProblem(latest);
  if (problem !== undefined) return notMeasured(PROBLEM_NOTE[problem]);
  const pct = (r: number): string => `${(r * 100).toFixed(1)}%`;
  if (latest.passRate + 1e-9 >= baseRun.passRate) {
    return {
      state: "healthy",
      note: `latest ${pct(latest.passRate)} holds baseline ${pct(baseRun.passRate)}`,
    };
  }
  return {
    state: "regressed",
    note: `pass rate ${pct(latest.passRate)} below baseline ${pct(baseRun.passRate)} (${latest.datasetName})`,
  };
}

/** The fleet row's flag: `null` is "unknown", which no surface reads as a pass. */
export function evalHealthyFlag(health: EvalHealth): boolean | null {
  if (health.state === "not_measured") return null;
  return health.state === "healthy";
}
