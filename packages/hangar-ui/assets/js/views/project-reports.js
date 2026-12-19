/**
 * Work › Reports: the project's weekly reports, newest week first, and one report's page
 * (`#/h/<id>/work/reports/<week>`).
 *
 * The harness writes a report with its own tool; Home shows what it stored and writes
 * nothing. A section is either CrewHaus's, made from the harness's records, where each claim
 * links to what it is about, or the harness's own words, in a region of their own that says
 * nobody checked them. A link is drawn only for a kind of object Home opens.
 *
 * The models are pure, so the tests read them without a DOM; DOM by `createElement` and
 * `textContent` only, so a report's words are always text.
 */

import { clear, el, skeleton } from "../dom.js";
import { inspectKind } from "../inspect/kinds.js";
import { hrefHarness, hrefInspect, refShape } from "../router.js";
import { emptyFor } from "../ui/empty.js";
import { call } from "../v1.js";
import { cliTwin } from "./control.js";
import { dayWords, livePage } from "./project-live.js";

/** The words the screen says, in one place. */
export const REPORTS_COPY = Object.freeze({
  title: "Reports",
  back: "Back to reports",
  noContent: "You can see this harness but not what its reports say. Ask an owner for access.",
  noLinks: "Links are added when the harness writes this report again.",
  harness: "Written by the harness",
  unchecked: "The harness wrote this. CrewHaus did not check it.",
  changed: "Reports changed.",
  show: "Show them",
  updated: "Reports updated.",
  missing: "There is no such week.",
});

const WEEK_RE = /^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])$/;
const listOf = (value) => (Array.isArray(value) ? value : []);
const text = (value) => (typeof value === "string" && value !== "" ? value : null);

/** The Monday an ISO week starts on, as an ISO date; null for what is no week. */
export function mondayOf(week) {
  if (typeof week !== "string" || !WEEK_RE.test(week)) return null;
  const year = Number(week.slice(0, 4));
  // The fourth of January is always in week 1.
  const fourth = Date.UTC(year, 0, 4);
  const monday = fourth - ((new Date(fourth).getUTCDay() + 6) % 7) * 86_400_000;
  return new Date(monday + (Number(week.slice(6)) - 1) * 7 * 86_400_000).toISOString();
}

/** "Week of 23 November 2026", or the week's own name when it is none. */
export function weekWords(week) {
  const monday = mondayOf(week);
  return monday === null ? String(week ?? "") : `Week of ${dayWords(monday)}`;
}

/** The list, from `project.reports.list`: newest week first. */
export function reportsModel(answer, hrn) {
  const weeks = listOf(answer?.items)
    .map((row) => String(row?.week ?? ""))
    .filter((week) => WEEK_RE.test(week))
    .sort()
    .reverse();
  return {
    rows: weeks.map((week) => ({
      week,
      label: weekWords(week),
      href: hrefHarness(hrn, "work", "reports", week),
    })),
    empty:
      weeks.length > 0
        ? null
        : {
            cause: "no-data",
            message: "No report written yet.",
            detail:
              "The harness writes one each week with its report tool. This command shows what it would say now.",
          },
    verb: weeks.length > 0 ? null : text(answer?.verb),
  };
}

/** A claim's link: its address and the name of what it opens, or null for what Home opens not. */
export function claimLink(ref, hrn) {
  if (inspectKind(ref?.kind) === null) return null;
  const path = `${ref?.scope === "home" ? "home" : hrn}/${ref.kind}/${ref?.id}`;
  if (refShape(path) === null) return null;
  return { href: hrefInspect(path), label: text(ref?.label) ?? inspectKind(ref.kind).noun };
}

/** One report's page, from `project.reports.get`. */
export function reportModel(answer, hrn) {
  const sections = Array.isArray(answer?.sections)
    ? answer.sections.map((s) => ({
        id: String(s?.id ?? ""),
        heading: String(s?.heading ?? ""),
        harness: s?.by === "harness",
        lines: listOf(s?.lines).map((line) => ({
          text: String(line?.text ?? ""),
          links: listOf(line?.refs)
            .map((ref) => claimLink(ref, hrn))
            .filter((link) => link !== null),
        })),
      }))
    : null;
  return {
    heading: weekWords(answer?.week),
    present: answer?.present === true,
    note: text(answer?.note),
    verb: text(answer?.verb),
    usage: text(answer?.usage?.note),
    hidden: listOf(answer?.hidden).includes("content"),
    sections,
    // A report stored as text has no links; it is shown as it was written.
    plain: sections === null ? text(answer?.text) : null,
  };
}

