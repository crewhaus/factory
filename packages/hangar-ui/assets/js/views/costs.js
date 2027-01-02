/**
 * Costs tab — per-model spend table plus the 7-day bar mini-chart (inline
 * SVG, no chart lib). The route returns `{ id, costs }` where `costs` holds
 * integer USD-micros figures (`byModel`, zero-filled `days`, rolling
 * `spend7dUsdMicros`, `truncatedFiles`); dollars are derived client-side in
 * one place (`usdFromMicros`). Capped reads are flagged, never hidden.
 *
 * A call with no price has an unknown cost, never $0: a total that includes
 * one reads "$1.20 + unknown", and "Unknown: no price" when none of its calls
 * had one; a model reads "Unknown: no price" only when
 * every one of its calls had none, and "$1.20 + unknown (2 calls had no
 * price)" when only some did, naming `crewhaus models audit` either way; a
 * day whose calls were all unpriced gets a dashed placeholder and no bar (a
 * partly unpriced one gets a dashed cap and "+ unknown"). When a session log
 * was too long to read whole, more may have been spent: every amount says "at
 * least" and is rounded down, and the view says why. A sessions folder
 * outside the harness is unreadable, so its cost is unknown: the view says
 * so and what to move, never $0.
 */

import { api } from "../api.js";
import { clear, el, emptyState, scrollRegion, skeleton } from "../dom.js";
import { chart, chartModel } from "../ui/chart.js";
import { SESSIONS_UNREACHABLE, emptyFor } from "../ui/empty.js";
import { fmtCount, fmtUsd, usdFromMicros } from "../util.js";

/** What a model with no price shows in place of a cost. */
export const UNPRICED_COST = "Unknown: no price";

/** The verb that lists the models with no price, and where to add one. */
export const PRICE_AUDIT_VERB = "crewhaus models audit";

/** What a total shows when no amount was found in logs that were not read whole. */
export const PARTLY_READ_COST = "Unknown: logs not read in full";

/** Why the amounts of a view say "at least". */
export const PARTLY_READ_NOTE =
  "Some session logs are too long to read in full, so more may have been spent than is shown.";

/** Whether any session log behind a cost payload was too long to read whole. */
export function partlyRead(costs) {
  return typeof costs?.truncatedFiles === "number" && costs.truncatedFiles > 0;
}

/** The line under a total that includes calls with no price: what to do about it. */
export function addPriceLine() {
  return el("p", { class: "muted" }, [
    el("span", { text: "Some calls used a model with no price. Add a price: " }),
    el("code", { text: PRICE_AUDIT_VERB }),
  ]);
}

/** Calls were made and none of them had a price, so nothing is known about what they cost. */
export function nonePriced(unpricedCalls, calls) {
  return typeof calls === "number" && calls > 0 && (numOr(unpricedCalls) ?? 0) >= calls;
}

/** Nothing at all is known about a spend: no call had a price, or none was found in logs read in part. */
export function spendUnknown(micros, unpricedCalls, calls, inPart = false) {
  return (
    nonePriced(unpricedCalls, calls) ||
    (inPart && typeof micros === "number" && floorMicros(micros) <= 0)
  );
}

/** `micros` rounded down to what `fmtUsd` shows, so that an "at least" is never above it. */
function floorMicros(micros) {
  const step = micros >= 1_000_000_000 ? 1_000_000 : micros >= 10_000 ? 10_000 : 100;
  return Math.floor(micros / step) * step;
}

/** An amount in dollars, "at least" and rounded down when its logs were read only in part. */
function amountText(micros, inPart) {
  if (!inPart || typeof micros !== "number") return fmtUsd(usdFromMicros(micros));
  return `at least ${fmtUsd(usdFromMicros(floorMicros(micros)))}`;
}

/**
 * A dollar total over `calls` calls: "Unknown: no price" when none of them had a
 * price, "+ unknown" after the priced part when some had none, plain dollars when
 * every one did. Without `calls` the first cannot be told, and the total is a floor.
 * `inPart` (see {@link partlyRead}) makes the amount "at least $1.20".
 */
export function totalText(micros, unpricedCalls, calls, inPart = false) {
  if (nonePriced(unpricedCalls, calls)) return UNPRICED_COST;
  if (spendUnknown(micros, unpricedCalls, calls, inPart)) return PARTLY_READ_COST;
  const base = amountText(micros, inPart);
  return typeof unpricedCalls === "number" && unpricedCalls > 0 ? `${base} + unknown` : base;
}

/**
 * A model's cost cell, in words: "Unknown: no price" when every call had no
 * price, the priced amount "+ unknown (N calls had no price)" when some did,
 * plain dollars when none did. `inPart` as in {@link totalText}.
 */
export function modelCostText(row, inPart = false) {
  const calls = typeof row?.calls === "number" ? row.calls : 0;
  const n = typeof row?.unpricedCalls === "number" ? row.unpricedCalls : 0;
  if (n > 0 && n >= calls) return UNPRICED_COST;
  if (spendUnknown(row?.usdMicros, n, calls, inPart)) return PARTLY_READ_COST;
  const dollars = amountText(row?.usdMicros, inPart);
  if (n <= 0) return dollars;
  return `${dollars} + unknown (${n} call${n === 1 ? "" : "s"} had no price)`;
}

