/**
 * The weekly report: deterministic text over the project record, the work log, the pull
 * request tracker and the budget's period ledger. Two renders of one week over the same
 * records are the same bytes. Every list line names what it says something about: a source
 * (`src_…`), a work item (`wi_…`), a pull request with its attempt, or a budget period.
 * Unpriced spend is "Cost unknown", never `$0`.
 */
import { ISO_WEEK_RE } from "@crewhaus/control-contract";
import {
  type BudgetFold,
  type BudgetPeriodDef,
  foldBudget,
  readBudgetPeriods,
} from "@crewhaus/control-records/budget";
import { foldWork, readAttempts, readOutcomes } from "@crewhaus/tool-work/work-items";
import { type SourceLine, projectStore } from "./store";

/** The ISO week a moment falls in, `2026-W48`. */
export function isoWeekOf(ms: number): string {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7; // Monday 0
  const thursday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 3);
  const year = new Date(thursday).getUTCFullYear();
  const jan4 = Date.UTC(year, 0, 4);
  const jan4Day = (new Date(jan4).getUTCDay() + 6) % 7;
  const firstThursday = jan4 - jan4Day * 86_400_000 + 3 * 86_400_000;
  const week = 1 + Math.round((thursday - firstThursday) / (7 * 86_400_000));
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/** A week's first and last instant: Monday 00:00 UTC, and the next Monday. */
export function weekBounds(week: string): { readonly from: number; readonly to: number } {
  if (!ISO_WEEK_RE.test(week)) throw new RangeError(`not an ISO week: ${week}`);
  const year = Number(week.slice(0, 4));
  const n = Number(week.slice(6));
  const jan4 = Date.UTC(year, 0, 4);
  const jan4Day = (new Date(jan4).getUTCDay() + 6) % 7;
  const monday1 = jan4 - jan4Day * 86_400_000;
  const from = monday1 + (n - 1) * 7 * 86_400_000;
  return { from, to: from + 7 * 86_400_000 };
}

function inWeek(at: string | undefined, bounds: { from: number; to: number }): boolean {
  if (at === undefined) return false;
  const t = Date.parse(at);
  return Number.isFinite(t) && t >= bounds.from && t < bounds.to;
}

