/**
 * Knowledge › Memory: everything this harness knows, one list over every store, and the parts
 * the other Knowledge pages share.
 *
 * - The filters are in the address, so a link shows the same list. They stand outside the
 *   list, so a change of one redraws the list alone and leaves the reader on its control.
 * - **Show more** adds the next page under the rows that are there. When what the harness
 *   knows changed in between, there is no next page of that list any more: it starts again,
 *   and says so.
 * - What it is in the middle of (its working memory) has its own group above the list, with
 *   what was cleared and can still be put back.
 *
 * Every page here is a live page: a change is drawn where nobody is reading, and offered where
 * somebody is. DOM by `createElement` and `textContent` only.
 */

import { clear, el, skeleton, statusBadge } from "../dom.js";
import { equivalentsButton } from "../inspect/run/common.js";
import { hrefHarness, withoutInspect } from "../router.js";
import { emptyFor } from "../ui/empty.js";
import { announce } from "../ui/live.js";
import { call } from "../v1.js";
import {
  CLEAR_ALL,
  changeButton,
  justTold,
  openChange,
  pageHost,
  pageNow,
  twinOf,
} from "./knowledge-dialogs.js";
import {
  BACKEND_WORDS,
  LIFECYCLE_WORDS,
  NO_FILTERS,
  PAGE_ROWS,
  SCOPE_WORDS,
  STORE_WORDS,
  actionsOf,
  addressOf,
  emptyOf,
  filtersOf,
  listQuery,
  rowModel,
  statesShown,
  storeWord,
} from "./knowledge-models.js";
import { NOT_UPDATED, errorFor, livePage, reader, timeNode } from "./project-live.js";

// ---------------------------------------------------------------------------
// What every Knowledge page shares
// ---------------------------------------------------------------------------

/** When a page was read is not a change to it, and neither is where its next page starts. */
const NOT_SHOWN = new Set(["snapshotAt", "asOf", "next"]);
export const knowledgeKey = (answer) =>
  JSON.stringify(answer, (name, value) => (NOT_SHOWN.has(name) ? undefined : value));

const WANTED = new Set([
  "command.succeeded",
  "command.failed",
  "command.unknown",
  "run.succeeded",
  "run.failed",
  "run.cancelled",
  "run.interrupted",
]);
/** What can change what a harness knows, or which runs used it: a change, or a run that ended. */
export const knowledgeWants = (event) => WANTED.has(event);

/** The address of the page under any open inspector. */
export const pageHash = () => withoutInspect(pageNow());

/**
 * What Home says this person can do on some harness, or null when it did not say. It hides a
 * control, and proves nothing.
 */
export async function canOf() {
  const me = await call("me.get");
  if (!me.ok) return null;
  return typeof me.body?.can === "object" && me.body.can !== null ? me.body.can : {};
}

/** Whether a control for it is drawn: Home answers for one it could not say this of before. */
export const mayTry = (can, permission) => can === null || can[permission] === true;

export const errorOf = (answer) => ({
  error: { status: answer.status, message: answer.error?.message },
});

/** The other ways to make a page's read, as a button. */
export const readAs = (op, harness, more = {}) =>
  el("div", { class: "know-read" }, [
    equivalentsButton({
      op,
      params: { h: harness, ...(more.params ?? {}) },
      ...(more.query === undefined ? {} : { query: more.query }),
      homeUrl: typeof window === "undefined" ? null : window.location?.origin,
    }),
  ]);

/**
 * One Knowledge page: its heading, the words under it, what stays put above the part that is
 * redrawn, and that part. `draw(host, answer, page)` gets an answer with no error.
 */
export function knowledgePage(root, ctx, { title, lead, above = [], name, read, draw, label }) {
  clear(root);
  const heading = el("h2", { tabindex: "-1", text: title });
  const body = el("div", { class: "project-page know-page" }, [skeleton(4)]);
  /** What a change did, while the page under it is older than that. Its dialog says it aloud. */
  const older = el("p", { class: "know-status" });
  const parts = [heading, lead === undefined ? null : el("p", { text: lead }), ...above, older];
  for (const node of [...parts, body]) if (node !== null) root.appendChild(node);
  const page = livePage({
    ctx,
    heading,
    body,
    wants: knowledgeWants,
    key: knowledgeKey,
    words: {
      changed: `${label ?? title} changed.`,
      show: `Show what changed${name === undefined ? "" : ` in ${name}`}`,
      // The change a person just made is said by its dialog, and not talked over.
      updated: () => (justTold() ? null : `${label ?? title} updated.`),
    },
    read: reader(async () => {
      const answer = await read();
      if (answer.error === undefined) older.textContent = "";
      return answer;
    }),
    draw: (host, answer, live) => {
      if (answer.error !== undefined) host.appendChild(errorFor(answer.error, live));
      else draw(host, answer, live);
    },
  });
  page.tell = (words) => {
    older.textContent = words;
  };
  return { page, heading, body };
}

