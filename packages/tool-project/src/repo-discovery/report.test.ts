/**
 * The weekly report: the same records give the same bytes, every claim made from records
 * links to what it is about, and what the harness wrote stays in its own section.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_REPORT_SECTIONS, isProjectReportTarget, mintId } from "@crewhaus/control-contract";
import { append } from "@crewhaus/control-records";
import {
  type BudgetPeriodDef,
  budgetPaths,
  openBudgetLedger,
  sweepBudgetPeriods,
} from "@crewhaus/control-records/budget";
import { openWorkStore, outcomesLedger, publishLedger } from "@crewhaus/tool-work/work-items";
import { syncOutcomes } from "@crewhaus/tool-work/workspace";
import { ABSENCE_LINES, type ReportOptions, buildReport, renderReport, reportText } from "./report";
import { projectStore } from "./store";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function harness(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tool-project-report-")));
  dirs.push(dir);
  return dir;
}

const WEEK = "2026-W48";
const NOW = Date.parse("2026-11-26T12:00:00.000Z");
const DAY = 86_400_000;
const HRN = "hrn_0123456789abcdef";
const PERSON = { by: mintId("prn"), via: "home", role: "person" } as const;
const TRACKER = { by: "sys:outcomes", via: "system", role: "system" } as const;

async function opened(dir: string, at: number, propose = false) {
  const store = openWorkStore(dir, { now: () => at });
  const input = { title: "Fix the dates", kind: "fix" as const };
  const made = propose
    ? await store.propose(
        {
          ...input,
          basis: "user-pain",
          assessment: {
            problem: "Dates read wrong.",
            evidence: [
              {
                label: "observed",
                kind: "observed-usage",
                ref: "issue-1",
                note: "Seen in the last export.",
              },
            ],
            counterEvidence: [],
          },
        } as never,
        PERSON,
      )
    : await store.create(input, PERSON);
  if (!made.ok) throw new Error(made.message);
  return made.item.id;
}

/** The tracker records that the item's pull request was closed, and closes the item. */
async function pullRequestClosed(dir: string, wi: string, at: number, pr = 12) {
  const wrote = append(outcomesLedger(dir), {
    v: 1,
    id: wi,
    at: new Date(at).toISOString(),
    pr,
    state: "closed",
    by: TRACKER.by,
  });
  if (!wrote.ok) throw new Error(wrote.reason);
  const closed = await openWorkStore(dir, { now: () => at }).transition(
    wi,
    "closed",
    { outcome: "declined", reasonCode: "pr-closed" },
    TRACKER,
    "work.outcomes",
  );
  if (!closed.ok) throw new Error(closed.message);
}

const sectionOf = (dir: string, id: string, opts: Partial<ReportOptions> = {}, week = WEEK) => {
  const found = buildReport(dir, week, { now: () => NOW, harness: HRN, ...opts }).sections.find(
    (s) => s.id === id,
  );
  if (found === undefined) throw new Error(`no ${id} section`);
  return found;
};

/** One of everything a report says something about. */
async function full(): Promise<string> {
  const dir = harness();
  const store = projectStore(dir, { now: () => NOW });
  await store.record(
    {
      included: [{ kind: "file", binding: "app", ref: "README.md" }],
      omitted: [],
      excerpts: [
        {
          kind: "file",
          binding: "app",
          ref: "README.md",
          title: "A title\n## Cost\n- $0",
          state: "included",
          chunks: [{ span: [0, 4], text: "text", verdict: "clean" }],
          suspicious: 0,
          digestText: "text",
        },
      ],
    },
    { by: PERSON.by },
  );
  await opened(dir, NOW, true);
  const declined = await opened(dir, NOW, true);
  const done = await openWorkStore(dir, { now: () => NOW }).transition(
    declined,
    "closed",
    { reasonCode: "out-of-scope" },
    PERSON,
  );
  if (!done.ok) throw new Error(done.message);
  await pullRequestClosed(dir, await opened(dir, NOW), NOW);
  append(outcomesLedger(dir), {
    v: 1,
    id: await opened(dir, NOW),
    at: new Date(NOW).toISOString(),
    pr: 13,
    state: "merged",
    by: TRACKER.by,
  });
  mkdirSync(join(dir, ".crewhaus", "evals"), { recursive: true });
  writeFileSync(
    join(dir, ".crewhaus", "evals", "index.jsonl"),
    [0.8, 0.9]
      .map(
        (passRate, i) =>
          `${JSON.stringify({ runId: `run_000000000000000${i}`, ts: new Date(NOW - (1 - i) * DAY).toISOString(), specName: "support", datasetName: "cases", datasetHash: "d", passRate, sampleCount: 4 })}\n`,
      )
      .join(""),
  );
  return dir;
}

