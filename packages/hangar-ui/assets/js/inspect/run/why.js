/**
 * "Why did this happen?" for one step of a run: seven sections from the record (what
 * started it, what it used, the rules in force, what it did and the reason it gave,
 * the other options it had, the checks, and the result with later corrections), each
 * with how it is known. A section with no record says why, and what helps.
 *
 *   mountRunTab(content, ctx)   ctx: {harness, run, at (the step), signal, select,
 *                                     heading, back?, homeUrl}
 *
 * It never shows the model's private reasoning: "Reason it gave" is the text the model
 * wrote, and the fixed note says so. Focus moves to the inspector's heading; "Back"
 * returns to where it was opened, and focus to the button that opened it.
 */

import { el } from "../../dom.js";
import { hrefHarness } from "../../router.js";
import { sectionById, subViewOf } from "../../sections/index.js";
import { call } from "../../v1.js";
import { badge, equivalentsButton, helps, refusalBlock, sectionHead } from "./common.js";
import { WHY_ACTION_RE, refusalWords, whySections } from "./models.js";

/** Where a run's proof is opened, when this console has a proof view; else null. */
export function proofHref(harness, run) {
  const quality = sectionById("quality");
  return quality !== null && subViewOf(quality, "proof") !== null
    ? hrefHarness(harness, "quality", "proof", run)
    : null;
}

/** What the proof check's line says about where proof is shown. */
const NO_PROOF_VIEW =
  "Home has no proof view yet: this bundle hash names the proof record kept with the run.";

function checkNode(check, ctx) {
  const proof = check.gate === "provability" ? proofHref(ctx.harness, ctx.run) : null;
  return el("li", { class: "it-check" }, [
    el("p", { text: check.lines[0] ?? "" }),
    ...check.lines.slice(1).map((line) => el("p", { class: "muted", text: line })),
    check.bundleHash
      ? el("p", { class: "muted" }, ["Proof bundle ", el("code", { text: check.bundleHash })])
      : null,
    check.gate === "provability"
      ? proof !== null
        ? el("a", { class: "btn btn-ghost", href: proof, text: "Open proof" })
        : el("p", { class: "muted", text: NO_PROOF_VIEW })
      : null,
  ]);
}

function sectionNode(section, ctx) {
  const children = [sectionHead("h3", section.label, section.badge)];
  for (const line of section.lines ?? []) children.push(el("p", { text: line }));
  if (section.remedy) children.push(helps(section.remedy));
  if (section.id === "used" && typeof section.call === "number") {
    children.push(
      el("p", null, [
        el("button", {
          type: "button",
          class: "btn btn-ghost",
          text: "Context used",
          onClick: () => ctx.select("context", { at: String(section.call) }),
        }),
        section.cli ? [" ", el("code", { class: "muted", text: section.cli })] : null,
      ]),
    );
  }
  if (section.input !== undefined) {
    children.push(
      el("pre", {
        class: "mono it-pre",
        tabindex: "0",
        "aria-label": "Input",
        text: section.input,
      }),
    );
  }
  if (section.reasonGiven !== undefined) {
    children.push(
      el("p", { class: "it-reason" }, [
        el("strong", { text: "Reason it gave: " }),
        section.reasonGiven,
      ]),
    );
  }
  if (section.note !== undefined)
    children.push(el("p", { class: "muted it-note", text: section.note }));
  if (Array.isArray(section.checks) && section.checks.length > 0) {
    children.push(
      el(
        "ul",
        { class: "it-checks" },
        section.checks.map((c) => checkNode(c, ctx)),
      ),
    );
  }
  if (section.text !== undefined) {
    children.push(
      el("pre", {
        class: "mono it-pre",
        tabindex: "0",
        "aria-label": "Result",
        text: section.text,
      }),
    );
  }
  return el("section", { class: "it-why-section", dataset: { section: section.id } }, children);
}

/** "Back to …": where Why was opened from, focus going back to its button. */
function backButton(ctx) {
  const back = ctx.back;
  if (back === null || typeof back !== "object" || typeof back.tab !== "string") return null;
  return el("button", {
    type: "button",
    class: "btn btn-ghost it-back",
    text: back.tab === "timeline" ? "Back to the timeline" : "Back to the summary",
    onClick: () =>
      ctx.select(back.tab, {
        ...(typeof back.at === "string" ? { at: back.at } : {}),
        ...(typeof back.focus === "string" ? { focus: back.focus } : {}),
      }),
  });
}

export async function mountRunTab(content, ctx) {
  const action = typeof ctx.at === "string" && WHY_ACTION_RE.test(ctx.at) ? ctx.at : null;
  if (action === null) {
    content.replaceChildren(
      el("p", { text: "Choose a step on the Timeline to see why it happened." }),
      el("button", {
        type: "button",
        class: "btn",
        text: "Open the timeline",
        onClick: () => ctx.select("timeline"),
      }),
    );
    return;
  }
  const answer = await call("inspect.why", {
    params: { run: ctx.run, action },
    query: { harness: ctx.harness },
  });
  if (ctx.signal.aborted) return;
  const back = backButton(ctx);
  if (!answer.ok) {
    content.replaceChildren(back, refusalBlock(refusalWords(answer, { what: "this step" })));
    ctx.heading?.()?.focus();
    return;
  }
  const sections = whySections(answer.body);
  content.replaceChildren(
    back,
    el("p", { class: "muted" }, [
      "Step ",
      el("code", { text: action }),
      " ",
      badge("From the record"),
    ]),
    ...sections.map((section) => sectionNode(section, ctx)),
    el("div", { class: "it-actions" }, [
      equivalentsButton({
        op: "inspect.why",
        params: { run: ctx.run, action, h: ctx.harness },
        query: { harness: ctx.harness },
        homeUrl: ctx.homeUrl,
      }),
    ]),
  );
  // The reader is told where they are: the inspector's heading takes focus.
  ctx.heading?.()?.focus();
}