export const part = (title, children, { id } = {}) =>
  el("section", { class: "project-part", "aria-label": title }, [
    el("h3", { id: id ?? null, tabindex: id === undefined ? null : "-1", text: title }),
    ...children,
  ]);

/** What a list had to leave out, or could not read, a sentence each. */
export function notesList(notes) {
  const lines = (Array.isArray(notes) ? notes : [])
    .map((note) => note?.message)
    .filter((message) => typeof message === "string" && message !== "");
  return lines.length === 0
    ? null
    : el(
        "ul",
        { class: "know-notes" },
        lines.map((message) => el("li", { text: message })),
      );
}

/** One item as a line: what it is, its name, its state, and where it came from. */
export function itemRow(row, more = []) {
  return el("li", { class: "project-row know-row", dataset: { item: row.id } }, [
    el("span", { class: "chip", text: row.kind }),
    " ",
    el("a", {
      href: row.href,
      dataset: { focus: `open-${row.id}` },
      text: row.title,
    }),
    " ",
    statusBadge(row.state.tone, row.state.word),
    row.thredz ? [" ", el("span", { class: "chip", text: "Thredz" })] : null,
    row.personal ? [" ", el("span", { class: "chip", text: "Personal data" })] : null,
    el("div", { class: "muted" }, [
      row.from,
      ` · ${row.use}`,
      row.confidence === null ? null : ` · ${row.confidence}`,
      row.updated === null ? null : [" · ", timeNode(row.dated, row.updated, "")],
      row.replacedBy === null
        ? null
        : [
            " · ",
            el("a", {
              href: row.replacedBy,
              text: `Replaced by another ${row.kind.toLowerCase()}`,
            }),
          ],
      row.cases === null ? null : [" · ", el("a", { href: row.cases, text: "Open it in Cases" })],
    ]),
    ...more,
  ]);
}

/**
 * The button that adds the next page to a list. `read(cursor)` answers a page, and `add(page)`
 * draws it and answers its first new node. Focus goes there, and how many there are now is
 * said once.
 *
 * `isOther(page)` says that the answer is of another list than the one on screen: something
 * changed since, that place is in no list any more, and Home answered its first page. Then
 * `live`, the page, is read again from the start.
 */
export function moreButton({ next, read, add, isOther, live, label = "Show more", said }) {
  let cursor = next;
  const status = el("span", { class: "muted", role: "status" });
  const button = el("button", { class: "btn", type: "button", text: label });
  button.addEventListener("click", async () => {
    if (button.getAttribute("aria-disabled") === "true") return;
    button.setAttribute("aria-disabled", "true");
    status.textContent = "";
    const answer = await read(cursor);
    button.removeAttribute("aria-disabled");
    if (!answer.ok) {
      status.textContent = answer.error?.message ?? "Home could not read more.";
      return;
    }
    if (isOther(answer.body)) {
      if (await live.refresh()) announce("The list changed, so it starts again.");
      else status.textContent = `The list changed. ${NOT_UPDATED}`;
      return;
    }
    const first = add(answer.body);
    cursor = answer.body.next;
    first?.focus();
    announce(said(answer.body));
    if (typeof cursor !== "string") button.remove();
  });
  return el("div", { class: "know-more" }, [button, " ", status]);
}

// ---------------------------------------------------------------------------
// The filters
// ---------------------------------------------------------------------------

const ANY = "";

function select(label, options, value, onChange) {
  const node = el(
    "select",
    { class: "input" },
    options.map(([id, words]) => el("option", { value: id, text: words })),
  );
  node.value = value ?? ANY;
  node.addEventListener("change", () => onChange(node.value));
  return {
    node,
    field: el("label", { class: "know-filter" }, [el("span", { text: label }), node]),
  };
}