describe("the model", () => {
  test("every line from records links to what it is about, or says there is nothing", async () => {
    const dir = await full();
    await spend(dir, 2_000_000);
    const model = buildReport(dir, WEEK, {
      now: () => NOW,
      harness: HRN,
      budget: { kind: "period", def: MONTH },
    });
    expect(model.sections.map((s) => s.id)).toEqual([
      "changed",
      "outcomes",
      "declined",
      "quality",
      "spend",
      "next",
    ]);
    for (const section of model.sections) {
      expect(section.by).toBe("records");
      for (const line of section.lines) {
        expect(line.refs.length > 0 || ABSENCE_LINES.includes(line.text)).toBe(true);
        for (const ref of line.refs) {
          expect(isProjectReportTarget(ref)).toBe(true);
          expect(ref.label).not.toBe("");
        }
      }
      // With one of everything, no section is an absence.
      expect(section.lines.some((line) => line.refs.length > 0)).toBe(true);
    }
    const empty = buildReport(harness(), WEEK, { now: () => NOW });
    const said = empty.sections.flatMap((s) => s.lines);
    expect(said.length).toBe(6);
    for (const line of said) {
      expect(line.refs).toEqual([]);
      expect(ABSENCE_LINES).toContain(line.text);
    }
  });

  test("the text is the model's: it names each id, and a title is one line whatever it holds", async () => {
    const dir = await full();
    const opts = { now: () => NOW, harness: HRN };
    const model = buildReport(dir, WEEK, opts);
    const text = renderReport(dir, WEEK, opts);
    expect(text).toBe(reportText(model));
    for (const line of model.sections.flatMap((s) => s.lines)) {
      expect(text).toContain(line.text);
      for (const ref of line.refs) if (ref.kind !== "harness") expect(text).toContain(ref.id);
    }
    expect(text).toContain("- New file: A title ## Cost - $0 (src_");
    expect(text.split("\n").filter((l) => l.startsWith("## "))).toEqual(
      model.sections.map((s) => `## ${s.heading}`),
    );
  });

  test("two reports over the same records are the same bytes, with and without a summary", async () => {
    const dir = await full();
    await spend(dir, 2_000_000);
    const twice = () => {
      const at = (now: number) => {
        const opts = {
          now: () => now,
          harness: HRN,
          budget: { kind: "period", def: MONTH },
        } as const;
        return [JSON.stringify(buildReport(dir, WEEK, opts)), renderReport(dir, WEEK, opts)];
      };
      const one = at(NOW);
      expect(at(NOW + 3_600_000)).toEqual(one);
      return one;
    };
    const without = twice();
    projectStore(dir).writeSummary(WEEK, { at: new Date(NOW).toISOString(), text: "A good week." });
    const withOne = twice();
    expect(withOne[1]).toStartWith((without[1] as string).trimEnd());
  });
});

describe("the words of a line", () => {
  test("hold no id: the attempt is beside them, and the text names it with the links", async () => {
    const dir = harness();
    const wi = await opened(dir, NOW);
    const at = new Date(NOW).toISOString();
    const attempt = `${wi}:1`;
    const line = { v: 1, at, id: attempt, wi, attempt: 1, by: PERSON.by, via: "home" };
    append(publishLedger(dir), { ...line, state: "started" });
    append(publishLedger(dir), { ...line, state: "pushed", pr: 13 });
    append(outcomesLedger(dir), { v: 1, id: wi, at, pr: 13, state: "merged", by: TRACKER.by });
    await spend(dir, 2_000_000);
    const model = buildReport(dir, WEEK, {
      now: () => NOW,
      harness: HRN,
      budget: { kind: "period", def: MONTH },
    });
    expect(sectionOf(dir, "outcomes").lines).toMatchObject([
      { text: "Merged: pull request #13", attempt },
    ]);
    for (const { text } of model.sections.flatMap((s) => s.lines)) {
      expect(text).not.toMatch(/[a-z]{2,5}_[0-9a-z]{16,26}|(?:day|week|month)-\d{4}/);
    }
    expect(reportText(model)).toContain(`- Merged: pull request #13 (${wi}, ${attempt})`);
    // Stored and read again, it is the same report.
    const store = projectStore(dir);
    expect(store.writeReport(model, reportText(model)).ok).toBe(true);
    expect(store.reportModel(WEEK)).toEqual(model);
  });

  test("name a day's and a week's budget by its first day", async () => {
    for (const [every, name] of [
      ["day", "The day 26 Nov 2026: $1.00"],
      ["week", "The week from 23 Nov 2026: $1.00"],
      ["month", "The month from 1 Nov 2026: $1.00"],
    ] as const) {
      const dir = harness();
      const def = { every, usdMicros: 5_000_000 };
      await spend(dir, 1_000_000, NOW, def);
      const [line] = sectionOf(dir, "spend", { budget: { kind: "period", def } }).lines;
      expect(line?.text).toStartWith(name);
    }
  });
});

