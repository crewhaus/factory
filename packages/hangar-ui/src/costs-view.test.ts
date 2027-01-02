/**
 * Costs: a call with no price is unknown, never $0 (#516). The total says "+ unknown",
 * a model with no price says so and names the verb that lists them, and a day whose
 * calls all had no price gets no bar. DOM only by `createElement` and `textContent`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PARTLY_READ_COST,
  PRICE_AUDIT_VERB,
  UNPRICED_COST,
  dayRow,
  modelCostText,
  nonePriced,
  totalText,
  // @ts-expect-error — hand-written browser JS, typed as text for the embed map
} from "../assets/js/views/costs.js";

const SOURCE = readFileSync(
  join(import.meta.dir, "..", "assets", "js", "views", "costs.js"),
  "utf8",
);

describe("unknown cost in the costs view", () => {
  test("a total with unknown parts reads + unknown; a priced one does not", () => {
    expect(totalText(1_200_000, 2)).toBe("$1.20 + unknown");
    expect(totalText(1_200_000, 0)).toBe("$1.20");
  });

  test("a total whose calls all had no price is unknown; one with free calls is $0.00", () => {
    expect(totalText(0, 3, 3)).toBe(UNPRICED_COST);
    expect(totalText(0, 3, 3)).not.toContain("$0.00");
    expect(totalText(1_200_000, 2, 5)).toBe("$1.20 + unknown");
    expect(totalText(1_200_000, 0, 5)).toBe("$1.20");
    // A model declared at no charge costs $0, and no calls at all cost $0.
    expect(totalText(0, 0, 3)).toBe("$0.00");
    expect(totalText(0, 0, 0)).toBe("$0.00");
    // Without the calls, or the amount, nothing is made up.
    expect(totalText(0, 3)).toBe("$0.00 + unknown");
    expect(totalText(null, null, null)).toBe("—");
  });

  test("an amount from logs read only in part is at least that, never rounded up", () => {
    const inPart = (micros: unknown, unpriced = 0, calls = 5) =>
      totalText(micros, unpriced, calls, true);
    expect(inPart(1_200_000)).toBe("at least $1.20");
    expect(inPart(4_999_999)).toBe("at least $4.99");
    expect(inPart(1_234_999_999)).toBe("at least $1,234");
    expect(inPart(9_999)).toBe("at least $0.0099");
    // 0.29 dollars is 29 cents.
    expect(inPart(290_000)).toBe("at least $0.29");
    expect(inPart(1_200_000, 2)).toBe("at least $1.20 + unknown");
    expect(inPart(0, 5)).toBe(UNPRICED_COST);
    expect(inPart(0)).toBe(PARTLY_READ_COST);
    expect(inPart(null)).toBe("—");
    expect(modelCostText({ calls: 2, usdMicros: 4_999_999 }, true)).toBe("at least $4.99");
    expect(modelCostText({ calls: 2, usdMicros: 0 }, true)).toBe(PARTLY_READ_COST);
    expect(modelCostText({ calls: 2, usdMicros: 0, unpricedCalls: 2 }, true)).toBe(UNPRICED_COST);
    expect(nonePriced(3, 3)).toBe(true);
    expect(nonePriced(2, 3)).toBe(false);
    expect(nonePriced(undefined, 3)).toBe(false);
    expect(nonePriced(0, 0)).toBe(false);
    expect(nonePriced(null, null)).toBe(false);
  });

  test("a day of only unpriced calls is unknown, a partly unpriced one is marked, a priced one is plain", () => {
    expect(
      dayRow({ day: "2026-11-18", usdMicros: 0, calls: 2, unpricedCalls: 2 }).value,
    ).toBeNull();
    expect(dayRow({ day: "2026-11-18", usdMicros: 1000, calls: 3, unpricedCalls: 1 })).toEqual({
      label: "2026-11-18",
      value: 0.001,
      unknownPart: true,
    });
    expect(dayRow({ day: "2026-11-18", usdMicros: 1000, calls: 3 })).toEqual({
      label: "2026-11-18",
      value: 0.001,
    });
  });

  test("a model with no price says so and names the verb, in words, never by colour alone", () => {
    expect(UNPRICED_COST).toBe("Unknown: no price");
    expect(PRICE_AUDIT_VERB).toBe("crewhaus models audit");
    expect(SOURCE).toContain("UNPRICED_COST");
    expect(SOURCE).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  test("a model's cost: unknown only when every call had no price, a floor when some did", () => {
    const row = { modelId: "m", provider: "p", calls: 3, usdMicros: 1_200_000 };
    expect(modelCostText(row)).toBe("$1.20");
    expect(modelCostText({ ...row, unpricedCalls: 1 })).toBe(
      "$1.20 + unknown (1 call had no price)",
    );
    expect(modelCostText({ ...row, unpricedCalls: 2 })).toBe(
      "$1.20 + unknown (2 calls had no price)",
    );
    expect(modelCostText({ ...row, usdMicros: 0, unpricedCalls: 3 })).toBe(UNPRICED_COST);
    // The verb that lists models with no price stays beside any unknown part.
    expect(SOURCE).toContain("m.unpricedCalls > 0");
  });
});