/** The list's filters as real controls. `changed(filters)` hears each new choice. */
function filterForm(filters, changed) {
  let now = filters;
  const set = (name) => (value) => {
    now = { ...now, [name]: value === ANY ? null : value };
    changed(now);
  };
  const words = (table) =>
    Object.entries(table).map(([id, w]) => [id, Array.isArray(w) ? w[0] : w]);
  const types = Object.keys(STORE_WORDS).map((store) => [store, storeWord(store, 2)]);
  const type = select("Type", [[ANY, "Everything"], ...types], now.type, set("type"));
  const state = select(
    "State",
    [["all", "Every state"], ...words(LIFECYCLE_WORDS)],
    now.status,
    set("status"),
  );
  const where = select(
    "Where",
    [[ANY, "Anywhere"], ...words(SCOPE_WORDS)],
    now.scope,
    set("scope"),
  );
  const keptIn = select(
    "Kept in",
    [[ANY, "Here or Thredz"], ...words(BACKEND_WORDS)],
    now.backend,
    set("backend"),
  );
  const tag = el("input", { class: "input", type: "text", autocomplete: "off", maxlength: "64" });
  tag.value = now.tag ?? "";
  const tagged = () => {
    const value = tag.value.trim();
    if (value === (now.tag ?? "")) return;
    set("tag")(value);
  };
  tag.addEventListener("change", tagged);
  const form = el("form", { class: "know-filters" }, [
    el("fieldset", {}, [
      el("legend", { text: "Show" }),
      type.field,
      state.field,
      where.field,
      keptIn.field,
      el("label", { class: "know-filter" }, [el("span", { text: "Tag" }), tag]),
    ]),
  ]);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    tagged();
  });
  const controls = { type: type.node, status: state.node, scope: where.node, backend: keptIn.node };
  return {
    node: form,
    /** Put the controls where the filters are, after something else changed them. */
    show(next) {
      now = next;
      for (const [name, node] of Object.entries(controls)) node.value = next[name] ?? ANY;
      tag.value = next.tag ?? "";
    },
    /** How many of each type there are, known only while no type is chosen. */
    count(stores) {
      for (const [i, [store, name]] of types.entries()) {
        const option = type.node.children[i + 1];
        if (now.type === null) {
          const n = stores?.[store];
          option.textContent = Number.isSafeInteger(n) && n > 0 ? `${name} (${n})` : name;
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const count = (n) => `${n} ${n === 1 ? "item" : "items"}`;

/** What was cleared and can be put back, and the button that clears. */
function workingPart(answer, ctx, page) {
  const now = Date.now();
  const may = mayTry(answer.can, "h.memory.write");
  const cleared = (answer.cleared ?? []).map((item) => ({
    item,
    row: rowModel(item, { now, harness: ctx.id, page: pageHash() }),
    action: actionsOf(item, ctx.id).find((a) => a.kind === "restore") ?? null,
  }));
  if (!may && cleared.length === 0 && answer.cleared !== null) return null;
  const open = (action, item, focus) => (opener) =>
    openChange({ action, item, harness: ctx.id, host: pageHost(page, opener, focus) });
  return part("Working memory", [
    el("p", {
      class: "muted",
      text: "What the harness is in the middle of: its focus, plans and goals.",
    }),
    may ? changeButton(CLEAR_ALL, { focus: "clear", open: open(CLEAR_ALL, null, "clear") }) : null,
    answer.cleared === null
      ? el("p", { text: "Home could not read what was cleared and can be restored." })
      : null,
    cleared.length === 0
      ? null
      : [
          el("h4", { text: "Cleared, can be restored" }),
          el(
            "ul",
            { class: "project-rows" },
            cleared.map(({ item, row, action }) =>
              el("li", { class: "project-row" }, [
                row.title,
                row.expires === null ? null : ` · gone for good on ${row.expires.text}`,
                action === null
                  ? null
                  : action.button
                    ? [
                        " ",
                        changeButton(action, {
                          named: `${row.title}${row.updated === null ? "" : `, cleared ${row.updated.text}`}`,
                          focus: `restore-${item.id}`,
                          open: open(action, item, `restore-${item.id}`),
                        }),
                        twinOf(action, `Restore ${row.title}`),
                      ]
                    : [
                        el("span", { class: "muted", text: ` · ${action.reason}` }),
                        action.command === null ? null : twinOf(action, `Restore ${row.title}`),
                      ],
              ]),
            ),
          ),
        ],
  ]);
}

/** The older panels, each of which works on one store at a time. */
function toolLinks(ctx) {
  const tools = [
    ["facts", "Facts and recall"],
    ["continuity", "Continuity"],
    ["wiki", "Wiki editor"],
    ["dream", "Dream"],
    ["watchme", "Watchme"],
    ["learning", "Learning"],
    ["knowledge", "Knowledge sync"],
  ];
  return part("More memory tools", [
    el(
      "ul",
      { class: "know-links" },
      tools.map(([id, label]) =>
        el("li", {}, [
          el("a", { href: hrefHarness(ctx.id, "knowledge", "memory", id), text: label }),
        ]),
      ),
    ),
  ]);
}

/**
 * What was cleared, asked for apart: the list above may be showing something else. Null when
 * Home could not read it.
 */
async function clearedOf(ctx, filters) {
  if (filters.scope === "tenant") return [];
  const answer = await call("knowledge.items.list", {
    params: { h: ctx.id },
    query: { status: "deleted-restorable", limit: "50" },
  });
  if (!answer.ok) return null;
  return Array.isArray(answer.body?.items) ? answer.body.items : [];
}

export async function renderKnowledgeItems(root, ctx) {
  let filters = filtersOf(ctx.route?.query);
  /** How many rows are on screen: a page read again is read as far as it was shown. */
  let shown = PAGE_ROWS;
  let latest = 0;
  /** What is said of the list when a filter was changed: how many it holds now. */
  let said = "";
  const trouble = el("p", { class: "know-status", role: "status" });
  const ask = (query) => call("knowledge.items.list", { params: { h: ctx.id }, query });
  const choose = async (next) => {
    filters = next;
    shown = PAGE_ROWS;
    latest += 1;
    const turn = latest;
    ctx.setQuery?.(addressOf(filters));
    trouble.textContent = "";
    const drew = await page.show();
    if (turn !== latest || ctx.signal?.aborted === true) return;
    if (drew) announce(said);
    else trouble.textContent = "Home could not read this list. The one before is still shown.";
  };
  const form = filterForm(filters, (next) => void choose(next));
  const clearFilters = () => {
    const none = { ...NO_FILTERS, status: "all" };
    form.show(none);
    void choose(none).then(() => heading.focus());
  };

  const draw = (host, answer, live) => {
    const { list, filters: of } = answer;
    const at = { now: Date.now(), harness: ctx.id, page: pageHash() };
    const items = Array.isArray(list.items) ? list.items : [];
    const total = Number.isSafeInteger(list.total) ? list.total : items.length;
    said = `${count(total)}.`;
    form.count(list.stores);
    const rows = el(
      "ul",
      { class: "project-rows" },
      items.map((item) => itemRow(rowModel(item, at))),
    );
    const shownLine = el("p", {}, [
      `${count(total)}. ${statesShown(of)} `,
      of.status === "all"
        ? null
        : el("button", {
            class: "btn btn-ghost",
            type: "button",
            text: "Show everything",
            onClick: () => {
              const all = { ...of, status: "all" };
              form.show(all);
              void choose(all).then(() => heading.focus());
            },
          }),
    ]);
    const parts = [
      // Only when Home said so: a right that could not be read is not one that is missing.
      answer.can === null || answer.can["h.read.content"] === true
        ? null
        : el("p", { text: "Facts are hidden: you can see names here, not what they say." }),
      of.scope === "tenant" ? null : workingPart(answer, ctx, live),
      part("What it knows", [
        shownLine,
        items.length === 0 ? emptyFor(emptyOf(list.empty, { onClear: clearFilters })) : rows,
        typeof list.next === "string"
          ? moreButton({
              next: list.next,
              read: (cursor) => ask(listQuery(of, cursor)),
              live,
              isOther: (more) => more.snapshotAt !== list.snapshotAt,
              add: (more) => {
                const added = more.items.map((item) => itemRow(rowModel(item, at)));
                rows.append(...added);
                shown += added.length;
                return added[0]?.querySelector("a") ?? null;
              },
              said: () => `${rows.children.length} of ${total} shown.`,
            })
          : null,
        notesList(list.notes),
        list.truncated?.reason === undefined
          ? null
          : el("p", { class: "muted", text: String(list.truncated.reason) }),
        readAs("knowledge.items.list", ctx.id, { query: listQuery(of) }),
      ]),
      toolLinks(ctx),
    ];
    for (const node of parts) if (node !== null) host.appendChild(node);
  };

  const { page, heading } = knowledgePage(root, ctx, {
    title: "Memory",
    lead: "Everything this harness knows, and where each part of it came from.",
    above: [form.node, trouble],
    read: async () => {
      const asked = filters;
      const [list, cleared, can] = await Promise.all([
        ask({ ...listQuery(asked), limit: String(Math.min(shown, 500)) }),
        clearedOf(ctx, asked),
        canOf(),
      ]);
      return list.ok ? { list: list.body, cleared, can, filters: asked } : errorOf(list);
    },
    draw,
  });
  await page.show();
}

/** One of the older panels, under a way back to the list. */
export async function renderMemoryTools(root, ctx, fabric) {
  clear(root);
  const host = el("div", {});
  root.append(
    el("div", { class: "crumb-line" }, [
      el("a", { href: hrefHarness(ctx.id, "knowledge", "memory"), text: "Back to Memory" }),
    ]),
    el("h2", { tabindex: "-1", text: "More memory tools" }),
    host,
  );
  await fabric.renderMemoryFabric(host, ctx);
}
