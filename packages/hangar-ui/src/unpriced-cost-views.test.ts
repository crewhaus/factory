/**
 * An unknown cost, as each view of Home draws it: a session's cost lines, the Harnesses
 * table and its spend column, the Models card and its share bars, the Overview's Spend
 * card, the Costs tab and the spending limit's bar. A call with no price reads as unknown,
 * a total that includes one says so, and every bar has its size in words beside it. An
 * amount from logs too long to read whole says "at least" in each of them. Rendered against
 * just enough DOM, with `fetch` stubbed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { resetDiscovery } from "../assets/js/v1.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { budgetCard } from "../assets/js/views/budget.js";
import {
  PARTLY_READ_COST,
  PARTLY_READ_NOTE,
  PRICE_AUDIT_VERB,
  UNPRICED_COST,
  renderCosts,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/costs.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderLibrary } from "../assets/js/views/library.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderModels } from "../assets/js/views/models.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { costCard } from "../assets/js/views/overview.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { renderSessions } from "../assets/js/views/sessions.js";
import {
  FakeNode,
  clearFakeDom,
  fakeBody,
  installFakeDom,
  settled,
  under,
} from "./__test__/fake-dom";

const byClass = (root: FakeNode, name: string): FakeNode[] =>
  under(root).filter((n) => n.className.split(" ").includes(name));
/** An empty main element on the page, for one view to draw in. */
const main = (): FakeNode => fakeBody.appendChild(new FakeNode("main"));

const TABLE = {
  protocol: "crewhaus.hangar.v1",
  operations: [
    ["budget.get", "GET", "/api/v1/harnesses/{h}/budget"],
    ["harnesses.capabilities", "GET", "/api/v1/harnesses/{h}/capabilities"],
  ].map(([id, method, path]) => ({ id, method, path })),
};
const HRN = (n: number) => `hrn_${String(n).padStart(16, "0")}`;
const SESSION = "sess_00000000000000aa";

/** The body each path answers with; a path not here is a 404. */
let answers: Record<string, unknown> = {};
let restore: () => void;
beforeAll(() => {
  restore = installFakeDom({
    fetch: async (input: string | URL | Request) => {
      const path = String(input).split("?")[0] as string;
      const body = path === "/api/v1" ? TABLE : answers[path];
      return body === undefined
        ? Response.json({}, { status: 404 })
        : Response.json(body as Record<string, unknown>);
    },
  });
});
afterAll(() => restore());
beforeEach(() => {
  resetDiscovery();
  clearFakeDom();
  answers = {};
});

describe("a session's cost lines", () => {
  async function gutter(payload: Record<string, unknown>): Promise<string> {
    answers[`/api/h/${HRN(1)}/sessions/${SESSION}`] = {
      turns: [],
      tools: [],
      gutter: [{ kind: "cost_accrual", line: 1, payload }],
      otherKinds: {},
      lineCount: 1,
      tornCount: 0,
    };
    const root = main();
    await renderSessions(root, { id: HRN(1), route: { sessionId: SESSION } });
    const line = byClass(root, "gutter")[0];
    expect(line?.textContent).toStartWith("cost_accrual");
    return (line?.textContent ?? "").slice("cost_accrual".length);
  }

  test("a call with no price reads as unknown, never $0.00", async () => {
    expect(await gutter({ modelId: "qwen3", costUsdMicros: 0, unpriced: true })).toBe(
      UNPRICED_COST,
    );
  });

  test("a roll-up says + unknown for its unpriced part, and is unknown with no priced part", async () => {
    const rollup = { role: "subagent", summary: true };
    expect(await gutter({ ...rollup, costUsdMicros: 1_200_000, unpricedCalls: 2 })).toBe(
      "$1.20 + unknown",
    );
    expect(await gutter({ ...rollup, costUsdMicros: 0, unpricedCalls: 2 })).toBe(UNPRICED_COST);
  });

  test("a priced call reads as its price, and a free one as $0.00", async () => {
    expect(await gutter({ modelId: "m", costUsdMicros: 1_200_000 })).toBe("$1.20");
    expect(await gutter({ modelId: "m", costUsdMicros: 0 })).toBe("$0.00");
  });
});

