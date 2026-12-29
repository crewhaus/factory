/**
 * A plan the assistant proposes under an owner's rule, as a card: each operation in Home's
 * words, with what it acts on, what it does and its command line, and what the reader may
 * not do beside it. All of it is Home's text, and none of it the model's.
 *
 * The card is the confirmation: nothing is done until the person presses Do it, which sends
 * exactly this plan, by its number and its digest, once. Cancel sends nothing. What came of
 * it is kept in the tab (`suggested` in `model.js`), so every card of the plan says the same,
 * a plan that ran or ended is not offered again, and one whose end nobody saw is sent as the
 * same request. One that stopped on the way says so, with the harness to look at.
 *
 * The DOM is built with `el` only; nothing runs at import.
 */

import { copyBtn, el } from "../dom.js";
import { hrefHarness } from "../router.js";
import { createAction } from "../v1.js";
import { needsWords } from "./model.js";
import { detailList } from "./suggestion.js";

export const PLAN_COPY = Object.freeze({
  withheld:
    "Something read for this answer looked like instructions, so the assistant can't carry anything out in this conversation. You still can.",
  cancelled: "Cancelled. Nothing was done.",
  running: "Home is still carrying this out. Press Do it again to see how it ended.",
  unheard: "Home did not answer. What came of it is not known. Press Do it again to ask.",
  unknown: "What came of it is not known here. Look at the harness.",
  superseded: "You asked something else since, so this plan has ended.",
  notDone: "Nothing was done. Ask again for a new plan.",
  limit: "Nothing was done. You've reached today's limit for actions the assistant carries out.",
});

/** How an operation ended, in words. */
const STATE_WORDS = Object.freeze({
  done: "done",
  recorded: "recorded, not enforced",
  started: "started",
  refused: "refused",
  failed: "failed",
  unknown: "not known",
  "not-run": "not run",
});

/** Each operation and how it ended: "Pause new work: done. Retry this run: not run." Pure. */
export function endedWords(operations) {
  return (Array.isArray(operations) ? operations : [])
    .map(({ title, state }) => {
      const words = Object.hasOwn(STATE_WORDS, String(state)) ? STATE_WORDS[state] : "not known";
      return `${String(title)}: ${words}.`;
    })
    .join(" ");
}

/** The ends after which Home did not go on to the next operation. */
const STOPPED = Object.freeze(["refused", "failed", "unknown", "not-run"]);

/**
 * The refusals after which this plan is not to be had any more, with the card's own words
 * where Home's are about sending the same request again; otherwise Home's are shown.
 */
const ENDS = Object.freeze({
  plan_changed: null,
  conversation_gone: null,
  not_released: null,
  daily_limit: PLAN_COPY.limit,
  command_rejected: PLAN_COPY.notDone,
  not_written: PLAN_COPY.notDone,
});

/**
 * What an answer to a confirmation means for the card: its state, as `suggested` keeps it,
 * and the words. `asked` is whether it was sent before with an end nobody saw. Pure.
 */
export function confirmed(answer, asked) {
  if (answer?.ok === true) {
    const operations = answer.body?.operations;
    const words = endedWords(operations);
    if (words === "") return { state: "unheard", words: PLAN_COPY.running };
    return {
      state: operations.some((one) => STOPPED.includes(one?.state)) ? "stopped" : "made",
      words,
    };
  }
  const reason = String(answer?.error?.reason ?? "");
  const words = String(answer?.error?.message ?? "Home could not answer.");
  // Home was started again since: that it no longer knows the plan does not say it never ran.
  if (reason === "conversation_gone" && asked)
    return { state: "unheard", words: PLAN_COPY.unknown };
  if (Object.hasOwn(ENDS, reason)) return { state: "ended", words: ENDS[reason] ?? words };
  const refused = answer?.status >= 400 && answer.status < 500;
  if (!refused) return { state: "unheard", words: PLAN_COPY.unheard };
  // Refused now, while the first one may still have been carried out.
  return { state: asked ? "unheard" : "refused", words };
}

/** What a plan is called where it stands among others: what it does, and where. Pure. */
export function planName(operations, harnessName) {
  const titles = operations.map(({ title }) => String(title ?? "")).join(", ");
  return typeof harnessName === "string" && harnessName !== ""
    ? `${titles} on ${harnessName}`
    : titles;
}

