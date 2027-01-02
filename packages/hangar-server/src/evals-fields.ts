/**
 * What an evals read serves of the files a harness keeps about its evals: typed fields from
 * an allow-list. A field is served when it is named here and has the type its writer gives it,
 * and is left out when it has another. None is coerced, and none fails the read.
 *
 * Two kinds of field. Figures, states, ids, times and names go to everyone who may read the
 * harness. What a person or an agent wrote (answers, graders' reasons, notes, error texts,
 * proposed spec text) is content: it goes through {@link Words}, which hands it on only to a
 * reader with `h.read.content` and remembers that something was left out.
 *
 * Pure: parsed values in, no request and no file. First consumers: `evals-ops.ts`'s reads
 * and `evals.ts`'s run view.
 */
import type { RunIndexEntry, RunStats, SampleRow } from "@crewhaus/eval-report";
import { runStatsOf, sampleRowsOf } from "@crewhaus/eval-report";
import {
  RUN_MAY_HOLD,
  RUN_NEEDS,
  countOf,
  field,
  fieldsOf,
  isoInstantOf,
  nameOf,
  runEntryOf,
} from "./v1/quality-fields";

export { nameOf };

/** What an answer says when it leaves content out; its page prints `note` as it is. */
export type Withheld = { readonly needs: "h.read.content"; readonly note: string };

export const WITHHELD: Withheld = Object.freeze({
  needs: "h.read.content",
  note: "Recorded text, such as answers, notes and errors, is not shown: reading it needs access to this harness's content. Ask an owner for it.",
});

/** The recorded words of one answer, for one caller. */
export type Words = {
  /**
   * `value` for a caller with content access, else `instead`. A value that holds nothing
   * (`undefined`, `null`, `""`, `[]`) is handed on to everyone: there is nothing to leave out.
   */
  show<const V, const I>(value: V, instead: I): V | I;
  /** {@link WITHHELD} when something was left out, else `null`. Asked once every field was. */
  withheld(): Withheld | null;
};

const holdsNothing = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === "" ||
  (Array.isArray(value) && value.length === 0);

/** The {@link Words} of one answer; `content` is whether its caller may read content. */
export function wordsFor(content: boolean): Words {
  let leftOut = false;
  return {
    show(value, instead) {
      if (content || holdsNothing(value)) return value;
      leftOut = true;
      return instead;
    },
    withheld: () => (leftOut ? WITHHELD : null),
  };
}

const figureOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const flagOf = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;
const textOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const oneOf = <const S extends string>(known: readonly S[], value: unknown): S | undefined =>
  known.find((state) => state === value);

// ---------------------------------------------------------------------------
// The run index and the pinned baselines
// ---------------------------------------------------------------------------

/** A run's index line as served: the fields {@link runEntryOf} checks, but for the spec's path. */
export type RunRow = Partial<Omit<RunIndexEntry, "specSource" | "outDir">>;

/** A run's index line, typed field by field; `undefined` for a line that is no run. */
export function runRowOf(entry: RunIndexEntry): RunRow | undefined {
  const run = runEntryOf(entry);
  if (run === undefined) return undefined;
  const row: Record<string, unknown> = {};
  for (const [name] of [...RUN_NEEDS, ...RUN_MAY_HOLD]) {
    // Where the spec lay on this computer.
    if (name === "specSource") continue;
    if (run[name] !== undefined) row[name] = run[name];
  }
  return row as RunRow;
}

/** The longest key of a pinned baseline served: a spec, a dataset and an arm, joined. */
const BASELINE_KEY_MAX_CHARS = 500;
const isBaselineKey = (key: string): boolean =>
  key.length <= BASELINE_KEY_MAX_CHARS &&
  key.split("::").every((part) => nameOf(part) !== undefined);

