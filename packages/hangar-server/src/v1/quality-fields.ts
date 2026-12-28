/**
 * What a Quality read serves of a file the harness holds: an allow-list of typed fields.
 * A file is written by a command, a tool or a hand, so nothing of it is served by being
 * there: each field is served when it is one this list names and has the type its writer
 * gives it. One of another type is left out, never coerced, and never fails the read.
 */
import {
  GRADER_NAME_RE,
  type QualityAgreementCount,
  type QualityAgreementReport,
  type QualityHoldoutUse,
  isId,
} from "@crewhaus/control-contract";
import { HELD_OUT_PURPOSES, HELD_OUT_VIAS } from "@crewhaus/dataset-registry";
import type { RunIndexEntry } from "@crewhaus/eval-report";

type Fields = Readonly<Record<string, unknown>>;

const fieldsOf = (value: unknown): Fields | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : undefined;

const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * An ISO instant, or `undefined`. The shape is asked first: a date parser alone also reads
 * a date with free words after it.
 */
export function isoInstantOf(value: unknown): string | undefined {
  return typeof value === "string" && INSTANT_RE.test(value) && Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}

const countOf = (value: unknown): number | undefined =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;

const within = (value: unknown, low: number, high: number): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= low && value <= high
    ? value
    : undefined;

/** The kinds of grader an agreement report names (eval-ops' `ResolvedGraderKind`). */
const KINDS: ReadonlyArray<NonNullable<QualityAgreementReport["kind"]>> = [
  "deterministic",
  "llm_judge",
  "registry",
];

/** The most example case ids a count names, as the report's writer caps them. */
const EXEMPLARS_MAX = 5;
/** The longest case id served; a longer one is dropped, never cut. */
const EXEMPLAR_MAX_CHARS = 200;

function bucketOf(value: unknown, withCases: boolean): QualityAgreementCount | undefined {
  const fields = fieldsOf(value);
  const count = countOf(fields?.["count"]);
  if (count === undefined) return undefined;
  const exemplars = fields?.["exemplars"];
  if (!withCases || !Array.isArray(exemplars)) return { count };
  return {
    count,
    exemplars: exemplars
      .filter((id): id is string => typeof id === "string" && id.length <= EXEMPLAR_MAX_CHARS)
      .slice(0, EXEMPLARS_MAX),
  };
}

function maeOf(value: unknown): QualityAgreementReport["scoreMae"] {
  const fields = fieldsOf(value);
  const mae = within(fields?.["mae"], 0, Number.MAX_VALUE);
  const count = countOf(fields?.["count"]);
  return mae !== undefined && count !== undefined ? { mae, count } : undefined;
}

function intervalOf(value: unknown): QualityAgreementReport["agreementInterval"] {
  const fields = fieldsOf(value);
  const lower = within(fields?.["lower"], 0, 1);
  const upper = within(fields?.["upper"], 0, 1);
  return lower !== undefined && upper !== undefined ? { lower, upper } : undefined;
}

/** A run's id: one safe segment, as a baseline pin names it. */
const RUN_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Why a run graded recorded answers; a live run records none. */
const RUN_PURPOSES: ReadonlyArray<NonNullable<RunIndexEntry["purpose"]>> = ["regrade", "preview"];

type Check = (value: unknown) => boolean;
const isText: Check = (value) => typeof value === "string";
const isCount: Check = (value) => countOf(value) !== undefined;
const isFlag: Check = (value) => typeof value === "boolean";
const isFigure: Check = (value) => typeof value === "number" && Number.isFinite(value);
/** A figure over nothing is not a number, which JSON writes as `null`. */
const isAverage: Check = (value) => value === null || isFigure(value);

/** What every line of the eval index holds. */
const RUN_NEEDS: ReadonlyArray<readonly [keyof RunIndexEntry, Check]> = [
  ["runId", (value) => typeof value === "string" && RUN_SEGMENT_RE.test(value)],
  ["ts", (value) => isoInstantOf(value) !== undefined],
  ["specName", isText],
  ["datasetName", isText],
];
/** What a line may hold: every other field a run line, a trend or its segments are drawn from. */
const RUN_MAY_HOLD: ReadonlyArray<readonly [keyof RunIndexEntry, Check]> = [
  ["passRate", isAverage],
  ["meanScore", isAverage],
  ["p95LatencyMs", isAverage],
  ["sampleCount", isCount],
  ["measuredCount", isCount],
  ["notMeasuredCount", isCount],
  ["skippedCount", isCount],
  ["observingCount", isCount],
  ["errorCount", isCount],
  ["retriedCount", isCount],
  ["flakyCount", isCount],
  ["costUsd", isFigure],
  ["agentCostUsd", isFigure],
  ["judgeCostUsd", isFigure],
  ["partial", isFlag],
  ["replayed", isFlag],
  ["purpose", (value) => (RUN_PURPOSES as readonly unknown[]).includes(value)],
  ["specHash", isText],
  ["specSource", isText],
  ["datasetHash", isText],
  ["gradersHash", isText],
  ["judgeModel", isText],
  ["calibrationDigest", isText],
  ["pluginsDigest", isText],
  ["armId", isText],
  ["routing", isText],
  ["policyVersion", isText],
  ["armsDigest", isText],
  ["regradeOf", isText],
];

/**
 * Whether a parsed line of the eval index is a run: each field a Quality read is drawn from
 * has the type its writer gives it. A line that is none is skipped, as a torn one is.
 */
export function isRunEntry(line: RunIndexEntry): boolean {
  return (
    RUN_NEEDS.every(([name, check]) => check(line[name])) &&
    RUN_MAY_HOLD.every(([name, check]) => line[name] === undefined || check(line[name]))
  );
}

