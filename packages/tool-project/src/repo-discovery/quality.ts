/**
 * How this harness's evaluation runs moved in a week, over runs that can be compared.
 *
 * Two runs compare only when they ran the same spec on the same cases and were measured the
 * same way: every field of {@link COMPARED_FIELDS} is equal, and one a single run has is a
 * difference, since what the other was measured with is not known. Everything else starts a
 * line of its own. A run that was cut short, replayed from a recording, made to grade older
 * answers, or that measured nothing is left out.
 *
 * It reads the newest end of the harness's own run index and nothing else.
 */
import { isProjectReportTarget } from "@crewhaus/control-contract";
import { readTail } from "@crewhaus/control-records";

/** The fields that say how a run was measured: the measuring instrument's. */
export const COMPARED_INSTRUMENT_FIELDS = [
  "gradersHash",
  "judgeModel",
  "calibrationDigest",
  "pluginsDigest",
  "armsDigest",
  "policyVersion",
] as const;

/** Every field two runs must share to be compared: what ran, on what, and the instrument. */
export const COMPARED_FIELDS = [
  "specName",
  "datasetName",
  "datasetHash",
  "armId",
  "routing",
  ...COMPARED_INSTRUMENT_FIELDS,
] as const;

type ComparedField = (typeof COMPARED_FIELDS)[number];

/** The index, relative to the harness. */
const INDEX = ".crewhaus/evals/index.jsonl";
const INDEX_MAX_BYTES = 256 * 1024;
const INDEX_MAX_LINES = 2000;
const WEEK_MS = 7 * 86_400_000;

type Run = {
  readonly id: string;
  readonly at: number;
  readonly passRate: number;
  readonly costUsd?: number;
  readonly compared: Readonly<Record<ComparedField, string | null>>;
};

/** One line of the report's quality section: runs that compare, oldest and newest named. */
export type QualityTrend = {
  readonly text: string;
  readonly first: string;
  readonly last: string;
  readonly runs: number;
};

function runOf(row: Readonly<Record<string, unknown>>): Run | undefined {
  const { runId, ts, passRate, sampleCount, measuredCount, errorCount, costUsd } = row;
  const at = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
  const count = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const samples = count(sampleCount) ?? 0;
  if (
    !isProjectReportTarget({ scope: "harness", kind: "evalrun", id: runId }) ||
    !Number.isFinite(at) ||
    typeof passRate !== "number" ||
    !(passRate >= 0 && passRate <= 1) ||
    typeof row["specName"] !== "string" ||
    typeof row["datasetName"] !== "string" ||
    row["partial"] === true ||
    row["replayed"] === true ||
    row["purpose"] !== undefined ||
    samples < 1 ||
    (count(measuredCount) ?? samples) < 1 ||
    (count(errorCount) ?? 0) >= samples
  ) {
    return undefined;
  }
  const compared = Object.fromEntries(
    COMPARED_FIELDS.map((field) => {
      const value = row[field];
      // A run with no routing recorded ran its spec as it is: the same thing as "static".
      if (field === "routing" && value === "static") return [field, null];
      return [field, typeof value === "string" && value !== "" ? value : null];
    }),
  ) as Record<ComparedField, string | null>;
  const cost = count(costUsd);
  return {
    id: runId as string,
    at,
    passRate,
    ...(cost !== undefined && cost >= 0 ? { costUsd: cost } : {}),
    compared,
  };
}

/** One row per run, the newest by time: a resumed run's later row replaces its first one. */
function latest(
  rows: readonly Readonly<Record<string, unknown>>[],
): Readonly<Record<string, unknown>>[] {
  const at = (row: Readonly<Record<string, unknown>>): number => {
    const t = typeof row["ts"] === "string" ? Date.parse(row["ts"]) : Number.NaN;
    return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
  };
  const newest = new Map<unknown, Readonly<Record<string, unknown>>>();
  for (const row of rows) {
    const before = newest.get(row["runId"]);
    if (before === undefined || at(row) >= at(before)) newest.set(row["runId"], row);
  }
  return [...newest.values()];
}

function plain(text: string, max: number): string {
  const line = text.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const percent = (rate: number): string => `${Math.round(rate * 100)}%`;

/**
 * The week's trends: for each way something was measured that has a run in the week, its
 * first and latest pass rate over the week before and this one. Sorted, so the same index
 * gives the same lines.
 */
export function qualityTrends(
  harnessDir: string,
  bounds: { readonly from: number; readonly to: number },
): readonly QualityTrend[] {
  const read = readTail(harnessDir, INDEX, {
    maxBytes: INDEX_MAX_BYTES,
    maxLines: INDEX_MAX_LINES,
  });
  if (read.state !== "read") return [];
  const runs = latest(read.records)
    .map(runOf)
    .filter((run): run is Run => run !== undefined)
    .filter((run) => run.at >= bounds.from - WEEK_MS && run.at < bounds.to)
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  const groups = new Map<string, Run[]>();
  for (const run of runs) {
    const key = JSON.stringify(COMPARED_FIELDS.map((field) => run.compared[field]));
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  /** The same spec, cases' name and arm, however they were measured. */
  const subjectOf = (run: Run): string =>
    JSON.stringify([run.compared.datasetName, run.compared.specName, run.compared.armId]);
  const specs = new Set(runs.map((run) => run.compared.specName));
  const out: { readonly subject: string; readonly at: number; readonly trend: QualityTrend }[] = [];
  for (const group of groups.values()) {
    const first = group[0] as Run;
    const last = group.at(-1) as Run;
    if (last.at < bounds.from) continue;
    const { datasetName, specName, armId } = last.compared;
    const name = [
      plain(datasetName ?? "", 80),
      ...(specs.size > 1 ? [`of ${plain(specName ?? "", 80)}`] : []),
      ...(armId !== null ? [`with ${plain(armId, 80)}`] : []),
    ].join(" ");
    const moved =
      group.length === 1
        ? `${percent(last.passRate)} in 1 run`
        : `${percent(first.passRate)} → ${percent(last.passRate)} over ${group.length} comparable runs`;
    const costs = group.map((run) => run.costUsd);
    const cost = costs.includes(undefined)
      ? "cost unknown"
      : `cost $${costs.reduce<number>((sum, c) => sum + (c ?? 0), 0).toFixed(2)}`;
    // The run just before this group's first, of the same thing measured another way.
    const other = runs.findLast(
      (run) => run.at < first.at && subjectOf(run) === subjectOf(first) && !group.includes(run),
    );
    const apart =
      other === undefined
        ? ""
        : other.at < bounds.from
          ? ". Measured differently from last week, so not compared"
          : ". Measured differently from earlier this week, so not compared";
    out.push({
      subject: subjectOf(last),
      at: first.at,
      trend: {
        text: `${name}: ${moved}, ${cost}${apart}`,
        first: first.id,
        last: last.id,
        runs: group.length,
      },
    });
  }
  return out
    .sort((a, b) => (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : a.at - b.at))
    .map((row) => row.trend);
}