/** One pinned baseline: which run it is, and what it was measured with. One without a run is none. */
function baselineOf(value: unknown) {
  const pin = fieldsOf(value);
  const runId = nameOf(pin?.["runId"]);
  if (pin === undefined || runId === undefined) return undefined;
  return {
    ...field("specName", nameOf(pin["specName"])),
    ...field("datasetName", nameOf(pin["datasetName"])),
    runId,
    ...field("datasetHash", nameOf(pin["datasetHash"])),
    ...field("gradersHash", nameOf(pin["gradersHash"])),
    ...field("judgeModel", nameOf(pin["judgeModel"])),
    ...field("armId", nameOf(pin["armId"])),
    ...field("routing", nameOf(pin["routing"])),
    ...field("p95LatencyMs", figureOf(pin["p95LatencyMs"])),
    ...field("costUsd", figureOf(pin["costUsd"])),
  };
}

/** A parsed `baselines.json`: each pinned baseline by its key, without its run's folders. */
export function baselinesOf(file: unknown) {
  return Object.fromEntries(
    Object.entries(fieldsOf(file) ?? {}).flatMap(([key, value]) => {
      const pin = isBaselineKey(key) ? baselineOf(value) : undefined;
      return pin === undefined ? [] : [[key, pin] as const];
    }),
  );
}

/** One recorded use of a dataset version by a release. */
export function releaseOf(value: unknown) {
  const release = fieldsOf(value);
  return {
    ...field("version", nameOf(release?.["version"])),
    ...field("runId", nameOf(release?.["runId"])),
    ...field("ts", isoInstantOf(release?.["ts"])),
    ...field("passRate", figureOf(release?.["passRate"])),
  };
}

// ---------------------------------------------------------------------------
// A run's results
// ---------------------------------------------------------------------------

/** A run's rows: each case by its name, its verdict and its score; why, with content access. */
export function runRowsOf(rows: readonly SampleRow[], words: Words): SampleRow[] {
  return rows.map((row) => ({
    sampleId: nameOf(row.sampleId) ?? row.dir ?? "(case)",
    dir: row.dir,
    verdict: row.verdict,
    score: row.score,
    note: words.show(row.note, ""),
    flaky: row.flaky,
    needsReview: row.needsReview,
  }));
}

/** What a matrix cell's `results.json` says: its figures, and each case with what was answered. */
export type CellSummary = {
  readonly stats: RunStats;
  readonly rows: ReadonlyArray<SampleRow & { readonly agentOutput: string }>;
};

/** A matrix cell's parsed `results.json`; `null` when it is not an object. */
export function cellSummaryOf(file: unknown, words: Words): CellSummary | null {
  const results = fieldsOf(file);
  if (results === undefined) return null;
  const answers = new Map<unknown, string>();
  for (const sample of listOf(results["samples"])) {
    const { sampleId, agentOutput } = fieldsOf(sample) ?? {};
    if (typeof agentOutput === "string" && !answers.has(sampleId)) {
      answers.set(sampleId, agentOutput);
    }
  }
  const recorded = sampleRowsOf(results, []);
  const rows = runRowsOf(recorded, words);
  return {
    stats: runStatsOf(results),
    rows: rows.map((row, i) => ({
      ...row,
      agentOutput: words.show(answers.get(recorded[i]?.sampleId) ?? "", ""),
    })),
  };
}

// ---------------------------------------------------------------------------
// The model matrix
// ---------------------------------------------------------------------------

/** The most models named as sharing a matrix's best value. */
const BEST_MAX = 50;
const BEST_OF = ["passRate", "meanScore", "p95LatencyMs", "costPer1kSamplesUsd"] as const;

/** Which models did best, by figure; `null` when the file names none of the figures. */
export function matrixBestOf(
  value: unknown,
): { [M in (typeof BEST_OF)[number]]?: readonly string[] } | null {
  const best = fieldsOf(value);
  const named = BEST_OF.flatMap((metric) => {
    const models = best?.[metric];
    if (!Array.isArray(models)) return [];
    return [[metric, models.flatMap((model) => nameOf(model) ?? []).slice(0, BEST_MAX)] as const];
  });
  return named.length === 0 ? null : Object.fromEntries(named);
}

