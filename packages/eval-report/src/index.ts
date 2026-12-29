/**
 * Catalog R-eval `eval-report` — render eval-runner output to HTML + JSON.
 *
 * Diff mode: `diffReports(prev, next)` highlights pass/fail flips and
 * score shifts above ε=0.1, plus a paired sign-flip significance test on
 * the per-sample deltas (`significance.ts` — decision support only; the
 * strict gate never consults it). Mismatched dataset shapes are rejected at
 * load time rather than silently aligned by index — sample IDs must match.
 *
 * No HTML templating libraries; pure template strings with inlined CSS+JS.
 *
 * Trends mode (C31): `trends.ts` folds the run index into per-(spec,
 * dataset) series and renders pass-rate/mean-score/cost over time as a text
 * table plus a SELF-CONTAINED HTML page (inline CSS + hand-built inline
 * SVG — no external assets, no chart library).
 *
 * Export mode (C32): `export.ts` flattens loaded runs into one row per
 * (run, sample, grader) as CSV or JSONL — the cross-run failure-analysis
 * surface that nested results.json cannot be.
 *
 * History mode: `history.ts` maintains the append-only run index
 * (`.crewhaus/evals/index.jsonl`) and the per-(spec, dataset) baseline pins
 * (`.crewhaus/evals/baselines.json`) behind `crewhaus eval`'s auto-baseline
 * diff and `crewhaus eval-report history|baseline`.
 *
 * Reference: build-roadmap.md §16.
 */