/** The empty state for a cost that cannot be read: the sessions folder is unreachable. */
export const COSTS_UNREACHABLE = Object.freeze({
  ...SESSIONS_UNREACHABLE,
  detail: "Its cost is unknown.",
});

/** One chart row per day: unknown when every call had no price, partly unknown when some did. */
export function dayRow(d) {
  const calls = typeof d?.calls === "number" ? d.calls : 0;
  const unpriced = typeof d?.unpricedCalls === "number" ? d.unpricedCalls : 0;
  const allUnknown = unpriced > 0 && unpriced >= calls;
  return {
    label: String(d?.day ?? ""),
    value: allUnknown ? null : usdFromMicros(d?.usdMicros),
    ...(unpriced > 0 && !allUnknown ? { unknownPart: true } : {}),
  };
}

export async function renderCosts(root, ctx) {
  clear(root).appendChild(skeleton(6));
  const data = await api.costs(ctx.id);
  clear(root);
  const costs = data?.costs && typeof data.costs === "object" ? data.costs : null;
  const models = Array.isArray(costs?.byModel) ? costs.byModel : [];
  const days = Array.isArray(costs?.days) ? costs.days : [];
  // Unobtainable is not zero: when the logs could not be read, the cost is unknown.
  if (costs !== null && typeof costs.unknown === "string" && costs.unknown !== "") {
    root.appendChild(emptyFor(COSTS_UNREACHABLE));
    return;
  }
  const inPart = partlyRead(costs);
  if (costs === null || (models.length === 0 && costs.calls === 0 && !inPart)) {
    root.appendChild(
      emptyState("No cost data yet. Cost tracking is on by default.", "crewhaus run crewhaus.yaml"),
    );
    return;
  }

  if (days.length > 0) {
    // A day with no figure is unknown: no bar, and never $0.
    const rows = days.slice(-7).map(dayRow);
    root.appendChild(
      el("div", { class: "card" }, [
        el("h3", { class: "card-title" }, [
          el("span", { text: "Last 7 days" }),
          el("span", {
            class: "muted card-sub",
            text: totalText(costs.spend7dUsdMicros, costs.unpricedCalls7d, costs.calls7d, inPart),
          }),
          inPart
            ? el("span", {
                class: "chip chip-warn",
                title: "some session logs hit the read cap — totals are floors, not lies",
                text: `${costs.truncatedFiles} capped file${costs.truncatedFiles === 1 ? "" : "s"}`,
              })
            : null,
        ]),
        chart(
          chartModel({
            kind: "bars",
            title: "Spend per day, last 7 days",
            rows,
            format: fmtUsd,
            noun: "day",
            width: 420,
            height: 64,
          }),
          { labelHead: "Day", valueHead: "Spend" },
        ),
        inPart ? el("p", { class: "muted", text: PARTLY_READ_NOTE }) : null,
      ]),
    );
  }

  if (models.length > 0) {
    const tbody = el("tbody");
    for (const m of models) {
      tbody.appendChild(
        el("tr", null, [
          el("td", { class: "mono", text: String(m.modelId ?? "?") }),
          el("td", { text: String(m.provider ?? "—") }),
          el("td", { class: "num", text: fmtCount(numOr(m.calls)) }),
          el("td", { class: "num", text: fmtCount(numOr(m.inputTokens)) }),
          el("td", { class: "num", text: fmtCount(numOr(m.outputTokens)) }),
          typeof m.unpricedCalls === "number" && m.unpricedCalls > 0
            ? el("td", { class: "num" }, [
                el("span", { text: modelCostText(m, inPart) }),
                el("span", { class: "muted", text: " · " }),
                el("code", { text: PRICE_AUDIT_VERB }),
              ])
            : el("td", { class: "num", text: modelCostText(m, inPart) }),
        ]),
      );
    }
    root.appendChild(
      scrollRegion("Spend by model", [
        el("table", { class: "fleet" }, [
          el(
            "thead",
            null,
            el(
              "tr",
              null,
              ["Model", "Provider", "Calls", "In tokens", "Out tokens", "Cost"].map((h) =>
                el("th", { text: h }),
              ),
            ),
          ),
          tbody,
        ]),
      ]),
    );
  }

  if (typeof costs.unpricedCalls === "number" && costs.unpricedCalls > 0) {
    root.appendChild(
      el("p", { class: "muted" }, [
        el("span", {
          text: `Total ${totalText(costs.totalUsdMicros, costs.unpricedCalls, costs.calls, inPart)}: ${fmtCount(costs.unpricedCalls)} call${costs.unpricedCalls === 1 ? "" : "s"} used a model with no price. Add a price, or see which models need one: `,
        }),
        el("code", { text: PRICE_AUDIT_VERB }),
      ]),
    );
  }
}

function numOr(v) {
  return typeof v === "number" ? v : null;
}
