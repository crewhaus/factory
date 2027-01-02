/**
 * Evals tab — run history, one run's per-sample table (pass/fail filter),
 * and one sample's grades + transcript excerpt. Partial runs render
 * deflated (badged, never chartable as regressions); replayed runs are
 * badged not-live; the baseline run carries a star.
 */

import { api } from "../api.js";
import { clear, dot, el, emptyState, jsonPre, scrollRegion, skeleton, toast } from "../dom.js";
import { actionBar } from "../inspect/actions.js";
import { hrefHarness } from "../router.js";
import {
  fmtRelativeTime,
  fmtUsd,
  measuredNothing,
  notMeasuredCopy,
  passRateWord,
} from "../util.js";
import { actionTwin } from "./control.js";
import { QUALITY_COPY } from "./quality-models.js";

export async function renderEvals(root, ctx) {
  if (ctx.route.runId !== undefined && ctx.route.sampleId !== undefined) {
    await renderSample(root, ctx, ctx.route.runId, ctx.route.sampleId);
    return;
  }
  if (ctx.route.runId !== undefined) {
    await renderRun(root, ctx, ctx.route.runId);
    return;
  }
  await renderHistory(root, ctx);
}

function runsOf(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.runs)) return data.runs;
  return [];
}

async function renderHistory(root, ctx) {
  clear(root).appendChild(skeleton(6));
  const data = await api.evals(ctx.id);
  drawHistory(root, ctx, data, () => renderHistory(root, ctx));
}

/** The history table, drawn from one `evals` payload. */
export function drawHistory(root, ctx, data, reload) {
  clear(root);
  const runs = runsOf(data);
  if (runs.length === 0) {
    const copy = notMeasuredCopy(data);
    root.appendChild(emptyState(copy.message, copy.verb));
    return;
  }
  // The runs were readable but the pin file was not: say so above the table.
  if (typeof data?.unreadable === "string") {
    root.appendChild(el("p", { class: "muted", text: data.unreadable }));
  }
  // Baselines are keyed `<spec>::<dataset>` → the pinned run; star any run
  // that IS a pinned baseline.
  const baselines = data?.baselines && typeof data.baselines === "object" ? data.baselines : {};
  const baselineRunIds = new Set(
    Object.values(baselines)
      .map((b) => (b && typeof b === "object" ? b.runId : null))
      .filter((id) => typeof id === "string"),
  );
  const nowMs = Date.now();
  const tbody = el("tbody");
  for (const run of runs) {
    const runId = String(run.runId ?? run.id ?? "");
    const partial = run.partial === true;
    const flaky = run.flaky === true || (typeof run.flakyCount === "number" && run.flakyCount > 0);
    tbody.appendChild(
      el("tr", { class: partial ? "deflated" : null }, [
        el("td", { text: fmtRelativeTime(run.ts ?? run.at ?? null, nowMs) }),
        el("td", null, [
          baselineRunIds.has(runId)
            ? el("span", { class: "baseline-star", title: "baseline run", text: "★ " })
            : null,
          el("a", {
            class: "mono name-link",
            href: hrefHarness(ctx.id, "evals", runId),
            text: runId || "(run)",
          }),
          /^run_[0-9a-f]{16}$/.test(runId)
            ? actionBar({
                ref: `${ctx.id}/evalrun/${runId}`,
                label: `evaluation run ${runId}`,
                ...(typeof ctx.dir === "string" && ctx.dir !== "" ? { dir: ctx.dir } : {}),
                operation: {
                  id: "exports.evalResults",
                  params: { h: ctx.id, run: runId },
                  query: { format: "csv" },
                },
                exports: { evalRun: runId },
              })
            : null,
        ]),
        el("td", { class: "mono", text: String(run.datasetName ?? run.dataset ?? "—") }),
        el("td", null, [passDot(run)]),
        el("td", { class: "num", text: meanScoreWord(run) }),
        el("td", {
          class: "num",
          text: fmtUsd(typeof run.costUsd === "number" ? run.costUsd : null),
        }),
        el("td", { class: "cell-caps" }, [
          flaky ? el("span", { class: "chip chip-warn", text: "flaky" }) : null,
          partial ? el("span", { class: "chip chip-warn", text: "partial" }) : null,
          run.replayed === true ? el("span", { class: "chip", text: "replayed" }) : null,
        ]),
        el("td", { class: "cell-edit" }, [
          baselineCell(ctx.id, run, runId, baselineRunIds.has(runId), ctx.dir ?? "", reload),
        ]),
      ]),
    );
  }
  root.appendChild(
    scrollRegion("Eval runs", [
      el("table", { class: "fleet" }, [
        el(
          "thead",
          null,
          el(
            "tr",
            null,
            ["When", "Run", "Dataset", "Pass rate", "Mean score", "Cost", "Flags", "Baseline"].map(
              (h) => el("th", { text: h }),
            ),
          ),
        ),
        tbody,
      ]),
    ]),
  );
}

