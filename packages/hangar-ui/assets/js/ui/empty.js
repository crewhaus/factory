/**
 * Empty states that say WHY. A list with nothing in it is a fact about the
 * world, and there are seven different facts behind "nothing to show"; each
 * has its own words and its own way forward:
 *
 *   no-data            nothing exists yet          → the verb or button that creates it
 *   no-access          you may not see it          → who can grant it
 *   connection-failed  a service did not answer    → Retry
 *   unsupported        this harness cannot have it → the CLI verb, if one exists
 *   filtered           your filters hide it        → Clear filters
 *   not-indexed        search is still being built → nothing to do
 *   unreachable        its source cannot be read   → what to move, in words
 *
 * `emptyState` in `dom.js` stays for the screens that have not moved here.
 * The decisions are {@link emptyModel}, pure; {@link emptyFor} draws one.
 */

import { el } from "../dom.js";

/** The seven causes, with their copy and their default action. */
export const EMPTY_CAUSES = Object.freeze({
  "no-data": { message: "Nothing here yet.", action: null },
  "no-access": {
    message: "You don't have access to this.",
    action: "Needs Maintainer — ask an owner",
  },
  "connection-failed": { message: "Can't reach {subject} right now.", action: "Retry" },
  unsupported: { message: "Not available for this harness: {subject}.", action: null },
  filtered: { message: "Your filters hide everything here.", action: "Clear filters" },
  "not-indexed": { message: "Search is still being built.", action: null },
  unreachable: { message: "Couldn't read {subject}.", action: null },
});

/**
 * A harness whose sessions folder sits outside it: nothing under it is read, so
 * its sessions, and the cost they record, cannot be shown. The Sessions, Costs
 * and Overview views all say it in these words.
 */
export const SESSIONS_UNREACHABLE = Object.freeze({
  cause: "unreachable",
  message: "Sessions can't be shown. The sessions folder is outside this harness.",
  action: "Move .crewhaus/sessions inside the harness folder, or unset CREWHAUS_SESSION_DIR.",
});

/**
 * `{ cause, subject, message, detail, action, verb }` → what the empty state
 * says. `subject` fills the cause's sentence (the service, the reason);
 * `message` replaces that sentence outright when one cause needs its own
 * words; `detail` is one more sentence about what creates the data; `action`
 * overrides the cause's default label; `verb` is the CLI command that fills
 * the list. The cause stays required even with a `message`: an unknown cause
 * throws, because an empty state that cannot say why is a bug.
 */
export function emptyModel(opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  const cause = String(o.cause ?? "");
  if (!Object.hasOwn(EMPTY_CAUSES, cause)) throw new Error(`unknown empty-state cause: ${cause}`);
  const spec = EMPTY_CAUSES[cause];
  const subject = typeof o.subject === "string" && o.subject !== "" ? o.subject : "it";
  const action = typeof o.action === "string" && o.action !== "" ? o.action : spec.action;
  return {
    cause,
    message:
      typeof o.message === "string" && o.message !== ""
        ? o.message
        : spec.message.replace("{subject}", subject),
    detail: typeof o.detail === "string" && o.detail !== "" ? o.detail : null,
    action,
    verb: typeof o.verb === "string" && o.verb !== "" ? o.verb : null,
  };
}

/**
 * Draw an empty state. `onAction` makes the action a button (`actionId` names
 * it, for focus to come back to); without it the action is shown as words (a
 * role to ask for, say).
 */
export function emptyFor(opts) {
  const o = opts && typeof opts === "object" ? opts : {};
  const model = emptyModel(o);
  const action =
    model.action === null
      ? null
      : typeof o.onAction === "function"
        ? el("button", {
            class: "btn",
            type: "button",
            id: typeof o.actionId === "string" ? o.actionId : null,
            text: model.action,
            onClick: o.onAction,
          })
        : el("div", { class: "empty-verb", text: model.action });
  return el("div", { class: "empty", "data-cause": model.cause }, [
    el("div", { class: "empty-msg", text: model.message }),
    model.detail === null ? null : el("div", { class: "empty-detail", text: model.detail }),
    model.verb === null
      ? null
      : el("div", { class: "empty-verb" }, [
          "Run ",
          el("code", { text: model.verb }),
          " to create it.",
        ]),
    action,
  ]);
}