describe("the Harnesses table's 7-day spend", () => {
  const row = (n: number, name: string, rollup: Record<string, unknown> | null) => ({
    id: HRN(n),
    dir: `/h/${name}`,
    specName: name,
    target: "cli",
    lastSeen: "2026-11-30T00:00:00.000Z",
    cachedAt: null,
    rollup,
  });
  const FEED = {
    harnesses: [
      row(1, "cheap", { spend7d: 500_000, calls7d: 2, unpricedCalls7d: 0 }),
      row(2, "unpriced", { spend7d: 0, calls7d: 3, unpricedCalls7d: 3 }),
      row(3, "mixed", { spend7d: 1_200_000, calls7d: 5, unpricedCalls7d: 2 }),
      row(4, "cold", null),
      row(5, "free", { spend7d: 0, calls7d: 4, unpricedCalls7d: 0 }),
      row(6, "idle", { spend7d: 0, calls7d: 0, unpricedCalls7d: 0 }),
      row(7, "long", {
        spend7d: 2_999_999,
        calls7d: 4,
        unpricedCalls7d: 0,
        costBreakdown: { truncatedFiles: 1 },
      }),
      row(8, "buried", {
        spend7d: 0,
        calls7d: 0,
        unpricedCalls7d: 0,
        costBreakdown: { truncatedFiles: 1 },
      }),
    ],
  };

  /** Each harness's name and what its Spend 7d cell says, in the table's order. */
  const spendCells = (root: FakeNode): Array<[string, string]> =>
    byClass(root, "fleet-row").map((tr) => [
      byClass(tr, "name-link")[0]?.textContent ?? "?",
      tr.children[6]?.textContent ?? "?",
    ]);

  async function rendered(): Promise<FakeNode> {
    answers["/api/harnesses"] = FEED;
    answers["/api/registry/groups"] = { groups: [] };
    const root = main();
    await renderLibrary(root, { route: { query: {} } });
    // The background refresh draws the same rows again before anything is read.
    await settled();
    expect(root.textContent).not.toContain("refreshing");
    return root;
  }

  test("no priced call reads as unknown, some as + unknown, and no rollup as a dash", async () => {
    const cells = Object.fromEntries(spendCells(await rendered()));
    expect(cells).toEqual({
      cheap: "$0.50",
      unpriced: UNPRICED_COST,
      mixed: "$1.20 + unknown",
      cold: "—",
      free: "$0.00",
      idle: "$0.00",
      // A log too long to read whole: a floor, rounded down, and unknown with nothing found.
      long: "at least $2.99",
      buried: PARTLY_READ_COST,
    });
  });

  test("sorting by spend puts an unknown spend with the other unknowns, not with $0", async () => {
    const root = await rendered();
    const sort = () => byClass(root, "th-sort").find((n) => n.textContent.startsWith("Spend 7d"));
    sort()?.click();
    expect(sort()?.textContent).toBe("Spend 7d ↑");
    const names = spendCells(root).map(([name]) => name);
    expect(names).toEqual(["free", "idle", "cheap", "mixed", "long", "unpriced", "cold", "buried"]);
  });
});

