/**
 * Knowledge › Search: what this harness knows, by its words.
 *
 * The last search is kept in this tab only, so going back to the page finds it as it was, its
 * kind included. It is sent to Home in a request's body and is never in an address, in the
 * history or in storage. Results say what was covered, and a list with nothing in it says why.
 */

import { personNow } from "../assistant/ask.js";
import { el } from "../dom.js";
import { emptyFor } from "../ui/empty.js";
import { announce } from "../ui/live.js";
import { call } from "../v1.js";
import { errorOf, knowledgePage, moreButton, readAs } from "./knowledge-items.js";
import { SEARCH_HELP, emptyOf, searchModel, storeWord } from "./knowledge-models.js";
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
  let asked = (at === null ? undefined : kept.get(at)) ?? { q: "", kind: "", kinds: [] };
  let said = "";
  let turn = 0;
  /** Whether the page shows the results of a search. */
  let showing = false;
  /** Why the last search gave nothing, in Home's words. */
  let why = "";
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
  /** The kinds a search found, with the one it is narrowed to always among them. */
  const kinds = (found, chosen) => {
    const rows =
      chosen === "" || found.some((row) => row.kind === chosen)
        ? found
        : [...found, { kind: chosen, words: storeWord(chosen, 2) }];
    kind.replaceChildren(
      el("option", { value: "", text: "Every kind" }),
      ...rows.map((row) => el("option", { value: row.kind, text: row.words })),
    );
    kind.value = chosen;
    kindField.hidden = rows.length === 0;
  };
  kinds(asked.kinds, asked.kind);
  const keep = () => {
    if (at !== null) kept.set(at, asked);
  };
  const query = (of, cursor) =>
    call("search.query", {
      body: {
        q: of.q,
        harness: ctx.id,
        ...(of.kind === "" ? {} : { kinds: [of.kind] }),
        ...(typeof cursor === "string" ? { cursor } : {}),
        limit: PAGE,
      },
    });
  const run = async (next) => {
    asked = next;
    keep();
    turn += 1;
    const mine = turn;
    trouble.textContent = "";
    const drew = await page.show();
    if (mine !== turn || ctx.signal?.aborted === true) return;
    if (drew) announce(said);
    else {
      trouble.textContent = [
        why === "" ? "Home could not search now." : `Home could not search now: ${why}`,
        showing ? "These are the results of the search before." : "Try again in a moment.",
      ].join(" ");
    }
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
      text: [
        "What you type is sent to Home only.",
        ...(at === null
          ? []
          : ["This tab remembers your last search until you close or reload it."]),
      ].join(" "),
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
    void run({ q, kind: "", kinds: [] });
  });
  kind.addEventListener("change", () => void run({ ...asked, kind: kind.value }));

  const draw = (host, { page: found, of }, live) => {
    showing = found !== null;
    trouble.textContent = "";
    if (found === null) return;
    const now = Date.now();
    const model = searchModel(found, { now, harness: ctx.id });
    said = model.total;
    // Which kinds there are is known only while it is narrowed to none.
    if (of.kind === "" && of.q === asked.q && asked.kind === "") {
      asked = { ...asked, kinds: model.kinds };
      keep();
      kinds(model.kinds, "");
    }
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
      const nameOf = (hit) => `${hit.kind} ${hit.ref}`;
      const shown = new Set(found.items.map(nameOf));
      if (model.next !== null) {
        host.appendChild(
          moreButton({
            next: model.next,
            read: (cursor) => query(of, cursor),
            live,
            // An answer names no list of its own: one that changed since starts at its first page.
            isOther: (more) =>
              more.total !== found.total || more.items.some((hit) => shown.has(nameOf(hit))),
            add: (more) => {
              for (const hit of more.items) shown.add(nameOf(hit));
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
      const of = { q: asked.q, kind: asked.kind };
      if (of.q === "") return { page: null, of };
      const answer = await query(of);
      why = answer.ok ? "" : (answer.error?.message ?? "");
      return answer.ok ? { page: answer.body, of } : errorOf(answer);
    },
    draw,
  });
  await page.show();
}
