/**
 * What Work › Sources and Work › Reports share: times said in words, and a page that stays
 * current while it is open.
 *
 * `livePage` reads its page again when the harness's stream names an event the page shows,
 * and draws only what changed. It never redraws under a reader's focus or over something
 * half typed, or while an action of the page is running: it says the page changed and offers
 * it instead. One refresh answers a burst of events, and is announced once, politely. Nothing
 * here scrolls a reader away from what they read: an offer moves only a control in use that it
 * covers, and focus that goes back to a control nobody has in view goes there without scrolling.
 *
 * The words are pure functions, so the tests read them with a fixed clock and no DOM.
 */

import { clear, el } from "../dom.js";
import { openRunStream } from "../runview/stream.js";
import { holdsDraft } from "../ui/draft.js";
import { emptyFor } from "../ui/empty.js";
import { announce } from "../ui/live.js";
import { fmtRelativeTime, parseTs } from "../util.js";

const MONTHS = Object.freeze([
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
]);
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const two = (n) => String(n).padStart(2, "0");

/** "24 November 2026" in UTC, or null for what is no date. */
export function dayWords(iso) {
  const at = parseTs(iso);
  if (at === null) return null;
  const d = new Date(at);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * A time as a page shows it: how long ago while that says something, else its day, with the
 * whole date and time beside it. `dayOnly` is for a thing known only by its day. Null for
 * what is no time: the caller says so in words, and never puts another time in its place.
 */
export function whenModel(iso, now, { dayOnly = false } = {}) {
  const at = parseTs(iso);
  if (at === null) return null;
  const day = dayWords(iso);
  const d = new Date(at);
  return {
    iso,
    text: dayOnly || now - at > 30 * DAY_MS ? day : fmtRelativeTime(iso, now),
    absolute: dayOnly ? day : `${day}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`,
  };
}

/** "3 days", "5 hours", "less than an hour": how long it has been since `iso`. */
export function howLong(iso, now) {
  const at = parseTs(iso);
  const hours = at === null ? 0 : Math.floor((now - at) / HOUR_MS);
  if (hours < 1) return "less than an hour";
  const [count, unit] = hours < 24 ? [hours, "hour"] : [Math.floor(hours / 24), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** "Happened 3h ago", with the whole date for a pointer and for a screen reader; or why not. */
export function timeNode(label, when, unknown) {
  if (when === null) return el("span", { text: `${label}: ${unknown}` });
  return el("span", {}, [
    `${label} `,
    el("time", { datetime: when.iso, title: when.absolute }, [
      when.text,
      when.text === when.absolute
        ? null
        : el("span", { class: "sr-only", text: `, ${when.absolute}` }),
    ]),
  ]);
}

/** What a page shows, as one string to compare: a read's own stamp is not a change. */
export function keyOf(answer) {
  return JSON.stringify(answer, (name, value) => (name === "snapshotAt" ? undefined : value));
}

/**
 * What an event means for an open page: `same` draws nothing, `offer` says the page changed
 * and leaves it alone, `draw` draws it.
 */
export function changeOf({ shown, next, held }) {
  if (next === shown) return "same";
  return held ? "offer" : "draw";
}

/**
 * Why a page's first read gave nothing, with a button that reads again. Home is out of reach
 * only when it gave no answer or failed itself; any other answer says its own reason.
 */
export function errorFor({ status, message }, page) {
  const said = typeof message === "string" && message !== "" ? message : null;
  if (status === 403) {
    return emptyFor({ cause: "no-access", ...(said === null ? {} : { detail: said }) });
  }
  const again = { action: "Retry", onAction: () => void page.refresh() };
  if (said !== null && status >= 400 && status < 500) {
    return emptyFor({ cause: "unreachable", message: said, ...again });
  }
  return emptyFor({
    cause: "connection-failed",
    subject: "Home",
    ...(said === null ? {} : { detail: said }),
    ...again,
  });
}

/** What a page draws, read again each time; once it has been drawn, a failed read changes nothing. */
export function reader(load) {
  let drawn = false;
  return async () => {
    const answer = await load();
    if (answer.error === undefined) drawn = true;
    else if (drawn) return null;
    return answer;
  };
}

/** Whether `node` is where the reader can see it now, as far as its place says. */
function inView(node) {
  const box = node?.getBoundingClientRect?.();
  if (box === undefined) return true;
  return box.bottom > 0 && box.top < (window.innerHeight ?? Number.POSITIVE_INFINITY);
}

/** Whether two nodes are drawn over one another. */
function overlap(one, other) {
  const [a, b] = [one?.getBoundingClientRect?.(), other?.getBoundingClientRect?.()];
  if (a === undefined || b === undefined) return false;
  return a.top < b.bottom && a.bottom > b.top && a.left < b.right && a.right > b.left;
}

/** What a page says when Home did something and then could not say what the page is now. */
export const NOT_UPDATED = "This page could not be updated. Reload it to see what changed.";

/**
 * Show one page and keep it current. `read()` answers what to draw, or null when Home gave
 * nothing new to show; `draw(body, answer, page)` draws it. `wants(event)` picks the events
 * that can change it. Answers `{show, refresh, find}`: `refresh({focus})` is for what the
 * reader asked for, so it draws at once and puts focus on `focus` (a selector), else the
 * heading. It answers false when Home gave nothing to draw, and so does `ended`: what is on
 * screen is then older than what the reader just did, and the caller says so. A page whose
 * read holds more stamps of its own than `snapshotAt` gives a `key` that leaves them out, and
 * one that may have said something itself a moment ago gives `words.updated` as a function:
 * null says nothing, so that is heard to its end.
 *
 * An action of the page calls `began(name, words)` and then `ended(name, {redraw, from,
 * focus})`. While one runs nothing is redrawn, so what it says stays in front of the reader;
 * the events that came meanwhile are answered by one read when the last one ends. An action
 * that ended draws at once, as `refresh` does, only where the reader still is: on `from`, its
 * button, or nowhere. A reader who has moved on is offered the change like any other.
 */
export function livePage({
  ctx,
  heading,
  body,
  read,
  draw,
  wants,
  words,
  key = keyOf,
  stream = openRunStream,
}) {
  const notice = el("div", { class: "project-notice" });
  body.before(notice);
  let shown = null;
  let offered = false;
  let running = false;
  let again = false;
  let asked = 0;
  let drawn = 0;
  let missed = false;
  const actions = new Map();
  const active = () => (typeof document === "undefined" ? null : (document.activeElement ?? null));
  const gone = () => ctx.signal?.aborted === true || !body.isConnected;
  const paint = (turn, answer) => {
    // A read that began before the one on screen is older than it.
    if (turn < drawn) return;
    drawn = turn;
    shown = key(answer);
    offered = false;
    clear(notice);
    draw(clear(body), answer, page);
  };
  const offer = () => {
    if (offered) return;
    offered = true;
    const failed = el("span", {});
    clear(notice).appendChild(
      el("p", {}, [
        `${words.changed} `,
        el("button", {
          class: "btn",
          type: "button",
          text: words.show,
          onClick: async () => {
            if ((await page.refresh()) || gone()) return;
            failed.textContent = ` ${NOT_UPDATED}`;
            announce(NOT_UPDATED);
          },
        }),
        failed,
      ]),
    );
    announce(words.changed);
    // The offer stays at the top of the window: what it would cover comes out from under it.
    const at = active();
    // One it does not cover, or that the reader scrolled away from, stays where it is.
    if (body.contains(at) && overlap(at, notice)) at.scrollIntoView?.({ block: "nearest" });
  };
  const changed = async () => {
    if (actions.size > 0) {
      missed = true;
      return true;
    }
    if (running) {
      again = true;
      return true;
    }
    running = true;
    let heard = true;
    try {
      do {
        again = false;
        asked += 1;
        const turn = asked;
        const answer = await read();
        if (gone()) return true;
        heard = answer !== null;
        if (answer === null) continue;
        if (actions.size > 0) {
          missed = true;
          continue;
        }
        const held = holdsDraft(body) || notice.contains(active());
        const what = changeOf({ shown, next: key(answer), held });
        if (what === "offer") offer();
        if (what === "draw") {
          paint(turn, answer);
          const updated = typeof words.updated === "function" ? words.updated() : words.updated;
          if (updated !== null) announce(updated);
        }
      } while (again);
    } finally {
      running = false;
    }
    return heard;
  };
  const page = {
    async show() {
      asked += 1;
      const turn = asked;
      const answer = await read();
      if (ctx.signal?.aborted === true) return true;
      if (answer === null) return false;
      paint(turn, answer);
      return true;
    },
    async refresh({ focus = null, preventScroll = false } = {}) {
      const drew = await page.show();
      const target = focus === null ? null : body.querySelector(focus);
      // Nothing was drawn, so the reader stays on what they pressed.
      if (drew || target !== null) (target ?? heading).focus({ preventScroll });
      return drew;
    },
    began(name, words = "") {
      actions.set(name, words);
    },
    async ended(name, { redraw, from = null, focus = null }) {
      actions.delete(name);
      if (redraw) missed = true;
      if (!missed || actions.size > 0 || gone()) return true;
      missed = false;
      const at = active();
      if (redraw && (at === null || at === from || at === document.body)) {
        // The button may be off screen by now: the reader went on reading while it ran.
        return page.refresh({ focus, preventScroll: !inView(from ?? at) });
      }
      return changed();
    },
    /** What the action called `name` says while it runs, or null when it is not running. */
    running: (name) => actions.get(name) ?? null,
    /** A node of the page as it is drawn now: a redraw replaces every one. */
    find: (selector) => body.querySelector(selector),
  };
  if (typeof window !== "undefined" && ctx.signal?.aborted !== true) {
    const open = stream({
      path: `/api/v1/harnesses/${encodeURIComponent(ctx.id)}/events`,
      onFrame: (frame) => {
        if (wants(String(frame.event ?? ""))) void changed();
      },
      onEnd: () => {},
    });
    ctx.signal?.addEventListener("abort", () => open.close());
  }
  return page;
}