/** `{ [name]: value }`, or nothing when there is no value to serve. */
function field<const K extends string, V>(name: K, value: V | undefined): { [P in K]?: V } {
  return value === undefined ? {} : ({ [name]: value } as { [P in K]: V });
}

/**
 * One grader's agreement figures out of a recorded grader-test report. The example case
 * ids are recorded content: they are served only when `withCases`, and a count without
 * them still says how many there are.
 */
export function agreementReportOf(
  entry: Fields,
  at: unknown,
  withCases: boolean,
): QualityAgreementReport {
  const name = entry["name"];
  const bucket = (key: string) => bucketOf(entry[key], withCases);
  return {
    ...field("name", typeof name === "string" && GRADER_NAME_RE.test(name) ? name : undefined),
    ...field(
      "kind",
      KINDS.find((kind) => kind === entry["kind"]),
    ),
    ...field("total", countOf(entry["total"])),
    ...field("graded", countOf(entry["graded"])),
    ...field("agreements", countOf(entry["agreements"])),
    ...field("agreementRate", within(entry["agreementRate"], 0, 1)),
    ...field("agreementInterval", intervalOf(entry["agreementInterval"])),
    ...field("kappa", within(entry["kappa"], -1, 1)),
    ...field("scoreMae", maeOf(entry["scoreMae"])),
    ...field("falsePositives", bucket("falsePositives")),
    ...field("falseNegatives", bucket("falseNegatives")),
    ...field("abstained", bucket("abstained")),
    ...field("errors", bucket("errors")),
    at: isoInstantOf(at) ?? null,
    note: "Agreement with people's labels, not accuracy.",
  };
}

/** A dataset version, as the registry names one, at most this long. */
const VERSION_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
/** The splits that are held out (dataset-registry's `HeldOutSplit`). */
const SPLITS: ReadonlyArray<NonNullable<QualityHoldoutUse["split"]>> = ["test", "holdout"];
const USES_SUFFIX = ".uses.jsonl";
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The dataset version a held-out use file is for, by its name; `undefined` for any other file. */
export function useVersionOf(file: string): string | undefined {
  if (!file.endsWith(USES_SUFFIX)) return undefined;
  const version = file.slice(0, -USES_SUFFIX.length);
  return VERSION_RE.test(version) ? version : undefined;
}

/**
 * One held-out use out of a parsed line of `version`'s use file. A line with neither a time
 * nor a purpose is no use, and answers `undefined`.
 */
export function holdoutUseOf(line: unknown, version: string): QualityHoldoutUse | undefined {
  const fields = fieldsOf(line);
  if (fields === undefined) return undefined;
  const at = isoInstantOf(fields["at"]);
  const purpose = HELD_OUT_PURPOSES.find((known) => known === fields["purpose"]);
  if (at === undefined && purpose === undefined) return undefined;
  const { runId, change } = fields;
  return {
    version,
    ...field("at", at),
    ...field(
      "split",
      SPLITS.find((known) => known === fields["split"]),
    ),
    ...field("purpose", purpose),
    ...field(
      "via",
      HELD_OUT_VIAS.find((known) => known === fields["via"]),
    ),
    ...field("runId", typeof runId === "string" && RUN_ID_RE.test(runId) ? runId : undefined),
    ...field("change", typeof change === "string" && isId("chg", change) ? change : undefined),
  };
}

/** What an observing criterion measured in a run, and would have failed had it been enforced. */
export type ObservedCounts = { readonly graded: number; readonly wouldFail: number };

/**
 * For each criterion that `criterionOf` names (a grader's name to its criterion's id), how
 * many cases of a run it measured and how many it would have failed had it been enforced;
 * `undefined` when the parsed results hold no cases to read. The cases are walked once,
 * however many criteria ask. A case counts once for a criterion, whichever of its graders
 * recorded it, and only the counts leave here.
 *
 * Left out, as on the case's own page: a case that errored, which was graded on no real
 * answer, and a canary, a planted case with no right answer. A grade that abstained is
 * measured, and never a failure: enforced, it asks for a person.
 */
export function observedCountsOf(
  results: unknown,
  criterionOf: ReadonlyMap<string, string>,
): ReadonlyMap<string, ObservedCounts> | undefined {
  const samples = fieldsOf(results)?.["samples"];
  if (!Array.isArray(samples)) return undefined;
  const cases = new Map(
    [...criterionOf.values()].map((id) => [
      id,
      { graded: new Set<string>(), wouldFail: new Set<string>() },
    ]),
  );
  for (const sample of samples) {
    const fields = fieldsOf(sample);
    const sampleId = fields?.["sampleId"];
    if (typeof sampleId !== "string") continue;
    if (fieldsOf(fields?.["metadata"])?.["source"] === "canary") continue;
    if (fields?.["error"] !== undefined || fields?.["graderError"] !== undefined) continue;
    const grades = fieldsOf(fields?.["grades"])?.["perGrader"];
    if (!Array.isArray(grades)) continue;
    for (const recorded of grades) {
      const grade = fieldsOf(recorded);
      const name = grade?.["name"];
      const passed = grade?.["passed"];
      if (grade?.["status"] !== "observing" || typeof passed !== "boolean") continue;
      const seen = typeof name === "string" ? cases.get(criterionOf.get(name) ?? "") : undefined;
      if (seen === undefined) continue;
      seen.graded.add(sampleId);
      if (!passed && grade["abstained"] !== true) seen.wouldFail.add(sampleId);
    }
  }
  return new Map(
    [...cases].map(([id, seen]) => [
      id,
      { graded: seen.graded.size, wouldFail: seen.wouldFail.size },
    ]),
  );
}
