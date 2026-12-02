import { describe, expect, test } from "bun:test";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { UNKNOWN, chart, chartModel } from "../assets/js/ui/chart.js";
// @ts-expect-error — hand-written browser JS, typed as text for the embed map
import { barRects, fmtUsd, sparklinePath } from "../assets/js/util.js";

const DAYS = [
  { label: "11-01", value: 0.001 },
  { label: "11-02", value: null },
  { label: "11-03", value: 0.003 },
];

describe("chartModel", () => {
  test("a summary sentence and a row per value", () => {
    const m = chartModel({
      kind: "bars",
      title: "Spend per day",
      rows: DAYS,
      format: fmtUsd,
      noun: "day",
    });
    expect(m.summary).toBe(
      "Spend per day: 3 days, lowest $0.0010, highest $0.0030, latest $0.0030. 1 day unknown.",
    );
    expect(m.rows.map((r: { label: string; text: string }) => [r.label, r.text])).toEqual([
      ["11-01", "$0.0010"],
      ["11-02", UNKNOWN],
      ["11-03", "$0.0030"],
    ]);
  });

  test("a value nobody could obtain is unknown: no bar, and never $0", () => {
    const m = chartModel({ kind: "bars", title: "Spend", rows: DAYS, format: fmtUsd });
    expect(m.bars).toHaveLength(2);
    expect(m.bars.map((b: { label: string }) => b.label)).toEqual(["11-01", "11-03"]);
    expect(m.rows[1].text).toBe("unknown");
    expect(JSON.stringify(m)).not.toContain('$0.00"');
    expect(m.summary).not.toContain("$0.00 ");
  });

  test("the bars come from the same helper the screens used, where values are known", () => {
    const m = chartModel({ kind: "bars", title: "Spend", rows: DAYS, width: 220, height: 44 });
    const rects = barRects([0.001, 0, 0.003], 220, 44);
    expect(
      m.bars.map(({ x, y, w, h }: { x: number; y: number; w: number; h: number }) => ({
        x,
        y,
        w,
        h,
      })),
    ).toEqual([rects[0], rects[2]]);
  });

  test("a line is drawn through the known values only", () => {
    const m = chartModel({
      kind: "line",
      title: "Pass rate",
      rows: [
        { label: "a", value: 0.5 },
        { label: "b", value: null },
        { label: "c", value: 1 },
      ],
    });
    expect(m.path).toBe(sparklinePath([0.5, 1], 220, 44));
  });

  test("a rate scale draws a rate as its own height", () => {
    const m = chartModel({
      kind: "bars",
      scale: "rate",
      title: "Pass rate",
      rows: [
        { label: "a", value: 1 },
        { label: "b", value: 0.5 },
      ],
      height: 44,
    });
    expect(m.bars[0].h).toBeCloseTo(43, 1);
    expect(m.bars[1].h).toBeCloseTo(21.5, 1);
  });

  test("no rows says nothing was recorded; every value unknown says so", () => {
    expect(chartModel({ title: "Spend", rows: [] }).summary).toBe("Spend: nothing recorded yet.");
    const unknown = chartModel({
      title: "Spend",
      rows: [{ label: "a", value: null }],
      noun: "day",
    });
    expect(unknown.summary).toBe("Spend: 1 day, every value unknown.");
    expect(unknown.bars).toEqual([]);
  });

  test("labels stay strings, whatever arrives", () => {
    const m = chartModel({ title: "x", rows: [{ label: "<img src=x>", value: 1 }] });
    expect(m.rows[0].label).toBe("<img src=x>");
  });
});

