/**
 * One suggested action, as a card: Home's words for what it is, what it acts on, each value
 * it sends and what it does, the ordinary button, its command line and its API request, and
 * the assistant's reason, which may be wrong. Nothing is done until the person confirms: the
 * button asks first, showing all of that again, and then sends one receipted action. What
 * came of it is kept in the tab (`suggested` in `model.js`), and the card reads it there and
 * nowhere else: an action that was taken is not offered again, one whose end nobody saw is
 * sent as the same one, and a card that is open when an action ends says so in place.
 *
 * A suggested decision has no button of its own: the decision's ordinary card is drawn from
 * the record, and the person chooses there.
 *
 * The DOM is built with `el` only; nothing runs at import.
 */

import { copyBtn, el } from "../dom.js";
import { moreItems } from "../inspect/actions.js";
import { confirmAction } from "../ui/dialog.js";
import { announce } from "../ui/live.js";
import { call, createAction, wasMade } from "../v1.js";
import { needsWords, objectWords } from "./model.js";

/** The operations whose choice is made on the decision's own card. */
const DECISIONS = Object.freeze(["decisions.resolve", "attention.resolve"]);

/** The assistant's own words for why, said to be its own. Pure. */
export function reasonWords(reason) {
  const text = String(reason ?? "").trim();
  return text === "" ? null : `Why: ${text} (may be wrong)`;
}

/** A moment in the reader's own time. */
const localTime = (at) =>
  new Date(at).toLocaleString(undefined, { dateStyle: "long", timeStyle: "short" });

/** What it acts on and each value it sends, in Home's words, the target first. */
export function detailList(details) {
  return el(
    "dl",
    { class: "suggestion-details" },
    details.flatMap(({ label, text, at }) => [
      el("dt", { text: String(label) }),
      el("dd", null, [
        typeof at === "string" && !Number.isNaN(Date.parse(at))
          ? el("time", { datetime: at, text: localTime(at) })
          : String(text),
      ]),
    ]),
  );
}

/**
 * The card. `harnessName` names what it acts on in a typed question; `action` is what the tab
 * keeps of it (`suggested`), heard until `signal`; `deps` stands in for the API and the
 * dialogs in a test.
 */
