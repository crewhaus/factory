/**
 * The weekly report, from the project record, the work log, the pull request tracker, the
 * evaluation run index and the budget's period ledger. It is made as a model first, its
 * sections with each claim's links, and the text is written from the model. Two reports of
 * one week over the same records are the same bytes.
 *
 * Every line of a section made from records links to what it is about, except the lines
 * that say there is nothing ({@link ABSENCE_LINES}). Unpriced spend is "Cost unknown",
 * never `$0`. What the harness wrote about its own week is its own section, last, quoted
 * and labelled as the harness's: no other line comes from it.
 */
import {
  type DeclineReason,
  ISO_WEEK_RE,
  type ProjectReportLine,
  type ProjectReportRef,
  type ProjectReportSection,
} from "@crewhaus/control-contract";
import { readPage } from "@crewhaus/control-records";
import {
  type BudgetFold,
  type BudgetPeriodDef,
  budgetLedger,
  foldBudget,
  periodOf,
  readBudgetPeriods,
  renewalDay,
} from "@crewhaus/control-records/budget";
import {
  type FoldedWorkItem,
  declineReasonOf,
  foldWork,
  readAttempts,
  readOutcomes,
} from "@crewhaus/tool-work/work-items";
import { qualityTrends } from "./quality";
import { type ReportModel, type SourceLine, projectStore } from "./store";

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

/**
 * What a report is told about the budget: the declared period, that none is declared, or
 * that the spec which would say could not be read.
 */
export type ReportBudget =
  | { readonly kind: "period"; readonly def: BudgetPeriodDef }
  | { readonly kind: "none" }
  | { readonly kind: "unreadable" };

/** What a report is told beside the records. */
export type ReportOptions = {
  readonly now: () => number;
  /** Nothing declared when absent. */
  readonly budget?: ReportBudget;
  /** The harness's own id (`hrn_…`): spend lines link to it. */
  readonly harness?: string;
};

const NOTHING_NEW = "Nothing new this week.";
const NO_PULL_REQUESTS = "No pull request moved this week.";
const NONE_DECLINED = "None this week.";
const NO_RUNS = "No runs to compare this week.";
const NOTHING_WAITING = "Nothing is waiting for a person.";
const NOTHING_RECORDED = "Nothing recorded for this period yet.";
const NONE_CLOSED = "No budget period closed this week.";
const NO_PERIOD =
  "Cost unknown: this harness keeps no budget period, so nothing records what it spent.";
const BUDGET_UNREADABLE = "The budget could not be read.";

/** The lines that say there is nothing: the only ones of a records section with no link. */
export const ABSENCE_LINES: readonly string[] = Object.freeze([
  NOTHING_NEW,
  NO_PULL_REQUESTS,
  NONE_DECLINED,
  NO_RUNS,
  NOTHING_WAITING,
  NOTHING_RECORDED,
  NONE_CLOSED,
  NO_PERIOD,
  BUDGET_UNREADABLE,
]);

/** The heading of the section the harness wrote. */
export const HARNESS_SUMMARY_HEADING = "Written by the harness";

const DECLINE_WORDS: Readonly<Record<DeclineReason, string>> = {
  "out-of-scope": "out of scope",
  duplicate: "a duplicate",
  "not-now": "not now",
  "wont-fix": "won't fix",
  "needs-evidence": "needs evidence",
  other: "another reason",
};

const absent = (text: string): ProjectReportLine => ({ text, refs: [] });

function workRef(id: string, label: string): ProjectReportRef {
  return { scope: "harness", kind: "work", id, label };
}

const callsWord = (n: number): string => (n === 1 ? "1 call" : `${n} calls`);

/** Spend and its limit, when every call was priced; else what is unknown, and the rest. */
function spentSoFar(fold: BudgetFold): string {
  const day = renewalDay(fold.renewsAt, fold.timezone) ?? fold.renewsAt.slice(0, 10);
  const least = fold.truncated || fold.gaps > 0 ? "at least " : "";
  const spent = `${least}${usd(fold.spentUsdMicros)} spent so far of ${usd(fold.capUsdMicros + fold.extensionsUsdMicros)}, renews ${day}`;
  if (fold.unknownCalls === 0) return spent;
  const unknown = `Cost unknown (${callsWord(fold.unknownCalls)} could not be priced)`;
  return fold.spentUsdMicros > 0
    ? `${unknown}. For the rest, ${spent}`
    : `${unknown}, renews ${day}`;
}

