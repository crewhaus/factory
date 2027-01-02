/**
 * The way in to Home's assistant: whether it can be asked at all, read once a session, and
 * the "Ask about this" control the pages carry. The panel itself loads when it is first
 * opened (`onAsk`, set by the app). Until Home says the assistant can be used here, no page
 * shows anything of it.
 *
 * The DOM is built with `el` only; nothing runs at import.
 */

import { el } from "../dom.js";
import { parseRoute, refShape } from "../router.js";
import { keepDraftsFor } from "../ui/draft.js";
import { call } from "../v1.js";
import { ASKABLE_KINDS, forgetOthers } from "./model.js";

/** Whose a conversation is in a Home that has no members. */
const NOBODY_JOINED = "home";

let reading = null;
let opener = null;
let somebodyElse = null;

/** Set how the panel is opened: `fn({ref, harness?, harnessName?, question?, opener?})`. */
export function onAsk(fn) {
  opener = fn;
}

/** Set what happens when the page on screen turns out to be somebody else's than who is here. */
export function onSomebodyElse(fn) {
  somebodyElse = fn;
}

/**
 * Read what the assistant can do now, and keep it: at sign-in, and again after its
 * settings change. Resolves to the status, or null when Home did not say.
 */
export function readAssistant(deps = { call }) {
  const mine = (async () => {
    const answer = await deps.call("assistant.status");
    return answer.ok && typeof answer.body?.state === "string" ? answer.body : null;
  })();
  reading = mine;
  return mine;
}

/**
 * The id of whoever is signed in now, or null when Home did not say. What this tab keeps of
 * a conversation, and what was typed and not sent, is dropped here when it is anyone else's,
 * and the app is told ({@link onSomebodyElse}): every way of signing in, and whatever asks who
 * is here, passes through this one place.
 */
export async function personNow(deps = { call }) {
  const me = await deps.call("me.get");
  // A Home nobody has joined yet is one person's: whoever is at it.
  const id =
    me.ok === true
      ? me.body?.principal?.id
      : me.error?.reason === "no_members"
        ? NOBODY_JOINED
        : null;
  if (typeof id !== "string" || id === "") return null;
  forgetOthers(id);
  if (keepDraftsFor(id)) somebodyElse?.();
  return id;
}

/** The status as last read, or null while it was never read or Home did not say. */
export async function assistantNow() {
  return reading === null ? null : reading;
}

/**
 * The object a question can be about: one a harness holds of a kind Home can look at, the
 * harness itself, or an inbox item about one harness, which only the page that shows it can
 * say (`harness`). Null for anything else. Pure.
 */
export function askableRef(refText, harness = null) {
  const ref = refShape(refText);
  if (ref === null || !ASKABLE_KINDS.includes(ref.kind)) return null;
  const about = ref.scope !== "home" || ref.kind === "harness";
  const item = ref.kind === "attention" && typeof harness === "string" && harness !== "";
  return about || item ? `${ref.scope}/${ref.kind}/${ref.id}` : null;
}

/** The object the page at `hash` is about: the inspected one, or its harness. Pure. */
export function refOfPage(hash) {
  const route = parseRoute(hash);
  const inspected = route.query?.inspect;
  if (typeof inspected === "string") {
    const ref = askableRef(inspected);
    if (ref !== null) return ref;
  }
  return route.view === "harness" ? askableRef(`home/harness/${route.id}`) : null;
}

/** Whether this status draws the assistant's controls for this person. Pure. */
export function offersAssistant(status) {
  return status !== null && status.state !== "unavailable" && status.mayAsk === true;
}

/** The object as something to ask about, once Home says it can be: its ref, or null. */
export async function askable(refText, harness = null) {
  const ref = askableRef(refText, harness);
  return ref !== null && offersAssistant(await assistantNow()) ? ref : null;
}

/** Open the assistant about an object. */
export function ask(opts) {
  if (opener !== null) opener(opts);
}

/**
 * A place for the "Ask about this" button: empty, and out of the way, until Home says the
 * assistant can be asked about this object.
 */
export function askSlot(refText, { harness = null, harnessName, label, text } = {}) {
  const slot = el("span", { class: "ask-slot", hidden: true });
  void askable(refText, harness).then((ref) => {
    if (ref === null) return;
    const button = el("button", {
      class: "btn btn-ghost ask-about",
      type: "button",
      text: text ?? "Ask about this",
      "aria-label": typeof label === "string" ? `Ask about ${label}` : null,
      onClick: () => ask({ ref, harness, harnessName, opener: button }),
    });
    slot.replaceChildren(button);
    slot.hidden = false;
  });
  return slot;
}
