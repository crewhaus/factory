/**
 * Play back: a run's record stepped through in order, oldest first, with one entry lit
 * at a time and a polite announcement per step. It re-renders what was recorded and
 * starts nothing: the only requests it makes are `inspect.timeline` pages of the whole
 * record. Under reduced motion it offers Step only, and nothing moves on its own.
 *
 * `createPlayback` and `loadAllEntries` are pure (an injected clock, an injected
 * `call`); `mountPlayback` draws with `el` only.
 */

import { copyBtn, el } from "../../dom.js";
import { announce } from "../../ui/live.js";
import { call as v1Call } from "../../v1.js";
import { fill, operationRow, refusalBlock } from "./common.js";
import { refusalWords } from "./models.js";

/** What Play back says while it plays. */
export const PLAYBACK_BANNER = "Playing back what was recorded. Nothing runs again.";

/** The speeds Play back offers. */
export const PLAYBACK_SPEEDS = Object.freeze([1, 2, 4]);

/**
 * Play back over recorded entries, oldest first: a pure state machine. `now()` is the
 * clock; `tick()` moves on as many steps as the time since the last one allows. It
 * re-renders what was recorded and never starts anything.
 */
export function createPlayback(entries, { now = () => Date.now(), stepMs = 1000 } = {}) {
  const list = Array.isArray(entries) ? [...entries] : [];
  let index = list.length > 0 ? 0 : -1;
  let playing = false;
  let speed = 1;
  let last = 0;
  const done = () => index >= list.length - 1;
  const api = {
    get length() {
      return list.length;
    },
    get index() {
      return index;
    },
    get playing() {
      return playing;
    },
    get speedValue() {
      return speed;
    },
    current: () => (index >= 0 ? list[index] : null),
    done,
    play() {
      if (list.length === 0 || done()) return api;
      playing = true;
      last = now();
      return api;
    },
    pause() {
      playing = false;
      return api;
    },
    step() {
      if (!done()) index += 1;
      if (done()) playing = false;
      return api;
    },
    speed(value) {
      if (PLAYBACK_SPEEDS.includes(value)) speed = value;
      return api;
    },
    /** Move on by the time that has passed while playing; answers how many steps it took. */
    tick() {
      if (!playing) return 0;
      const interval = stepMs / speed;
      let moved = 0;
      const t = now();
      while (playing && t - last >= interval) {
        last += interval;
        api.step();
        moved += 1;
      }
      return moved;
    },
  };
  return api;
}

/**
 * Every entry of a run, oldest first, for Play back: `inspect.timeline` pages of the
 * whole record and nothing else. `complete` is false when it stopped at `maxPages`.
 */
export async function loadAllEntries({ call = v1Call, harness, run, maxPages = 200 }) {
  const entries = [];
  let before;
  for (let pages = 0; pages < maxPages; pages += 1) {
    const answer = await call("inspect.timeline", {
      params: { run },
      query: { harness, view: "full", limit: "500", ...(before !== undefined ? { before } : {}) },
    });
    if (!answer.ok) return { ok: false, answer, entries: [], complete: false };
    const page = answer.body ?? {};
    entries.push(...(Array.isArray(page.entries) ? page.entries : []));
    if (typeof page.next !== "string")
      return { ok: true, entries: entries.reverse(), complete: true };
    before = page.next;
  }
  return { ok: true, entries: entries.reverse(), complete: false };
}

/** Whether motion should be kept to a minimum. */
export function reducedMotion() {
  return (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
  );
}

/** The controls Play back offers: Step only under reduced motion. */
export function playbackControls(reduce) {
  return reduce ? ["step"] : ["play", "pause", "step", "speed"];
}

/** The CLI form Play back's equivalent names: the timeline print, from the row's reason. */
function printedTimeline(row, run) {
  const reason = typeof row?.noTwinReason === "string" ? row.noTwinReason : "";
  const form = /`(crewhaus runs inspect <run> --timeline) key\|full`/.exec(reason)?.[1];
  return form === undefined ? null : `${form.replace("<run>", run)} full`;
}

