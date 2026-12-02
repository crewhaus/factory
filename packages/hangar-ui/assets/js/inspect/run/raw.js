/**
 * The owner's raw view: the run's own session lines as they were written, masked,
 * newest first, paged by "Show older lines". Model thinking stays where the provider
 * recorded it and is labelled "Model thinking" at its place; it is not an
 * explanation, and no other view shows it.
 *
 *   mountRunTab(content, ctx)   ctx: {harness, run, signal, homeUrl}
 *
 * A caller without the owner's right to raw records is told so in words.
 */

import { el } from "../../dom.js";
import { call } from "../../v1.js";
import { equivalentsButton, gapList, refusalBlock } from "./common.js";
import { RAW_BANNER, gapLines, rawRows, refusalWords } from "./models.js";

function lineNode(row) {
  return el("li", { class: "it-raw-line", dataset: { entry: row.id } }, [
    ...row.labels.map((label) =>
      el("p", { class: "it-thinking" }, [
        el("strong", { text: label.words }),
        " at ",
        el("code", { text: label.path }),
      ]),
    ),
    el("pre", {
      class: "mono it-pre",
      tabindex: "0",
      "aria-label": `Line ${row.id}`,
      text: row.text,
    }),
  ]);
}

export async function mountRunTab(content, ctx) {
  const read = (before) =>
    call("inspect.raw", {
      params: { run: ctx.run },
      query: { harness: ctx.harness, ...(before !== undefined ? { before } : {}) },
    });
  const answer = await read();
  if (ctx.signal.aborted) return;
  if (!answer.ok) {
    content.replaceChildren(refusalBlock(refusalWords(answer, { what: "this run" })));
    return;
  }
  const list = el("ol", { class: "it-raw" });
  let next = answer.body?.next;
  const more = el("button", {
    type: "button",
    class: "btn btn-ghost",
    text: "Show older lines",
    hidden: typeof next !== "string",
    onClick: async () => {
      const page = await read(next);
      if (ctx.signal.aborted || !page.ok) return;
      list.append(...rawRows(page.body).map(lineNode));
      next = page.body?.next;
      if (typeof next !== "string") {
        // The button goes: the list takes focus first.
        list.focus({ preventScroll: true });
        more.hidden = true;
      }
    },
  });
  list.setAttribute("tabindex", "-1");
  list.append(...rawRows(answer.body).map(lineNode));
  content.replaceChildren(
    el("p", { class: "it-banner", role: "note", text: RAW_BANNER }),
    answer.body?.truncated === true
      ? el("p", {
          class: "muted",
          text: "Only part of this record was read: a size limit was reached.",
        })
      : null,
    gapList(gapLines(answer.body?.gaps, ["truncated"])),
    list.children.length === 0
      ? el("p", { text: "This run wrote no lines to its transcript." })
      : list,
    more,
    el("div", { class: "it-actions" }, [
      equivalentsButton({
        op: "inspect.raw",
        params: { run: ctx.run, h: ctx.harness },
        query: { harness: ctx.harness },
        homeUrl: ctx.homeUrl,
      }),
    ]),
  );
}