/**
 * Re-pin the eval baseline to this run. The baseline key is
 * `(specName, datasetName)` BY DESIGN — that is what keeps a spec edit gated
 * against the same measurement — so the server copies both off the run's own
 * index entry and this button only names the run.
 *
 * A run that cannot be a baseline gets the reason as visible text and no button:
 * a tooltip would be out of reach from a keyboard.
 */
export function baselineCell(harnessId, run, runId, isBaseline, dir, reload) {
  if (isBaseline) return el("span", { class: "chip chip-group", text: "baseline" });
  if (typeof run.pinRefusal === "string") {
    return el("span", { class: "muted gated-why", text: run.pinRefusal });
  }
  const btn = el("button", {
    class: "btn btn-ghost",
    type: "button",
    text: "Pin baseline",
    title: "make this run the gate every future run is compared against",
  });
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      await api.pinBaseline(harnessId, runId);
    } catch (err) {
      btn.disabled = false;
      toast(`Re-pin failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    toast("Baseline re-pinned", "info");
    reload();
  });
  return el("div", { class: "job-action" }, [btn, actionTwin("baseline", { dir, runId })]);
}

async function renderRun(root, ctx, runId) {
  clear(root).appendChild(skeleton(6));
  const data = await api.evalRun(ctx.id, runId);
  drawRun(root, ctx, runId, data);
}

/** The sample filters: a verdict falls in exactly one besides "all". */
export const SAMPLE_FILTERS = [
  { id: "all", label: "all", verdicts: null, none: "No per-sample results recorded for this run." },
  { id: "pass", label: "pass", verdicts: ["pass"], none: "No case in this run passed." },
  {
    id: "fail",
    label: "fail",
    verdicts: ["fail", "error"],
    none: "No case in this run failed or errored.",
  },
  {
    id: "other",
    label: "no verdict",
    verdicts: ["abstained", "not_measured", "skipped", "observing", "canary", "unknown"],
    none: "Every case in this run has a verdict.",
  },
];

/** The rows one filter shows. */
export function filterRows(rows, filterId) {
  const filter = SAMPLE_FILTERS.find((f) => f.id === filterId);
  if (filter === undefined || filter.verdicts === null) return rows;
  return rows.filter((r) => filter.verdicts.includes(r.verdict));
}

/** What one filter found, in words: the count, or the reason there is nothing. */
export function filterOutcome(rows, filterId) {
  const shown = filterRows(rows, filterId).length;
  if (shown > 0) return `${shown} of ${rows.length} cases shown`;
  const chosen = SAMPLE_FILTERS.find((f) => f.id === filterId);
  return chosen?.none ?? SAMPLE_FILTERS[0].none;
}

/**
 * The sentence an evals read answers in place of the words it left out, as a paragraph in
 * reading order; `null` when it left none out. The server says it, so every card says it alike.
 */
export function withheldNote(data) {
  const note = data?.withheld?.note;
  return typeof note === "string" && note !== ""
    ? el("p", { class: "muted content-withheld", text: note })
    : null;
}

/** One run, drawn from its `evalRun` payload: `stats` and `rows` are the
 *  server's join of `results.json`, the index row and the sample directories. */
export function drawRun(root, ctx, runId, data) {
  clear(root);
  root.appendChild(
    el("div", { class: "crumb-line" }, [
      el("a", { href: hrefHarness(ctx.id, "evals"), text: "← eval history" }),
      el("span", { class: "mono muted", text: runId }),
    ]),
  );
  if (data === null) {
    root.appendChild(emptyState("Nothing here yet — no run with that id"));
    return;
  }
  const stats = data.stats && typeof data.stats === "object" ? data.stats : {};
  root.appendChild(
    el("div", { class: "card" }, [
      el("div", { class: "mini-row" }, [
        miniStat("pass rate", passRateWord(stats)),
        miniStat("mean score", meanScoreWord(stats)),
        miniStat(
          "samples",
          typeof stats.sampleCount === "number" ? String(stats.sampleCount) : "—",
        ),
        miniStat("cost", fmtUsd(numOr(stats.costUsd))),
      ]),
      el("div", { class: "cell-caps" }, [
        stats.partial === true ? el("span", { class: "chip chip-warn", text: "partial" }) : null,
        stats.replayed === true ? el("span", { class: "chip", text: "replayed" }) : null,
        stats.flakyCount > 0 ? el("span", { class: "chip chip-warn", text: "flaky" }) : null,
      ]),
    ]),
  );

  const rows = Array.isArray(data.rows) ? data.rows : [];
  if (rows.length === 0) {
    root.appendChild(emptyState(SAMPLE_FILTERS[0].none));
    return;
  }
  const withheld = withheldNote(data);
  if (withheld !== null) root.appendChild(withheld);
  const known = rows.some((r) => r.verdict !== "unknown");

  let filter = "all";
  const listWrap = el("div");
  // Outside `listWrap`, so it outlives each redraw: a live region has to exist
  // before its text changes, or a screen reader hears nothing of the result.
  const status = el("p", { class: "muted", role: "status" });
  const drawList = () => {
    clear(listWrap);
    const visible = filterRows(rows, filter);
    status.textContent = filterOutcome(rows, filter);
    if (visible.length === 0) return;
    const tbody = el("tbody");
    for (const row of visible) {
      const sid = String(row.sampleId ?? "");
      tbody.appendChild(
        el("tr", null, [
          el("td", null, [
            typeof row.dir === "string"
              ? el("a", {
                  class: "mono name-link",
                  href: hrefHarness(ctx.id, "evals", runId, row.dir),
                  text: sid || "(sample)",
                })
              : el("span", { class: "mono", text: sid || "(sample)" }),
          ]),
          el("td", null, [
            verdictDot(row.verdict),
            row.flaky === true ? el("span", { class: "chip chip-warn", text: "flaky" }) : null,
            row.needsReview === true
              ? el("span", { class: "chip chip-warn", text: "needs a person" })
              : null,
          ]),
          el("td", { class: "num", text: fmtScore(row.score) }),
          el("td", { class: "muted", text: String(row.note ?? "") }),
        ]),
      );
    }
    listWrap.appendChild(
      scrollRegion("Samples", [
        el("table", { class: "fleet" }, [
          el(
            "thead",
            null,
            el(
              "tr",
              null,
              ["Sample", "Verdict", "Score", "Notes"].map((h) => el("th", { text: h })),
            ),
          ),
          tbody,
        ]),
      ]),
    );
  };
  if (known) {
    const filterBar = el(
      "div",
      { class: "filter-bar", role: "group", "aria-label": "sample filter" },
      SAMPLE_FILTERS.map((f) => {
        const btn = el("button", {
          class: "btn btn-ghost",
          type: "button",
          text: f.label,
          "aria-pressed": f.id === filter ? "true" : "false",
        });
        btn.addEventListener("click", () => {
          filter = f.id;
          for (const b of filterBar.querySelectorAll("button")) {
            b.classList.remove("active");
            b.setAttribute("aria-pressed", "false");
          }
          btn.classList.add("active");
          btn.setAttribute("aria-pressed", "true");
          drawList();
        });
        if (f.id === "all") btn.classList.add("active");
        return btn;
      }),
    );
    root.appendChild(filterBar);
    root.appendChild(status);
  }
  drawList();
  root.appendChild(listWrap);
}

async function renderSample(root, ctx, runId, sampleId) {
  clear(root).appendChild(skeleton(6));
  const data = await api.evalSample(ctx.id, runId, sampleId);
  drawSample(root, ctx, runId, sampleId, data);
}

/**
 * `grades.json` as the runner writes it: `overall` plus one `perGrader` entry
 * per grader. Anything else reads as no grades, never as a verdict.
 */
export function gradeRowsOf(grades) {
  const perGrader = Array.isArray(grades?.perGrader) ? grades.perGrader : [];
  return perGrader
    .filter((g) => g && typeof g === "object")
    .map((g) => ({
      name: String(g.name ?? "grader"),
      passed: g.passed,
      abstained: g.abstained === true,
      status: typeof g.status === "string" ? g.status : null,
      score: g.score,
      rationale: typeof g.rationale === "string" ? g.rationale : "",
    }));
}

/**
 * Why a sample's per-grader results are not its verdict. An errored case was
 * graded on no real output, and a canary has no right answer by construction, so
 * what those graders recorded must not read as a result.
 */
export const GRADES_DO_NOT_COUNT = {
  error: "This case errored, so these checks don't count.",
  canary: "This is a canary, a planted case with no right answer, so these checks don't count.",
};

/** A sample's headline verdict: the run's word for it, the same one the run page
 *  shows, else what its own grades record. */
export function sampleVerdict(data) {
  if (typeof data?.verdict === "string") return data.verdict;
  const overall = data?.grades?.overall;
  if (!overall || typeof overall !== "object") return null;
  return gradeVerdict(overall.passed, overall.abstained === true, overall.status);
}

/** Whether a recorded grade is one its check would have failed, had it been enforced. */
function wouldHaveFailed(grade) {
  return grade.status === "observing" && grade.passed === false && !grade.abstained;
}

/** Whether a recorded grade says its check found something wrong, enforced or not. */
function foundWrong(grade) {
  return (
    wouldHaveFailed(grade) || gradeVerdict(grade.passed, grade.abstained, grade.status) === "fail"
  );
}

/**
 * The criterion a check that found something wrong measures, as the line drawn beside it:
 * its title and the one way on, to change it where the caller can and to see it otherwise.
 * `null` when the answer can't tell (its note says why, once, for the whole case).
 */
function criterionLine(ctx, grade, criteria) {
  if (criteria?.state !== "current") return null;
  const bindings = Array.isArray(criteria.bindings) ? criteria.bindings : [];
  const bound = bindings.find((b) => b?.grader === grade.name);
  if (bound === undefined) return el("div", { class: "muted reason", text: "No criterion yet." });
  const title = String(bound.title ?? bound.id);
  const mayEdit = criteria.mayEdit === true;
  const words = mayEdit ? "Change this criterion" : "See this criterion";
  // To change it, the editor; to see it, its own row in the list.
  const query = `?criterion=${encodeURIComponent(String(bound.id))}${mayEdit ? "" : "&view=1"}`;
  return el("div", { class: "reason" }, [
    `Measures: ${title} `,
    el("a", {
      href: `${hrefHarness(ctx.id, "quality", "criteria")}${query}`,
      "aria-label": `${words}: ${title}`,
      text: words,
    }),
  ]);
}

/** One check's record on a case. `counts` is false on a case whose checks don't count. */
function gradeItem(ctx, grade, criteria, counts) {
  const verdict = gradeVerdict(grade.passed, grade.abstained, grade.status);
  // What a check that did not run recorded as its score is only a placeholder.
  const scored = verdict !== "skipped" && verdict !== "not_measured";
  return el("li", null, [
    counts ? verdictDot(verdict) : null,
    el("span", { text: ` ${grade.name}` }),
    counts && scored ? el("span", { class: "num muted", text: ` ${fmtScore(grade.score)}` }) : null,
    counts && verdict === "observing"
      ? el("div", {
          class: "reason",
          text: wouldHaveFailed(grade)
            ? `${QUALITY_COPY.observed} ${QUALITY_COPY.wouldHaveFailed}`
            : QUALITY_COPY.observed,
        })
      : null,
    grade.rationale ? el("div", { class: "muted reason", text: grade.rationale }) : null,
    counts && foundWrong(grade) ? criterionLine(ctx, grade, criteria) : null,
  ]);
}

/** Why no criterion can be told for a case whose checks found something wrong, or `null`. */
function criteriaNote(grades, criteria) {
  if (criteria === null || typeof criteria !== "object" || criteria.state === "current")
    return null;
  return typeof criteria.note === "string" && criteria.note !== "" && grades.some(foundWrong)
    ? el("p", { class: "muted", text: criteria.note })
    : null;
}

/** One sample, drawn from its `evalSample` payload. */
export function drawSample(root, ctx, runId, sampleId, data) {
  clear(root);
  root.appendChild(
    el("div", { class: "crumb-line" }, [
      el("a", { href: hrefHarness(ctx.id, "evals", runId), text: "← run" }),
      el("span", { class: "mono muted", text: `${runId} / ${sampleId}` }),
    ]),
  );
  if (data === null) {
    root.appendChild(emptyState("Nothing here yet — no sample with that id"));
    return;
  }
  const verdict = sampleVerdict(data);
  const grades = gradeRowsOf(data.grades);
  const doesNotCount =
    verdict !== null && Object.hasOwn(GRADES_DO_NOT_COUNT, verdict)
      ? GRADES_DO_NOT_COUNT[verdict]
      : null;
  const gradeCard = el("div", { class: "card case-grades" }, [
    el("h3", { class: "card-title" }, [
      el("span", { text: "Grades" }),
      verdict === null ? null : verdictDot(verdict),
    ]),
    typeof data.note === "string" && data.note !== ""
      ? el("p", { class: "muted", text: data.note })
      : null,
    doesNotCount !== null && grades.length > 0
      ? el("p", { class: "muted", text: doesNotCount })
      : null,
    grades.length === 0
      ? el("p", { class: "muted", text: "No grades recorded." })
      : el(
          "ul",
          { class: "check-list" },
          grades.map((g) => gradeItem(ctx, g, data.criteria, doesNotCount === null)),
        ),
    doesNotCount === null ? criteriaNote(grades, data.criteria ?? null) : null,
  ]);
  root.appendChild(gradeCard);

  const transcript = Array.isArray(data.transcript) ? data.transcript : [];
  const excerptCard = el("div", { class: "card" }, [
    el("h3", { class: "card-title" }, [
      el("span", { text: "Transcript" }),
      data.transcriptTruncated === true
        ? el("span", { class: "chip chip-warn", text: "truncated" })
        : null,
    ]),
  ]);
  if (transcript.length === 0) {
    excerptCard.appendChild(el("p", { class: "muted", text: "No transcript captured." }));
  } else {
    excerptCard.appendChild(jsonPre(transcript));
  }
  root.appendChild(excerptCard);
}

function miniStat(label, value) {
  return el("div", { class: "mini" }, [
    el("div", { class: "mini-num", text: value }),
    el("div", { class: "mini-label", text: label }),
  ]);
}

function numOr(v) {
  return typeof v === "number" ? v : null;
}

function fmtScore(v) {
  return typeof v === "number" && Number.isFinite(v) ? v.toFixed(2) : "—";
}

/** A run's mean score. With no verdict at all, the recorded figure is only the
 *  aggregate's default, and a bare zero would read as a measured score. */
export function meanScoreWord(run) {
  return measuredNothing(run) ? "—" : fmtScore(run?.meanScore);
}

/** The dot beside a run's pass rate. */
export function passDotState(run) {
  if (run?.partial === true) return "warn";
  if (measuredNothing(run) || typeof run?.passRate !== "number") return "unknown";
  return run.passRate >= 1 ? "ok" : "warn";
}

function passDot(run) {
  return dot(passDotState(run), passRateWord(run));
}

/** Every verdict's dot and its word. Status is never colour alone. */
export const VERDICT_FACES = {
  pass: { state: "ok", word: "pass" },
  fail: { state: "bad", word: "fail" },
  error: { state: "bad", word: "error" },
  abstained: { state: "warn", word: "needs a person" },
  not_measured: { state: "unknown", word: "not measured" },
  skipped: { state: "off", word: "skipped" },
  observing: { state: "off", word: "observing" },
  canary: { state: "off", word: "canary" },
  unknown: { state: "unknown", word: "no result" },
};

/** A sample verdict's face. Anything unrecognised has no result. */
export function verdictFace(verdict) {
  return Object.hasOwn(VERDICT_FACES, verdict) ? VERDICT_FACES[verdict] : VERDICT_FACES.unknown;
}

function verdictDot(verdict) {
  const face = verdictFace(verdict);
  return dot(face.state, face.word);
}

/** What a grade records in place of a verdict: its check observes, did not apply or did not run. */
const GRADE_STATUSES = ["observing", "skipped", "not_measured"];

/** One grader's verdict as `grades.json` records it: its status when it has one of its own. */
export function gradeVerdict(passed, abstained, status) {
  if (GRADE_STATUSES.includes(status)) return status;
  if (abstained === true) return "abstained";
  if (passed === true) return "pass";
  if (passed === false) return "fail";
  return "unknown";
}
