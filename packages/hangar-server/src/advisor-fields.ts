/**
 * What the advisor serves of a report it saved: the fields its kind has, each by its type,
 * as `evals-fields.ts` does for the evals reads. A field is served when it is named here,
 * never because the file holds it. What a report says of the eval history goes through the
 * evals reads' own pickers.
 *
 * Pure: a parsed file in, no request and no file. First consumers: `advisor.ts`'s reports.
 */
import type { ReportKind } from "./advisor";
import { baselinesOf } from "./evals-fields";
import { countOf, field, fieldsOf, isoInstantOf, nameOf } from "./v1/quality-fields";

/** One field's value as served, or `undefined` when it has another type. */
type Pick = (value: unknown) => unknown;

const figure: Pick = (value) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const flag: Pick = (value) => (typeof value === "boolean" ? value : undefined);
/** The longest sentence of Home's own served; a longer one is dropped, never cut. */
const SENTENCE_MAX_CHARS = 1000;
const sentence: Pick = (value) =>
  typeof value === "string" && value.length <= SENTENCE_MAX_CHARS && !/[\r\n]/.test(value)
    ? value
    : undefined;
/** Nothing known is written as `null`, and served so. */
const orNull =
  (pick: Pick): Pick =>
  (value) =>
    value === null ? null : pick(value);
const list =
  (pick: Pick): Pick =>
  (value) =>
    Array.isArray(value) ? value.flatMap((each) => pick(each) ?? []) : undefined;
const shape =
  (picks: Readonly<Record<string, Pick>>): Pick =>
  (value) => {
    const fields = fieldsOf(value);
    if (fields === undefined) return undefined;
    return Object.fromEntries(
      Object.entries(picks).flatMap(([name, pick]) => {
        const served = pick(fields[name]);
        return served === undefined ? [] : [[name, served] as const];
      }),
    );
  };

const SPENT = {
  calls: countOf,
  usdMicros: orNull(figure),
  inputTokens: figure,
  outputTokens: figure,
  unpricedCalls: countOf,
};
const TOTALS = orNull(shape({ ...SPENT, spend7dUsdMicros: orNull(figure), rollups: countOf }));
const POOL = shape({
  declared: flag,
  policy: orNull(nameOf),
  scope: orNull(nameOf),
  candidates: list(
    shape({ model: orNull(nameOf), profile: orNull(nameOf), tags: list(nameOf), enabled: flag }),
  ),
  rules: countOf,
  strategies: list(nameOf),
  qualitySource: orNull(nameOf),
});
const ARM = {
  band: nameOf,
  model: nameOf,
  n: countOf,
  meanReward: figure,
  meanQuality: figure,
  qualityCount: countOf,
  meanLatencyMs: figure,
  meanCostUsd: figure,
  ungraded: countOf,
  shadow: flag,
};
const RANKED = list(shape({ ...ARM, rank: countOf, best: flag, rewardGap: figure }));
const ROUTE_STATS = shape({
  decisions: countOf,
  escalations: countOf,
  stages: countOf,
  sessions: countOf,
  unknown: sentence,
});

/** The body of each kind of report: what `buildReport` writes, field by field. */
const BODIES: Readonly<Record<ReportKind, Pick>> = {
  "model-usage": shape({
    byModel: list(shape({ provider: nameOf, modelId: nameOf, ...SPENT })),
    totals: TOTALS,
    unknown: sentence,
    finding: sentence,
  }),
  costs: shape({
    days: list(shape({ day: nameOf, ...SPENT })),
    totals: TOTALS,
    unknown: sentence,
    budget: shape({
      declaredUsd: orNull(figure),
      spentUsd: orNull(figure),
      ratio: orNull(figure),
    }),
    finding: sentence,
  }),
  usefulness: shape({
    sessions: countOf,
    evalRuns: countOf,
    latestPassRate: orNull(figure),
    adviceProposals: countOf,
    finding: sentence,
  }),
  optimization: shape({
    evalSeries: list(shape({ runId: nameOf, ts: isoInstantOf, passRate: orNull(figure) })),
    baselines: baselinesOf,
    optimizeRuns: list(nameOf),
    finding: sentence,
  }),
  routing: shape({
    pool: POOL,
    pools: list(shape({ hostPath: nameOf, pool: POOL })),
    arms: list(shape(ARM)),
    leaderboard: RANKED,
    best: RANKED,
    routeStats: ROUTE_STATS,
    finding: sentence,
  }),
  hybrid: shape({
    byRole: list(shape({ role: nameOf, ...SPENT })),
    byProfile: list(shape({ profile: nameOf, ...SPENT })),
    totals: TOTALS,
    unknown: sentence,
    routeStats: ROUTE_STATS,
    escalationRate: orNull(figure),
    judgeShare: orNull(figure),
    sunsets: list(
      shape({ model: nameOf, retiresOn: nameOf, replacement: orNull(nameOf), past: flag }),
    ),
    finding: sentence,
  }),
};

const isKind = (value: unknown): value is ReportKind =>
  typeof value === "string" && Object.hasOwn(BODIES, value);

/** A saved report's line in the list: which it is, when it was made and by whom. */
export function reportLineOf(file: unknown, reportId: string) {
  const report = fieldsOf(file);
  const kind = report?.["kind"];
  return {
    reportId: nameOf(report?.["reportId"]) ?? reportId,
    kind: isKind(kind) ? kind : null,
    generatedAt: isoInstantOf(report?.["generatedAt"]) ?? null,
    by: nameOf(report?.["by"]) ?? null,
  };
}

/** A saved report whole; its `body` is `null` when its kind is none Home makes. */
export function savedReportOf(file: unknown, reportId: string) {
  const report = fieldsOf(file);
  const line = reportLineOf(file, reportId);
  return {
    ...field("v", countOf(report?.["v"])),
    ...line,
    body: line.kind === null ? null : (BODIES[line.kind](report?.["body"]) ?? null),
  };
}