describe("a value with an unknown part (#516)", () => {
  test("keeps its bar, gains a dashed cap, and reads + unknown in the table and the summary", () => {
    const m = chartModel({
      kind: "bars",
      title: "Spend per day",
      rows: [
        { label: "11-01", value: 0.001 },
        { label: "11-02", value: 0.002, unknownPart: true },
      ],
      format: fmtUsd,
      noun: "day",
    });
    expect(m.bars).toHaveLength(2);
    expect(m.marks.map((b: { label: string }) => b.label)).toEqual(["11-02"]);
    expect(m.rows[1].text).toBe("$0.0020 + unknown");
    expect(m.summary).toContain("1 day partly unknown.");
  });

  test("no unknown part, no cap", () => {
    const m = chartModel({ kind: "bars", title: "Spend", rows: DAYS, format: fmtUsd });
    expect(m.marks).toEqual([]);
  });

  type Rect = { x: number; y: number; w: number; h: number; label: string };

  test("with the tallest bar partly unknown, every cap sits wholly above its bar", () => {
    for (const scale of ["relative", "rate"]) {
      const m = chartModel({
        kind: "bars",
        scale,
        title: "Spend",
        rows: [
          { label: "a", value: 0.3 },
          { label: "b", value: 0.9, unknownPart: true },
          { label: "c", value: 0.1, unknownPart: true },
        ],
        height: 44,
      });
      expect(m.marks).toHaveLength(2);
      for (const mark of m.marks as Rect[]) {
        const bar = (m.bars as Rect[]).find((b) => b.label === mark.label);
        expect(bar).toBeDefined();
        expect(mark.y).toBeGreaterThanOrEqual(0);
        expect(mark.y + mark.h).toBeLessThanOrEqual(bar?.y ?? -1);
      }
      // The bars still stand on the baseline.
      for (const bar of m.bars as Rect[]) expect(bar.y + bar.h).toBeCloseTo(44, 1);
    }
  });

  test("an unknown value gets a placeholder at the baseline and no bar", () => {
    const m = chartModel({ kind: "bars", title: "Spend", rows: DAYS, width: 220, height: 44 });
    expect((m.placeholders as Rect[]).map((p) => p.label)).toEqual(["11-02"]);
    const [stub] = m.placeholders as Rect[];
    expect(stub?.y).toBe(40);
    expect(stub?.h).toBe(4);
    // In the unknown row's own slot.
    const rects = barRects([0.001, 0, 0.003], 220, 44);
    expect(stub?.x).toBe(rects[1].x);
    expect(stub?.w).toBe(rects[1].w);
    expect((m.bars as Rect[]).some((b) => b.label === "11-02")).toBe(false);
  });

  test("a week with every value unknown still draws its days as placeholders", () => {
    const m = chartModel({
      kind: "bars",
      title: "Spend",
      rows: [
        { label: "a", value: null },
        { label: "b", value: null },
      ],
    });
    expect(m.bars).toEqual([]);
    expect(m.placeholders).toHaveLength(2);
    const shim = installDom();
    try {
      const fig = chart(m) as ShimNode;
      const svg = fig.children.find((c) => c.tag === "svg");
      expect(svg).toBeDefined();
      expect(svg?.children.filter((c) => c.attrs["class"] === "chart-unknown")).toHaveLength(2);
    } finally {
      shim.restore();
    }
  });

  test("a line chart has no placeholders", () => {
    const m = chartModel({ kind: "line", title: "x", rows: [{ label: "a", value: null }] });
    expect(m.placeholders).toEqual([]);
  });
});

type ShimNode = {
  tag: string;
  attrs: Record<string, string>;
  children: ShimNode[];
  textContent: string;
};

/** Just enough DOM for `chart()` to draw: elements, SVG elements and text nodes. */
class ShimElement {
  readonly attrs: Record<string, string> = {};
  readonly children: ShimElement[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  className = "";
  textContent = "";
  constructor(readonly tag: string) {}
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  addEventListener(): void {}
  appendChild(child: ShimElement): ShimElement {
    this.children.push(child);
    return child;
  }
}

function installDom(): { restore(): void } {
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g["document"], Node: g["Node"] };
  g["Node"] = ShimElement;
  g["document"] = {
    createElement: (tag: string) => new ShimElement(tag),
    createElementNS: (_ns: string, tag: string) => new ShimElement(tag),
    createTextNode: (value: string) => {
      const node = new ShimElement("#text");
      node.textContent = value;
      return node;
    },
  };
  return {
    restore() {
      g["document"] = saved.document;
      g["Node"] = saved.Node;
    },
  };
}