/** The spend lines: closed periods that ended this week, and the one open at its end. */
function spendLines(
  harnessDir: string,
  bounds: { from: number; to: number },
  opts: ReportOptions,
): ProjectReportLine[] {
  const refs: ProjectReportRef[] =
    opts.harness === undefined
      ? []
      : [{ scope: "home", kind: "harness", id: opts.harness, label: "This harness" }];
  const lines: ProjectReportLine[] = [];
  const { periods } = readBudgetPeriods(harnessDir);
  const closedOn = (p: (typeof periods)[number]): string =>
    renewalDay(p.closedAt, "UTC") ?? p.closedAt.slice(0, 10);
  const closed = (p: (typeof periods)[number]): string =>
    p.unknownCalls > 0
      ? `${periodName(p.periodId)}: Cost unknown (${callsWord(p.unknownCalls)} could not be priced; ${usd(p.spentUsdMicros)} of it was), closed ${closedOn(p)}`
      : `${periodName(p.periodId)}: ${usd(p.spentUsdMicros)} spent, closed ${closedOn(p)}`;
  for (const p of periods) {
    if (inWeek(p.closedAt, bounds)) lines.push({ text: closed(p), refs });
  }
  const budget = opts.budget ?? { kind: "none" };
  if (budget.kind === "unreadable") return [...lines, absent(BUDGET_UNREADABLE)];
  if (budget.kind === "none") {
    if (lines.length > 0) return lines;
    return [absent(periods.length > 0 ? NONE_CLOSED : NO_PERIOD)];
  }
  const at = Math.min(opts.now(), bounds.to - 1);
  try {
    const { periodId } = periodOf(budget.def, at);
    const summary = periods.find((p) => p.periodId === periodId);
    if (summary !== undefined) {
      // Closed since: its summary is what is known of it, once.
      if (!inWeek(summary.closedAt, bounds)) lines.push({ text: closed(summary), refs });
    } else if (readPage(budgetLedger(harnessDir, periodId), { limit: 1 }).items.length === 0) {
      lines.push(absent(NOTHING_RECORDED));
    } else {
      const fold = foldBudget(harnessDir, budget.def, at);
      lines.push({ text: `${periodName(periodId)}: ${spentSoFar(fold)}`, refs });
    }
  } catch {
    lines.push(absent(BUDGET_UNREADABLE));
  }
  return lines;
}

/** A period by its first day, `The month from 1 Nov 2026`: its id is for the records. */
function periodName(periodId: string): string {
  const [, every, first] = /^(day|week|month)-(\d{4}-\d{2}-\d{2})/.exec(periodId) ?? [];
  const day = renewalDay(first, "UTC");
  if (every === undefined || day === undefined) return "A budget period";
  return every === "day" ? `The day ${day}` : `The ${every} from ${day}`;
}

/** When the item last closed: what dates it as declined, whatever was written on it after. */
function closedAt(item: FoldedWorkItem): string | undefined {
  return item.history.findLast((line) => line.event === "declined" || line.event === "closed")?.at;
}

function declinedLine(item: FoldedWorkItem): ProjectReportLine {
  const asked = declineReasonOf(item);
  const reason = asked === null ? item.reasonCode : asked.reason;
  const words =
    reason !== undefined && Object.hasOwn(DECLINE_WORDS, reason)
      ? DECLINE_WORDS[reason as DeclineReason]
      : undefined;
  const what = asked === null ? "Proposal" : "Pull request";
  return {
    text: words !== undefined ? `${what} declined: ${words}` : `${what} declined. No reason given`,
    refs: [workRef(item.id, asked === null ? "Declined proposal" : "Pull request outcome")],
  };
}

/**
 * One week's report as a model. Pure over the records: it writes nothing, and reads only the
 * project store, the work log, the attempts, the outcomes, the evaluation run index and the
 * budget's periods.
 */
