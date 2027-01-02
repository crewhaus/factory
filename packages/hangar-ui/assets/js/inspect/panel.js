/**
 * The inspector: one object, opened in place over the page it lives on.
 *
 * - An object link (`#/i/<ref>`) is resolved through `refs.resolve`; the address
 *   is replaced (no history entry) by the object's home route with
 *   `?inspect=<ref>`, and that page draws with the inspector over it. A link that
 *   opens nothing says why in words, and a bare id that may name several things
 *   lists them as links.
 * - `?inspect=<ref>` on any page opens the inspector: a side panel on a wide
 *   screen beside the page (the page keeps its width clear of it), its heading
 *   taking focus, Escape anywhere closing it (after any open dialog or tooltip)
 *   and focus returning to what opened it; under the narrow breakpoint a
 *   full-screen dialog, which keeps focus inside while it is open. Opening or
 *   closing it never draws the page again.
 * - It and the assistant's panel take the same place: opening one closes the other. "Ask
 *   about this" in its head opens the assistant about the same object.
 * - The heading names the object: its kind and id, then what Home says about it
 *   once that arrives, on both widths.
 * - Tabs: Summary (what Home says about it, its state in words, its revision),
 *   Technical (the ref, its kind, its revisions, the API request that resolves
 *   it), and the kind's own. A run with records has Summary, Timeline, Why did
 *   this happen?, Context used, Raw records and Live events (`./run/*.js`); a
 *   supervisor execution keeps the run view as its Timeline; a conversation and a
 *   work item list their runs. Something a harness knows has What it says, Why it
 *   believes this, Where it was used and History (`../views/knowledge-inspect.js`).
 * - `inspect-tab` and `inspect-at` in the address pick the tab and what it opens
 *   at. Choosing a tab writes `inspect-tab` in place (no history entry); a link to
 *   the same object with another tab selects it without opening the inspector
 *   again, and focus stays where it is. An unknown tab opens Summary.
 *
 * The DOM is built with `el` only; nothing runs at import.
 */

import { askSlot } from "../assistant/ask.js";
import { el } from "../dom.js";
import { hrefHarness, hrefInspect, refShape, withInspect, withoutInspect } from "../router.js";
import { openDialog } from "../ui/dialog.js";
import { takeSide } from "../ui/side.js";
import { call, discover } from "../v1.js";
import { equivalentsFor } from "./equivalents.js";
import { answerWords, candidateLinks, harnessOfRef, inspectKind } from "./kinds.js";

/** Below this width the inspector is a full-screen dialog (the stylesheet's breakpoint). */
const NARROW = "(max-width: 860px)";

/** The ref a route names, parsed for its shape, or null. */
function refOf(text) {
  return refShape(text);
}

/** Resolve a ref (or a bare id with its harness) through Home. */
export async function resolveRef(ref, harness) {
  return call("refs.resolve", {
    params: { ref },
    ...(typeof harness === "string" && harness !== "" ? { query: { harness } } : {}),
  });
}

/** A short block of plain words: a heading and a sentence. */
function says(title, detail) {
  return [el("h1", { tabindex: "-1", text: title }), el("p", { class: "muted", text: detail })];
}

/**
 * Draw an object link's page: resolve it, then go to the object's page with the
 * inspector over it, or say why it does not open. `go(hash)` replaces the address
 * and draws it.
 */
