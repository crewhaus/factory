/**
 * The inspector's views of one thing a harness knows: what it says and what can be done about
 * it, why Home believes it, where it was used, and what it was before.
 *
 * Each view reads what it shows when it is chosen. What an item offers is what Home says it
 * offers; a change opens a dialog over the panel, and when it was made the panel shows the item
 * as it is now, under the id it has now: marking a fact gives it another one, and a correction
 * makes another fact. A use that is not on record says so, and never as a zero.
 *
 * DOM by `createElement` and `textContent` only.
 */

import { api } from "../api.js";
import { el, mdBlocks, statusBadge } from "../dom.js";
import { equivalentsButton, fill } from "../inspect/run/common.js";
import { call, createAction, wasMade, whyNotMade } from "../v1.js";
import {
  UNSEEN,
  changeButton,
  offersNode,
  openChange,
  tellChange,
  twinOf,
} from "./knowledge-dialogs.js";
import { canOf } from "./knowledge-items.js";
import {
  USE_FOOTNOTE,
  actionsOf,
  historyModel,
  itemHref,
  noTextWords,
  placeWords,
  refOfItem,
  rowModel,
  thredzPlace,
  usageModel,
  whyModel,
} from "./knowledge-models.js";
import { timeNode } from "./project-live.js";

/** What Home refused, or why it gave nothing, as the whole of a view. */
function refusal(content, answer) {
  const gone = answer.status === 404;
  const hidden = answer.status === 403;
  fill(
    content,
    el("p", {
      text: gone
        ? "Nothing here, or you cannot see it"
        : hidden
          ? "You can see that this exists, not what it says."
          : "Home could not answer",
    }),
    el("p", {
      class: "muted",
      text: gone
        ? "It may have been removed, or changed into another item."
        : (answer.error?.message ?? ""),
    }),
  );
}

const fact = (label, value) =>
  value === null || value === undefined
    ? []
    : [el("dt", { text: label }), el("dd", {}, Array.isArray(value) ? value : [value])];

/** The item as it is, and its dialogs' host: what a change did is shown in this same place. */
function hostFor(at) {
  return (opener) => ({
    opener,
    ended: ({ made, item }) => {
      if (made !== true || at.signal.aborted) return;
      const next = item === undefined ? at.item : item;
      at.reopen(next === null ? null : refOfItem(at.harness, next), undefined);
    },
  });
}

/** What it says, and what a person can do about it. */
async function drawSays(content, at) {
  const params = { h: at.harness, item: at.item };
  const [answer, harness] = await Promise.all([
    call("knowledge.items.get", { params }),
    api.harness(at.harness).catch(() => null),
  ]);
  if (at.signal.aborted) return;
  if (!answer.ok) return refusal(content, answer);
  const { item, text, body } = answer.body;
  const row = rowModel(item, { now: Date.now(), harness: at.harness, page: at.page });
  const there = item.ref?.backend === "thredz" ? thredzPlace(at.harness, item) : null;
  const before = item.correctionOf ?? null;
  const offers = offersNode(item, {
    harness: at.harness,
    detail: answer.body,
    registryName: harness?.entry?.specName,
    hostOf: hostFor(at),
  });
  const said =
    typeof body === "string" && body !== ""
      ? el("div", { class: "know-article" }, [mdBlocks(body)])
      : typeof text === "string" && text !== ""
        ? el("p", { class: "know-says", text })
        : el("p", { text: noTextWords(item) });
  fill(
    content,
    item.ref?.store === "wiki" || said.className !== "know-says"
      ? el("p", {}, [el("strong", { text: row.title })])
      : null,
    said,
    row.replacedBy === null
      ? null
      : el("p", {}, [
          "The harness uses another one now. ",
          el("a", { href: row.replacedBy, text: "Open the one that replaced it" }),
        ]),
    before === null
      ? null
      : el("p", {}, [
          "This replaced an earlier one. ",
          el("a", { href: itemHref(at.page, at.harness, before), text: "Open the earlier one" }),
        ]),
    el("dl", { class: "kv" }, [
      ...fact("State", statusBadge(row.state.tone, row.state.word)),
      ...fact("Version", item.version === undefined ? null : String(item.version)),
      ...fact("Tags", item.tags?.length > 0 ? item.tags.join(", ") : null),
      ...fact("Kept", there === null ? placeWords(item) : `${placeWords(item)}. ${there.words}.`),
      ...fact("Written", `${row.author}${row.updated === null ? "" : `, ${row.updated.text}`}`),
      ...fact("Confidence", row.confidence?.replace("confidence ", "") ?? null),
      ...fact(
        "Personal data",
        row.personal ? "Yes: it is in no search, and is never shared." : null,
      ),
    ]),
    row.article === null
      ? null
      : el("p", {}, [el("a", { href: row.article, text: "Open the article's page" })]),
    row.cases === null
      ? null
      : el("p", {}, [el("a", { href: row.cases, text: "Open it in Quality" })]),
    el("h3", { text: "What you can do" }),
    offers ?? el("p", { class: "muted", text: "Nothing here is changed from Home." }),
    same("knowledge.items.get", params),
  );
}

