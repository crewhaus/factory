/**
 * A run's Timeline in the inspector: what the run recorded, nested by span, oldest at
 * the top, paged back from the newest, and kept current while the run goes on.
 *
 *   mountRunTab(content, ctx)   ctx: {harness, run, refText, signal, select, at?,
 *                                     focus?, playback?, pageHash, homeUrl}
 *
 * - **Views.** Key events by default; "Everything recorded" (a toggle) reads every
 *   entry. Group filters (Messages, Tools, Checks, Models and routing, Context, Cost,
 *   Gaps) narrow what is drawn of the pages read.
 * - **Nesting.** A semantic list per level, with a disclosure button on each step
 *   that holds others: a turn holds its model calls and tools, a tool its checks.
 * - **Paging.** "Show earlier events" reads the page before the oldest one drawn.
 * - **Live.** While the run has not ended, its event stream only nudges: a frame asks
 *   for the entries after the newest one drawn, at most once per `nudgeEveryMs`.
 *   New entries follow the reader only while they are at the bottom; scrolled up,
 *   nothing moves and "N new events — Jump to latest" says what arrived. A stream
 *   that pauses or drops is opened again from the last frame it sent (`followRun`);
 *   one that ends first asks whether the run has ended, and is opened again only when it
 *   has not; one that is refused says that live updates stopped.
 * - **Links.** Every entry has "Copy link", which opens the timeline at it; "Why did
 *   this happen?" where it is a step; "Context used" on a model call.
 * - **Play back** steps through the whole record, oldest first, reading timeline pages
 *   only. It runs nothing.
 *
 * `createTimeline` is pure over an injected `call`; the DOM is built with `el` only.
 */

import { copyBtn, el } from "../../dom.js";
import { hrefInspect, withInspect } from "../../router.js";
import { TERMINAL_RUN_EVENTS } from "../../runview/adapter.js";
import { openRunStream } from "../../runview/stream.js";
import { announce } from "../../ui/live.js";
import { call as v1Call } from "../../v1.js";
import { badge, equivalentsButton, fill, gapList, refusalBlock } from "./common.js";
import {
  NO_CONTENT_ACCESS,
  TIMELINE_GROUPS,
  agoWords,
  contextTargetFor,
  filterEntries,
  gapLines,
  helperRunOf,
  isFinalStatus,
  refusalWords,
  timelineEmpty,
  timelineRows,
  whyActionFor,
} from "./models.js";
import { mountPlayback } from "./playback.js";

/** The timeline's own options. */
export const TIMELINE_DEFAULTS = Object.freeze({
  /** At most one read of new entries per this long, however many frames arrive. */
  nudgeEveryMs: 1000,
  /** Entries per page read for new entries. */
  newerLimit: 500,
  /** Pages read back to find an entry a link names. */
  findPages: 20,
});

/** What a link to an entry that is gone says. */
export const ENTRY_GONE = "This event is no longer in the record.";

/** The waits before reconnecting a live stream: doubling from `firstMs`, at most `maxMs`. */
export const LIVE_RETRY = Object.freeze({ firstMs: 1000, maxMs: 30_000 });

/** What the status line says when the live stream will not be opened again. */
export const LIVE_STOPPED = Object.freeze({
  signedOut: "Live updates stopped: you are signed out. Sign in and reopen the timeline.",
  refused:
    "Live updates stopped: this run's events could not be read. Reopen the timeline to try again.",
});

/**
 * What the end of the Timeline's live stream means: `"stop"` (this side closed it, or
 * the run ended), `"refused"` (said once, never tried again: a refusal, or the stream
 * said the session ended), `"check"` (it ended and sent no frame that says the run has:
 * the run's summary is read to know) or `"retry"` (a pause at a cap, a new execution of
 * the run, or a drop: opened again from the last frame). `reason` is the stream's own:
 * `"ended"`, `"dropped"`, `"closed"` or `"refused:<status>"`; `paused` says it sent a
 * pause before it ended.
 */