/** Whether an event can change what these pages show. */
export function reportsWant(event) {
  return event === "project.report";
}

function errorFor(answer) {
  return emptyFor({
    cause: answer.status === 403 ? "no-access" : "connection-failed",
    subject: "Home",
    ...(text(answer.error?.message) !== null ? { detail: answer.error.message } : {}),
  });
}

/** What to draw; a read that failed once the page is drawn changes nothing. */
function reader(id, params) {
  let drawn = false;
  return async () => {
    const answer = await call(id, { params });
    if (!answer.ok && drawn) return null;
    drawn = true;
    return answer;
  };
}

function drawReports(host, answer, ctx) {
  if (!answer.ok) {
    host.appendChild(errorFor(answer));
    return;
  }
  const model = reportsModel(answer.body, ctx.id);
  if (model.empty !== null) {
    host.appendChild(emptyFor(model.empty));
    if (model.verb !== null) host.appendChild(cliTwin(model.verb));
    return;
  }
  host.appendChild(
    el(
      "ul",
      { class: "project-rows" },
      model.rows.map((row) =>
        el("li", { class: "project-row" }, [
          el("a", { href: row.href, text: row.label }),
          el("span", { class: "muted", text: ` · ${row.week}` }),
        ]),
      ),
    ),
  );
}

function claim(line) {
  return el("li", {}, [
    line.text,
    ...line.links.flatMap((link) => [" ", el("a", { href: link.href, text: link.label })]),
  ]);
}

function reportSection(section) {
  const id = `report-${section.id}`;
  const list = el("ul", {}, section.lines.map(claim));
  if (!section.harness) {
    return el("section", { class: "project-part work-text", "aria-labelledby": id }, [
      el("h3", { id, text: section.heading }),
      list,
    ]);
  }
  return el("section", { class: "project-part project-quote work-text", "aria-labelledby": id }, [
    el("h3", { id, text: REPORTS_COPY.harness }),
    el("p", { class: "muted", text: REPORTS_COPY.unchecked }),
    el(
      "blockquote",
      {},
      section.lines.map((line) => el("p", { text: line.text })),
    ),
  ]);
}

function drawReport(host, answer, ctx) {
  if (!answer.ok) {
    host.appendChild(errorFor(answer));
    return;
  }
  const model = reportModel(answer.body, ctx.id);
  if (!model.present) {
    host.appendChild(el("p", { text: `${model.note ?? REPORTS_COPY.missing}` }));
    if (model.verb !== null) host.appendChild(cliTwin(model.verb));
    return;
  }
  if (model.usage !== null) {
    host.appendChild(el("p", { class: "muted", text: `${model.usage}.` }));
  }
  if (model.hidden) {
    host.appendChild(el("p", { class: "muted", text: REPORTS_COPY.noContent }));
    return;
  }
  if (model.sections !== null) {
    for (const section of model.sections) host.appendChild(reportSection(section));
    return;
  }
  host.appendChild(el("p", { class: "muted", text: REPORTS_COPY.noLinks }));
  if (model.plain !== null) host.appendChild(el("div", { class: "prewrap", text: model.plain }));
}

export async function renderReports(root, ctx) {
  const week = ctx?.route?.week;
  clear(root);
  const one = typeof week === "string";
  if (one) {
    root.appendChild(
      el("div", { class: "crumb-line" }, [
        el("a", { href: hrefHarness(ctx.id, "work", "reports"), text: REPORTS_COPY.back }),
      ]),
    );
  }
  if (one && !WEEK_RE.test(week)) {
    root.appendChild(el("p", { text: REPORTS_COPY.missing }));
    return undefined;
  }
  const heading = el("h2", { tabindex: "-1", text: one ? weekWords(week) : REPORTS_COPY.title });
  const body = el("div", { class: "project-page" }, [skeleton(4)]);
  root.append(heading, body);
  const page = livePage({
    ctx,
    heading,
    body,
    wants: reportsWant,
    words: REPORTS_COPY,
    read: one
      ? reader("project.reports.get", { h: ctx.id, week })
      : reader("project.reports.list", { h: ctx.id }),
    draw: one
      ? (host, answer) => drawReport(host, answer, ctx)
      : (host, answer) => drawReports(host, answer, ctx),
  });
  await page.show();
  return undefined;
}
