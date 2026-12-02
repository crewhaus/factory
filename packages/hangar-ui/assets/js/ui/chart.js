/**
 * Charts a screen reader can read. The picture is decoration (`aria-hidden`
 * SVG); the data is the `<figcaption>` summary sentence and a data table in
 * a `<details>` beside it. A value the console could not obtain is
 * "unknown": it gets no bar, only a dashed placeholder at the baseline in its
 * slot, and it never reads as zero; a chart whose every value is unknown still
 * draws its placeholders. A value with an unknown part (`unknownPart: true`, a
 * day whose spend includes calls with no price) keeps its bar, marked with a
 * dashed cap that always sits wholly above the bar: when any value has an
 * unknown part, the bars are drawn into a frame `MARK_H + 1` shorter, at its
 * foot, leaving the cap its headroom. With no such value the geometry is
 * unchanged.
 *
 * {@link chartModel} decides everything and is pure, so the summary, the
 * table and the "unknown" rule are unit tests. The geometry comes from the
 * same helpers the screens used before (`barRects`, `sparklinePath` in
 * `util.js`, `trendBars` in the Advisor), so their pins still hold.
 */

import { el, svgEl } from "../dom.js";
import { barRects, sparklinePath } from "../util.js";

/** The text a missing value shows. */
export const UNKNOWN = "unknown";

const isKnown = (value) => typeof value === "number" && Number.isFinite(value);

/** The height of a dashed cap or placeholder; a cap sits one unit above its bar. */
const MARK_H = 4;
/** The gap between bar slots, as `barRects` draws them. */
const GAP = 3;
const round = (x) => Math.round(x * 100) / 100;

/**
 * `{ kind: "bars" | "line", title, rows: [{ label, value, unknownPart? }],
 *    format, scale, noun, width, height }` → the chart's model.
 *
 *   format(value) — how a value reads (default: String)
 *   scale         — `"relative"` (bars against the largest, the default) or
 *                   `"rate"` (a 0–1 value is its own height)
 *   noun          — what one row is ("day", "run"), for the summary
 *
 * Returns { kind, title, summary, rows: [{ label, text, known }], bars,
 * marks, placeholders, path, width, height }. `bars` holds one rect per KNOWN
 * value only; `marks` holds one dashed cap per bar whose value has an unknown
 * part, with `mark.y + mark.h <= bar.y`; `placeholders` holds one dashed stub
 * at the baseline per UNKNOWN value of a `bars` chart.
 */
export function chartModel(opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  const kind = o.kind === "line" ? "line" : "bars";
  const title = String(o.title ?? "Chart");
  const format = typeof o.format === "function" ? o.format : (v) => String(v);
  const noun = typeof o.noun === "string" && o.noun !== "" ? o.noun : "value";
  const width = Number.isFinite(o.width) ? Number(o.width) : 220;
  const height = Number.isFinite(o.height) ? Number(o.height) : 44;
  const input = Array.isArray(o.rows) ? o.rows : [];
  const rows = input.map((row) => {
    const value = isKnown(row?.value) ? row.value : null;
    const partial = value !== null && row?.unknownPart === true;
    return {
      label: String(row?.label ?? ""),
      value,
      known: value !== null,
      partial,
      text: value === null ? UNKNOWN : partial ? `${format(value)} + ${UNKNOWN}` : format(value),
    };
  });
  const known = rows.filter((row) => row.known);

  let summary;
  if (rows.length === 0) summary = `${title}: nothing recorded yet.`;
  else if (known.length === 0) {
    summary = `${title}: ${rows.length} ${plural(noun, rows.length)}, every value unknown.`;
  } else {
    const values = known.map((row) => row.value);
    const lowest = Math.min(...values);
    const highest = Math.max(...values);
    const latest = rows[rows.length - 1];
    const range =
      lowest === highest
        ? `each ${format(lowest)}`
        : `lowest ${format(lowest)}, highest ${format(highest)}`;
    const unknown = rows.length - known.length;
    const unknownNote = unknown > 0 ? ` ${unknown} ${plural(noun, unknown)} unknown.` : "";
    const partial = rows.filter((row) => row.partial).length;
    const partialNote = partial > 0 ? ` ${partial} ${plural(noun, partial)} partly unknown.` : "";
    summary = `${title}: ${rows.length} ${plural(noun, rows.length)}, ${range}, latest ${latest.text}.${unknownNote}${partialNote}`;
  }

  let bars = [];
  let placeholders = [];
  let path = "";
  if (kind === "bars") {
    // Headroom for the caps: bars fill a frame MARK_H + 1 shorter, at its foot.
    const headroom = rows.some((row) => row.partial) ? MARK_H + 1 : 0;
    const frame = height - headroom;
    const n = rows.length;
    const barW = n === 0 ? 0 : (width - GAP * (n - 1)) / n;
    if (o.scale === "rate") {
      bars = rows.flatMap((row, i) => {
        if (!row.known) return [];
        const h = Math.max(0.05, Math.min(1, row.value)) * (frame - 1);
        return [
          {
            x: round(i * (barW + GAP)),
            y: round(headroom + frame - h),
            w: round(barW),
            h: round(h),
            label: row.label,
          },
        ];
      });
    } else {
      const rects = barRects(
        rows.map((row) => (row.known ? row.value : 0)),
        width,
        frame,
        GAP,
      );
      bars = rects.flatMap((rect, i) =>
        rows[i].known ? [{ ...rect, y: round(rect.y + headroom), label: rows[i].label }] : [],
      );
    }
    // An unknown value draws a dashed stub at the baseline in its slot: the day
    // is there, its value is not, and it never reads as a $0 bar.
    placeholders = rows.flatMap((row, i) =>
      row.known
        ? []
        : [
            {
              x: round(i * (barW + GAP)),
              y: height - MARK_H,
              w: round(barW),
              h: MARK_H,
              label: row.label,
            },
          ],
    );
  } else {
    path = sparklinePath(
      known.map((row) => row.value),
      width,
      height,
    );
  }
  // A dashed cap over each bar whose value has an unknown part, so a partly
  // unknown day never looks like a whole one (its text says "+ unknown").
  const partialLabels = new Set(rows.filter((row) => row.partial).map((row) => row.label));
  const marks = bars
    .filter((bar) => partialLabels.has(bar.label))
    .map((bar) => ({
      x: bar.x,
      y: round(bar.y - MARK_H - 1),
      w: bar.w,
      h: MARK_H,
      label: bar.label,
    }));
  return { kind, title, summary, rows, bars, marks, placeholders, path, width, height };
}