/** What a finished answer's announcement adds: a plan that waits above, or why there is none. Pure. */
export function planAnnounced(answer) {
  const n = Array.isArray(answer?.plan?.operations) ? answer.plan.operations.length : 0;
  if (n > 0) return ` A plan with ${n === 1 ? "1 action" : `${n} actions`} waits for you above.`;
  return answer?.actWithheld === true ? ` ${PLAN_COPY.withheld}` : "";
}

/** Why there is no plan, where something read as instructions. */
export function actWithheld() {
  return el("p", { class: "muted plan-withheld", text: PLAN_COPY.withheld });
}

function operationItem(operation) {
  return el("li", { class: "plan-operation" }, [
    el("h4", { class: "suggestion-title", text: String(operation.title ?? "") }),
    detailList(Array.isArray(operation.details) ? operation.details : []),
    el("p", { text: String(operation.consequence ?? "") }),
    typeof operation.twin === "string"
      ? el("div", { class: "twin" }, [
          el("code", { class: "twin-cmd mono", tabindex: "0", text: operation.twin }),
          copyBtn(operation.twin),
        ])
      : null,
  ]);
}

/**
 * The card. `conversation` is the one it was proposed in; `action` is what the tab keeps of
 * it (`suggested`), heard until `signal`; `harness` is the id of the one it acts on, and
 * `harnessName` its name; `deps` stands in for the API in a test.
 */
export function renderPlan(
  plan,
  { conversation, action, signal, harness, harnessName, deps = {} },
) {
  const d = { createAction, ...deps };
  const operations = Array.isArray(plan.operations) ? plan.operations : [];
  const cannot = Array.isArray(plan.cannot) ? plan.cannot : [];
  const name = planName(operations, harnessName);
  const card = el("div", {
    class: "card suggestion plan",
    role: "group",
    "aria-label": name === "" ? "Plan" : `Plan: ${name}`,
  });
  if (operations.length > 0) {
    card.append(
      el("h3", { class: "suggestion-title", text: "This will:" }),
      el("ol", { class: "plan-operations" }, operations.map(operationItem)),
    );
  }
  for (const one of cannot) {
    const words = `Not in the plan: ${String(one.title)}. ${needsWords(one.needs)}.`;
    card.append(el("p", { class: "muted", text: words }));
  }
  if (operations.length === 0) return card;

  const status = el("p", { class: "suggestion-status", role: "status", "aria-live": "polite" });
  // Where to look when it stopped on the way: empty until then, so it is announced.
  const stopped = el("p", { role: "status", "aria-live": "polite" });
  const lookAt = () => [
    "Home stopped there. Look at ",
    typeof harness === "string" && harness !== ""
      ? el("a", { href: hrefHarness(harness), text: harnessName || "the harness" })
      : harnessName || "the harness",
    " before you ask again.",
  ];
  const stateNow = () => action.now()?.state;
  /** Whether there is nothing to press for: it is sent, it ran, or it is no longer to be had. */
  const settled = () => ["made", "stopped", "sending", "ended"].includes(stateNow());
  /** Whether there is nothing to cancel: that is so, or it may have been carried out. */
  const sent = () => settled() || stateNow() === "unheard";
  const show = () => {
    const words = action.now()?.words ?? "";
    // Written only when it changes, so it is announced once.
    if (status.textContent !== words) status.textContent = words;
    if (stateNow() === "stopped" && stopped.textContent === "") stopped.append(...lookAt());
    // Never `disabled`: the button that was pressed keeps the focus.
    go.setAttribute("aria-disabled", String(settled()));
    cancel.setAttribute("aria-disabled", String(sent()));
  };
  const confirm = async () => {
    if (settled()) return;
    // The same request with the same key, until an answer says how it ended.
    const before = action.now();
    const asked = before?.state === "unheard";
    const { key, run } = d.createAction(
      "assistant.act",
      {
        params: { cnv: String(conversation) },
        body: { plan: plan.plan, planDigest: plan.planDigest },
      },
      undefined,
      asked ? before.key : undefined,
    );
    action.start(key);
    const { state, words } = confirmed(await run(), asked);
    action.end(key, state, words);
  };
  const go = el("button", {
    class: "btn btn-primary",
    type: "button",
    text: "Do it",
    "aria-label": `Do it: ${name}`,
    onClick: () => void confirm(),
  });
  const cancel = el("button", {
    class: "btn",
    type: "button",
    text: "Cancel",
    "aria-label": `Cancel: ${name}`,
    onClick: () => {
      if (!sent()) action.drop(PLAN_COPY.cancelled);
    },
  });
  show();
  action.watch(show, signal);
  card.append(el("div", { class: "suggestion-actions" }, [go, cancel]), status, stopped);
  return card;
}
