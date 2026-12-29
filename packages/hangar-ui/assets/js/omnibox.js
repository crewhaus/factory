/**
 * HM-189 — the ⌘K command menu.
 *
 * A text field, a ranked result list, and — kept visually and behaviourally
 * separate — the ACTIONS the server proposed for the query. Navigation
 * results go somewhere on Enter. Actions do not: Enter (or a click) on an
 * action only ARMS it, opening a confirm row outside the list that shows the
 * exact CLI command, and nothing runs until "Run it" is pressed.
 *
 * That split is the point. A menu that can start a daemon on Enter is a
 * loaded gun on the keyboard; one that can only ever propose, and shows its
 * CLI twin while proposing, is a faster way to do the thing you were going
 * to do anyway.
 *
 * One more row can come last: asking Home's assistant about the object the page shows. It
 * opens the assistant with what was typed in its field and sends nothing, so it asks for
 * no confirmation; it is drawn only when the page shows something to ask about.
 *
 * It is a combobox (`ui/listbox.js`): focus stays in the field, the list is
 * a listbox of options only (an option may hold no button), and
 * `aria-activedescendant` follows the arrows. The empty and no-match words
 * sit outside the listbox, in a status line. The whole menu is one native
 * dialog (`ui/dialog.js`), so the page behind is inert and focus returns to
 * whatever opened it.
 *
 * The index itself lives server-side and is built lazily (nothing is
 * indexed until the first query), so opening this overlay on a hundred-
 * harness machine costs one request, not a scan.
 */

import { api } from "./api.js";
import { el, emptyState, toast } from "./dom.js";
import { ROUTES } from "./routes.js";
import { openDialog } from "./ui/dialog.js";
import { comboboxKey, wireCombobox } from "./ui/listbox.js";
import { timeEl } from "./ui/time.js";
import { fmtRelativeTime } from "./util.js";
import { createAction } from "./v1.js";

/** Debounce for keystroke → request. Short enough to feel live, long enough
 *  that a fast typist issues one request per word, not per letter. */
const DEBOUNCE_MS = 120;

/** Kind → the short label shown in the row's leading chip. */
const KIND_LABEL = {
  harness: "harness",
  group: "group",
  tag: "tag",
  session: "session",
  wiki: "wiki",
  fact: "facts",
  dataset: "dataset",
  grader: "grader",
  "eval-run": "eval run",
  incident: "incident",
  approval: "approval",
  action: "action",
  ask: "ask",
};

/**
 * Which api wrapper an action's `route` names. Actions only ever reference
 * the process verbs, and this map is the allowlist that keeps it that way:
 * a server proposing anything else finds no executor here and the row
 * renders disabled with the reason.
 */
const ACTION_EXECUTORS = {
  procStart: (id) => api.procStart(id),
  procStop: (id) => api.procStop(id),
  procRestart: (id) => api.procRestart(id),
  procDrain: (id) => api.procDrain(id),
};

/**
 * The versioned-API operations an action may run in place of a `route`: the same receipted
 * request as a button of the harness's own. Anything else renders disabled.
 */
const OPERATION_ACTIONS = new Set(["controls.pause", "controls.resume", "knowledge.reindex"]);

/**
 * Run an action row: an `operation` row through one `createAction` (its receipt line is
 * the answer), a `route` row through its process executor. Answers `{ok, words}`.
 * `deps` is injected by a test.
 */
export async function runOmniAction(row, deps = { createAction, executors: ACTION_EXECUTORS }) {
  if (typeof row?.operation === "string" && row.operation !== "") {
    if (!OPERATION_ACTIONS.has(row.operation)) {
      return { ok: false, words: `This build cannot run “${row.operation}” from the command menu` };
    }
    const answer = await deps
      .createAction(row.operation, { params: { h: String(row.params?.id ?? "") }, body: {} })
      .run();
    if (!answer.ok) {
      return { ok: false, words: String(answer.error?.message ?? "refused") };
    }
    const line = typeof answer.body?.line === "string" ? answer.body.line : `${row.title} — sent`;
    return { ok: true, words: line };
  }
  const executor = deps.executors[row?.route];
  if (executor === undefined) {
    return { ok: false, words: `This build cannot run “${row?.route}” from the command menu` };
  }
  const res = await executor(row.params?.id);
  // The process routes answer a typed refusal as a BODY; surface it.
  if (res && res.ok === false) {
    return { ok: false, words: String(res.body?.message ?? res.body?.reason ?? "refused") };
  }
  return { ok: true, words: `${row.title} — sent` };
}

let menuCount = 0;

/**
 * Open the menu. Returns `{ close }`; the caller (app.js) owns when it
 * opens, because ⌘K ownership is decided by the `keys.js` reducer.
 */
