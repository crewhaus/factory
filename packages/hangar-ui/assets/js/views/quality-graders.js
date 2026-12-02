/**
 * Quality › Graders: how each criterion is measured, and, where people labelled cases,
 * how far each grader agrees with them: "This is agreement, not accuracy." The agreement
 * report is the newest one `crewhaus graders test` kept; none says so and names the verb.
 * DOM by `createElement` and `textContent` only.
 */

import { el, emptyState, scrollRegion } from "../dom.js";
import { call } from "../v1.js";
import { QUALITY_COPY } from "./quality-models.js";

/**
 * A grader's agreement report in words, or why there is none. The report is the one
 * `crewhaus graders test` kept (eval-ops' `GraderTestReport`): `agreementRate` over the
 * `graded` cases, of `total` labelled ones; a case the grader errored or abstained on is
 * not graded, and is said so.
 */
export function agreementWords(body) {
  const report = body?.report;
  if (report === null || report === undefined)
    return String(body?.note ?? QUALITY_COPY.notMeasured);
  const graded = typeof report.graded === "number" ? report.graded : null;
  const total = typeof report.total === "number" ? report.total : null;
  if (graded === 0) {
    return `No labelled case could be graded. ${QUALITY_COPY.agreementNote}`;
  }
  const rate = typeof report.agreementRate === "number" ? report.agreementRate : null;
  const share = rate !== null ? `${Math.round(rate * 100)}%` : "an unknown share";
  const of = graded !== null ? ` of ${graded} labelled cases` : "";
  const missed =
    graded !== null && total !== null && total > graded
      ? ` ${total - graded} could not be graded.`
      : "";
  return `Agrees with people on ${share}${of}.${missed} ${QUALITY_COPY.agreementNote}`;
}

export async function renderGraders(root, ctx) {
  const params = { h: ctx.id };
  const read = await call("quality.criteria.list", { params });
  const graders = read.ok && Array.isArray(read.body?.graders) ? read.body.graders : [];
  const section = el("section", { class: "card", "aria-label": "Graders" }, [
    el("h2", { class: "card-title", text: "Graders" }),
  ]);
  root.appendChild(section);
  if (!read.ok) {
    section.appendChild(el("p", { role: "status", text: read.error.message }));
    return;
  }
  if (graders.length === 0) {
    section.appendChild(
      emptyState(read.body?.note ?? QUALITY_COPY.noCriteria, read.body?.verb ?? null),
    );
    return;
  }
  const rows = await Promise.all(
    graders.map(async (g) => {
      const agreement = await call("quality.agreement.get", {
        params: { ...params, grader: g.name },
      });
      return el("tr", null, [
        el("td", null, [el("code", { text: String(g.name) })]),
        el("td", { text: String(g.kind ?? "custom") }),
        el("td", { text: agreement.ok ? agreementWords(agreement.body) : agreement.error.message }),
      ]);
    }),
  );
  section.appendChild(
    scrollRegion(
      "Graders",
      el("table", { class: "table" }, [
        el("caption", { text: "How each check is measured" }),
        el("thead", null, [
          el("tr", null, [
            el("th", { scope: "col", text: "Grader" }),
            el("th", { scope: "col", text: "Kind" }),
            el("th", { scope: "col", text: "Agreement with people" }),
          ]),
        ]),
        el("tbody", null, rows),
      ]),
    ),
  );
  section.appendChild(
    el("p", { class: "muted cli-twin" }, [
      "CLI: ",
      el("code", { text: "crewhaus graders test --golden <golden-file>" }),
    ]),
  );
}