export function buildReport(harnessDir: string, week: string, opts: ReportOptions): ReportModel {
  const bounds = weekBounds(week);
  const store = projectStore(harnessDir, { now: opts.now });
  const sections: ProjectReportSection[] = [];
  const section = (
    id: ProjectReportSection["id"],
    heading: string,
    lines: readonly ProjectReportLine[],
    nothing: string,
  ): void => {
    sections.push({
      id,
      heading,
      by: "records",
      lines: lines.length > 0 ? lines : [absent(nothing)],
    });
  };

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
  const byId = <T>(entries: ReadonlyMap<string, T>): [string, T][] =>
    [...entries].sort(([a], [b]) => (a < b ? -1 : 1));
  const sourceLine = (word: string, src: string, line: SourceLine): ProjectReportLine => ({
    text: `${word} ${line.kind}: ${(store.body(src)?.title ?? "(no stored text)").replace(/\s+/g, " ")}`,
    refs: [{ scope: "harness", kind: "source", id: src, label: "Source" }],
  });
  const outcomes = byId(readOutcomes(harnessDir));
  const attempts = readAttempts(harnessDir);
  const pullRequest = (word: string, wi: string, pr: number): ProjectReportLine => {
    const attempt = [...(attempts.get(wi) ?? [])].reverse().find((x) => x.pr === pr);
    return {
      text: `${word}: pull request #${pr}`,
      refs: [workRef(wi, "Pull request outcome")],
      ...(attempt === undefined ? {} : { attempt: attempt.id }),
    };
  };
  section(
    "changed",
    "What changed",
    [
      ...byId(firstSeen)
        .filter(([, line]) => line.state === "included")
        .map(([src, line]) => sourceLine("New", src, line)),
      ...byId(changed)
        .filter(([, line]) => line.state === "included")
        .map(([src, line]) => sourceLine("Changed", src, line)),
      ...outcomes
        .filter(([, o]) => o.state === "merged" && inWeek(o.at, bounds))
        .map(([wi, o]) => pullRequest("Merged", wi, o.pr)),
    ],
    NOTHING_NEW,
  );

  // Outcomes, as the tracker recorded them.
  section(
    "outcomes",
    "Outcomes",
    outcomes
      .filter(([, o]) => inWeek(o.at, bounds))
      .map(([wi, o]) => {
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
        return pullRequest(word, wi, o.pr);
      }),
    NO_PULL_REQUESTS,
  );

  // Declined proposals and the next decisions, from the work log.
  const fold = foldWork(harnessDir);
  const items = fold.ok ? byId(fold.items).map(([, item]) => item) : [];
  section(
    "declined",
    "Declined proposals",
    items
      .filter(
        (i) => i.state === "closed" && i.outcome === "declined" && inWeek(closedAt(i), bounds),
      )
      .map(declinedLine),
    NONE_DECLINED,
  );

  section(
    "quality",
    "Quality",
    qualityTrends(harnessDir, bounds).map((trend) => ({
      text: trend.text,
      refs: [
        {
          scope: "harness" as const,
          kind: "evalrun" as const,
          id: trend.first,
          label: trend.runs === 1 ? "Evaluation run" : "First evaluation run",
        },
        ...(trend.last === trend.first
          ? []
          : [
              {
                scope: "harness" as const,
                kind: "evalrun" as const,
                id: trend.last,
                label: "Latest evaluation run",
              },
            ]),
      ],
    })),
    NO_RUNS,
  );

  section("spend", "Spend", spendLines(harnessDir, bounds, opts), NO_PERIOD);

  section(
    "next",
    "Next decisions",
    items
      .filter((i) => i.state === "proposed")
      .map((i) => ({
        text: `A proposal is waiting for a person (${i.kind})`,
        refs: [workRef(i.id, "Proposal")],
      })),
    NOTHING_WAITING,
  );

  const summary = store.summary(week);
  if (summary !== undefined) {
    sections.push({
      id: "summary",
      heading: HARNESS_SUMMARY_HEADING,
      by: "harness",
      lines: summary.text
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map(absent),
    });
  }
  return { v: 1, week, sections };
}

/**
 * One section as text. A line from records is a list item that names the ids it links to, and
 * the attempt that opened its pull request: a line's own words hold no id of ours. A line the
 * harness wrote is quoted, so nothing in it reads as a heading or a list item.
 */
export function reportSectionText(section: ProjectReportSection): string {
  const lines = section.lines.map((line) => {
    if (section.by === "harness") return `> ${line.text}`;
    if (ABSENCE_LINES.includes(line.text)) return line.text;
    const ids = [
      ...line.refs.filter((ref) => ref.kind !== "harness").map((ref) => ref.id),
      ...(line.attempt !== undefined ? [line.attempt] : []),
    ];
    return `- ${line.text}${ids.length > 0 ? ` (${ids.join(", ")})` : ""}`;
  });
  return [`## ${section.heading}`, "", ...lines].join("\n");
}

/** The report's text, from its model alone. */
export function reportText(model: ReportModel): string {
  return `${[`# Project report, ${model.week}`, ...model.sections.map(reportSectionText)].join("\n\n")}\n`;
}

/** One week's report as text: {@link reportText} of {@link buildReport}. */
export function renderReport(harnessDir: string, week: string, opts: ReportOptions): string {
  return reportText(buildReport(harnessDir, week, opts));
}