function intervalOf(value: unknown): readonly [number, number] | undefined {
  if (!Array.isArray(value)) return undefined;
  const [low, high] = [figureOf(value[0]), figureOf(value[1])];
  return low !== undefined && high !== undefined ? [low, high] : undefined;
}

function tokensOf(value: unknown): { readonly input: number; readonly output: number } | undefined {
  const tokens = fieldsOf(value);
  const [input, output] = [countOf(tokens?.["input"]), countOf(tokens?.["output"])];
  return input !== undefined && output !== undefined ? { input, output } : undefined;
}

/** One row of a parsed `matrix.json`. Why a cell failed is its provider's or runner's text. */
export function matrixRowOf(row: Readonly<Record<string, unknown>>, words: Words) {
  const error = textOf(row["error"]);
  return {
    ...field("model", nameOf(row["model"])),
    ...field("armId", nameOf(row["armId"])),
    ...field("slug", nameOf(row["slug"])),
    ...field("status", oneOf(["ok", "error"], row["status"])),
    ...field("runId", nameOf(row["runId"])),
    ...field("sampleCount", countOf(row["sampleCount"])),
    ...field("passRate", figureOf(row["passRate"])),
    ...field("passRateCI95", intervalOf(row["passRateCI95"])),
    ...field("meanScore", figureOf(row["meanScore"])),
    ...field("meanScoreCI95", intervalOf(row["meanScoreCI95"])),
    ...field("errorCount", countOf(row["errorCount"])),
    ...field("p50LatencyMs", figureOf(row["p50LatencyMs"])),
    ...field("p95LatencyMs", figureOf(row["p95LatencyMs"])),
    ...field("totalTokens", tokensOf(row["totalTokens"])),
    ...field("costMicros", figureOf(row["costMicros"])),
    ...field("costPer1kSamplesUsd", figureOf(row["costPer1kSamplesUsd"])),
    ...field("error", error === undefined ? undefined : words.show(error, "")),
  };
}

// ---------------------------------------------------------------------------
// Voice replays
// ---------------------------------------------------------------------------

const VOICE_GRADES = ["voice_latency", "voice_barge_in", "voice_transcript"] as const;

function voiceGradeOf(value: unknown, words: Words) {
  const grade = fieldsOf(value);
  if (grade === undefined) return undefined;
  const rationale = textOf(grade["rationale"]);
  return {
    ...field("grader", nameOf(grade["grader"])),
    ...field("passed", flagOf(grade["passed"])),
    ...field("score", figureOf(grade["score"])),
    ...field("rationale", rationale === undefined ? undefined : words.show(rationale, "")),
  };
}

function voiceSessionOf(value: unknown, words: Words) {
  const session = fieldsOf(value);
  if (session === undefined) return undefined;
  const metrics = fieldsOf(session["metrics"]);
  const grades = fieldsOf(session["grades"]);
  return {
    ...field("sessionId", nameOf(session["sessionId"])),
    ...field("passed", flagOf(session["passed"])),
    metrics: {
      ...field("answeredTurns", countOf(metrics?.["answeredTurns"])),
      ...field("totalUserTurns", countOf(metrics?.["totalUserTurns"])),
    },
    grades: Object.fromEntries(
      VOICE_GRADES.flatMap((name) => {
        const grade = voiceGradeOf(grades?.[name], words);
        return grade === undefined ? [] : [[name, grade] as const];
      }),
    ),
    contentGrades: listOf(session["contentGrades"]).flatMap((g) => voiceGradeOf(g, words) ?? []),
  };
}

