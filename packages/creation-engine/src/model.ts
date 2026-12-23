/**
 * The model a new harness starts on, wherever it is created: `crewhaus init`'s
 * scaffold, the hybrid pair's strong arm, the interview's default, Home's
 * catalog seeds and every spec creation generates. One constant, so no entry
 * point drifts to a model the others retired.
 */
export const DEFAULT_NEW_HARNESS_MODEL = "claude-opus-5";

/**
 * The token caps a generated managed harness's one tenant starts with
 * (`tenants[].budget`). These are token counts, not dollars: the dollar cap
 * is the spec's top-level `budget.usd`, which the agreement's budget row writes.
 */
export const DEFAULT_TENANT_BUDGET = Object.freeze({
  maxInputTokens: 2_000_000,
  maxOutputTokens: 200_000,
});
