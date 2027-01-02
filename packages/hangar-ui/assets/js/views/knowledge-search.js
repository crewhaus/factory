/**
 * Knowledge › Search: what this harness knows, by its words.
 *
 * What was typed is kept in this tab only, so going back to the page finds it. It is sent to
 * Home in a request's body and is never in an address, in the history or in storage. Results
 * say what was covered, and a list with nothing in it says why.
 */

import { personNow } from "../assistant/ask.js";
import { el } from "../dom.js";
import { emptyFor } from "../ui/empty.js";
import { announce } from "../ui/live.js";
import { call } from "../v1.js";
import { errorOf, knowledgePage, moreButton, readAs } from "./knowledge-items.js";
import { SEARCH_HELP, emptyOf, searchModel } from "./knowledge-models.js";
import { timeNode } from "./project-live.js";

const PAGE = 20;

/** The last search of each harness, for the person who made it. */
const kept = new Map();
export const forgetSearches = () => kept.clear();

/** One result: what it is, its name, the words that matched, and where it is from. */
function hitRow(hit) {
  return el("li", { class: "project-row know-row" }, [
    el("span", { class: "chip", text: hit.kind }),
    " ",
    hit.href === null
      ? el("span", { text: hit.title })
      : el("a", { href: hit.href, text: hit.title }),
    hit.snippet.length === 0
      ? null
      : el(
          "p",
          { class: "know-snippet" },
          hit.snippet.map((piece) => (piece.mark ? el("mark", { text: piece.text }) : piece.text)),
        ),
    el("div", { class: "muted" }, [
      hit.source,
      hit.when === null ? null : [" · ", timeNode("changed", hit.when, "")],
      hit.stale ? " · may have changed since" : null,
    ]),
  ]);
}

export async function renderKnowledgeSearch(root, ctx) {
  // Kept for one person only. Where Home can't say who this is, nothing is kept.
  const who = await personNow();
  if (ctx.signal?.aborted === true) return;
  const at = who === null ? null : `${who}\n${ctx.id}`;
  let asked = (at === null ? undefined : kept.get(at)) ?? { q: "", kind: "" };
  let said = "";
  let turn = 0;
  const trouble = el("p", { class: "know-status", role: "status" });
  const field = el("input", {
    class: "input",
    type: "search",
    id: "know-search",
    autocomplete: "off",
    maxlength: "512",
    "aria-describedby": "know-search-kept",
  });
  field.value = asked.q;
  const kind = el("select", { class: "input", id: "know-search-kind" });
  const kindField = el("div", { class: "know-filter" }, [
    el("label", { for: "know-search-kind", text: "Kind" }),
    kind,
  ]);
  const kinds = (rows, chosen) => {
    kind.replaceChildren(
      el("option", { value: "", text: "Every kind" }),
      ...rows.map((row) => el("option", { value: row.kind, text: row.words })),
    );
    kind.value = chosen;
    kindField.hidden = rows.length === 0;
  };
  kinds([], "");
  const query = (cursor) =>
    call("search.query", {
      body: {
        q: asked.q,
        harness: ctx.id,
        ...(asked.kind === "" ? {} : { kinds: [asked.kind] }),
        ...(typeof cursor === "string" ? { cursor } : {}),
        limit: PAGE,
      },
    });
  const run = async (next) => {
    asked = next;
    if (at !== null) kept.set(at, asked);
    turn += 1;
    const mine = turn;
    trouble.textContent = "";
    const drew = await page.show();
    if (mine !== turn || ctx.signal?.aborted === true) return;
    if (drew) announce(said);
    else trouble.textContent = "Home could not search now. Try again in a moment.";
  };
  const form = el("form", { class: "know-search", role: "search" }, [
    el("label", { for: "know-search", text: "Search what this harness knows" }),
    el("div", { class: "know-search-line" }, [
      field,
      el("button", { class: "btn btn-primary", type: "submit", text: "Search" }),
    ]),
    el("p", {
      class: "muted",
      id: "know-search-kept",
      text: "What you type is sent to Home only, and isn't kept.",
    }),
    el("details", { class: "fold" }, [
      el("summary", { class: "fold-summary", text: "How to search" }),
      el(
        "ul",
        { class: "fold-body know-links" },
        SEARCH_HELP.map(([typed, does]) => el("li", {}, [el("code", { text: typed }), ` ${does}`])),
      ),
    ]),
    kindField,
  ]);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const q = field.value.trim();
    if (q === "") {
      trouble.textContent = "Type a word to search for.";
      field.focus();
      return;
    }
    void run({ q, kind: "" });
  });
  kind.addEventListener("change", () => void run({ ...asked, kind: kind.value }));

  const draw = (host, { page: found }) => {
    if (found === null) return;
    const now = Date.now();
    const model = searchModel(found, { now, harness: ctx.id });
    said = model.total;
    if (asked.kind === "") kinds(model.kinds, "");
    host.append(
      el("p", { text: [model.total, ...model.covered].join(" ") }),
      ...(model.truncated === null ? [] : [el("p", { class: "muted", text: model.truncated })]),
    );
    if (model.hits.length === 0) {
      const empty = model.empty ?? { reason: "no-data" };
      host.appendChild(
        emptyFor(
          empty.reason === "no-data"
            ? { cause: "no-data", message: "Nothing here matches." }
            : emptyOf(empty, {
                onClear: () => {
                  field.focus();
                  void run({ ...asked, kind: "" });
                },
              }),
        ),
      );
    } else {
      const rows = el(
        "ul",
        { class: "project-rows", "aria-label": "Results" },
        model.hits.map(hitRow),
      );
      host.appendChild(rows);
      if (model.next !== null) {
        host.appendChild(
          moreButton({
            next: model.next,
            read: query,
            add: (more) => {
              const added = searchModel(more, { now, harness: ctx.id }).hits.map(hitRow);
              rows.append(...added);
              const first = added[0];
              const link = first?.querySelector("a") ?? null;
              if (link === null) first?.setAttribute("tabindex", "-1");
              return link ?? first;
            },
            said: () => `${rows.children.length} of ${found.total} shown.`,
          }),
        );
      }
    }
    host.appendChild(readAs("search.query", ctx.id));
  };
  const { page } = knowledgePage(root, ctx, {
    title: "Search",
    above: [form, trouble],
    label: "These results",
    read: async () => {
      if (asked.q === "") return { page: null };
      const answer = await query();
      return answer.ok ? { page: answer.body } : errorOf(answer);
    },
    draw,
  });
  await page.show();
}
