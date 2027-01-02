/**
 * The Advisor's pure half as its own subpath: the names it exports (so a dropped export
 * fails here, not in a consumer), and the twin table arriving as data.
 */
import { describe, expect, test } from "bun:test";
import * as advisor from "./advisor";
import {
  type AdvisorInputs,
  type DecisionRecord,
  assembleFeed,
  atLeastUsd,
  deriveAdvisorItems,
  specIssueKey,
} from "./advisor";

const offer = { offered: true, shapeOk: true, note: null, verb: "crewhaus eval crewhaus.yaml" };

const CLEAN: AdvisorInputs = {
  preflight: { items: [] },
  specUnreadable: false,
  specIssues: [],
  evalHealth: { state: "healthy", note: "at baseline" },
  evalRuns: 3,
  evalsUnreadable: false,
  baselinePinned: true,
  offers: { eval: offer, optimize: offer },
  openIncidents: [],
  procState: "running",
  pendingApprovals: { count: 0, newestId: "", newestAt: "" },
  budget: { declaredUsd: 10, spentUsd: 1 },
  adviceProposals: 0,
  overdueDreams: [],
  routing: null,
  routeStats: { decisions: 0, escalations: 0 },
  roleSpend: { totalUsdMicros: 0, byRole: {} },
  sunsets: [],
  unservedPins: [],
};

describe("@crewhaus/harness-advice/advisor", () => {
  test("exports exactly these runtime names", () => {
    expect(Object.keys(advisor).sort()).toEqual(
      [
        "ADVISOR_SCREENS",
        "ARM_SAMPLE_FLOOR",
        "BUDGET_PERIOD",
        "ESCALATION_RATE_CEILING",
        "JUDGE_SPEND_SHARE",
        "LEGACY_ITEM_FAMILIES",
        "POSITIONAL_SPEC_ISSUE_RE",
        "SAFE_SEGMENT_RE",
        "UNDERPERFORMING_GAP",
        "assembleFeed",
        "atLeastUsd",
        "deriveAdvisorItems",
        "foldDecisions",
        "specIssueKey",
      ].sort(),
    );
  });

  test("a job action shows the command the caller's twin table names, and none without one", () => {
    const inputs = { ...CLEAN, overdueDreams: ["support"] };
    const withTwins = deriveAdvisorItems(inputs, {
      "dream-run": "crewhaus dream run crewhaus.yaml",
    });
    expect(withTwins[0]?.action).toEqual({
      kind: "job",
      label: "Run the dream now",
      cliTwin: "crewhaus dream run crewhaus.yaml",
      jobKind: "dream-run",
    });
    expect(deriveAdvisorItems(inputs)[0]?.action?.cliTwin).toBeNull();
  });

  test("a clean harness derives nothing", () => {
    expect(deriveAdvisorItems(CLEAN)).toEqual([]);
  });
});

const line = (itemId: string, at: string, action: DecisionRecord["action"] = "dismissed") =>
  ({ v: 1, itemId, action, at, by: "ana", reason: "seen it" }) as DecisionRecord;

