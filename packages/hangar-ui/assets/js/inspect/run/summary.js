/**
 * A run's Summary in the inspector: what started it, its status as a word, when it
 * ran, how long it took and what it cost, the spec revision, what was asked, what
 * happened and how it ended (each with how it is known), the runs it is linked to,
 * one line per gap, and only the actions that are real for this run.
 *
 *   mountRunTab(content, ctx)   ctx: {harness, run, signal, select, homeUrl, go, focus?}
 *
 * Reads `inspect.summary`; beside it `runs.get` (whether this run was run again from
 * another), `harnesses.capabilities` (whether Run again is offered) and the newest
 * page of key events (which step "Why did this happen?" opens). Content left out for
 * want of the right to read it is said in words, never drawn as an empty field.
 */

import { dot, el } from "../../dom.js";
import { hrefInspect } from "../../router.js";
import { openDialog } from "../../ui/dialog.js";
import { call } from "../../v1.js";
import { saveText } from "../actions.js";
import { badge, equivalentsButton, gapList, helps, refusalBlock } from "./common.js";
import { refusalWords, summaryLines, whyActionFor } from "./models.js";
import { knownAttemptOf, offerRunAgain } from "./run-again.js";

/** The run's newest key step "Why did this happen?" can open, or null. */
async function latestAction(ctx) {
  const page = await call("inspect.timeline", {
    params: { run: ctx.run },
    query: { harness: ctx.harness, view: "key" },
  });
  if (!page.ok) return null;
  for (const entry of Array.isArray(page.body?.entries) ? page.body.entries : []) {
    const action = whyActionFor(entry);
    if (action !== null) return { action, entry: entry.id };
  }
  return null;
}

/** View API request: the receipt and the input that started the run, or why there is none. */
async function showRequest(ctx, opener) {
  const answer = await call("inspect.request", {
    params: { run: ctx.run },
    query: { harness: ctx.harness },
  });
  let body;
  if (!answer.ok) body = [refusalBlock(refusalWords(answer, { what: "the request" }))];
  else {
    const a = answer.body ?? {};
    body = [el("p", { text: String(a.note ?? "") })];
    if (a.present === true) {
      if (a.receipt !== null && typeof a.receipt === "object") {
        body.push(
          el("h3", { text: "Receipt" }),
          el("pre", { class: "mono", tabindex: "0", text: JSON.stringify(a.receipt, null, 2) }),
        );
      }
      if (a.input !== null && typeof a.input === "object" && typeof a.input.text === "string") {
        body.push(
          el("h3", { class: "it-section-head" }, [
            el("span", { text: "Input" }),
            " ",
            badge(a.input.source === "input-file" ? "Recorded" : "Pieced together"),
          ]),
          el("pre", { class: "mono it-pre", tabindex: "0", text: a.input.text }),
        );
      } else if (Array.isArray(a.hidden) && a.hidden.includes("content")) {
        body.push(
          el("p", {
            class: "muted",
            text: "You can see that this happened, but not what it contained.",
          }),
        );
      }
    }
    if (typeof a.verb === "string" && a.verb !== "") body.push(helps(a.verb));
  }
  openDialog({ title: "API request", returnFocus: opener, dismissOnBackdrop: true, body });
}

/** Download: the run's records as one masked JSON file, saved by the browser. */
async function download(ctx, status) {
  const answer = await call("inspect.export", {
    params: { run: ctx.run },
    query: { harness: ctx.harness },
  });
  if (!answer.ok) {
    const words = refusalWords(answer, { what: "this run" });
    status.textContent = words.detail ? `${words.title} ${words.detail}` : words.title;
    return;
  }
  status.textContent = "";
  saveText(`${ctx.run}.json`, JSON.stringify(answer.body, null, 2), "application/json");
}

/** One labelled field: its words and how they are known. */
function field(line) {
  return [
    el("dt", null, [el("span", { text: line.label }), " ", badge(line.badge)]),
    el("dd", null, [
      line.missing
        ? el("span", { class: "muted", text: line.text })
        : el("span", { class: "it-text", text: line.text }),
      line.gap?.remedy ? [" What helps: ", el("code", { text: line.gap.remedy })] : null,
    ]),
  ];
}

/** A link to a run's own inspector. */
function linkTo(harness, run, label) {
  return el("a", { href: hrefInspect(`${harness}/run/${run}`), text: label });
}