export function openOmnibox(opts = {}) {
  const onClose = typeof opts.onClose === "function" ? opts.onClose : () => {};
  const about = typeof opts.about === "string" ? opts.about : null;
  menuCount += 1;
  const prefix = `omni-${menuCount}`;
  const input = el("input", {
    class: "omni-input",
    type: "search",
    placeholder: "Search harnesses, sessions, wiki, runs… or type “start <harness>”",
    "aria-label": "Search the fleet",
    autocomplete: "off",
    spellcheck: "false",
  });
  const listNode = el("div", { class: "omni-list", id: `${prefix}-list`, "aria-label": "Results" });
  const status = el("div", { class: "omni-status", role: "status" });
  const confirmRow = el("div", {
    class: "omni-confirm-row",
    role: "group",
    "aria-label": "Confirm this action",
    tabindex: "-1",
    hidden: true,
  });
  const hint = el("div", { class: "omni-hint muted" }, [
    el("span", { text: "Enter opens · actions ask first · Esc closes" }),
  ]);
  const combo = wireCombobox(input, listNode);

  let rows = [];
  let cursor = -1;
  let armed = null;
  let seq = 0;
  let timer = null;

  const dialog = openDialog({
    title: "Search the fleet",
    titleHidden: true,
    className: "omni-panel",
    dataset: { keyOwned: "" },
    dismissOnBackdrop: true,
    initialFocus: input,
    body: [input, listNode, status, confirmRow, hint],
    onClose: () => {
      if (timer !== null) clearTimeout(timer);
      onClose();
    },
  });
  const close = () => dialog.close();

  const optionId = (index) => `${prefix}-opt-${index}`;

  const showStatus = (node) => {
    status.replaceChildren(...(node === null ? [] : [node]));
  };

  const disarm = () => {
    armed = null;
    confirmRow.hidden = true;
    confirmRow.replaceChildren();
  };

  const arm = (index) => {
    const row = rows[index];
    if (row === undefined) return;
    armed = index;
    const runnable = canRunAction(row.route, row.operation);
    const run = el("button", {
      class: "btn btn-danger",
      type: "button",
      text: "Run it",
      disabled: !runnable,
      onClick: () => runAction(row),
    });
    const cancel = el("button", {
      class: "btn btn-ghost",
      type: "button",
      text: "Cancel",
      onClick: () => {
        disarm();
        input.focus();
      },
    });
    // A child that is not there is left out: `replaceChildren` would draw null as text.
    confirmRow.replaceChildren(
      ...[
        el("strong", { text: `${row.title}?` }),
        row.cliTwin !== "" ? el("code", { class: "omni-twin mono", text: row.cliTwin }) : null,
        runnable
          ? null
          : el("span", { class: "muted", text: `this build cannot run “${row.route}” from here` }),
        run,
        cancel,
      ].filter((node) => node !== null),
    );
    confirmRow.hidden = false;
    confirmRow.focus();
  };

  // Escape on the confirm row cancels the action, not the whole menu.
  confirmRow.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    disarm();
    input.focus();
  });

  const paint = () => {
    listNode.replaceChildren(...rows.map((row, i) => rowNode(row, i)));
    combo.setExpanded(rows.length > 0);
    combo.setActive(cursor >= 0 && cursor < rows.length ? optionId(cursor) : null);
    if (rows.length === 0) {
      showStatus(
        input.value.trim() === ""
          ? el("div", null, [
              el("div", { class: "empty-msg", text: "Type to search the fleet" }),
              el("div", {
                class: "empty-verb muted",
                text: "the index is built on demand — nothing is scanned until you ask",
              }),
            ])
          : emptyState(`Nothing matches “${input.value.trim()}”`, "crewhaus harness list"),
      );
    } else showStatus(null);
  };

  const go = (index) => {
    const row = rows[index];
    if (row === undefined) return;
    if (row.kind === "action") {
      arm(index);
      return;
    }
    close();
    if (row.kind === "ask") {
      opts.onAsk?.(about, input.value.trim());
      return;
    }
    window.location.hash = row.href.startsWith("#") ? row.href.slice(1) : row.href;
  };

  const rowNode = (row, index) => {
    const selected = index === cursor;
    const chip = el("span", { class: "omni-kind", text: KIND_LABEL[row.kind] ?? row.kind });
    const children =
      row.kind === "action"
        ? [
            chip,
            el("span", { class: "omni-title", text: row.title }),
            el("code", { class: "omni-twin mono", text: row.cliTwin }),
          ]
        : row.kind === "ask"
          ? [chip, el("span", { class: "omni-title", text: row.title })]
          : [chip, el("span", { class: "omni-title", text: row.title }), entryMeta(row)];
    return el(
      "div",
      {
        class: `omni-row${row.kind === "action" ? " omni-action" : ""}${selected ? " selected" : ""}`,
        role: "option",
        id: optionId(index),
        "aria-selected": selected ? "true" : "false",
        onClick: () => {
          cursor = index;
          paint();
          go(index);
        },
      },
      children,
    );
  };

  const runAction = async (row) => {
    if (!canRunAction(row.route, row.operation)) {
      toast(`This build cannot run “${row.operation ?? row.route}” from the command menu`, "error");
      return;
    }
    disarm();
    try {
      const done = await runOmniAction(row);
      toast(done.words, done.ok ? "info" : "error");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
    close();
  };

  const search = async () => {
    const query = input.value.trim();
    const mine = ++seq;
    if (query === "") {
      rows = [];
      cursor = -1;
      disarm();
      paint();
      return;
    }
    let payload = null;
    try {
      payload = await api.search(query);
    } catch (err) {
      if (mine !== seq) return;
      rows = [];
      cursor = -1;
      paint();
      showStatus(
        emptyState(
          `Search failed: ${err instanceof Error ? err.message : String(err)}`,
          "crewhaus harness list",
        ),
      );
      return;
    }
    if (mine !== seq) return; // a newer keystroke already answered
    rows = omniRows(payload, about);
    cursor = rows.length > 0 ? 0 : -1;
    disarm();
    paint();
  };

  input.addEventListener("input", () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(search, DEBOUNCE_MS);
  });

  input.addEventListener("keydown", (event) => {
    const key =
      event.ctrlKey && event.key === "n"
        ? "ArrowDown"
        : event.ctrlKey && event.key === "p"
          ? "ArrowUp"
          : event.key;
    if (!["ArrowDown", "ArrowUp", "Enter", "Escape"].includes(key)) return;
    if (key === "Escape" && armed === null) return; // the menu itself closes
    const result = comboboxKey(
      { count: rows.length, cursor, kinds: rows.map((r) => r.kind), armed },
      key,
    );
    if (result.effect === null) return;
    event.preventDefault();
    if (result.effect === "disarm") {
      event.stopPropagation();
      disarm();
      return;
    }
    cursor = result.state.cursor;
    if (result.effect === "move") {
      disarm();
      paint();
      document.getElementById(optionId(cursor))?.scrollIntoView({ block: "nearest" });
      return;
    }
    // Enter NEVER runs an action: it asks. Navigation rows go.
    go(result.index);
  });

  paint();
  return { close };
}

