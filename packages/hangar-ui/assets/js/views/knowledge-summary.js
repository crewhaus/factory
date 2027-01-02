/**
 * Knowledge › Summary: how much this harness knows, where it is kept, whether search is up to
 * date, and what needs a look. One read, `knowledge.summary`.
 */

import { el } from "../dom.js";
import { hrefHarness } from "../router.js";
import { emptyFor } from "../ui/empty.js";
import { call } from "../v1.js";
import { cliTwin } from "./control.js";
import { changeButton, openChange, pageHost, twinOf } from "./knowledge-dialogs.js";
import { errorOf, knowledgePage, notesList, pageHash, part, readAs } from "./knowledge-items.js";
import { NOT_RECORDED_YET, summaryModel } from "./knowledge-models.js";

/** What a run wrote here while Thredz could not be reached, and how each goes there. */
function savedPart(saved, ctx, page) {
  return [
    el("p", { text: saved.words }),
    el(
      "ul",
      { class: "project-rows" },
      saved.rows.map(({ item, title, href, version, updated, action }) => {
        const focus = `save-${item.id}`;
        return el("li", { class: "project-row" }, [
          el("a", { href, text: title }),
          el("span", {
            class: "muted",
            text: [version, updated?.text]
              .filter((words) => typeof words === "string")
              .map((words) => ` · ${words}`)
              .join(""),
          }),
          action === null
            ? null
            : action.button
              ? el("div", { class: "project-action" }, [
                  changeButton(action, {
                    named: title,
                    focus,
                    open: (opener) =>
                      openChange({
                        action,
                        item,
                        harness: ctx.id,
                        host: pageHost(page, opener, focus),
                      }),
                  }),
                  twinOf(action, `Save ${title} to Thredz`),
                ])
              : el("p", { class: "muted", text: action.reason }),
        ]);
      }),
    ),
  ];
}

function drawSummary(host, answer, ctx, page) {
  const model = summaryModel(answer.summary, {
    now: Date.now(),
    harness: ctx.id,
    page: pageHash(),
  });
  const look = [
    ...(model.saved === null ? [] : savedPart(model.saved, ctx, page)),
    notesList(answer.summary.notes),
    model.truncated === null
      ? null
      : [
          el("p", { text: model.truncated.words }),
          model.truncated.command === null ? null : cliTwin(model.truncated.command),
        ],
  ].filter((node) => node !== null);
  const parts = [
    part(
      "What it knows",
      model.known.length === 0
        ? [
            emptyFor({
              cause: "no-data",
              ...(model.inThredz
                ? {
                    message: "Home has nothing of this harness to list.",
                    detail: "What it keeps in Thredz is listed by name once Home has looked there.",
                  }
                : {
                    message: "This harness hasn't kept anything yet.",
                    detail: "Facts appear when it remembers something while it works.",
                  }),
            }),
          ]
        : [
            el(
              "ul",
              { class: "know-counts" },
              model.known.map(({ words, href }) => el("li", {}, [el("a", { href, text: words })])),
            ),
          ],
    ),
    part("Where it is kept", [
      el(
        "ul",
        { class: "know-notes" },
        model.backends.map((message) => el("li", { text: message })),
      ),
    ]),
    part("Search", [
      el("p", {}, [
        `${model.search} `,
        el("a", { href: hrefHarness(ctx.id, "knowledge", "search"), text: "Search this harness" }),
      ]),
    ]),
    model.usageRecorded
      ? part("Where it was used", [
          el("p", {}, [
            el("a", {
              href: hrefHarness(ctx.id, "knowledge", "usage"),
              text: "See what its runs used",
            }),
          ]),
        ])
      : part("Where it was used", [
          el("p", { text: NOT_RECORDED_YET }),
          cliTwin("crewhaus compile"),
        ]),
    look.length === 0 ? null : part("Needs a look", look),
    readAs("knowledge.summary", ctx.id),
  ];
  for (const node of parts) if (node !== null) host.appendChild(node);
}

export async function renderKnowledgeSummary(root, ctx) {
  const { page } = knowledgePage(root, ctx, {
    title: "Knowledge",
    lead: "What this harness knows, why it believes it, and where it was used.",
    read: async () => {
      const answer = await call("knowledge.summary", { params: { h: ctx.id } });
      return answer.ok ? { summary: answer.body } : errorOf(answer);
    },
    draw: (host, answer, live) => drawSummary(host, answer, ctx, live),
  });
  await page.show();
}