/** The command that makes the same read. */
const same = (op, params) =>
  el("div", { class: "know-read" }, [
    equivalentsButton({ op, params, homeUrl: window.location?.origin }),
  ]);

/** Why Home believes it, and the conversation behind it while there is one. */
async function drawWhy(content, at) {
  const params = { h: at.harness, item: at.item };
  const [answer, can] = await Promise.all([call("knowledge.items.why", { params }), canOf()]);
  if (at.signal.aborted) return;
  if (!answer.ok) return refusal(content, answer);
  const model = whyModel(answer.body, {
    now: Date.now(),
    page: at.page,
    harness: at.harness,
    can,
  });
  const talk = (words) =>
    model.session === null || model.session.gone
      ? null
      : el("a", { href: model.session.href, text: words });
  fill(
    content,
    el("p", { class: "know-says", text: model.why }),
    talk("Open the conversation") === null ? null : el("p", {}, [talk("Open the conversation")]),
    model.tools.length === 0
      ? null
      : [
          el("h3", { text: "The tool answers it came from" }),
          el(
            "ul",
            {},
            model.tools.map((id, i) =>
              el("li", {}, [
                el("code", { text: id }),
                i === 0 && talk("") !== null ? [" ", talk("See it in the conversation")] : null,
              ]),
            ),
          ),
        ],
    model.sources.length === 0
      ? null
      : [
          el("h3", { text: "Its sources" }),
          el(
            "ul",
            { class: "know-notes" },
            model.sources.map((source) => el("li", { text: source })),
          ),
        ],
    model.evidence === null ? null : el("p", { text: model.evidence }),
    model.keep === null ? null : keepIt(content, at, model.keep),
    el("p", { class: "muted", text: `Written ${model.author}.` }),
    same("knowledge.items.why", params),
  );
}

/** Keep the conversation behind an item past the day it would be removed. */
function keepIt(content, at, keep) {
  const status = el("span", { class: "muted", role: "status" });
  const action = createAction(keep.operation, {
    params: { h: at.harness, item: at.item },
    body: {},
  });
  const button = el("button", { class: "btn", type: "button", text: keep.label });
  button.addEventListener("click", async () => {
    if (button.getAttribute("aria-disabled") === "true") return;
    button.setAttribute("aria-disabled", "true");
    const answer = await action.run();
    button.removeAttribute("aria-disabled");
    if (at.signal.aborted) return;
    if (!wasMade(answer)) {
      status.textContent = whyNotMade(answer) ?? "Home could not keep it.";
      return;
    }
    if (answer.body?.receipt?.state === "unknown") {
      status.textContent = UNSEEN;
      return;
    }
    await drawWhy(content, at);
    // The button is gone with what it did: the reader goes on from the view's own tab.
    at.toTab();
    tellChange(keep.done);
  });
  return el("div", { class: "project-action" }, [
    button,
    " ",
    status,
    twinOf({ command: null, operation: keep.operation }, keep.label),
  ]);
}