/** The card's lines: what started it, its status, when, the revision, the fields, the links, the gaps. */
function summaryCard(lines, harness, attemptOf = null) {
  return [
    el("div", { class: "it-summary-head" }, [
      el("h3", { class: "it-title", text: lines.title }),
      dot(lines.status.tone, lines.status.word),
      lines.status.badge !== "Recorded" ? badge(lines.status.badge) : null,
    ]),
    lines.trigger !== null ? el("p", { class: "muted", text: lines.trigger }) : null,
    lines.wake !== null ? el("p", { class: "muted", text: lines.wake }) : null,
    lines.when !== "" ? el("p", { class: "muted", text: lines.when }) : null,
    lines.revision !== null ? el("p", { class: "muted mono", text: lines.revision }) : null,
    attemptOf !== null
      ? el("p", null, ["Run again of run ", linkTo(harness, attemptOf, attemptOf)])
      : null,
    lines.noContent !== null ? el("p", { class: "it-no-content", text: lines.noContent }) : null,
    el("dl", { class: "kv it-fields" }, lines.fields.flatMap(field)),
    lines.parent !== null
      ? el("p", null, ["Started by run ", linkTo(harness, lines.parent, lines.parent)])
      : null,
    lines.children.length > 0
      ? el("div", null, [
          el("p", { text: "Runs it started:" }),
          el(
            "ul",
            { class: "it-links" },
            lines.children.map((child) =>
              el("li", null, [
                linkTo(harness, child.run, child.name ? `${child.name} (${child.run})` : child.run),
              ]),
            ),
          ),
        ])
      : null,
    gapList(lines.gaps),
  ];
}

/**
 * A conversation's Summary: what the inspection API says of it (`inspect.session`),
 * its gaps, and its runs. A conversation from before run records says so, and what
 * records more.
 */
export async function mountSessionSummary(content, ctx) {
  const answer = await call("inspect.session", {
    params: { h: ctx.harness, sess: ctx.session },
  });
  if (ctx.signal.aborted) return;
  if (!answer.ok) {
    content.replaceChildren(refusalBlock(refusalWords(answer, { what: "this conversation" })));
    return;
  }
  const lines = summaryLines(answer.body?.summary, { now: Date.now() });
  const runs = (Array.isArray(answer.body?.sessionRuns) ? answer.body.sessionRuns : []).filter(
    (run) => typeof run === "string",
  );
  content.replaceChildren(
    el("div", { class: "it-summary" }, [
      ...summaryCard(lines, ctx.harness),
      runs.length > 0
        ? el("div", null, [
            el("p", { text: "Its runs:" }),
            el(
              "ul",
              { class: "it-links" },
              runs.map((run) => el("li", null, [linkTo(ctx.harness, run, `Run ${run}`)])),
            ),
          ])
        : null,
    ]),
  );
}

export async function mountRunTab(content, ctx) {
  const [answer, caps, row, why] = await Promise.all([
    call("inspect.summary", { params: { run: ctx.run }, query: { harness: ctx.harness } }),
    call("harnesses.capabilities", { params: { h: ctx.harness } }),
    call("runs.get", { params: { run: ctx.run }, query: { harness: ctx.harness } }),
    latestAction(ctx),
  ]);
  if (ctx.signal.aborted) return;
  if (!answer.ok) {
    content.replaceChildren(refusalBlock(refusalWords(answer, { what: "this run" })));
    return;
  }
  const lines = summaryLines(answer.body, { now: Date.now() });
  const status = el("p", { class: "muted it-status", role: "status" });
  const attemptOf =
    row.ok && typeof row.body?.attemptOf === "string"
      ? row.body.attemptOf
      : knownAttemptOf(ctx.run);

  const buttons = [];
  let whyButton = null;
  if (why !== null) {
    whyButton = el("button", {
      type: "button",
      class: "btn btn-primary",
      text: "Why did this happen?",
      onClick: () => ctx.select("why", { at: why.action, back: { tab: "summary", focus: "why" } }),
    });
    buttons.push(whyButton);
  }
  buttons.push(
    el("button", {
      type: "button",
      class: "btn",
      text: "Context used",
      onClick: () => ctx.select("context"),
    }),
    el("button", {
      type: "button",
      class: "btn",
      text: "Play back",
      onClick: () => ctx.select("timeline", { playback: true }),
    }),
    el("button", {
      type: "button",
      class: "btn",
      text: "Download",
      onClick: () => void download(ctx, status),
    }),
  );
  const runAgainSlot = el("span", { class: "it-run-again" });
  buttons.push(
    runAgainSlot,
    el("button", {
      type: "button",
      class: "btn btn-ghost",
      text: "View raw",
      onClick: () => ctx.select("raw"),
    }),
  );
  const requestButton = el("button", {
    type: "button",
    class: "btn btn-ghost",
    text: "View API request",
    onClick: () => void showRequest(ctx, requestButton),
  });
  buttons.push(
    requestButton,
    equivalentsButton({
      op: "inspect.summary",
      params: { run: ctx.run, h: ctx.harness },
      query: { harness: ctx.harness },
      homeUrl: ctx.homeUrl,
    }),
  );

  content.replaceChildren(
    el("div", { class: "it-summary" }, [
      ...summaryCard(lines, ctx.harness, attemptOf),
      el(
        "div",
        { class: "it-actions", role: "group", "aria-label": "Actions for this run" },
        buttons,
      ),
      status,
    ]),
  );
  offerRunAgain(runAgainSlot, ctx, caps.ok ? caps.body?.capabilities?.["runs.create"] : undefined);
  if (ctx.focus === "why" && whyButton !== null) whyButton.focus();
}