describe("the Models tab's spend card", () => {
  type Row = { name: string; calls: number; usdMicros: number; unpricedCalls?: number };
  const spendOf = (rows: Row[], over: Record<string, unknown> = {}) => ({
    totalUsdMicros: rows.reduce((n, r) => n + r.usdMicros, 0),
    calls: rows.reduce((n, r) => n + r.calls, 0),
    unpricedCalls: rows.reduce((n, r) => n + (r.unpricedCalls ?? 0), 0),
    rollups: 0,
    byRole: rows.map(({ name, ...r }) => ({ role: name, ...r })),
    byProfile: rows.map(({ name, ...r }) => ({ profile: name, ...r })),
    byModel: [],
    unknown: null,
    ...over,
  });
  async function card(spend: Record<string, unknown>) {
    answers[`/api/h/${HRN(1)}/models`] = { present: true, note: null, spend };
    const root = main();
    await renderModels(root, { id: HRN(1) });
    const node = byClass(root, "card").find((c) =>
      c.textContent.startsWith("Spend by role and model profile"),
    ) as FakeNode;
    return {
      text: node.textContent,
      header: byClass(node, "card-sub").map((n) => n.textContent),
      // Each bar only repeats the words beside it, so it is not read out.
      bars: byClass(node, "meter").map((n) => n.attrs["aria-hidden"]),
      cells: under(node)
        .filter((n) => n.tag === "tr")
        .map((tr) => tr.children.filter((c) => c.tag === "td").map((c) => c.textContent))
        .filter((tds) => tds.length > 0),
    };
  }

  test("no call with a price: unknown throughout, and no bar", async () => {
    const seen = await card(
      spendOf([{ name: "primary", calls: 3, usdMicros: 0, unpricedCalls: 3 }]),
    );
    expect(seen.header).toEqual([UNPRICED_COST]);
    // Once by role and once by model profile.
    expect(seen.cells).toEqual([
      ["primary", "3", UNPRICED_COST, "Unknown"],
      ["primary", "3", UNPRICED_COST, "Unknown"],
    ]);
    expect(seen.bars).toEqual([]);
    expect(seen.text).not.toContain("$0.00");
    expect(seen.text).toContain(`Add a price: ${PRICE_AUDIT_VERB}`);
  });

  test("some calls with no price: + unknown, and a bar is of the priced spend", async () => {
    const seen = await card(
      spendOf([
        { name: "judge", calls: 1, usdMicros: 900_000 },
        { name: "draft", calls: 2, usdMicros: 300_000, unpricedCalls: 1 },
        { name: "primary", calls: 3, usdMicros: 0, unpricedCalls: 3 },
      ]),
    );
    expect(seen.header).toEqual(["$1.20 + unknown"]);
    const rows = [
      ["judge", "1", "$0.90", "75% of priced spend"],
      ["draft", "2", "$0.30 + unknown (1 call had no price)", "25% of priced spend"],
      ["primary", "3", UNPRICED_COST, "Unknown"],
    ];
    expect(seen.cells).toEqual([...rows, ...rows]);
    expect(seen.bars).toEqual(["true", "true", "true", "true"]);
    expect(seen.text).toContain(`Add a price: ${PRICE_AUDIT_VERB}`);
  });

  test("every call with a price: plain dollars, and a bar is of the spend", async () => {
    const seen = await card(
      spendOf([
        { name: "judge", calls: 1, usdMicros: 900_000 },
        { name: "primary", calls: 3, usdMicros: 300_000 },
      ]),
    );
    expect(seen.header).toEqual(["$1.20"]);
    const shares = ["75% of spend", "25% of spend"];
    expect(seen.cells.map((tds) => tds[3])).toEqual([...shares, ...shares]);
    expect(seen.bars).toEqual(["true", "true", "true", "true"]);
    expect(seen.text).not.toContain("nknown");
    expect(seen.text).not.toContain(PRICE_AUDIT_VERB);
    expect(seen.text).not.toContain(PARTLY_READ_NOTE);
  });

  test("logs too long to read whole: every amount is at least, and a share is of what was read", async () => {
    const rows = [
      { name: "judge", calls: 1, usdMicros: 900_000 },
      { name: "primary", calls: 3, usdMicros: 300_000 },
    ];
    const seen = await card(spendOf(rows, { truncatedFiles: 1 }));
    expect(seen.header).toEqual(["at least $1.20"]);
    const cells = [
      ["judge", "1", "at least $0.90", "75% of spend read"],
      ["primary", "3", "at least $0.30", "25% of spend read"],
    ];
    expect(seen.cells).toEqual([...cells, ...cells]);
    expect(seen.text).toContain(PARTLY_READ_NOTE);
    // No cost line in the part that was read is not "nothing recorded".
    const none = await card(spendOf([], { truncatedFiles: 1 }));
    expect(none.header).toEqual([PARTLY_READ_COST]);
    expect(none.text).toContain(PARTLY_READ_NOTE);
    expect(none.text).not.toContain("no priced model calls recorded");
  });

  test("logs that could not be read: the cost is unknown, with no amount", async () => {
    const seen = await card(spendOf([], { unknown: "the sessions folder is outside" }));
    expect(seen.header).toEqual([]);
    expect(seen.text).toContain("Its cost is unknown.");
    expect(seen.text).not.toContain("$");
  });
});