function usd(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

/** What a report is told beside the records: the budget's period, when the spec keeps one. */
export type ReportOptions = {
  readonly now: () => number;
  readonly budget?: BudgetPeriodDef;
};

/** The spend lines: closed periods that ended this week, and the current one. */
function spendLines(
  harnessDir: string,
  bounds: { from: number; to: number },
  opts: ReportOptions,
): string[] {
  const lines: string[] = [];
  for (const p of readBudgetPeriods(harnessDir).periods) {
    if (!inWeek(p.closedAt, bounds)) continue;
    lines.push(
      p.unknownCalls > 0
        ? `- Period ${p.periodId}: Cost unknown (${p.unknownCalls} calls could not be priced; ${usd(p.spentUsdMicros)} of it was)`
        : `- Period ${p.periodId}: ${usd(p.spentUsdMicros)} spent, closed ${p.closedAt.slice(0, 10)}`,
    );
  }
  if (opts.budget !== undefined) {
    let fold: BudgetFold | undefined;
    try {
      fold = foldBudget(harnessDir, opts.budget, Math.min(opts.now(), bounds.to - 1));
    } catch {
      fold = undefined;
    }
    if (fold !== undefined) {
      lines.push(
        fold.unknownCalls > 0
          ? `- Period ${fold.periodId}: Cost unknown (${fold.unknownCalls} calls could not be priced)`
          : `- Period ${fold.periodId}: ${usd(fold.spentUsdMicros)} spent so far of ${usd(fold.capUsdMicros + fold.extensionsUsdMicros)}`,
      );
    }
  }
  return lines;
}

/**
 * Render one week's report. Pure over the records: it writes nothing, and reads only the
 * project store, the work log, the attempts, the outcomes and the budget's periods.
 */
export function renderReport(harnessDir: string, week: string, opts: ReportOptions): string {
  const bounds = weekBounds(week);
  const store = projectStore(harnessDir, { now: opts.now });
  const out: string[] = [`# Project report, ${week}`, ""];

  // What changed: sources first seen, or whose text changed, this week.
  const firstSeen = new Map<string, SourceLine>();
  const changed = new Map<string, SourceLine>();
  const lastDigest = new Map<string, string>();
  for (const line of store.lines()) {
    const prior = lastDigest.get(line.id);
    if (prior === undefined && inWeek(line.at, bounds)) firstSeen.set(line.id, line);
    else if (prior !== undefined && prior !== line.contentDigest && inWeek(line.at, bounds)) {
      changed.set(line.id, line);
    }
    lastDigest.set(line.id, line.contentDigest);
  }
  const titleOf = (src: string): string => store.body(src)?.title ?? "(no stored text)";
  const outcomes = readOutcomes(harnessDir);
  const attempts = readAttempts(harnessDir);
  const attemptOf = (wi: string, pr: number): string => {
    const a = [...(attempts.get(wi) ?? [])].reverse().find((x) => x.pr === pr);
    return a === undefined ? "" : ` (attempt ${a.id})`;
  };
  out.push("## What changed", "");
  const whatChanged: string[] = [];
  for (const [src, line] of [...firstSeen].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (line.state === "included") whatChanged.push(`- New ${line.kind}: ${titleOf(src)} (${src})`);
  }
  for (const [src, line] of [...changed].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (line.state === "included")
      whatChanged.push(`- Changed ${line.kind}: ${titleOf(src)} (${src})`);
  }
  for (const [wi, o] of [...outcomes].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (o.state === "merged" && inWeek(o.at, bounds)) {
      whatChanged.push(`- Merged: pull request #${o.pr} for ${wi}${attemptOf(wi, o.pr)}`);
    }
  }
  out.push(...(whatChanged.length > 0 ? whatChanged : ["Nothing new this week."]), "");

  // Outcomes, as the tracker recorded them.
  out.push("## Outcomes", "");
  const outcomeLines: string[] = [];
  for (const [wi, o] of [...outcomes].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!inWeek(o.at, bounds)) continue;
    const word =
      o.state === "reverted"
        ? "Reverted"
        : o.state === "merged"
          ? o.changed === true
            ? "Merged with changes"
            : "Merged"
          : o.state === "closed"
            ? "Declined"
            : "Open";
    outcomeLines.push(`- ${word}: pull request #${o.pr} for ${wi}${attemptOf(wi, o.pr)}`);
  }
  out.push(...(outcomeLines.length > 0 ? outcomeLines : ["No pull request moved this week."]), "");

  // Declined proposals and the next decisions, from the work log.
  const fold = foldWork(harnessDir);
  const items = fold.ok ? [...fold.items.values()].sort((a, b) => (a.id < b.id ? -1 : 1)) : [];
  out.push("## Declined proposals", "");
  const declined = items
    .filter((i) => i.state === "closed" && i.outcome === "declined" && inWeek(i.updatedAt, bounds))
    .map((i) => `- ${i.id} declined${i.reasonCode !== undefined ? ` (${i.reasonCode})` : ""}`);
  out.push(...(declined.length > 0 ? declined : ["None this week."]), "");

  out.push("## Spend", "");
  const spend = spendLines(harnessDir, bounds, opts);
  out.push(
    ...(spend.length > 0
      ? spend
      : ["Cost unknown: this harness keeps no budget period, so nothing records what it spent."]),
    "",
  );

  out.push("## Next decisions", "");
  const waiting = items
    .filter((i) => i.state === "proposed")
    .map((i) => `- ${i.id} is a proposal waiting for a person (${i.kind})`);
  out.push(...(waiting.length > 0 ? waiting : ["Nothing is waiting for a person."]), "");
  return `${out.join("\n").trimEnd()}\n`;
}
