/**
 * The budget period a run spends from, noted on its context by whatever meters the run's
 * model calls, so a tool the run calls can say which period its figures belong to. A fact
 * about the run, not a limit: nothing here refuses a call.
 */
import type { RunContext } from "./index";

/** A budget's declared period, as the run's build carries it. */
export type RunBudgetPeriod = {
  readonly every: "day" | "week" | "month";
  readonly usdMicros: number;
  /** ISO date (`YYYY-MM-DD`): the anchor periods are counted from. */
  readonly starts?: string;
  /** IANA zone; UTC when absent. */
  readonly timezone?: string;
};

const periods = new WeakMap<RunContext, RunBudgetPeriod>();

/** Note the period the run on `ctx` spends from; `undefined` says it declares none. */
export function noteBudgetPeriod(ctx: RunContext, period: RunBudgetPeriod | undefined): void {
  if (period === undefined) periods.delete(ctx);
  else periods.set(ctx, period);
}

/** The period the run on `ctx` spends from, or `undefined` when none was noted. */
export function budgetPeriodOfRun(ctx: RunContext | undefined): RunBudgetPeriod | undefined {
  return ctx === undefined ? undefined : periods.get(ctx);
}
