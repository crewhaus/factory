import { expect, test } from "bun:test";
import { budgetPeriodOfRun, createRunContext, noteBudgetPeriod } from "./index";

test("a noted period is the run's own, the newest one, and goes when the run declares none", () => {
  const run = createRunContext();
  const other = createRunContext();
  expect(budgetPeriodOfRun(run)).toBeUndefined();
  expect(budgetPeriodOfRun(undefined)).toBeUndefined();
  noteBudgetPeriod(run, { every: "week", usdMicros: 1 });
  noteBudgetPeriod(run, { every: "month", usdMicros: 2 });
  expect(budgetPeriodOfRun(run)).toEqual({ every: "month", usdMicros: 2 });
  expect(budgetPeriodOfRun(other)).toBeUndefined();
  noteBudgetPeriod(run, undefined);
  expect(budgetPeriodOfRun(run)).toBeUndefined();
});