export function liveStreamNext({
  reason,
  ended = false,
  aborted = false,
  signedOut = false,
  paused = false,
}) {
  if (aborted || ended || reason === "closed") return "stop";
  if (signedOut) return "refused";
  if (typeof reason === "string" && reason.startsWith("refused:")) return "refused";
  return reason === "ended" && !paused ? "check" : "retry";
}

/**
 * Follow a run's stream while it goes on. A summary whose status is final opens
 * nothing (answers null). Each frame but a pause reaches `onFrame`; a terminal run
 * event closes the stream after it. A stream that pauses or drops is opened again
 * after a wait, with `lastEventId` set to the last frame's id (a pause's `resumeFrom`
 * when it names one), so nothing is read twice. The wait doubles from one try to the
 * next, and starts over only once a frame has moved the reader on: a pause, or an
 * entry of the record. A gap is neither.
 *
 * One that ends by itself asks `reread()` (the run's summary again, in `call`'s shape):
 *  - the run has ended: `onFrame(null)` once ("the run has ended, read once more"), and
 *    nothing is opened again;
 *  - the read is refused: `onStopped("refused:<status>")`, as for a refused stream;
 *  - the run goes on, or its state could not be read: opened again after the wait.
 * A refusal reaches `onStopped(reason)` once. `open` is `openRunStream`'s shape; the
 * timers are injected. Answers `{stop, cursor}`.
 */
export function followRun({
  summary,
  open,
  onFrame,
  onStopped,
  reread = async () => null,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
  retry = LIVE_RETRY,
}) {
  if (isFinalStatus(summary)) return null;
  let cursor = null;
  let ended = false;
  let signedOut = false;
  let stopped = false;
  let attempt = 0;
  let stream = null;
  let timer = null;
  const openLater = () => {
    attempt += 1;
    const wait = Math.min(retry.maxMs, retry.firstMs * 2 ** (attempt - 1));
    timer = setTimer(() => {
      timer = null;
      connect();
    }, wait);
  };
  /** The stream ended and did not say that the run has: ask, once. */
  const check = async () => {
    let answer = null;
    try {
      answer = await reread();
    } catch {
      // Not knowing is not an end: the stream is opened again.
    }
    if (stopped) return;
    if (answer?.ok === true && isFinalStatus(answer.body)) {
      ended = true;
      onFrame(null);
    } else if (answer?.ok === false && answer.status > 0 && answer.status < 500) {
      onStopped?.(`refused:${answer.status}`);
    } else openLater();
  };
  const connect = () => {
    if (stopped) return;
    let paused = false;
    const handle = open({
      lastEventId: cursor,
      onFrame: (frame) => {
        if (stopped || ended) return;
        const id = typeof frame?.id === "string" && frame.id !== "" ? frame.id : null;
        if (frame?.event === "stream.pause") {
          attempt = 0;
          paused = true;
          const from = frame.data?.payload?.resumeFrom;
          cursor = typeof from === "string" && from !== "" ? from : (id ?? cursor);
          return;
        }
        // A gap is no entry of the record: it never starts the wait over.
        if (id !== null && id !== cursor && frame.event !== "stream.gap") attempt = 0;
        if (id !== null) cursor = id;
        if (frame?.event === "auth.expired" || frame?.event === "auth.revoked") {
          signedOut = true;
          return;
        }
        const terminal = TERMINAL_RUN_EVENTS.includes(frame?.event);
        if (terminal) ended = true;
        onFrame(frame);
        if (terminal) stream?.close();
      },
      onEnd: (reason) => {
        stream = null;
        const next = liveStreamNext({ reason, ended, aborted: stopped, signedOut, paused });
        if (next === "refused") onStopped?.(signedOut ? "signed-out" : reason);
        else if (next === "check") void check();
        else if (next === "retry") openLater();
      },
    });
    stream = handle;
  };
  connect();
  return {
    stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
      stream?.close();
      stream = null;
    },
    cursor: () => cursor,
  };
}