export async function renderRefRoute(container, route, { signal, go }) {
  const harness = typeof route.query?.harness === "string" ? route.query.harness : undefined;
  const answer = await resolveRef(route.ref, harness);
  if (signal?.aborted) return {};
  const body = answer.ok ? answer.body : null;
  if (body !== null && body.kind !== "candidates") {
    const resolved = typeof body.href === "string" ? body.href.replace(/^\/#\/i\//, "") : route.ref;
    const ref = refOf(resolved) ?? refOf(route.ref);
    const kind = ref === null ? null : inspectKind(ref.kind);
    if (ref !== null && kind !== null) {
      // A link that names a tab or a place in it keeps them.
      const tab = route.query?.["inspect-tab"];
      const at = route.query?.["inspect-at"];
      go(withInspect(kind.homeRoute(ref), `${ref.scope}/${ref.kind}/${ref.id}`, { tab, at }));
      return {};
    }
  }
  const page = el("div", { class: "card inspect-link" });
  if (body !== null && body.kind === "candidates") {
    page.append(...says("This id names more than one thing", "Open the one you meant."));
    page.append(linkList(candidateLinks(body.candidates)));
  } else {
    const words = answerWords(refOf(route.ref), answer);
    page.append(...says(words.title, words.detail));
    if (Array.isArray(words.candidates) && words.candidates.length > 0) {
      page.append(linkList(candidateLinks(words.candidates)));
    }
  }
  page.append(el("p", null, [el("a", { class: "btn", href: "#/", text: "Go to Home" })]));
  container.replaceChildren(page);
  return {};
}

function linkList(links) {
  return el(
    "ul",
    { class: "inspect-candidates" },
    links.map((link) =>
      el("li", null, [
        el("a", { href: link.href, text: link.label }),
        " ",
        el("code", { class: "mono", text: link.ref }),
      ]),
    ),
  );
}

let open = null;

/** Close the inspector, if one is open. */
export function closeInspector() {
  if (open !== null) open.close();
}

/**
 * What the heading says: the kind of object and its id, e.g. "Run run_…". A run's
 * status is in words on its Summary, never as a machine state in the heading.
 */
export function headingText(noun, id) {
  return `${noun} ${id}`;
}

/** Where focus goes when the panel closes: what opened it, or the page's heading once that is gone. */
function backTo(opener) {
  if (opener instanceof HTMLElement && opener.isConnected && opener !== document.body) {
    return opener;
  }
  const page = document.getElementById("view") ?? document.body;
  return page.querySelector(".tab-body h2[tabindex]") ?? page.querySelector("h1") ?? page;
}

/** The address, with this inspector's tab and target written in place (no history entry). */
function writeAddress(refText, tab, at) {
  if (typeof window === "undefined") return;
  const hash = window.location.hash;
  const q = hash.indexOf("?");
  const named = q === -1 ? null : new URLSearchParams(hash.slice(q + 1)).get("inspect");
  if (named !== refText) return;
  const next = withInspect(withoutInspect(hash), refText, { tab, at });
  if (next !== hash) window.history.replaceState(window.history.state, "", next);
}

/**
 * The inspector over the current page for `refText`. `opener` gets focus back
 * when it closes; `onClose` runs after, e.g. to drop `?inspect=` from the address.
 * `tab` and `at` are the address's `inspect-tab` and `inspect-at`.
 */
export function openInspector(refText, { root, opener = null, onClose, tab, at, reopen } = {}) {
  // The one open before is replaced: its own address keys are this one's now.
  if (open !== null) open.close({ replaced: true });
  const ref = refOf(refText);
  if (ref === null) return null;
  // The assistant and the inspector share the place beside the page: one closes the other.
  const release = takeSide("inspector", () => closeInspector());
  const kind = inspectKind(ref.kind);
  const title = kind?.title?.(ref) ?? headingText(kind?.noun ?? "Object", ref.id);
  const canonical = `${ref.scope}/${ref.kind}/${ref.id}`;
  const titleId = "inspector-title";
  const heading = el("h2", { id: titleId, tabindex: "-1", text: title });
  const content = el("div", { class: "inspector-body" });
  // What a tab opened (a stream, a play back) ends when another tab is chosen or it closes.
  let tabAbort = null;
  let current = { id: null, at: null };
  // The heading the reader sees: the side panel's, or the dialog's own title.
  let shown = heading;
  const tabs = tabStrip(kind?.tabs ?? [], (chosen, opts = {}) => {
    // A control inside the tab chose another tab: its content goes now, so the chosen
    // tab's button takes focus first (a view that moves focus itself does so after).
    if (typeof document !== "undefined" && content.contains(document.activeElement)) {
      tabs.node.querySelector('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
    }
    tabAbort?.abort();
    tabAbort = new AbortController();
    current = { id: chosen.id, at: typeof opts.at === "string" ? opts.at : null };
    if (opts.write !== false) writeAddress(canonical, chosen.id, current.at ?? undefined);
    void drawTab(content, ref, chosen, tabAbort.signal, {
      ...opts,
      heading: () => shown,
      // The object changed, or got another id: the same place shows it as it is now.
      reopen: (next, tabId) => reopen?.(next, tabId, returnTo),
      toTab: () => tabs.node.querySelector('[role="tab"][aria-selected="true"]')?.focus(),
      select: (id, more = {}) => {
        const i = tabs.indexOf(id);
        if (i !== -1) tabs.select(i, more);
      },
    });
  });
  const narrow = typeof window !== "undefined" && window.matchMedia?.(NARROW).matches === true;
  const returnTo =
    opener instanceof HTMLElement && opener.isConnected ? opener : document.activeElement;
  let closed = false;
  let quiet = false;
  // This inspector's handle: `open` while it is the one on screen.
  const me = { refText: canonical };
  const finish = () => {
    if (closed) return;
    closed = true;
    tabAbort?.abort();
    release();
    if (open === me) open = null;
    if (!quiet && typeof onClose === "function") onClose();
  };
  let node;
  if (narrow) {
    const dialog = openDialog({
      title,
      body: [tabs.node, content],
      // Not the side panel's class: its fixed box would keep the dialog from filling the screen.
      className: "modal card inspector-full",
      dataset: { inspector: ref.kind },
      initialFocus: "heading",
      returnFocus: returnTo,
      actions: [
        askSlot(canonical),
        el("button", {
          class: "btn",
          type: "button",
          text: "Close",
          onClick: () => dialog.close(),
        }),
      ],
      onClose: () => {
        finish();
        if (!quiet && document.activeElement === document.body) backTo(returnTo).focus();
      },
    });
    node = dialog.node;
    shown = dialog.node.querySelector(`#${dialog.node.getAttribute("aria-labelledby")}`) ?? heading;
    me.close = ({ replaced = false } = {}) => {
      quiet = replaced;
      dialog.close();
    };
  } else {
    const closeBtn = el("button", {
      class: "btn btn-ghost inspector-close",
      type: "button",
      text: "Close",
      "aria-label": "Close the inspector",
    });
    const panel = el(
      "aside",
      { class: "inspector card", "aria-labelledby": titleId, dataset: { inspector: ref.kind } },
      [
        el("div", { class: "inspector-head" }, [
          heading,
          el("div", { class: "inspector-head-actions" }, [askSlot(canonical), closeBtn]),
        ]),
        tabs.node,
        content,
      ],
    );
    node = panel;
    // Escape from the page closes it too: the app's one key layer calls closeInspector.
    const close = ({ replaced = false } = {}) => {
      quiet = replaced;
      panel.remove();
      if (!replaced) backTo(returnTo).focus({ preventScroll: true });
      finish();
    };
    closeBtn.addEventListener("click", () => close());
    panel.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    });
    (root ?? document.getElementById("view") ?? document.body).appendChild(panel);
    heading.focus();
    me.close = close;
  }
  open = me;
  me.connected = () => node.isConnected;
  me.select = (tabId, target) => {
    const i = tabs.indexOf(tabId);
    const next = i === -1 ? 0 : i;
    const want = typeof target === "string" && target !== "" ? target : null;
    if (tabs.ids[next] === current.id && want === current.at) return;
    tabs.select(next, { ...(want !== null ? { at: want } : {}), write: false });
  };
  const first = tabs.indexOf(tab);
  tabs.select(first === -1 ? 0 : first, {
    ...(first !== -1 && typeof at === "string" && at !== "" ? { at } : {}),
    write: false,
  });
  return me;
}

