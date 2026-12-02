/**
 * "Context used": what each model call of a run was given, one disclosure per call.
 * **Included** lists the instructions and other blocks by kind and size, the files,
 * the recalled items (one hidden for safety shows its rules, never its text), the
 * tools offered of those in the spec, and the model with its settings. **Available at
 * the time** says how many items were asked for and how many came back.
 *
 *   mountRunTab(content, ctx)   ctx: {harness, run, at?, signal, homeUrl}
 *
 * Every call is read, so "of <total>" counts the run's calls; `at` is a call's number,
 * or a model call's span (from the timeline): the call it names is opened.
 */

import { el } from "../../dom.js";
import { call } from "../../v1.js";
import { equivalentsButton, fill, gapList, refusalBlock } from "./common.js";
import { CONTEXT_CALL_RE, SPAN_RE, contextRows, gapLines, refusalWords } from "./models.js";

/** Which calls to read (always all of them) and which one to open: a number's or a span's. */
export function contextTarget(at) {
  if (typeof at === "string" && at !== "all" && CONTEXT_CALL_RE.test(at)) {
    return { call: "all", open: { call: Number(at) } };
  }
  if (typeof at === "string" && SPAN_RE.test(at)) return { call: "all", open: { span: at } };
  return { call: "all", open: null };
}

function callNode(row, open) {
  const included = el(
    "ul",
    { class: "it-included" },
    row.included.map((item) =>
      el("li", { class: item.hidden === true ? "it-hidden-item" : null }, [
        item.hidden === true ? el("strong", { text: `${item.label}: ` }) : null,
        el("span", { text: item.text }),
      ]),
    ),
  );
  return el("details", { class: "it-call", open: open ? true : null }, [
    el("summary", { text: row.title }),
    row.attempt !== null ? el("p", { class: "muted", text: row.attempt }) : null,
    row.onlyInstructions !== null ? el("p", { text: row.onlyInstructions }) : null,
    el("h4", { text: "Included" }),
    included,
    el("h4", { text: "Available at the time" }),
    row.available.length > 0
      ? el(
          "ul",
          null,
          row.available.map((line) => el("li", { text: line })),
        )
      : el("p", { class: "muted", text: "Not recorded." }),
    el("p", { class: "muted", text: row.now }),
  ]);
}

export async function mountRunTab(content, ctx) {
  const target = contextTarget(ctx.at);
  const answer = await call("inspect.context", {
    params: { run: ctx.run, call: target.call },
    query: { harness: ctx.harness },
  });
  if (ctx.signal.aborted) return;
  if (!answer.ok) {
    fill(content, refusalBlock(refusalWords(answer, { what: "this model call" })));
    return;
  }
  const rows = contextRows(answer.body, { read: target.call });
  const opens = (row, i) =>
    target.open === null
      ? rows.length === 1 || i === rows.length - 1
      : target.open.span !== undefined
        ? row.span === target.open.span
        : row.call === target.open.call;
  const nodes = rows.map((row, i) => callNode(row, opens(row, i)));
  fill(
    content,
    gapList(gapLines(answer.body?.gaps)),
    rows.length === 0
      ? el("p", { text: "No model call of this run recorded what it was given." })
      : el("div", { class: "it-calls" }, nodes),
    el("div", { class: "it-actions" }, [
      equivalentsButton({
        op: "inspect.context",
        params: { run: ctx.run, call: target.call, h: ctx.harness },
        query: { harness: ctx.harness },
        homeUrl: ctx.homeUrl,
      }),
    ]),
  );
  const opened = nodes.find((node) => node.open);
  if (opened !== undefined && target.open !== null) {
    opened.scrollIntoView?.({ block: "start" });
    opened.querySelector("summary")?.focus({ preventScroll: true });
  }
}