/**
 * A disclosure button's words: `visible` is what it shows, `hidden` what only a screen
 * reader hears after it, so its accessible name starts with what is on screen. The
 * words never change with its state: `aria-expanded` says open or closed.
 */
export function disclosureWords(count, title) {
  const visible = `${count} event${count === 1 ? "" : "s"} inside`;
  const named = String(title ?? "").trim();
  return { visible, hidden: named === "" ? "" : ` ${named}` };
}

/**
 * A run's timeline as state over `inspect.timeline` reads, newest first. Pure: the
 * clock (`now`) and the timers (`setTimer`, `clearTimer`) are injected.
 */
export function createTimeline({
  call = v1Call,
  harness,
  run,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
  options = {},
}) {
  const o = { ...TIMELINE_DEFAULTS, ...options };
  const state = {
    view: "key",
    entries: [],
    next: undefined,
    truncated: false,
    empty: undefined,
    gaps: [],
    hidden: false,
    error: null,
  };
  const seen = new Set();
  let lastNudge = Number.NEGATIVE_INFINITY;
  let timer = null;
  let reading = null;
  let stopped = false;

  const read = (query) =>
    call("inspect.timeline", {
      params: { run },
      query: { harness, view: state.view, ...query },
    });

  const take = (page) => {
    state.gaps = Array.isArray(page.gaps) ? page.gaps : [];
    state.truncated = page.truncated === true;
    state.hidden = Array.isArray(page.hidden) && page.hidden.includes("content");
  };

  const api = {
    state: () => state,
    /** The first page of a view, replacing what was read. */
    async load(view = state.view) {
      state.view = view === "full" ? "full" : "key";
      const answer = await read({});
      seen.clear();
      if (!answer.ok) {
        state.error = answer;
        state.entries = [];
        return answer;
      }
      state.error = null;
      const page = answer.body ?? {};
      take(page);
      state.entries = (Array.isArray(page.entries) ? page.entries : []).filter((e) => {
        if (seen.has(e?.id)) return false;
        seen.add(e?.id);
        return true;
      });
      state.next = typeof page.next === "string" ? page.next : undefined;
      state.empty = page.empty;
      return answer;
    },
    /** The page before the oldest entry read; answers how many it added. */
    async earlier() {
      if (state.next === undefined) return 0;
      const answer = await read({ before: state.next });
      if (!answer.ok) return 0;
      const page = answer.body ?? {};
      take(page);
      const added = (Array.isArray(page.entries) ? page.entries : []).filter((e) => {
        if (seen.has(e?.id)) return false;
        seen.add(e?.id);
        return true;
      });
      state.entries = [...state.entries, ...added];
      state.next = typeof page.next === "string" ? page.next : undefined;
      if (state.entries.length > 0) state.empty = undefined;
      return added.length;
    },
    /** The entries after the newest one read; answers them, newest first. */
    async newer() {
      const anchor = state.entries[0]?.id;
      if (anchor === undefined) {
        const before = new Set(seen);
        await api.load(state.view);
        return state.entries.filter((e) => !before.has(e.id));
      }
      const added = [];
      let answer = await read({ after: anchor, limit: String(o.newerLimit) });
      // More arrived than one page holds: read back until the anchor is reached.
      for (let pages = 0; answer.ok && pages < o.findPages; pages += 1) {
        const page = answer.body ?? {};
        let reached = false;
        for (const entry of Array.isArray(page.entries) ? page.entries : []) {
          if (entry?.id === anchor || seen.has(entry?.id)) {
            reached = true;
            break;
          }
          added.push(entry);
        }
        if (reached || typeof page.next !== "string") break;
        answer = await read({ before: page.next, limit: String(o.newerLimit) });
      }
      const fresh = added.filter((e) => {
        if (seen.has(e?.id)) return false;
        seen.add(e?.id);
        return true;
      });
      if (fresh.length > 0) {
        state.entries = [...fresh, ...state.entries];
        state.empty = undefined;
      }
      return fresh;
    },
    /**
     * A frame arrived: read new entries now if the last read was `nudgeEveryMs` ago or
     * more, else once when that time has passed. `onNew(entries)` gets what each read added.
     */
    nudge(onNew) {
      if (stopped) return;
      const t = now();
      if (reading !== null || t - lastNudge < o.nudgeEveryMs) {
        if (timer === null) {
          const wait = Math.max(0, lastNudge + o.nudgeEveryMs - t);
          timer = setTimer(() => {
            timer = null;
            api.nudge(onNew);
          }, wait);
        }
        return;
      }
      lastNudge = t;
      reading = api.newer().then(
        (fresh) => {
          reading = null;
          if (!stopped && typeof onNew === "function") onNew(fresh);
        },
        () => {
          reading = null;
        },
      );
    },
    /** Page back until `id` is read, at most `findPages` pages; answers whether it was. */
    async find(id) {
      for (let pages = 0; pages <= o.findPages; pages += 1) {
        if (state.entries.some((e) => e.id === id)) return true;
        if (state.next === undefined) return false;
        await api.earlier();
      }
      return state.entries.some((e) => e.id === id);
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
  return api;
}

/** Whether motion should be kept to a minimum. */
function reducedMotion() {
  return (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
  );
}

/** "3 new events — Jump to latest". */
function unreadWords(n) {
  return `${n} new event${n === 1 ? "" : "s"} — Jump to latest`;
}

/** A toggle button: its state is `aria-pressed`, its words never change. */
function toggle(label, pressed, onClick) {
  return el("button", {
    type: "button",
    class: "btn btn-ghost it-toggle",
    "aria-pressed": String(pressed),
    text: label,
    onClick,
  });
}

export async function mountRunTab(content, ctx) {
  const timeline = createTimeline({ harness: ctx.harness, run: ctx.run });
  ctx.signal.addEventListener("abort", () => timeline.stop(), { once: true });
  const groups = new Set();
  const expanded = new Set();
  const nodes = new Map();
  let unread = 0;
  let following = true;

  const status = el("p", { class: "muted it-status", role: "status" });
  const fullToggle = toggle("Everything recorded", false, () => {
    void reload(timeline.state().view === "key" ? "full" : "key");
  });
  const groupButtons = TIMELINE_GROUPS.map((group) =>
    toggle(group.label, false, (event) => {
      if (groups.has(group.id)) groups.delete(group.id);
      else groups.add(group.id);
      event.currentTarget.setAttribute("aria-pressed", String(groups.has(group.id)));
      draw();
    }),
  );
  const notices = el("div", { class: "it-notices" });
  const earlierBtn = el("button", {
    type: "button",
    class: "btn btn-ghost it-earlier",
    text: "Show earlier events",
    hidden: true,
    onClick: async () => {
      const before = scroller.scrollHeight;
      const top = scroller.scrollTop;
      await timeline.earlier();
      if (ctx.signal.aborted) return;
      draw();
      // What the reader was looking at stays where it was.
      scroller.scrollTop = top + (scroller.scrollHeight - before);
    },
  });
  const tree = el("ul", { class: "it-tree" });
  const empty = el("div", { class: "it-empty", hidden: true });
  const scroller = el(
    "div",
    { class: "it-scroll", tabindex: "0", role: "region", "aria-label": "Timeline" },
    [earlierBtn, tree, empty],
  );
  const jump = el("button", {
    type: "button",
    class: "btn btn-primary it-jump",
    hidden: true,
    onClick: () => {
      unread = 0;
      following = true;
      // The button goes once used: the list takes focus first, so focus is never lost.
      scroller.focus({ preventScroll: true });
      jump.hidden = true;
      toEnd(true);
    },
  });
  const listView = el("div", { class: "it-list" }, [notices, scroller, jump]);
  const playbackHost = el("div", { class: "it-playback", hidden: true });
  const playBtn = el("button", {
    type: "button",
    class: "btn",
    text: "Play back",
    onClick: () => startPlayback(),
  });
  fill(
    content,
    el("div", { class: "it-tools", role: "group", "aria-label": "What to show" }, [fullToggle]),
    el("div", { class: "it-tools", role: "group", "aria-label": "Show only" }, groupButtons),
    el("div", { class: "it-actions" }, [
      playBtn,
      equivalentsButton({
        op: "inspect.timeline",
        params: { run: ctx.run, h: ctx.harness },
        query: { harness: ctx.harness, view: "full" },
        homeUrl: ctx.homeUrl,
      }),
    ]),
    status,
    listView,
    playbackHost,
  );

  /** Hide `node`; when it holds focus, `to()` (else the list) takes focus first. */
  const hideKeepingFocus = (node, hide, to = () => null) => {
    if (
      hide &&
      !node.hidden &&
      typeof document !== "undefined" &&
      node.contains(document.activeElement)
    ) {
      (to() ?? scroller).focus({ preventScroll: true });
    }
    node.hidden = hide;
  };
  const atBottom = () => scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8;
  const toEnd = (smooth) => {
    scroller.scrollTo?.({
      top: scroller.scrollHeight,
      behavior: smooth && !reducedMotion() ? "smooth" : "auto",
    });
  };
  scroller.addEventListener("scroll", () => {
    following = atBottom();
    if (following && unread > 0) {
      unread = 0;
      if (jump.contains(document.activeElement)) scroller.focus({ preventScroll: true });
      jump.hidden = true;
    }
  });

  /** One entry's row: its title, when, its detail, and what it links to. */
  function entryNode(entry) {
    const id = entry.id;
    const action = whyActionFor(entry);
    const callSpan = contextTargetFor(entry);
    const child = helperRunOf(entry);
    const link = `${ctx.homeUrl ?? ""}/${withInspect(ctx.pageHash(), ctx.refText, { tab: "timeline", at: id })}`;
    const whyBtn =
      action === null
        ? null
        : el("button", {
            type: "button",
            class: "btn btn-ghost it-why",
            text: "Why did this happen?",
            onClick: () =>
              ctx.select("why", { at: action, back: { tab: "timeline", at: id, focus: "why" } }),
          });
    const disclosure = el("button", {
      type: "button",
      class: "btn btn-ghost it-disclose",
      "aria-expanded": "false",
      hidden: true,
    });
    const children = el("ul", { class: "it-tree it-children", hidden: true });
    disclosure.addEventListener("click", () => {
      if (expanded.has(id)) expanded.delete(id);
      else expanded.add(id);
      draw();
    });
    const li = el("li", { class: "it-entry", tabindex: "-1", dataset: { entry: id } }, [
      el("div", { class: "it-entry-row" }, [
        disclosure,
        el("span", { class: "it-entry-title", text: String(entry.title ?? "") }),
        el("time", {
          class: "muted it-entry-time",
          datetime: String(entry.at ?? ""),
          text: agoWords(entry.at, Date.now()) ?? "",
        }),
        entry.importance === "key" ? null : badge("Detail"),
      ]),
      typeof entry.detail === "string" && entry.detail !== ""
        ? el("pre", {
            class: "mono it-pre",
            tabindex: "0",
            "aria-label": `Details: ${String(entry.title ?? "")}`,
            text: entry.detail,
          })
        : null,
      el("div", { class: "it-entry-actions" }, [
        whyBtn,
        callSpan !== null
          ? el("button", {
              type: "button",
              class: "btn btn-ghost",
              text: "Context used",
              onClick: () => ctx.select("context", { at: callSpan }),
            })
          : null,
        child !== null
          ? el("a", {
              class: "btn btn-ghost",
              href: hrefInspect(`${ctx.harness}/run/${child}`),
              text: "Open the helper's run",
            })
          : null,
        copyBtn(link, "Copy link"),
      ]),
      children,
    ]);
    return { li, disclosure, children, whyBtn };
  }

  /** Draw the tree, keeping each entry's node, so focus and open details survive. */
  function drawLevel(list, rows) {
    const want = rows.map((row) => {
      let node = nodes.get(row.entry.id);
      if (node === undefined) {
        node = entryNode(row.entry);
        nodes.set(row.entry.id, node);
      }
      const open = expanded.has(row.entry.id);
      const count = row.children.length;
      node.disclosure.hidden = count === 0;
      node.disclosure.setAttribute("aria-expanded", String(open && count > 0));
      const words = disclosureWords(count, row.entry.title);
      fill(
        node.disclosure,
        words.visible,
        words.hidden !== "" ? el("span", { class: "sr-only", text: words.hidden }) : null,
      );
      node.children.hidden = !(open && count > 0);
      drawLevel(node.children, open ? row.children : []);
      return node.li;
    });
    const keep = new Set(want);
    for (const li of [...list.children]) if (!keep.has(li)) li.remove();
    want.forEach((li, i) => {
      if (list.children[i] !== li) list.insertBefore(li, list.children[i] ?? null);
    });
  }

  function drawNotices() {
    const s = timeline.state();
    const lines = [];
    if (s.hidden) lines.push(el("p", { class: "it-no-content", text: NO_CONTENT_ACCESS }));
    // A page cap or a size limit was hit: the line says so, and Show earlier is beside the list.
    if (s.entries.length > 0 && (s.next !== undefined || s.truncated)) {
      lines.push(
        el("p", {
          class: "muted it-shown",
          text: `Showing the latest ${s.entries.length} event${s.entries.length === 1 ? "" : "s"} of this run.`,
        }),
      );
    }
    const gaps = gapList(gapLines(s.gaps, s.hidden ? ["no-access"] : []));
    if (gaps !== null && s.empty !== "no-data") lines.push(gaps);
    fill(notices, ...lines);
  }

  function draw() {
    const s = timeline.state();
    fullToggle.setAttribute("aria-pressed", String(s.view === "full"));
    drawNotices();
    // The last earlier page read: the button goes, and the oldest entry takes its focus.
    const hideEarlier = () =>
      hideKeepingFocus(earlierBtn, s.next === undefined, () => tree.querySelector(".it-entry"));
    // What replaces the empty state's button while it has focus hands focus on, never to the page.
    const emptyHadFocus = typeof document !== "undefined" && empty.contains(document.activeElement);
    const refocusEmpty = () => {
      if (emptyHadFocus && !empty.contains(document.activeElement)) {
        (empty.querySelector("button") ?? scroller).focus({ preventScroll: true });
      }
    };
    if (s.error !== null) {
      tree.replaceChildren();
      nodes.clear();
      hideEarlier();
      empty.hidden = false;
      fill(empty, refusalBlock(refusalWords(s.error, { what: "this run" })));
      refocusEmpty();
      return;
    }
    const shown = filterEntries(s.entries, groups);
    drawLevel(tree, timelineRows(shown));
    hideEarlier();
    const nothing = timelineEmpty(s, shown.length);
    if (nothing !== null) {
      empty.hidden = false;
      fill(
        empty,
        el("p", { text: nothing.text }),
        nothing.offer !== null
          ? el("button", {
              type: "button",
              class: "btn",
              text: nothing.offer,
              onClick: () => void reload("full"),
            })
          : null,
        gapList(nothing.gaps),
      );
      refocusEmpty();
    } else {
      if (empty.contains(document.activeElement)) scroller.focus({ preventScroll: true });
      empty.hidden = true;
      fill(empty);
    }
  }

  /** The entries a fresh read added: drawn, followed only at the bottom, and said. */
  function merged(fresh) {
    if (ctx.signal.aborted || fresh.length === 0) return;
    const was = following && atBottom();
    draw();
    if (was) toEnd(false);
    else {
      unread += fresh.length;
      jump.textContent = unreadWords(unread);
      jump.hidden = false;
    }
    announce(`${fresh.length} new event${fresh.length === 1 ? "" : "s"}`);
  }

  async function reload(view) {
    status.textContent = "Loading…";
    nodes.clear();
    tree.replaceChildren();
    await timeline.load(view);
    if (ctx.signal.aborted) return;
    status.textContent = "";
    draw();
    toEnd(false);
  }

  function startPlayback() {
    const hadFocus =
      typeof document !== "undefined" &&
      (playBtn.contains(document.activeElement) || listView.contains(document.activeElement));
    playbackHost.hidden = false;
    // Its first line is drawn before the record is read: it takes focus from what goes.
    void mountPlayback(playbackHost, ctx, () => {
      playbackHost.hidden = true;
      playbackHost.replaceChildren();
      listView.hidden = false;
      playBtn.hidden = false;
      playBtn.focus();
    });
    if (hadFocus) playbackHost.querySelector("[tabindex]")?.focus({ preventScroll: true });
    listView.hidden = true;
    playBtn.hidden = true;
  }

  /** Open at one entry: read back until it is there, open what holds it, and focus it. */
  async function openAt(id) {
    const found = await timeline.find(id);
    if (ctx.signal.aborted) return;
    if (!found) {
      draw();
      status.textContent = ENTRY_GONE;
      return;
    }
    // Open every step that holds it, so it is on screen.
    const byId = new Map(timeline.state().entries.map((e) => [e.id, e]));
    const holderOf = new Map();
    const walk = (rows, parent) => {
      for (const row of rows) {
        if (parent !== null) holderOf.set(row.entry.id, parent);
        walk(row.children, row.entry.id);
      }
    };
    walk(timelineRows(filterEntries(timeline.state().entries, groups)), null);
    for (let at = holderOf.get(id); at !== undefined && byId.has(at); at = holderOf.get(at)) {
      expanded.add(at);
    }
    draw();
    const node = nodes.get(id);
    if (node === undefined) return;
    node.li.scrollIntoView?.({ block: "center" });
    following = atBottom();
    if (ctx.focus === "why" && node.whyBtn !== null) node.whyBtn.focus({ preventScroll: true });
    else node.li.focus({ preventScroll: true });
  }

  // A link to an entry reads every entry, so a detail entry is found too.
  const target = typeof ctx.at === "string" && ctx.at !== "" ? ctx.at : null;
  await reload(target !== null ? "full" : "key");
  if (ctx.signal.aborted) return;
  if (ctx.playback === true) startPlayback();
  else if (target !== null) await openAt(target);

  // Live: only while the run has not ended, and the stream only nudges a read.
  const readSummary = () =>
    v1Call("inspect.summary", { params: { run: ctx.run }, query: { harness: ctx.harness } });
  const summary = await readSummary();
  if (ctx.signal.aborted || !summary.ok) return;
  const live = followRun({
    summary: summary.body,
    open: (opts) => openRunStream({ run: ctx.run, harness: ctx.harness, ...opts }),
    reread: readSummary,
    // A frame only nudges; the run's end makes one last read.
    onFrame: () => timeline.nudge(merged),
    onStopped: (reason) => {
      if (ctx.signal.aborted) return;
      status.textContent =
        reason === "signed-out" || reason === "refused:401"
          ? LIVE_STOPPED.signedOut
          : LIVE_STOPPED.refused;
    },
  });
  if (live !== null) ctx.signal.addEventListener("abort", () => live.stop(), { once: true });
}