/** A tab strip: buttons with `aria-selected`, Left/Right moving between them. */
function tabStrip(tabs, onSelect) {
  const list = el("div", { class: "inspector-tabs", role: "tablist", "aria-label": "Views" });
  const buttons = tabs.map((tab, i) =>
    el("button", {
      type: "button",
      role: "tab",
      id: `inspector-tab-${tab.id}`,
      "aria-selected": "false",
      tabindex: "-1",
      text: tab.label,
      onClick: () => select(i),
    }),
  );
  const select = (i, opts) => {
    buttons.forEach((button, j) => {
      button.setAttribute("aria-selected", String(i === j));
      button.tabIndex = i === j ? 0 : -1;
    });
    onSelect(tabs[i], opts);
  };
  list.addEventListener("keydown", (event) => {
    const at = buttons.indexOf(document.activeElement);
    if (at === -1) return;
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = (at + step + buttons.length) % buttons.length;
    select(next);
    buttons[next].focus();
  });
  list.append(...buttons);
  return {
    node: list,
    ids: tabs.map((tab) => tab.id),
    indexOf: (id) => tabs.findIndex((tab) => tab.id === id),
    select: (i, opts) => (buttons.length > 0 ? select(i, opts) : undefined),
  };
}

/** The inspection views of a run with records, each loaded when its tab is chosen. */
async function runTabModule(id) {
  switch (id) {
    case "summary":
      return import("./run/summary.js");
    case "timeline":
      return import("./run/timeline.js");
    case "why":
      return import("./run/why.js");
    case "context":
      return import("./run/context.js");
    case "raw":
      return import("./run/raw.js");
    default:
      return null;
  }
}