describe("the 7-day totals", () => {
  // The two unpriced calls of the oldest day are outside the rolling window, and the
  // figures beside the total are the window's own.
  const COSTS = {
    totalUsdMicros: 1_200_000,
    calls: 5,
    unpricedCalls: 2,
    spend7dUsdMicros: 1_200_000,
    calls7d: 3,
    unpricedCalls7d: 0,
    byModel: [{ provider: "p", modelId: "m", calls: 5, usdMicros: 1_200_000, unpricedCalls: 2 }],
    days: [
      { day: "2026-11-24", usdMicros: 0, calls: 2, unpricedCalls: 2 },
      { day: "2026-11-30", usdMicros: 1_200_000, calls: 3 },
    ],
    truncatedFiles: 0,
    unknown: null,
  };
  const ALL_UNPRICED = {
    ...COSTS,
    totalUsdMicros: 0,
    calls: 2,
    spend7dUsdMicros: 0,
    calls7d: 2,
    unpricedCalls7d: 2,
    byModel: [{ provider: "p", modelId: "m", calls: 2, usdMicros: 0, unpricedCalls: 2 }],
    days: [{ day: "2026-11-30", usdMicros: 0, calls: 2, unpricedCalls: 2 }],
  };
  const costsTab = async (costs: unknown): Promise<FakeNode> => {
    answers[`/api/h/${HRN(1)}/costs`] = { id: HRN(1), costs };
    const root = main();
    await renderCosts(root, { id: HRN(1) });
    return root;
  };

  test("the Overview's Spend card counts the window's calls, and is unknown when none had a price", () => {
    const stat = (costs: unknown) =>
      byClass(costCard({ id: HRN(1), costs }) as FakeNode, "stat-num")[0]?.textContent;
    expect(stat(COSTS)).toBe("$1.20");
    expect(stat({ ...COSTS, unpricedCalls7d: 1 })).toBe("$1.20 + unknown");
    expect(stat(ALL_UNPRICED)).toBe(UNPRICED_COST);
    const card = costCard({ id: HRN(1), costs: ALL_UNPRICED }) as FakeNode;
    expect(card.textContent).not.toContain("$0.00");
    // The way to a price is beside the unknown, and only there.
    expect(card.textContent).toContain(`Add a price: ${PRICE_AUDIT_VERB}`);
    const priced = costCard({ id: HRN(1), costs: COSTS }) as FakeNode;
    expect(priced.textContent).not.toContain(PRICE_AUDIT_VERB);
    expect(priced.textContent).not.toContain(PARTLY_READ_NOTE);
  });

  test("logs too long to read whole: the Overview and the Costs tab say at least, and why", async () => {
    const capped = { ...COSTS, truncatedFiles: 1 };
    const card = costCard({ id: HRN(1), costs: capped }) as FakeNode;
    expect(byClass(card, "stat-num")[0]?.textContent).toBe("at least $1.20");
    expect(card.textContent).toContain(PARTLY_READ_NOTE);
    const tab = await costsTab(capped);
    expect(byClass(tab, "card-sub").map((n) => n.textContent)).toEqual(["at least $1.20"]);
    expect(tab.textContent).toContain("at least $1.20 + unknown (2 calls had no price)");
    expect(tab.textContent).toContain("Total at least $1.20 + unknown: 2 calls");
    expect(tab.textContent).toContain(PARTLY_READ_NOTE);

    // No cost line in the part that was read: unknown, never "no cost data yet" or $0.
    const nothing = {
      ...capped,
      totalUsdMicros: 0,
      calls: 0,
      unpricedCalls: 0,
      spend7dUsdMicros: 0,
      calls7d: 0,
      byModel: [],
      days: [{ day: "2026-11-30", usdMicros: 0, calls: 0 }],
    };
    const empty = costCard({ id: HRN(1), costs: nothing }) as FakeNode;
    expect(byClass(empty, "stat-num")[0]?.textContent).toBe(PARTLY_READ_COST);
    const emptyTab = await costsTab(nothing);
    expect(byClass(emptyTab, "card-sub").map((n) => n.textContent)).toEqual([PARTLY_READ_COST]);
    expect(emptyTab.textContent).not.toContain("No cost data yet");
  });

  test("the Costs tab's header counts the window's calls, and its footnote every call", async () => {
    const mixed = await costsTab(COSTS);
    expect(byClass(mixed, "card-sub").map((n) => n.textContent)).toEqual(["$1.20"]);
    expect(mixed.textContent).toContain(
      "Total $1.20 + unknown: 2 calls used a model with no price.",
    );
    const none = await costsTab(ALL_UNPRICED);
    expect(byClass(none, "card-sub").map((n) => n.textContent)).toEqual([UNPRICED_COST]);
    expect(none.textContent).toContain(`Total ${UNPRICED_COST}: 2 calls used a model`);
    expect(none.textContent).not.toContain("$0.00");
  });
});

