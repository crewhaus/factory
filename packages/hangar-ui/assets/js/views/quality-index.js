/**
 * Quality › index: the Quality header, which answers "how do we know it is good?"
 * before any score (the criteria, the latest check, the health word, the proof line),
 * then the trends as a table with labelled breaks, then the change records, read only:
 * each with its state word, "Regressed: run <id>" with a link where a watch found one,
 * its held-out verdict, its check's cost and every next command as its exact CLI twin.
 *
 * Also the Overview card's quality line (`qualityLine`), from the harness's overview row
 * (`areas.quality`). DOM by `createElement` and `textContent` only.
 */

import { el, emptyState, scrollRegion, statusBadge } from "../dom.js";
import { hrefHarness } from "../router.js";
import { call } from "../v1.js";
import {
  QUALITY_COPY,
  changeRowModel,
  moveWords,
  overviewModel,
  trendRows,
} from "./quality-models.js";
import { findOutLine } from "./quality-proof.js";

function chip(tone, word) {
  return statusBadge(tone, word);
}

function twinList(commands) {
  if (commands.length === 0) return null;
  return el(
    "ul",
    { class: "cli-twins", "aria-label": "Next commands" },
    commands.map((c) => el("li", null, [el("code", { text: c })])),
  );
}

/** One change row: its word, its regression with a link to the run, and its commands. */
export function changeRow(line, harness) {
  const m = changeRowModel(line);
  return el("li", { class: "quality-change" }, [
    el("p", null, [el("code", { text: m.id }), " ", chip(m.tone, m.word)]),
    m.regressed !== null
      ? el("p", null, [
          el("a", {
            href: hrefHarness(harness, "quality", "results", m.regressedRun),
            text: m.regressed,
          }),
        ])
      : null,
    m.holdout !== null ? el("p", null, [chip(m.holdout.tone, m.holdout.word)]) : null,
    m.cost !== null ? el("p", { class: "muted", text: m.cost }) : null,
    twinList(m.next),
  ]);
}

function trendsTable(series) {
  const rows = trendRows(series);
  const table = el("table", { class: "table" }, [
    el("caption", { text: `Runs of ${String(series?.dataset ?? "")}, oldest first` }),
    el("thead", null, [
      el("tr", null, [
        el("th", { scope: "col", text: "Run" }),
        el("th", { scope: "col", text: "Pass rate" }),
        el("th", { scope: "col", text: "Counted" }),
      ]),
    ]),
    el(
      "tbody",
      null,
      rows.flatMap((r) => [
        r.breakBefore !== null
          ? el("tr", { class: "trend-break" }, [el("td", { colspan: "3", text: r.breakBefore })])
          : null,
        el("tr", { class: r.hollow ? "trend-hollow" : "" }, [
          el("td", null, [el("code", { text: r.runId })]),
          el("td", { text: r.passRate }),
          el("td", { text: r.words }),
        ]),
      ]),
    ),
  ]);
  return scrollRegion(`Trend for ${String(series?.dataset ?? "")}`, table);
}

/** The baseline moves an agent's tool made, each with whether its receipt is written. */
function movesList(moves) {
  return el("section", { class: "card", "aria-label": "Baseline moves" }, [
    el("h3", { class: "card-title", text: "Baseline moves by an agent's tool" }),
    el(
      "ul",
      { class: "quality-moves" },
      moves.map((move) => {
        const m = moveWords(move);
        return el("li", null, [
          chip(m.tone, m.chip),
          " ",
          m.words,
          m.receipt !== null
            ? el("span", { class: "muted" }, [" · receipt ", el("code", { text: m.receipt })])
            : null,
        ]);
      }),
    ),
  ]);
}

/** The Quality section's index: the header, the trends and the change records. */
export async function renderQualityIndex(root, ctx) {
  const params = { h: ctx.id };
  const [overview, trends] = await Promise.all([
    call("quality.overview.get", { params }),
    call("quality.trends.get", { params }),
  ]);
  const m = overviewModel(overview.ok ? overview.body : null, overview.error?.message);
  const heading = el("h2", { class: "card-title", tabindex: "-1", text: "Quality" });
  const header = el("section", { class: "card quality-header", "aria-label": "Quality" }, [
    heading,
  ]);
  root.appendChild(header);
  if (m.state === "error") {
    header.appendChild(el("p", { role: "status", text: m.words }));
    return;
  }
  // `append` would draw a null as the word "null": only the lines this harness has.
  header.append(
    ...[
      el("p", { class: "muted", text: QUALITY_COPY.question }),
      el("p", { text: m.criteria }),
      el("p", null, [chip(m.health.tone, m.health.word), " ", m.latest]),
      m.stale !== null ? el("p", { class: "muted", text: m.stale }) : null,
      m.proof !== null ? el("p", { class: "muted", text: m.proof }) : null,
      m.proofVerb !== null ? findOutLine(m.proofVerb) : null,
      m.badge !== null ? el("p", null, [chip(m.badge.tone, m.badge.word)]) : null,
    ].filter((line) => line !== null),
  );
  if (m.state === "empty")
    header.appendChild(emptyState(m.note ?? QUALITY_COPY.notMeasured, m.verb));
  // Trends: one table per lineage, the table being the chart's text alternative.
  const series = trends.ok && Array.isArray(trends.body?.series) ? trends.body.series : [];
  if (series.length > 0) {
    root.appendChild(
      el("section", { class: "card", "aria-label": "Trends" }, [
        el("h3", { class: "card-title", text: "Trends" }),
        ...series.map(trendsTable),
      ]),
    );
  }
  // An agent's baseline moves, beside the trends a person reads re-anchors in.
  const moves = trends.ok && Array.isArray(trends.body?.moves) ? trends.body.moves : [];
  if (moves.length > 0) root.appendChild(movesList(moves));
  const changes = el("section", { class: "card", "aria-label": "Changes" }, [
    el("h3", { class: "card-title", text: "Changes" }),
  ]);
  const list = await call("quality.changes.list", { params });
  const lines = list.ok && Array.isArray(list.body?.changes) ? list.body.changes : [];
  changes.appendChild(
    lines.length === 0
      ? emptyState(
          list.ok ? (list.body?.note ?? QUALITY_COPY.changesEmpty) : list.error.message,
          null,
        )
      : el(
          "ul",
          { class: "quality-changes" },
          lines.map((line) => changeRow(line, ctx.id)),
        ),
  );
  root.appendChild(changes);
}

/** The Overview card's quality line, from the harness's overview row. */
export async function qualityLine(ctx) {
  const read = await call("harnesses.get", { params: { h: ctx.id } });
  const summary = read.ok ? read.body?.areas?.quality?.quality : null;
  if (summary === null || summary === undefined) return el("span", { hidden: true });
  const m = overviewModel({ health: summary.health, latest: [], changes: [], criteria: null });
  const words =
    typeof summary.passed === "number"
      ? `${summary.passed} passed${typeof summary.failed === "number" ? ` · ${summary.failed} failed` : ""}`
      : QUALITY_COPY.notMeasured;
  return el("section", { class: "card ov-card", "aria-label": "Quality health" }, [
    el("h3", { class: "card-title", text: "Quality health" }),
    el("p", null, [chip(m.health.tone, m.health.word), " ", words]),
    el("a", { href: hrefHarness(ctx.id, "quality"), text: "Review quality" }),
  ]);
}