/** A result's second line: where it comes from, its owner when it has one,
 *  and how fresh the index is; the subtitle when the server sent none. */
function entryMeta(row) {
  if (row.source === null && row.indexedAt === null) {
    return el("span", { class: "omni-sub muted", text: row.subtitle });
  }
  const parts = [];
  if (row.source !== null) parts.push(el("span", { text: row.source }));
  if (row.owner !== null) parts.push(el("span", { text: ` · ${row.owner}` }));
  if (row.indexedAt !== null) {
    parts.push(el("span", { text: " · " }));
    parts.push(
      timeEl(row.indexedAt, { format: (iso, at) => `indexed ${fmtRelativeTime(iso, at)}` }),
    );
  }
  return el("span", { class: "omni-sub muted" }, parts);
}

/** Whether a payload's action is the one that only opens the assistant. */
const isAsk = (action) => action?.id === "ask" && action.operation === "assistant.ask";

/**
 * The server payload → the overlay's row list: navigation entries first,
 * then actions, then the assistant's row when the page shows an object to ask
 * about (`about`, its ref). Pure, and exported so the ordering and the shape can be
 * tested without a DOM.
 */
export function omniRows(payload, about = null) {
  const body = payload && typeof payload === "object" ? payload : {};
  const entries = Array.isArray(body.entries) ? body.entries : [];
  const actions = Array.isArray(body.actions) ? body.actions : [];
  return [
    ...entries.map((e) => ({
      kind: typeof e.kind === "string" ? e.kind : "harness",
      id: String(e.id ?? ""),
      title: String(e.title ?? ""),
      subtitle: String(e.subtitle ?? ""),
      href: typeof e.href === "string" ? e.href : "#/",
      // Where the result comes from and when it was read; an older server
      // sends neither, and the row falls back to its subtitle.
      source: typeof e.source === "string" && e.source !== "" ? e.source : null,
      indexedAt: typeof e.indexedAt === "string" && e.indexedAt !== "" ? e.indexedAt : null,
      owner: typeof e.owner === "string" && e.owner !== "" ? e.owner : null,
    })),
    ...actions
      .filter((a) => !isAsk(a))
      .map((a) => ({
        kind: "action",
        id: String(a.id ?? ""),
        title: String(a.label ?? ""),
        subtitle: "",
        href: "#/",
        route: String(a.route ?? ""),
        operation: typeof a.operation === "string" && a.operation !== "" ? a.operation : null,
        params: a.params && typeof a.params === "object" ? a.params : {},
        cliTwin: String(a.cliTwin ?? ""),
        // Never trusted from the payload: an action is confirmed here, always.
        confirm: true,
      })),
    ...(about === null ? [] : actions.filter(isAsk).slice(0, 1)).map((a) => ({
      kind: "ask",
      id: "ask",
      title: String(a.label ?? ""),
      confirm: false,
    })),
  ];
}

/** True when this build can execute the named action: a known versioned-API control, or
 *  a known process route. Exported so the row can render disabled-with-reason rather than
 *  failing on click. */
export function canRunAction(route, operation = null) {
  if (typeof operation === "string" && operation !== "") return OPERATION_ACTIONS.has(operation);
  return Object.hasOwn(ACTION_EXECUTORS, String(route)) && Object.hasOwn(ROUTES, String(route));
}