describe("the spending limit's bar", () => {
  async function drawn(over: Record<string, unknown>): Promise<FakeNode> {
    answers[`/api/v1/harnesses/${HRN(1)}/budget`] = {
      present: true,
      fold: {
        periodId: "month-2026-11-01",
        every: "month",
        renewsAt: "2026-12-01T00:00:00.000Z",
        capUsdMicros: 5_000_000,
        extensionsUsdMicros: 0,
        spentUsdMicros: 0,
        reservedUsdMicros: 0,
        unknownCalls: 0,
        ...over,
      },
    };
    const card = (await budgetCard({ id: HRN(1) })) as FakeNode;
    expect(card.textContent).toContain("Spending limit");
    return card;
  }
  const bars = (card: FakeNode): Array<Record<string, string>> =>
    under(card)
      .filter((n) => n.tag === "progress")
      .map((n) => n.attrs);

  test("is not drawn when nothing about the spend is known", async () => {
    expect(bars(await drawn({ unknownCalls: 3 }))).toEqual([]);
  });

  test("is drawn with its value and its words otherwise", async () => {
    expect(bars(await drawn({ spentUsdMicros: 2_100_000 }))).toEqual([
      {
        max: "100",
        value: "42",
        "aria-label": "42% of the limit spent or held by calls in progress",
      },
    ]);
  });

  test("that is not the whole spend has its words on the page, and is named by them", async () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [
        { unknownCalls: 3, reservedUsdMicros: 1_000_000 },
        "20",
        "20% of the limit held by calls in progress; spend not known",
      ],
      [
        { unknownCalls: 1, spentUsdMicros: 4_230_000 },
        "84",
        "At least 84% of the limit spent or held by calls in progress",
      ],
    ];
    for (const [over, value, words] of cases) {
      const card = await drawn(over);
      const [bar] = bars(card);
      const named = bar?.["aria-labelledby"] ?? "";
      expect(bar).toEqual({ max: "100", value, "aria-labelledby": named });
      const label = under(card).filter((n) => n.id !== "" && n.id === named);
      expect(label.map((n) => n.textContent)).toEqual([words]);
    }
  });

  test("a period with no limit has no bar", async () => {
    answers[`/api/v1/harnesses/${HRN(1)}/budget`] = { present: false, why: "no_period" };
    const card = (await budgetCard({ id: HRN(1) })) as FakeNode;
    expect(card.querySelectorAll("progress")).toEqual([]);
    expect(card.textContent).toContain("No limit");
  });
});