export { loadRun, type LoadedRun } from "./load";
export {
  renderReport,
  type ReportVerdictRow,
  type ReportVerdicts,
  // Ops item 32 — the incident-bundle renderer reuses the eval-report HTML
  // shell + escaping so incident index.html matches the report look-and-feel.
  shell,
  escapeHtml,
} from "./render";
export {
  DEFAULT_SCORE_EPSILON,
  diffInstrumentWarnings,
  diffReports,
  formatSliceDeltaLines,
  type ReportDiff,
  type DiffEntry,
  type DiffEntrySide,
  type SliceDelta,
} from "./diff";
// A1 — pairwise-diff bookkeeping (the pure half; the judge calls live in
// @crewhaus/eval-judge and the CLI composes the two behind `--pairwise`).
export {
  extractSampleInput,
  formatPairwiseLines,
  summarizePairwise,
  type PairwiseDiff,
  type PairwiseSampleVerdict,
  type PairwiseWinner,
} from "./pairwise";
// C29 — paired significance on diffs: decision support beside the strict
// gate (which is deliberately untouched by it).
export {
  DEFAULT_SIGNIFICANCE_SEED,
  type DiffSignificance,
  computeDiffSignificance,
  formatSignificanceLine,
  mulberry32,
} from "./significance";
// Matrix mode (item 11): fold per-model cells from `crewhaus eval --models`
// into matrix.json + a best-per-metric-highlighted HTML table. Pricing is
// injected via `MatrixPricingFn` to keep this package dependency-free.
export {
  type BuildMatrixOptions,
  type MatrixBest,
  type MatrixCell,
  type MatrixPricingFn,
  type MatrixRow,
  type MatrixVerdict,
  type ModelMatrix,
  buildMatrix,
  formatUsd,
  renderMatrix,
} from "./matrix";
// 0.6.0 §6.1 — `eval leaderboard`: per-arm rows with Wilson intervals, paired
// sign-flip significance with a Holm correction, and an explicit refusal to
// name a winner the evidence does not support.
export {
  DEFAULT_LEADERBOARD_MIN_N,
  LEADERBOARD_METRICS,
  type Leaderboard,
  type LeaderboardComparison,
  type LeaderboardExclusion,
  type LeaderboardMetric,
  type LeaderboardOptions,
  type LeaderboardVerdict,
  type MatrixVerdicts,
  buildLeaderboard,
  formatLeaderboardLines,
  holmAdjust,
  intervalsOverlap,
  pairedDeltas,
  pairwiseTable,
  rowArm,
  withVerdict,
} from "./leaderboard";
// C31 — cross-run trends over the history index (text table + a
// self-contained inline-SVG chart page).
export {
  type TrendPoint,
  type TrendSeries,
  buildTrends,
  formatTrendBoundaryLines,
  formatTrendSummaryLines,
  renderTrends,
  segmentTrends,
  trendSeriesLabel,
  trendTable,
  trendsJson,
} from "./trends";
// C32 — flat per-sample × per-grader export across runs (csv / jsonl).
export {
  DEFAULT_RATIONALE_CHARS,
  EXPORT_COLUMNS,
  type ExportRow,
  type ExportRunInput,
  buildExportRows,
  csvCell,
  formulaSafeCell,
  rowsToCsv,
  rowsToJsonl,
} from "./export";
export { ReportError } from "./errors";
export { jsonSyntaxProblem } from "./json-problem";
export {
  BASELINE_KEY_V2_PREFIX,
  BASELINES_FILENAME,
  type BaselineEntry,
  type BaselineLineage,
  type BaselineLookup,
  type BaselinesFile,
  DEFAULT_EVALS_DIR,
  INDEX_FILENAME,
  ROUTED_LINEAGE_SEGMENT,
  type RebaselineReason,
  type RecordEvalRunOptions,
  type RunIndexEntry,
  appendRunIndex,
  calibrationDigestOf,
  HistoryWriteError,
  baselineKey,
  baselineKeyFor,
  baselineKeyV2,
  clearBaseline,
  getBaseline,
  hashDatasetFile,
  isLegacyLineage,
  latestRunIndexEntries,
  lineageOfEntry,
  lookupBaseline,
  parseBaselines,
  parseRunIndex,
  pinnedUnder,
  readBaselines,
  readRunIndex,
  readRunIndexLatest,
  recordEvalRun,
  resolveBaseline,
  routingColumnsFromSummary,
  runIndexEntryFromSummary,
  setBaseline,
} from "./history";
// What an agent's tool records about each pin it moved or cleared, and the
// receipts written for those records afterwards.
export {
  BASELINE_MOVES_FILENAME,
  BASELINE_MOVE_REASONS,
  BASELINE_MOVE_RECEIPTS_FILENAME,
  type BaselineMove,
  type BaselineMoveOutcome,
  type BaselineMoveReceipt,
  type BaselineMoveReceiptsRead,
  type BaselineMovesRead,
  type RecordedBaselineMove,
  appendBaselineMove,
  appendBaselineMoveOutcome,
  appendBaselineMoveReceipt,
  isBaselineMoveId,
  baselineMoveDigest,
  baselineMoveOf,
  readBaselineMoveReceipts,
  readBaselineMoves,
} from "./baseline-moves";
// The one way a run becomes a baseline: every pin path refuses the same runs
// for the same reasons, through these.
export {
  type ClearedPin,
  type MeasurementProblem,
  type PinOptions,
  type PinOutcome,
  type PinOwnerCheck,
  type PinRefusal,
  type PinRunOptions,
  clearedPinOf,
  clearedPinRefusal,
  heldBecause,
  recordedLineages,
  manualRebaseline,
  reanchorRefusal,
  sameInstrumentRefusal,
  measurementProblem,
  pinFromIndexEntry,
  pinRefusal,
  pinRun,
  UNTOLD_BAR,
  type UntoldPin,
  protectedPinChanges,
  untoldPinOf,
} from "./pin";
// What the console's run and sample views show, read from the records the
// eval stack really writes.
export {
  type RunStats,
  type SampleRow,
  type SampleVerdict,
  runStatsOf,
  sampleRowsOf,
} from "./run-rows";
// What a run measured, and how it stands against the present.
export {
  type RunState,
  type Staleness,
  runState,
  sampleMeasured,
  staleness,
} from "./run-state";
// The measuring instrument and the one rule for when it changed.
export {
  INSTRUMENT_FIELDS,
  type Instrument,
  type InstrumentChange,
  type InstrumentField,
  type InstrumentSource,
  formatInstrumentChange,
  instrumentChanges,
  instrumentOf,
} from "./instrument";
// Whether a run can be gated against its baseline, and on which cases.
export {
  type CaseDigests,
  type Comparability,
  type ComparabilityRule,
  type MeasuredOptions,
  comparability,
  lostMeasurement,
  measuredInBaseline,
  protectedChanges,
  readCaseDigests,
  unmeasurableRun,
} from "./comparability";
// What decides a run's protected criteria, as one digest each.
export {
  type ProtectedCriterionDigest,
  protectedCriteriaOf,
  protectedDigestChanges,
} from "./protected-criteria";
// Trends cut where the dataset or the instrument changed.
export {
  type Boundary,
  type FieldChange,
  type FieldUnverified,
  SEGMENT_FIELDS,
  type Segment,
  type SegmentField,
  type SegmentPoint,
  type SegmentTrend,
  type Walk,
  breakBoundaries,
  segmentRuns,
  runsById,
  segmentSeries,
} from "./segments";