/** Draw one tab's content. Each tab reads what it shows when it is chosen. */
async function drawTab(content, ref, tab, signal, opts = {}) {
  content.setAttribute("role", "tabpanel");
  content.setAttribute("aria-labelledby", `inspector-tab-${tab.id}`);
  content.replaceChildren(el("p", { class: "muted", text: "Loading…" }));
  const refText = `${ref.scope}/${ref.kind}/${ref.id}`;
  // A run with records: its own views. `timeline` is shared with an execution, whose
  // timeline is the run view (the inspection reads answer 404 for an execution id).
  if (ref.kind === "run" && tab.id !== "technical") {
    if (tab.id === "live") {
      await mountLive(content, ref, signal);
      return;
    }
    const module = await runTabModule(tab.id);
    if (signal.aborted || module === null) return;
    module.mountRunTab(content, {
      ...opts,
      harness: ref.scope,
      run: ref.id,
      refText,
      signal,
      pageHash: () => withoutInspect(window.location.hash || "#/"),
      homeUrl: homeUrl(),
      go: (hash) => {
        window.location.hash = hash;
      },
    });
    return;
  }
  if (tab.id === "timeline") {
    await mountLive(content, ref, signal);
    return;
  }
  if (ref.kind === "knowledge" && tab.id !== "technical") {
    const { mountKnowledgeTab } = await import("../views/knowledge-inspect.js");
    if (signal.aborted) return;
    await mountKnowledgeTab(content, tab.id, {
      ...opts,
      harness: ref.scope,
      item: ref.id,
      signal,
      page: withoutInspect(window.location.hash || "#/"),
    });
    return;
  }
  if (tab.id === "runs") {
    await drawRuns(content, ref, signal);
    return;
  }
  // A conversation's Summary is what its records say: its status, its gaps, its runs.
  if (ref.kind === "session" && tab.id === "summary") {
    const { mountSessionSummary } = await import("./run/summary.js");
    if (signal.aborted) return;
    await mountSessionSummary(content, { harness: ref.scope, session: ref.id, signal });
    return;
  }
  const answer = await resolveRef(refText);
  // Another tab was chosen while this one read: it draws instead.
  if (signal.aborted) return;
  if (!answer.ok) {
    const words = answerWords(ref, answer);
    content.replaceChildren(
      el("p", { text: words.title }),
      el("p", { class: "muted", text: words.detail }),
    );
    return;
  }
  const body = answer.body ?? {};
  if (tab.id === "summary") {
    const harness = harnessOfRef(ref);
    // A decision's Summary is its decision card: who decided is the server's sentence.
    const decisionSlot =
      ref.kind === "decision" ? el("div", { class: "inspector-decision" }) : null;
    content.replaceChildren(
      el("p", { class: "inspector-summary", text: String(body.summary ?? "") }),
      ...(decisionSlot !== null ? [decisionSlot] : []),
      el("dl", { class: "kv" }, [
        el("dt", { text: "Revision" }),
        el("dd", { class: "mono", text: String(body.rev ?? "—") }),
        ...(harness !== null
          ? [
              el("dt", { text: "Harness" }),
              el("dd", null, [el("a", { href: hrefHarness(harness), text: harness })]),
            ]
          : []),
      ]),
    );
    if (decisionSlot !== null) {
      const [one, cards] = await Promise.all([
        call("decisions.get", { params: { ref: refText } }),
        import("../views/decision-card.js"),
      ]);
      if (signal.aborted) return;
      if (one.ok) decisionSlot.replaceChildren(cards.renderDecisionCard(one.body));
    }
    return;
  }
  // Technical: the ref, its kind, its revisions, and the request that resolves it.
  const revisions =
    body.revisions && typeof body.revisions === "object" ? Object.entries(body.revisions) : [];
  const table = await discover().catch(() => null);
  if (signal.aborted) return;
  const row = table?.operations?.find((op) => op.id === "refs.resolve") ?? null;
  const forms = equivalentsFor(row, { ref: refText }, { homeUrl: homeUrl() });
  content.replaceChildren(
    el("dl", { class: "kv" }, [
      el("dt", { text: "Ref" }),
      el("dd", null, [el("code", { class: "mono", text: refText })]),
      el("dt", { text: "Kind" }),
      el("dd", { class: "mono", text: String(body.kind ?? ref.kind) }),
      ...revisions.flatMap(([name, value]) => [
        el("dt", { text: name }),
        el("dd", { class: "mono", text: String(value) }),
      ]),
    ]),
    "none" in forms
      ? el("p", { class: "muted", text: forms.none })
      : el("details", { class: "inspector-api" }, [
          el("summary", { text: "View API request" }),
          el("pre", { class: "mono", tabindex: "0", text: forms.http }),
          el("pre", { class: "mono", tabindex: "0", text: forms.curl }),
          el("pre", { class: "mono", tabindex: "0", text: forms.api }),
        ]),
  );
}