export function renderSuggestion(suggestion, { harnessName, action, signal, deps = {} }) {
  const d = { call, createAction, confirmAction, announce, ...deps };
  const s = suggestion !== null && typeof suggestion === "object" ? suggestion : {};
  const reason = reasonWords(s.reason);
  const why = reason === null ? null : el("p", { class: "muted suggestion-why", text: reason });
  const details = Array.isArray(s.details) ? s.details : [];
  // Two cards can suggest the same on two objects: each is named with what it acts on.
  const named = [s.title, details[0]?.text].filter((part) => part !== undefined).join(": ");
  const head = [
    el("h3", { class: "suggestion-title", text: String(s.title ?? "") }),
    detailList(details),
    el("p", { text: String(s.consequence ?? "") }),
  ];
  const card = el("div", { class: "card suggestion", role: "group" });
  card.setAttribute("aria-label", `Suggestion: ${named}`);
  if (DECISIONS.includes(s.operation)) {
    const slot = el("div", { class: "suggestion-decision" }, [
      el("p", { class: "muted", text: "Loading the decision…" }),
    ]);
    card.append(...head, slot, ...(why === null ? [] : [why]));
    void drawDecision(slot, s, d);
    return card;
  }
  const status = el("p", { class: "suggestion-status", role: "status", "aria-live": "polite" });
  /** Whether it is made, or on its way: there is nothing to press for. */
  const taken = () => ["made", "sending"].includes(action.now()?.state);
  const show = () => {
    const words = action.now()?.words ?? "";
    // Written only when it changes, so it is announced once.
    if (status.textContent !== words) status.textContent = words;
    // Never `disabled`: the button holds focus when the question closes, and keeps it.
    button.setAttribute("aria-disabled", String(taken()));
  };
  const run = async () => {
    if (taken()) return;
    // The same request with the same key, until an answer says it was not made.
    const before = action.now();
    const { key, run: send } = d.createAction(
      s.operation,
      { params: s.params ?? {}, body: s.body ?? {} },
      undefined,
      before?.state === "unheard" ? before.key : undefined,
    );
    action.start(key);
    const answer = await send();
    // Known not to be made: pressed again it is a new request. Otherwise it is the same one.
    const refused = answer?.ok === true || (answer?.status >= 400 && answer.status < 500);
    const state = wasMade(answer) ? "made" : refused ? "refused" : "unheard";
    const words = await import("../views/harness-controls.js").then(
      ({ receiptWords }) => receiptWords(answer),
      () => String(answer?.error?.message ?? "Sent."),
    );
    action.end(key, state, words);
  };
  const button = el("button", {
    class: "btn btn-primary",
    type: "button",
    text: String(s.title ?? "Do it"),
    "aria-label": named,
    disabled: s.mayRun !== true,
    onClick: () => {
      if (button.getAttribute("aria-disabled") === "true") return;
      d.confirmAction({
        level: s.rung === "typed" ? "typed" : "confirm",
        confirmName: harnessName,
        title: `${String(s.title ?? "Do this")}?`,
        lead: String(s.consequence ?? ""),
        detail: detailList(details),
        action: String(s.title ?? "Confirm"),
        onConfirm: () => void run(),
      });
    },
  });
  show();
  action.watch(show, signal);
  const api = moreItems({
    operation: { id: s.operation, params: s.params ?? {}, body: s.body ?? {} },
  }).find((item) => item.id === "api");
  card.append(
    ...head,
    el("div", { class: "suggestion-actions" }, [
      button,
      s.mayRun === true ? null : el("span", { class: "muted", text: needsWords(s.needs) }),
    ]),
    ...(typeof s.twin === "string"
      ? [
          el("div", { class: "twin" }, [
            el("code", { class: "twin-cmd mono", tabindex: "0", text: s.twin }),
            copyBtn(s.twin),
          ]),
        ]
      : []),
    ...(api === undefined
      ? []
      : [
          el("button", {
            class: "btn btn-ghost",
            type: "button",
            text: api.text,
            onClick: (event) => void api.run(event.currentTarget),
          }),
        ]),
    ...(why === null ? [] : [why]),
    status,
  );
  return card;
}

/** The decision a suggestion names: its own ref, or the one an inbox item is about. */
async function decisionRefOf(s, d) {
  const ref = typeof s.params?.ref === "string" ? s.params.ref : null;
  if (ref === null || s.operation === "decisions.resolve") return ref;
  const item = await d.call("attention.get", { params: { ref } });
  const source = item.ok ? item.body?.source : null;
  return ["approval", "decision"].includes(source?.kind) && typeof s.params?.h === "string"
    ? `${s.params.h}/decision/${source.id}`
    : null;
}

async function drawDecision(slot, s, d) {
  const ref = await decisionRefOf(s, d);
  const one = ref === null ? null : await d.call("decisions.get", { params: { ref } });
  if (one?.ok === true) {
    const { renderDecisionCard } = await import("../views/decision-card.js");
    slot.replaceChildren(renderDecisionCard(one.body));
    return;
  }
  // Not a decision with a card of its own: it is answered where it stands in the inbox.
  const item = String(s.params?.ref ?? "");
  const id = item.slice(item.lastIndexOf("/") + 1);
  slot.replaceChildren(
    s.operation === "attention.resolve"
      ? el("a", {
          class: "btn",
          href: `#/home/needs-you?item=${encodeURIComponent(id)}`,
          text: "Open it in Needs you",
        })
      : el("p", {
          class: "muted",
          text: `${objectWords(item)} could not be read. ${String(one?.error?.message ?? "")}`.trim(),
        }),
  );
}
