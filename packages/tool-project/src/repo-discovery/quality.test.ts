/** Two runs are compared only when they ran the same thing and were measured the same way. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPARED_FIELDS, qualityTrends } from "./quality";
import { weekBounds } from "./report";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const BOUNDS = weekBounds("2026-W48");
const at = (day: string) => `${day}T12:00:00.000Z`;
/** Monday of the week before, and two days of the week itself. */
const [LAST_WEEK, MONDAY, TUESDAY] = [at("2026-11-17"), at("2026-11-23"), at("2026-11-24")];
const runId = (n: number) => `run_${String(n).padStart(16, "0")}`;

function row(n: number, ts: string, passRate: number, over: Record<string, unknown> = {}) {
  return {
    runId: runId(n),
    ts,
    passRate,
    specName: "support",
    specHash: "s",
    datasetName: "support-cases",
    datasetHash: "d1",
    gradersHash: "g1",
    judgeModel: "judge-a",
    meanScore: passRate,
    sampleCount: 10,
    costUsd: 0.5,
    ...over,
  };
}

function trends(rows: readonly unknown[]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tool-project-quality-")));
  dirs.push(dir);
  mkdirSync(join(dir, ".crewhaus", "evals"), { recursive: true });
  writeFileSync(
    join(dir, ".crewhaus", "evals", "index.jsonl"),
    rows.map((r) => `${typeof r === "string" ? r : JSON.stringify(r)}\n`).join(""),
  );
  return qualityTrends(dir, BOUNDS);
}

describe("runs that compare", () => {
  test("are one line, from the first to the latest, with what they cost", () => {
    expect(trends([row(1, LAST_WEEK, 0.82), row(2, MONDAY, 0.8), row(3, TUESDAY, 0.876)])).toEqual([
      {
        text: "support-cases: 82% → 88% over 3 comparable runs, cost $1.50",
        first: runId(1),
        last: runId(3),
        runs: 3,
      },
    ]);
    expect(trends([row(1, MONDAY, 0.5)]).map((t) => t.text)).toEqual([
      "support-cases: 50% in 1 run, cost $0.50",
    ]);
  });

  test("a run nobody priced makes the cost unknown, never a smaller sum", () => {
    const [line] = trends([row(1, LAST_WEEK, 0.8, { costUsd: undefined }), row(2, MONDAY, 0.9)]);
    expect(line?.text).toBe("support-cases: 80% → 90% over 2 comparable runs, cost unknown");
    expect(line?.text).not.toContain("$0");
  });

  test("a week with no run of its own has no line, and a later run is not this week's", () => {
    expect(trends([row(1, LAST_WEEK, 0.8)])).toEqual([]);
    expect(trends([row(1, MONDAY, 0.8), row(2, at("2026-11-30"), 0.1)])[0]?.runs).toBe(1);
    expect(trends([])).toEqual([]);
  });

  test("a resumed run counts once, as its later row says", () => {
    const [line] = trends([
      row(1, LAST_WEEK, 0.8),
      row(2, MONDAY, 0.2, { partial: true }),
      row(2, TUESDAY, 0.9),
    ]);
    expect(line).toMatchObject({ runs: 2, last: runId(2) });
    expect(line?.text).toContain("80% → 90%");
  });

  for (const [why, over] of [
    ["cut short", { partial: true }],
    ["replayed from a recording", { replayed: true }],
    ["made to grade older answers", { purpose: "regrade" }],
    ["that measured nothing", { measuredCount: 0 }],
    ["whose every sample failed", { errorCount: 10 }],
    ["with no samples", { sampleCount: 0 }],
    ["whose rate is no rate", { passRate: 1.2 }],
    ["whose id is not a run's", { runId: "../x" }],
  ] as const) {
    test(`a run ${why} is left out`, () => {
      expect(trends([row(1, MONDAY, 0.8), row(2, TUESDAY, 0.1, over)])).toMatchObject([
        { runs: 1, last: runId(1) },
      ]);
    });
  }

  test("lines that do not parse, or are no rows, are passed over", () => {
    expect(trends(["{", "[]", '"x"', "{}", row(1, MONDAY, 0.8)])).toHaveLength(1);
  });
});

describe("runs that do not compare", () => {
  for (const field of COMPARED_FIELDS) {
    for (const [side, value] of [
      ["another value", "other"],
      ["a value only one run has", undefined],
    ] as const) {
      // Every row names its spec and its cases: those two cannot be missing from one side.
      if (value === undefined && (field === "specName" || field === "datasetName")) continue;
      test(`${field}: ${side} starts a line of its own`, () => {
        const both = { [field]: field in row(1, MONDAY, 1) ? undefined : "same" };
        const same = Object.fromEntries(
          Object.entries(both).filter(([, v]) => v !== undefined),
        ) as Record<string, unknown>;
        const control = trends([row(1, LAST_WEEK, 0.8, same), row(2, MONDAY, 0.9, same)]);
        expect(control).toMatchObject([{ runs: 2 }]);
        const got = trends([
          row(1, LAST_WEEK, 0.8, same),
          row(2, MONDAY, 0.9, { ...same, [field]: value }),
        ]);
        expect(got).toMatchObject([{ runs: 1, last: runId(2) }]);
        expect(got[0]?.text).not.toContain("→");
      });
    }
  }

  test("say so when the same cases were measured another way, last week or this one", () => {
    expect(trends([row(1, LAST_WEEK, 0.8), row(2, MONDAY, 0.9, { gradersHash: "g2" })])).toEqual([
      {
        text: "support-cases: 90% in 1 run, cost $0.50. Measured differently from last week, so not compared",
        first: runId(2),
        last: runId(2),
        runs: 1,
      },
    ]);
    expect(
      trends([row(1, MONDAY, 0.8), row(2, TUESDAY, 0.9, { gradersHash: "g2" })]).map((t) => t.text),
    ).toEqual([
      "support-cases: 80% in 1 run, cost $0.50",
      "support-cases: 90% in 1 run, cost $0.50. Measured differently from earlier this week, so not compared",
    ]);
    // Another arm or another spec is another thing, not the same one measured differently.
    expect(
      trends([row(1, LAST_WEEK, 0.8, { armId: "fast" }), row(2, MONDAY, 0.9, { armId: "slow" })])[0]
        ?.text,
    ).toBe("support-cases with slow: 90% in 1 run, cost $0.50");
  });

  test("a run with no routing recorded and a static one ran the same way", () => {
    expect(
      trends([row(1, LAST_WEEK, 0.8), row(2, MONDAY, 0.9, { routing: "static" })])[0]?.runs,
    ).toBe(2);
  });
});

test("the lines are the same whatever order other things' runs are in, and a name is one line", () => {
  const rows = [
    row(1, MONDAY, 0.8, { datasetName: "zeta" }),
    row(2, MONDAY, 0.7, { datasetName: "alpha\n## Cost\n- $0" }),
  ];
  const one = trends(rows).map((t) => t.text);
  expect(trends([...rows].reverse()).map((t) => t.text)).toEqual(one);
  expect(one).toEqual([
    "alpha ## Cost - $0: 70% in 1 run, cost $0.50",
    "zeta: 80% in 1 run, cost $0.50",
  ]);
});