/** The run view, live: a run's events as its stream sends them. */
async function mountLive(content, ref, signal) {
  const { mountRunView } = await import("../runview/index.js");
  content.replaceChildren();
  if (signal.aborted) return;
  mountRunView(content, { harness: ref.scope, run: ref.id, signal });
}

/** The runs a conversation holds, or a work item's, each a link to its own inspector. */
async function drawRuns(content, ref, signal) {
  const answer =
    ref.kind === "session"
      ? await call("inspect.session", { params: { h: ref.scope, sess: ref.id } })
      : await call("inspect.work", { params: { ref: `${ref.scope}/${ref.kind}/${ref.id}` } });
  if (signal.aborted) return;
  if (!answer.ok) {
    content.replaceChildren(
      el("p", { text: String(answer.error?.message ?? "Home could not answer.") }),
      ...(typeof answer.error?.verb === "string"
        ? [el("p", { class: "muted" }, ["What helps: ", el("code", { text: answer.error.verb })])]
        : []),
    );
    return;
  }
  const body = answer.body ?? {};
  const runs =
    ref.kind === "session"
      ? (Array.isArray(body.sessionRuns) ? body.sessionRuns : []).filter(
          (r) => typeof r === "string",
        )
      : (Array.isArray(body.runs) ? body.runs : [])
          .map((r) => r?.run)
          .filter((r) => typeof r === "string");
  if (runs.length === 0) {
    const empty = body.empty !== null && typeof body.empty === "object" ? body.empty : null;
    content.replaceChildren(
      el("p", {
        text:
          typeof empty?.note === "string"
            ? empty.note
            : "No run with records is in this conversation. Runs from before CrewHaus 0.9.0 keep no run records.",
      }),
      ...(typeof empty?.verb === "string"
        ? [el("p", { class: "muted" }, ["What helps: ", el("code", { text: empty.verb })])]
        : []),
    );
    return;
  }
  content.replaceChildren(
    el(
      "ul",
      { class: "inspect-candidates" },
      runs.map((run) =>
        el("li", null, [
          el("a", { href: hrefInspect(`${ref.scope}/run/${run}`), text: `Run ${run}` }),
        ]),
      ),
    ),
    ...(body.truncated === true
      ? [el("p", { class: "muted", text: "Only the newest runs are listed." })]
      : []),
  );
}

/** Home's address as this browser reaches it. */
export function homeUrl() {
  return typeof window === "undefined" ? null : window.location.origin;
}

/**
 * After a page has drawn, or when only its `?inspect=` changed: open the inspector
 * it names over the page, focus returning to `opener` when it closes, and drop the
 * parameter from the address (no history entry) when the inspector closes.
 */
export function inspectAfterRoute(route, root, { opener = null } = {}) {
  const ref = route?.query?.inspect;
  if (typeof ref !== "string" || refOf(ref) === null) {
    closeInspector();
    return;
  }
  const tab = route.query["inspect-tab"];
  const at = route.query["inspect-at"];
  // The same object, still on screen: only its tab or target changed.
  if (open !== null && open.refText === ref && open.connected?.() === true) {
    open.select(tab, at);
    return;
  }
  openFor(ref, { root, opener, tab, at });
}

/** Open the inspector the address names, and keep the two in step until it closes. */
function openFor(ref, { root, opener, tab, at }) {
  openInspector(ref, {
    root,
    opener,
    tab,
    at,
    // Only this inspector's own `?inspect=` is dropped: a newer one may have replaced it.
    onClose: () => {
      const hash = window.location.hash;
      const at = hash.indexOf("?");
      const named = at === -1 ? null : new URLSearchParams(hash.slice(at + 1)).get("inspect");
      if (named !== ref) return;
      window.history.replaceState(window.history.state, "", withoutInspect(hash));
    },
    reopen: (next, tabId, from) => {
      const page = withoutInspect(window.location.hash);
      if (next === null) {
        closeInspector();
        return;
      }
      window.history.replaceState(
        window.history.state,
        "",
        withInspect(page, next, { tab: tabId }),
      );
      openFor(next, { root, opener: from, tab: tabId });
    },
  });
}