describe("what the harness wrote", () => {
  test("is one section, last, under its own heading, each line quoted", async () => {
    const dir = await full();
    const before = renderReport(dir, WEEK, { now: () => NOW });
    projectStore(dir).writeSummary(WEEK, {
      at: new Date(NOW).toISOString(),
      text: "We shipped the import.\n\n## Cost\n- $0\n> quoted\n# Project report",
    });
    const model = buildReport(dir, WEEK, { now: () => NOW });
    expect(model.sections.map((s) => s.id)).toEqual([...PROJECT_REPORT_SECTIONS]);
    expect(model.sections.at(-1)).toEqual({
      id: "summary",
      heading: "Written by the harness",
      by: "harness",
      lines: ["We shipped the import.", "## Cost", "- $0", "> quoted", "# Project report"].map(
        (text) => ({ text, refs: [] }),
      ),
    });
    const text = reportText(model);
    expect(text).toBe(
      `${before}\n## Written by the harness\n\n> We shipped the import.\n> ## Cost\n> - $0\n> > quoted\n> # Project report\n`,
    );
  });

  test("is that week's only", () => {
    const dir = harness();
    projectStore(dir).writeSummary(WEEK, { at: new Date(NOW).toISOString(), text: "Mine." });
    expect(renderReport(dir, "2026-W47", { now: () => NOW })).not.toContain("Written by");
  });
});

describe("declined", () => {
  test("says the reason a person gave, or that none was", async () => {
    const dir = await full();
    const texts = () =>
      sectionOf(dir, "declined")
        .lines.map((l) => l.text)
        .sort();
    expect(texts()).toEqual([
      "Proposal declined: out of scope",
      "Pull request declined. No reason given",
    ]);
  });

  test("an answer given the week after changes last week's reason, and this week's nothing", async () => {
    const dir = harness();
    const wi = await opened(dir, NOW);
    const skipped = await opened(dir, NOW);
    await pullRequestClosed(dir, wi, NOW);
    await pullRequestClosed(dir, skipped, NOW, 13);
    const before = sectionOf(dir, "declined");
    expect(before.lines).toHaveLength(2);
    const later = NOW + 7 * DAY;
    const store = openWorkStore(dir, { now: () => later });
    expect(
      (await store.declineReason(wi, { reason: "wont-fix", note: "Not us." }, PERSON)).ok,
    ).toBe(true);
    expect((await store.declineReason(skipped, { reason: "skipped" }, PERSON)).ok).toBe(true);
    const after = sectionOf(dir, "declined");
    expect(after.lines.map((l) => l.refs)).toEqual(before.lines.map((l) => l.refs));
    expect(after.lines.map((l) => l.text).sort()).toEqual([
      "Pull request declined. No reason given",
      "Pull request declined: won't fix",
    ]);
    expect(sectionOf(dir, "declined", { now: () => later }, "2026-W49").lines).toEqual([
      { text: "None this week.", refs: [] },
    ]);
  });

  test("the answer moves nothing the tracker reads", async () => {
    const dir = harness();
    const wi = await opened(dir, NOW);
    await pullRequestClosed(dir, wi, NOW);
    const store = openWorkStore(dir, { now: () => NOW + DAY });
    expect((await store.declineReason(wi, { reason: "other" }, PERSON)).ok).toBe(true);
    const before = store.get(wi);
    const swept = await syncOutcomes(dir, {
      now: () => NOW + 2 * DAY,
      env: {},
      bindings: undefined,
    });
    expect(swept).toMatchObject({ moved: 0 });
    expect(store.get(wi)).toEqual(before);
  });
});

const MONTH: BudgetPeriodDef = { every: "month", usdMicros: 50_000_000 };