/** The runs it was in. */
async function drawUsed(content, at) {
  const params = { h: at.harness, item: at.item };
  const answer = await call("knowledge.items.usage", { params });
  if (at.signal.aborted) return;
  if (!answer.ok) return refusal(content, answer);
  const model = usageModel(answer.body, { now: Date.now(), page: at.page, harness: at.harness });
  const runs = (rows) =>
    el(
      "ul",
      { class: "project-rows" },
      rows.map((row) => el("li", { class: "project-row" }, row)),
    );
  fill(
    content,
    el("p", { class: "know-says", text: model.words }),
    model.people === null ? null : el("p", { text: model.people }),
    model.note === null ? null : el("p", { text: model.note }),
    model.uses.length === 0
      ? null
      : runs(
          model.uses.map((use) => [
            el("a", { href: use.href }, ["Run ", el("span", { class: "mono", text: use.id })]),
            el("div", { class: "muted" }, [
              use.when === null ? null : timeNode("", use.when, ""),
              ` · ${[use.how, use.version, use.flag].filter((w) => w !== null).join(" · ")}`,
            ]),
          ]),
        ),
    model.older.length === 0
      ? null
      : [
          el("h3", { text: "Used an earlier version" }),
          runs(
            model.older.map((run) => [
              el("a", { href: run.href }, ["Run ", el("span", { class: "mono", text: run.id })]),
            ]),
          ),
        ],
    (model.decisions ?? []).length === 0
      ? null
      : [
          el("h3", { text: "Decisions made in runs that used this" }),
          runs(
            model.decisions.map((d) => [
              el("a", { href: d.href }, ["Decision ", el("span", { class: "mono", text: d.id })]),
              d.when === null
                ? null
                : el("span", { class: "muted" }, [" · ", timeNode("", d.when, "")]),
            ]),
          ),
        ],
    model.truncated === null || model.truncated === undefined
      ? null
      : el("p", { class: "muted", text: model.truncated }),
    model.state === "not-recorded" ? null : el("p", { class: "muted", text: USE_FOOTNOTE }),
    same("knowledge.items.usage", params),
  );
}

/** What it was before, newest first, and the way back to an article's earlier version. */
async function drawHistory(content, at) {
  const params = { h: at.harness, item: at.item };
  const [answer, found] = await Promise.all([
    call("knowledge.items.history", { params }),
    call("knowledge.items.get", { params }),
  ]);
  if (at.signal.aborted) return;
  if (!answer.ok) return refusal(content, answer);
  const item = found.ok ? found.body.item : null;
  const rows = historyModel(answer.body, { now: Date.now(), item });
  const action =
    item === null ? null : actionsOf(item, at.harness).find((a) => a.op === "rollback");
  const host = hostFor(at);
  fill(
    content,
    item === null && rows.some((row) => row.version !== null)
      ? el("p", {
          text: "Home could not read this item, so it can't offer to roll it back. Try again.",
        })
      : null,
    rows.length === 0
      ? el("p", {
          text:
            item?.ref?.backend === "thredz"
              ? "Its versions are kept in Thredz."
              : item === null
                ? "Home could not read this item, so it can't say where its history is kept."
                : "No history is kept of this.",
        })
      : el(
          "ol",
          { class: "project-rows know-history" },
          rows.map((row) =>
            el("li", { class: "project-row" }, [
              el("strong", { text: row.what }),
              el("div", { class: "muted" }, [
                row.when === null ? "no date on record" : timeNode("", row.when, ""),
                row.author === null ? null : ` · ${row.author}`,
              ]),
              row.reason === null ? null : el("p", { text: `Why: ${row.reason}` }),
              row.body === null
                ? null
                : row.version === null
                  ? el("p", { class: "know-says", text: row.body })
                  : el("details", { class: "fold" }, [
                      el("summary", { class: "fold-summary", text: `Read version ${row.version}` }),
                      el("div", { class: "fold-body know-article" }, [mdBlocks(row.body)]),
                    ]),
              row.rollback === null || action?.button !== true
                ? null
                : changeButton(
                    { ...action, label: "Roll back to this" },
                    {
                      named: `version ${row.rollback}`,
                      focus: `rollback-${row.rollback}`,
                      open: (opener) =>
                        openChange({
                          action,
                          item,
                          harness: at.harness,
                          history: answer.body,
                          toVersion: row.rollback,
                          host: host(opener),
                        }),
                    },
                  ),
            ]),
          ),
        ),
    same("knowledge.items.history", params),
  );
}

const VIEWS = Object.freeze({
  summary: drawSays,
  why: drawWhy,
  used: drawUsed,
  history: drawHistory,
});

/** Draw one view of the item `at.item` of the harness `at.harness`. */
export async function mountKnowledgeTab(content, tab, at) {
  const draw = Object.hasOwn(VIEWS, tab) ? VIEWS[tab] : drawSays;
  const view = el("div", { class: "know-page" });
  await draw(view, { ...at, tab });
  // Another view was chosen while this one read: it is on screen instead.
  if (!at.signal.aborted) content.replaceChildren(view);
}