function plural(noun, n) {
  return n === 1 ? noun : `${noun}s`;
}

/**
 * Draw a model: `<figure class="chart">`, the hidden picture, the summary as
 * the caption, and the data table folded beneath it.
 */
export function chart(model, opts = {}) {
  const m = model && typeof model === "object" ? model : chartModel({});
  const picture =
    m.kind === "line"
      ? m.path === ""
        ? null
        : svgEl(
            "svg",
            {
              class: "chart-line",
              viewBox: `0 0 ${m.width} ${m.height}`,
              "aria-hidden": "true",
              focusable: "false",
            },
            [svgEl("path", { d: m.path, "stroke-width": "2" })],
          )
      : m.bars.length === 0 && (!Array.isArray(m.placeholders) || m.placeholders.length === 0)
        ? null
        : svgEl(
            "svg",
            {
              class: "chart-bars",
              viewBox: `0 0 ${m.width} ${m.height}`,
              "aria-hidden": "true",
              focusable: "false",
            },
            [
              ...m.bars.map((b) =>
                svgEl("rect", { x: b.x, y: b.y, width: b.w, height: b.h, rx: "1" }),
              ),
              ...[
                ...(Array.isArray(m.marks) ? m.marks : []),
                ...(Array.isArray(m.placeholders) ? m.placeholders : []),
              ].map((b) =>
                svgEl("rect", {
                  class: "chart-unknown",
                  x: b.x,
                  y: b.y,
                  width: b.w,
                  height: b.h,
                }),
              ),
            ],
          );
  const labelHead = typeof opts.labelHead === "string" ? opts.labelHead : "When";
  const valueHead = typeof opts.valueHead === "string" ? opts.valueHead : "Value";
  const table =
    m.rows.length === 0
      ? null
      : el("details", { class: "chart-data" }, [
          el("summary", { text: "Data table" }),
          el("table", null, [
            el("caption", { class: "sr-only", text: m.title }),
            el("thead", null, [
              el("tr", null, [
                el("th", { scope: "col", text: labelHead }),
                el("th", { scope: "col", class: "num", text: valueHead }),
              ]),
            ]),
            el(
              "tbody",
              null,
              m.rows.map((row) =>
                el("tr", null, [
                  el("td", { text: row.label }),
                  el("td", { class: "num", text: row.text }),
                ]),
              ),
            ),
          ]),
        ]);
  return el("figure", { class: "chart" }, [
    picture,
    el("figcaption", { class: "chart-caption", text: m.summary }),
    table,
  ]);
}