/** A parsed `voice-eval.json`; `null` when it is not an object. */
export function voiceReportOf(file: unknown, words: Words) {
  const report = fieldsOf(file);
  if (report === undefined) return null;
  return {
    ...field("passRate", figureOf(report["passRate"])),
    ...field("p50TtftMs", figureOf(report["p50TtftMs"])),
    ...field("p95TtftMs", figureOf(report["p95TtftMs"])),
    ...field("bargeInYieldRate", figureOf(report["bargeInYieldRate"])),
    ...field("contentGraded", countOf(report["contentGraded"])),
    ...field("contentPassed", countOf(report["contentPassed"])),
    sessions: listOf(report["sessions"]).flatMap((s) => voiceSessionOf(s, words) ?? []),
  };
}

// ---------------------------------------------------------------------------
// The optimizer
// ---------------------------------------------------------------------------

/**
 * A parsed spec patch; `null` when it names no place in the spec. Its `value` is the spec
 * value itself, of any shape, so it is the one field handed on as it is: a whole patch is
 * content, and {@link Words} decides about it.
 */
function specPatchOf(value: unknown) {
  const patch = fieldsOf(value);
  const path = patch?.["path"];
  if (patch === undefined || !Array.isArray(path)) return null;
  return {
    ...field("target", textOf(patch["target"])),
    path: path.filter((segment): segment is string => typeof segment === "string"),
    ...field("op", oneOf(["replace", "add", "remove"], patch["op"])),
    ...field("rationale", textOf(patch["rationale"])),
    ...field("value", patch["value"]),
  };
}

/** A parsed `patch.json`: what an optimizer run proposes for the spec. */
export const proposedPatchOf = (file: unknown, words: Words) => words.show(specPatchOf(file), null);

function decisionOf(value: unknown, words: Words) {
  const decision = fieldsOf(value);
  if (decision === undefined) return undefined;
  const [summary, reason] = [textOf(decision["summary"]), textOf(decision["reason"])];
  return {
    ...field("index", countOf(decision["index"])),
    ...field("findingId", nameOf(decision["findingId"])),
    ...field("status", oneOf(["accepted", "rejected"], decision["status"])),
    ...field("passRateBefore", figureOf(decision["passRateBefore"])),
    ...field("passRateAfter", figureOf(decision["passRateAfter"])),
    ...field("regressions", countOf(decision["regressions"])),
    ...field("recoveries", countOf(decision["recoveries"])),
    ...field("summary", summary === undefined ? undefined : words.show(summary, "")),
    ...field("reason", reason === undefined ? undefined : words.show(reason, "")),
    patch: proposedPatchOf(decision["patch"], words),
  };
}

/** A parsed `decisions.json`; `null` when it is not an object. */
export function adviceDecisionsOf(file: unknown, words: Words) {
  const decisions = fieldsOf(file);
  if (decisions === undefined) return null;
  return {
    ...field("runId", nameOf(decisions["runId"])),
    ...field("generatedAt", isoInstantOf(decisions["generatedAt"])),
    baseline: { ...field("passRate", figureOf(fieldsOf(decisions["baseline"])?.["passRate"])) },
    ...field("evaluated", countOf(decisions["evaluated"])),
    ...field("accepted", countOf(decisions["accepted"])),
    decisions: listOf(decisions["decisions"]).flatMap((d) => decisionOf(d, words) ?? []),
  };
}

// ---------------------------------------------------------------------------
// Experiments
// ---------------------------------------------------------------------------

/** A parsed `<name>.assignment.json`; `null` when it is not an object. */
export function assignmentOf(file: unknown, words: Words) {
  const assignment = fieldsOf(file);
  if (assignment === undefined) return null;
  const note = textOf(assignment["note"]);
  return {
    ...field("name", nameOf(assignment["name"])),
    variants: listOf(assignment["variants"]).flatMap((value) => {
      const variant = fieldsOf(value);
      const version = nameOf(variant?.["version"]);
      if (version === undefined) return [];
      return [{ version, ...field("weight", figureOf(variant?.["weight"])) }];
    }),
    ...field("updatedAt", isoInstantOf(assignment["updatedAt"])),
    // By a name of its own: the masker hides what is called `env`.
    ...field("environment", nameOf(assignment["env"])),
    ...field("note", note === undefined ? undefined : words.show(note, "")),
  };
}