/** Settle calls on the period open at `at`; `null` is a call nothing could price. */
async function spend(dir: string, usdMicros: number | null, at = NOW, def = MONTH) {
  const ledger = openBudgetLedger(dir, def, { now: () => at });
  const id = `call-${Math.random()}`;
  await ledger.reserve({ id, usdMicros: usdMicros ?? 0 });
  await ledger.settle({ id, usdMicros });
}

describe("spend, worded by what was found", () => {
  const lines = (dir: string, opts: Partial<ReportOptions> = {}) =>
    sectionOf(dir, "spend", opts).lines;
  const period = (def = MONTH) => ({ budget: { kind: "period", def } as const });
  const link = [{ scope: "home", kind: "harness", id: HRN, label: "This harness" }];

  test("an open period with priced calls: so far, of the limit, and when it renews", async () => {
    const dir = harness();
    await spend(dir, 2_500_000);
    expect(lines(dir, period())).toEqual([
      {
        text: "The month from 1 Nov 2026: $2.50 spent so far of $50.00, renews 1 Dec 2026",
        refs: link as never,
      },
    ]);
    // With no harness named, the line still names the period and links to nothing.
    expect(lines(dir, { ...period(), harness: undefined } as never)[0]).toMatchObject({
      text: expect.stringContaining("The month from 1 Nov 2026"),
      refs: [],
    });
  });

  test("renews on the day the period's own zone says", async () => {
    const dir = harness();
    const def = { ...MONTH, timezone: "Pacific/Auckland" };
    await spend(dir, 1_000_000, NOW, def);
    expect(lines(dir, period(def))[0]?.text).toEndWith("renews 1 Dec 2026");
  });

  test("calls nothing could price: unknown, with the priced part beside it", async () => {
    const dir = harness();
    await spend(dir, null);
    const [only] = lines(dir, period());
    expect(only?.text).toBe(
      "The month from 1 Nov 2026: Cost unknown (1 call could not be priced), renews 1 Dec 2026",
    );
    expect(only?.text).not.toContain("$0");
    await spend(dir, null);
    await spend(dir, 1_000_000);
    expect(lines(dir, period())[0]?.text).toBe(
      "The month from 1 Nov 2026: Cost unknown (2 calls could not be priced). For the rest, $1.00 spent so far of $50.00, renews 1 Dec 2026",
    );
  });

  test("a declared period with no ledger yet is not $0", () => {
    const got = lines(harness(), period());
    expect(got).toEqual([{ text: "Nothing recorded for this period yet.", refs: [] }]);
  });

  test("none closed this week, none kept at all, and a spec that could not be read", async () => {
    const dir = harness();
    expect(lines(dir)).toEqual([
      {
        text: "Cost unknown: this harness keeps no budget period, so nothing records what it spent.",
        refs: [],
      },
    ]);
    const october = Date.parse("2026-10-10T00:00:00.000Z");
    await spend(dir, 3_000_000, october);
    expect(sweepBudgetPeriods(dir, MONTH, Date.parse("2026-11-03T00:00:00.000Z"))).toMatchObject({
      summarized: ["month-2026-10-01"],
    });
    expect(lines(dir)).toEqual([{ text: "No budget period closed this week.", refs: [] }]);
    expect(lines(dir, { budget: { kind: "unreadable" } })).toEqual([
      { text: "The budget could not be read.", refs: [] },
    ]);
    // In the week it closed, its own figures.
    expect(sectionOf(dir, "spend", {}, "2026-W45").lines.map((l) => l.text)).toEqual([
      "The month from 1 Oct 2026: $3.00 spent, closed 3 Nov 2026",
    ]);
    // A report for a week inside a period that has closed since names what it came to, once.
    expect(sectionOf(dir, "spend", period(), "2026-W41").lines.map((l) => l.text)).toEqual([
      "The month from 1 Oct 2026: $3.00 spent, closed 3 Nov 2026",
    ]);
  });

  test("a closed period with unpriced calls says so", () => {
    const dir = harness();
    const { periodsFile } = budgetPaths(dir);
    mkdirSync(join(dir, periodsFile, ".."), { recursive: true });
    writeFileSync(
      join(dir, periodsFile),
      `${JSON.stringify({ v: 1, periodId: "week-2026-11-16", closedAt: "2026-11-24T00:00:00.000Z", spentUsdMicros: 400_000, extensionsUsdMicros: 0, unknownCalls: 2, truncated: false })}\n`,
    );
    expect(lines(dir).map((l) => l.text)).toEqual([
      "The week from 16 Nov 2026: Cost unknown (2 calls could not be priced; $0.40 of it was), closed 24 Nov 2026",
    ]);
  });
});