/** Play back over the whole record: the banner, its controls, and the entries, one lit. */
export async function mountPlayback(host, ctx, onStop) {
  // Focusable, so the button that started Play back can hand it focus as it goes.
  fill(
    host,
    el("p", {
      class: "muted it-playback-reading",
      tabindex: "-1",
      text: "Reading the whole record…",
    }),
  );
  const [all, row] = await Promise.all([
    loadAllEntries({ harness: ctx.harness, run: ctx.run }),
    operationRow("inspect.timeline"),
  ]);
  if (ctx.signal.aborted) return;
  // The reading line goes now: when it has focus, what replaces it takes focus.
  const hadFocus = typeof document !== "undefined" && host.contains(document.activeElement);
  if (!all.ok) {
    const refusal = refusalBlock(refusalWords(all.answer, { what: "this run" }));
    refusal.tabIndex = -1;
    fill(host, refusal);
    if (hadFocus) refusal.focus({ preventScroll: true });
    return;
  }
  const controls = playbackControls(reducedMotion());
  const has = (control) => controls.includes(control);
  const player = createPlayback(all.entries);
  const list = el(
    "ol",
    { class: "it-playback-list" },
    all.entries.map((entry) => el("li", { dataset: { entry: entry.id }, text: entry.title })),
  );
  const where = el("p", { class: "muted it-playback-where" });
  let timer = null;
  const stopTimer = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  const show = () => {
    const at = player.index;
    list.querySelectorAll("li").forEach((li, i) => {
      if (i === at) li.setAttribute("aria-current", "step");
      else li.removeAttribute("aria-current");
    });
    const current = player.current();
    where.textContent =
      current === null ? "Nothing was recorded." : `Step ${at + 1} of ${player.length}`;
    if (current !== null) {
      announce(`Step ${at + 1} of ${player.length}: ${current.title}`);
      list.children[at]?.scrollIntoView?.({ block: "nearest" });
    }
    // A control that goes away while it has focus hands focus to Step first.
    const hide = (button, hidden) => {
      if (hidden && !button.hidden && button.contains(document.activeElement)) stepBtn.focus();
      button.hidden = hidden;
    };
    hide(playBtn, player.playing || player.done());
    hide(pauseBtn, !player.playing);
  };
  const playBtn = el("button", {
    type: "button",
    class: "btn btn-primary",
    text: "Play back",
    onClick: () => {
      player.play();
      stopTimer();
      timer = setInterval(() => {
        if (ctx.signal.aborted) {
          stopTimer();
          return;
        }
        if (player.tick() > 0) show();
        if (!player.playing) stopTimer();
      }, 100);
      show();
      pauseBtn.focus();
    },
  });
  const pauseBtn = el("button", {
    type: "button",
    class: "btn",
    text: "Pause",
    hidden: true,
    onClick: () => {
      player.pause();
      stopTimer();
      show();
      playBtn.focus();
    },
  });
  const stepBtn = el("button", {
    type: "button",
    class: "btn",
    text: "Step",
    onClick: () => {
      player.step();
      show();
    },
  });
  const speed = el(
    "select",
    { id: "it-playback-speed", class: "input" },
    PLAYBACK_SPEEDS.map((value) => el("option", { value: String(value), text: `${value}×` })),
  );
  speed.addEventListener("change", () => player.speed(Number(speed.value)));
  const printed = printedTimeline(row, ctx.run);
  ctx.signal.addEventListener("abort", stopTimer, { once: true });
  fill(
    host,
    el("p", { class: "it-banner", role: "note", text: PLAYBACK_BANNER }),
    all.complete
      ? null
      : el("p", { class: "muted", text: "Only the newest part of the record was read." }),
    el("div", { class: "it-actions", role: "group", "aria-label": "Play back" }, [
      // Under reduced motion it only steps: nothing moves on its own.
      has("play") ? playBtn : null,
      has("pause") ? pauseBtn : null,
      stepBtn,
      has("speed")
        ? el("label", { class: "it-speed", for: "it-playback-speed" }, ["Speed ", speed])
        : null,
      el("button", {
        type: "button",
        class: "btn btn-ghost",
        text: "Stop playing back",
        onClick: () => {
          stopTimer();
          onStop();
        },
      }),
    ]),
    where,
    list,
    printed !== null
      ? el("div", { class: "twin" }, [
          el("span", { class: "twin-label", text: "The same timeline, printed (it runs nothing)" }),
          el("code", { class: "twin-cmd", tabindex: "0", text: printed }),
          copyBtn(printed, "copy"),
        ])
      : null,
  );
  show();
  (has("play") && !playBtn.hidden ? playBtn : stepBtn).focus();
}