describe("items keyed by their evidence", () => {
  const twoIncidents: AdvisorInputs = {
    ...CLEAN,
    openIncidents: [
      { id: "2026-11-01T00-00-00-guard", at: "2026-11-01T00:00:00.000Z" },
      { id: "2026-11-05T00-00-00-guard", at: "2026-11-05T00:00:00.000Z" },
    ],
  };

  test("one item per open incident, each carrying when it was written", () => {
    const items = deriveAdvisorItems(twoIncidents).filter((i) => i.source === "security");
    expect(items.map((i) => [i.id, i.evidenceAt])).toEqual([
      ["incident-2026-11-01T00-00-00-guard", "2026-11-01T00:00:00.000Z"],
      ["incident-2026-11-05T00-00-00-guard", "2026-11-05T00:00:00.000Z"],
    ]);
  });

  test("a dismissal of one incident hides only that incident, and a new one opens", () => {
    const items = deriveAdvisorItems(twoIncidents);
    const feed = assembleFeed(items, [
      line("incident-2026-11-01T00-00-00-guard", "2026-11-02T00:00:00.000Z"),
    ]);
    expect(feed.dismissed.map((i) => i.id)).toEqual(["incident-2026-11-01T00-00-00-guard"]);
    expect(feed.open.map((i) => i.id)).toContain("incident-2026-11-05T00-00-00-guard");
  });

  test("a count-keyed dismissal hides incidents written before it, never one written after", () => {
    const feed = assembleFeed(deriveAdvisorItems(twoIncidents), [
      line("incidents-open", "2026-11-03T00:00:00.000Z"),
    ]);
    expect(feed.dismissed.map((i) => i.id)).toEqual(["incident-2026-11-01T00-00-00-guard"]);
    expect(feed.open.map((i) => i.id)).toContain("incident-2026-11-05T00-00-00-guard");
  });

  test("a reopen lifts a count-keyed dismissal", () => {
    const feed = assembleFeed(deriveAdvisorItems(twoIncidents), [
      line("incidents-open", "2026-11-03T00:00:00.000Z"),
      line("incidents-open", "2026-11-04T00:00:00.000Z", "reopened"),
    ]);
    expect(feed.dismissed).toEqual([]);
  });

  test("approvals are keyed by the newest request, so a new one opens past a dismissal", () => {
    const at = "2026-11-05T00:00:00.000Z";
    const items = deriveAdvisorItems({
      ...CLEAN,
      pendingApprovals: { count: 2, newestId: "appr_0123456789abcdef", newestAt: at },
    });
    expect(items[0]?.id).toBe("approvals-pending-appr_0123456789abcdef");
    expect(items[0]?.evidenceAt).toBe(at);
    expect(deriveAdvisorItems({ ...CLEAN, pendingApprovals: null })).toEqual([]);
    const feed = assembleFeed(items, [line("approvals-pending", "2026-11-04T00:00:00.000Z")]);
    expect(feed.open.map((i) => i.id)).toEqual(["approvals-pending-appr_0123456789abcdef"]);
  });

  test("budget items name their decile and period, and a count-keyed line does not hide them", () => {
    const near = deriveAdvisorItems({ ...CLEAN, budget: { declaredUsd: 10, spentUsd: 9.1 } });
    expect(near[0]?.id).toBe("budget-near-9-total");
    const over = deriveAdvisorItems({ ...CLEAN, budget: { declaredUsd: 10, spentUsd: 12 } });
    expect(over[0]?.id).toBe("budget-exceeded-total");
    const feed = assembleFeed(near, [line("budget-near-limit", "2030-01-01T00:00:00.000Z")]);
    expect(feed.open.map((i) => i.id)).toEqual(["budget-near-9-total"]);
  });

  test("unknown spend by role opens no judge item and does not throw", () => {
    // A judge-heavy fold opens the item, so the null case below is a real difference.
    const judged = deriveAdvisorItems({
      ...CLEAN,
      roleSpend: { totalUsdMicros: 1_000_000, byRole: { judge: 900_000, primary: 100_000 } },
    });
    expect(judged.map((i) => i.id)).toContain("judge-spend-dominates");
    const unknown = deriveAdvisorItems({ ...CLEAN, roleSpend: null });
    expect(unknown.map((i) => i.id)).not.toContain("judge-spend-dominates");
  });

  const budgetItem = (budget: AdvisorInputs["budget"]) => {
    const items = deriveAdvisorItems({ ...CLEAN, budget });
    expect(items).toHaveLength(1);
    return { id: items[0]?.id, title: items[0]?.title, detail: items[0]?.detail };
  };

  test("a budget item says at least when some calls had no price, under the same id", () => {
    expect(budgetItem({ declaredUsd: 5, spentUsd: 4.25, unpricedCalls: 1 })).toEqual({
      id: "budget-near-8-total",
      title: "spend is at least 85% of the declared budget",
      detail: "at least $4.25 of $5.00",
    });
    expect(budgetItem({ declaredUsd: 10, spentUsd: 12, unpricedCalls: 2 })).toEqual({
      id: "budget-exceeded-total",
      title: "spend has exceeded the declared budget",
      detail: "at least $12.00 spent against a $10.00 budget",
    });
    expect(budgetItem({ declaredUsd: null, spentUsd: 1.5, unpricedCalls: 1 })).toEqual({
      id: "budget-absent",
      title: "no budget declared, and this harness is spending",
      detail: "at least $1.50 recorded with no budget: block in the spec",
    });
  });

  test("an at-least percentage is rounded down, and never below a whole one", () => {
    const title = (declaredUsd: number, spentUsd: number) =>
      budgetItem({ declaredUsd, spentUsd, unpricedCalls: 1 }).title;
    // 84.6% is at least 84%, not 85%.
    expect(title(5, 4.23)).toBe("spend is at least 84% of the declared budget");
    // 4.1 of 5 is 82%, whatever 4.1 * 100 comes to in floating point.
    expect(title(5, 4.1)).toBe("spend is at least 82% of the declared budget");
  });

  test("an at-least amount is rounded down to the cent, and written out below one", () => {
    const detail = (declaredUsd: number | null, spentUsd: number) =>
      budgetItem({ declaredUsd, spentUsd, unpricedCalls: 1 });
    // The title and the detail agree that the limit is not known to be reached.
    expect(detail(5, 4.996)).toEqual({
      id: "budget-near-9-total",
      title: "spend is at least 99% of the declared budget",
      detail: "at least $4.99 of $5.00",
    });
    expect(detail(10, 12.999).detail).toBe("at least $12.99 spent against a $10.00 budget");
    expect(detail(null, 0.004).detail).toBe(
      "at least $0.004 recorded with no budget: block in the spec",
    );
    expect(atLeastUsd(290_000)).toBe("at least $0.29");
    expect(atLeastUsd(9_999)).toBe("at least $0.009999");
    expect(atLeastUsd(0)).toBe("at least $0.00");
  });

  test("a spend from a log not read whole is a floor too, and the judge's share is then not known", () => {
    expect(budgetItem({ declaredUsd: 5, spentUsd: 4.25, partlyRead: true })).toEqual({
      id: "budget-near-8-total",
      title: "spend is at least 85% of the declared budget",
      detail: "at least $4.25 of $5.00",
    });
    const roleSpend = { totalUsdMicros: 4_250_000, byRole: { judge: 4_250_000 } };
    const opened = (partlyRead: boolean) =>
      deriveAdvisorItems({ ...CLEAN, roleSpend: { ...roleSpend, partlyRead } }).map((i) => i.id);
    expect(opened(false)).toEqual(["judge-spend-dominates"]);
    // The calls that were not read may all be the worker's.
    expect(opened(true)).toEqual([]);
  });

  test("with every call priced, or the count not given, the budget items read plainly", () => {
    for (const counted of [{}, { unpricedCalls: 0 }, { partlyRead: false }]) {
      expect(budgetItem({ declaredUsd: 5, spentUsd: 4.23, ...counted })).toEqual({
        id: "budget-near-8-total",
        title: "spend is at 85% of the declared budget",
        detail: "$4.23 of $5.00",
      });
      expect(budgetItem({ declaredUsd: 10, spentUsd: 12, ...counted }).detail).toBe(
        "$12.00 spent against a $10.00 budget",
      );
      expect(budgetItem({ declaredUsd: null, spentUsd: 1.5, ...counted }).detail).toBe(
        "$1.50 recorded with no budget: block in the spec",
      );
    }
  });

  test("the judge's share opens only when every other role's calls had a price", () => {
    const spend = { totalUsdMicros: 220_000, byRole: { judge: 200_000, primary: 20_000 } };
    const judged = (over: Partial<NonNullable<AdvisorInputs["roleSpend"]>>) => {
      const items = deriveAdvisorItems({ ...CLEAN, roleSpend: { ...spend, ...over } });
      return items.map((i) => [i.id, i.title, i.detail]);
    };
    const plain = [
      [
        "judge-spend-dominates",
        "the judge is 91% of this harness's spend",
        "$0.2000 of $0.2200 went to grading rather than answering",
      ],
    ];
    expect(judged({})).toEqual(plain);
    expect(judged({ unpricedCalls: 0, unpricedByRole: {} })).toEqual(plain);
    // Another role's cost is unknown, alone or beside the judge's own.
    expect(judged({ unpricedCalls: 3, unpricedByRole: { primary: 3 } })).toEqual([]);
    expect(judged({ unpricedCalls: 3, unpricedByRole: { judge: 2, draft: 1 } })).toEqual([]);
    // A call no role accounts for may be the worker's.
    expect(judged({ unpricedCalls: 1 })).toEqual([]);
    expect(judged({ unpricedCalls: 2, unpricedByRole: { judge: 1 } })).toEqual([]);
    // Only the judge's and the committee's own: what is missing can only raise the share.
    expect(judged({ unpricedCalls: 3, unpricedByRole: { judge: 2, committee: 1 } })).toEqual([
      [
        "judge-spend-dominates",
        "the judge is at least 90% of this harness's spend",
        "$0.2000 of $0.2200 in priced calls went to grading rather than answering",
      ],
    ]);
  });

  test("unknown spend with a declared budget opens no budget item", () => {
    // Guards the type: at runtime `null / usd` is 0 and would open nothing either way.
    // The failing proof is hangar-server's session-root-reach costs report.
    const items = deriveAdvisorItems({ ...CLEAN, budget: { declaredUsd: 10, spentUsd: null } });
    expect(items.filter((i) => i.id.startsWith("budget-"))).toEqual([]);
    const none = deriveAdvisorItems({ ...CLEAN, budget: { declaredUsd: null, spentUsd: null } });
    expect(none.filter((i) => i.id.startsWith("budget-"))).toEqual([]);
  });

  test("a spec issue is keyed by its message; a positional dismissal hides nothing and is reported", () => {
    const items = deriveAdvisorItems({
      ...CLEAN,
      specIssues: [{ message: "agent.model: required" }, { message: "tools[0]: unknown" }],
    });
    const ids = items.map((i) => i.id);
    expect(ids).toEqual([
      `spec-issue-${specIssueKey("agent.model: required")}`,
      `spec-issue-${specIssueKey("tools[0]: unknown")}`,
    ]);
    // Reordering the issues keeps each one's id.
    const swapped = deriveAdvisorItems({
      ...CLEAN,
      specIssues: [{ message: "tools[0]: unknown" }, { message: "agent.model: required" }],
    }).map((i) => i.id);
    expect([...swapped].sort()).toEqual([...ids].sort());
    const feed = assembleFeed(items, [line("spec-issue-1", "2030-01-01T00:00:00.000Z")]);
    expect(feed.open).toHaveLength(2);
    expect(feed.olderSpec.map((l) => l.itemId)).toEqual(["spec-issue-1"]);
  });
});
