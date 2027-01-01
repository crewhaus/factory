/**
 * What the assistant's panel says, and what this tab keeps of a conversation. The words are
 * pure functions; the transcript is one entry of the tab's own session storage, about one
 * object at a time, gone with the tab and when it signs out.
 *
 * The transcript and the question being typed belong to the person who wrote them: each is
 * kept with that person's id, read back only for the same one, and dropped as soon as Home
 * says someone else is signed in ({@link forgetOthers}), however they came in. So does what
 * the actions of its suggestions and its plans came to, which is held once for the page
 * ({@link suggested}).
 */

import { inspectKind } from "../inspect/kinds.js";
import { refShape } from "../router.js";

export const TRANSCRIPT = "hangar.assistant";
export const QUESTION_DRAFT = "hangar.draft.assistant.question";
/** The longest question Home takes. */
export const QUESTION_MAX = 4000;
/** How many of the last exchanges a tab keeps. */
const KEPT = 20;

export const INTRO =
  "Ask about what you're looking at. The assistant can read what you can read. It can suggest actions; you decide.";

/** The kinds a question can be about: those Home has a first look at (`hangar-server`'s list). */
export const ASKABLE_KINDS = Object.freeze([
  "run",
  "session",
  "decision",
  "attention",
  "work",
  "knowledge",
  "evalrun",
  "change",
  "deployment",
  "harness",
]);

/** An object in words: its kind and its id, never a word of its records. Pure. */
export function objectWords(refText) {
  const ref = refShape(refText);
  if (ref === null) return "this";
  return `${inspectKind(ref.kind)?.noun ?? kindWord(ref.kind)} ${ref.id}`;
}

const kindWord = (kind) =>
  ({ attention: "Inbox item", knowledge: "Knowledge", change: "Change" })[kind] ?? "Object";

/** The panel's heading: "About: run run_… on support-assistant". Pure. */
export function aboutHeading(refText, harnessName) {
  const ref = refShape(refText);
  const words = objectWords(refText);
  if (ref !== null && ref.kind === "harness") {
    return `About: ${typeof harnessName === "string" && harnessName !== "" ? harnessName : ref.id}`;
  }
  const lower = words.charAt(0).toLowerCase() + words.slice(1);
  return typeof harnessName === "string" && harnessName !== ""
    ? `About: ${lower} on ${harnessName}`
    : `About: ${lower}`;
}

/** Why no question can be asked now, and the command that helps; null when one can. Pure. */
export function stateWords(status) {
  switch (status?.state) {
    case "on":
      return null;
    case "off":
      return { text: "The assistant is off. An owner can turn it on in Settings." };
    case "no-model":
      return {
        text: "Connect a model provider to use the assistant.",
        command: "crewhaus create model set <model>",
      };
    case "provider-changed":
      return {
        text: "Home's model provider changed. An owner can turn the assistant on again in Settings.",
      };
    case "no-credential":
      return {
        text: "Home can't find the key for its model provider. An owner can set it up again.",
        command: "crewhaus create model set <model>",
      };
    default:
      return { text: "Home could not say whether the assistant can be asked. Try again." };
  }
}

const PROVIDERS = Object.freeze({
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  groq: "Groq",
  mistral: "Mistral",
  openrouter: "OpenRouter",
});

/** A model provider by the name people know it by. Pure. */
export function providerWords(provider) {
  if (typeof provider !== "string" || provider === "") return "Home's model provider";
  return Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : provider;
}

/** That questions go to another provider than the panel said, before one is sent there. Pure. */
export function movedWords(status) {
  return `Questions now go to ${providerWords(status?.provider)}. Yours was not sent. Ask again to send it there.`;
}

/** Where a question goes, and how long this is kept. Pure. */
export function footerWords(status) {
  const to = providerWords(status?.provider);
  return `Sent to ${to}. Not saved after you close this tab.`;
}

/** What an answer cost: about how much, or that nobody knows. Never $0 for either. Pure. */
export function costWords(costUsdMicros) {
  if (typeof costUsdMicros !== "number" || !Number.isFinite(costUsdMicros)) return "cost unknown";
  const cents = Math.round(costUsdMicros / 10_000);
  return cents < 1 ? "less than $0.01" : `about $${(cents / 100).toFixed(2)}`;
}

/** "Used 6 items · 1 withheld". Pure. */
export function usedWords(answer) {
  const used = Array.isArray(answer?.used) ? answer.used.length : 0;
  const withheld = Array.isArray(answer?.withheld) ? answer.withheld.length : 0;
  const parts = [`Used ${used} ${used === 1 ? "item" : "items"}`];
  if (withheld > 0) parts.push(`${withheld} withheld`);
  return parts.join(" · ");
}

const WITHHELD_WORDS = Object.freeze({
  instructions: "looked like instructions to the assistant",
  people: "private people data",
  "too-large": "too large to include",
});

/** Why something was not shown to the model, in words. Pure. */
export function withheldWords(reason) {
  return Object.hasOwn(WITHHELD_WORDS, String(reason)) ? WITHHELD_WORDS[reason] : "withheld";
}

/** The reply's label. Pure. */
export function replyLabel(answer) {
  return answer?.kind === "suggestion" ? "Suggestion — you decide" : "Answer";
}

const ROLE_WORDS = Object.freeze({
  viewer: "Needs a viewer",
  operator: "Needs an operator",
  maintainer: "Needs a maintainer",
  owner: "Needs an owner",
});

/** Who can take an action the reader cannot. Pure. */
export function needsWords(role) {
  return Object.hasOwn(ROLE_WORDS, String(role)) ? ROLE_WORDS[role] : "Ask an owner of this Home";
}

// ---------------------------------------------------------------------------
// The transcript
// ---------------------------------------------------------------------------

function storageOf(opts) {
  if (opts?.storage !== undefined) return opts.storage;
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

const isTurn = (turn) =>
  turn !== null && typeof turn === "object" && typeof turn.question === "string";

/** One entry of this tab's storage, when it is `principal`'s; null for anyone else's or none. */
function entryOf(key, principal, opts) {
  if (typeof principal !== "string" || principal === "") return null;
  try {
    const kept = JSON.parse(storageOf(opts)?.getItem(key) ?? "null");
    return kept !== null && typeof kept === "object" && kept.principal === principal ? kept : null;
  } catch {
    return null;
  }
}

function forget(key, opts) {
  try {
    storageOf(opts)?.removeItem(key);
  } catch {
    // Nothing kept, nothing to clear.
  }
}

/** Keep an entry with whose it is. One that does not fit is not kept; the page still shows it. */
function keep(key, entry, opts) {
  if (typeof entry.principal !== "string" || entry.principal === "") return;
  try {
    storageOf(opts)?.setItem(key, JSON.stringify(entry));
  } catch {
    forget(key, opts);
  }
}

/**
 * The conversation this tab keeps about `ref` for `principal`: `{principal, ref,
 * conversation, turns}`. A new one otherwise.
 */
export function readTranscript(ref, principal, opts) {
  if (typeof principal === "string") holdFor(principal, opts);
  const kept = entryOf(TRANSCRIPT, principal, opts);
  const same = kept !== null && kept.ref === ref;
  return {
    principal,
    ref,
    conversation: same && typeof kept.conversation === "string" ? kept.conversation : null,
    turns: same && Array.isArray(kept.turns) ? kept.turns.filter(isTurn) : [],
  };
}

/**
 * Keep a conversation in this tab, for the person it is with, and with it what the actions of
 * its suggestions came to. Those of another conversation are dropped.
 */
export function keepTranscript(transcript, opts) {
  if (held.principal === transcript.principal) {
    for (const [key, { of }] of held.actions) {
      if (!transcript.turns.some((turn) => of.startsWith(suggestionOf(turn.answer, "")))) {
        held.actions.delete(key);
      }
    }
  }
  keepEntry(transcript, opts);
}

function keepEntry({ principal, ref, conversation, turns }, opts) {
  const actions = held.principal === principal ? Object.fromEntries(held.actions) : {};
  keep(TRANSCRIPT, { principal, ref, conversation, turns: turns.slice(-KEPT), actions }, opts);
}

// ---------------------------------------------------------------------------
// What came of a suggestion
// ---------------------------------------------------------------------------

/**
 * What each action taken from a suggestion came to, once in this tab, by the action's key:
 * `{of, state, words}`, where `of` is the suggestion. Every card reads it here. It is written
 * into the conversation's entry too, and read from there only by a page that starts anew.
 *
 * `state`: `sending`; `made`; `stopped`, a plan of which not all was made; `refused`, known
 * not to be made; `unheard`, sent, and what came of it is not known; or `ended`, not made and
 * no longer to be had.
 */
let held = { principal: null, actions: new Map() };
const changes = new EventTarget();

/** Which suggestion: its answer, by its conversation and its number in it, and its place there. */
const suggestionOf = (answer, i) => `${answer?.conversation}/${answer?.turn}/${i}`;

/** Hold what this tab keeps for `principal`, unless it is held already. */
function holdFor(principal, opts) {
  if (held.principal === principal) return;
  const kept = entryOf(TRANSCRIPT, principal, opts)?.actions;
  const actions = new Map();
  for (const [key, one] of Object.entries(kept ?? {})) {
    if (typeof one?.of !== "string") continue;
    // The page that sent it is gone, and the answer with it.
    const lost = { state: "unheard", words: "Sent. What came of it is not known here." };
    actions.set(key, one.state === "sending" ? { ...one, ...lost } : one);
  }
  held = { principal, actions };
}

/**
 * Suggestion `i` of an answer, or its `"plan"`, for the card that offers it to `principal`:
 * - `now()`: the action it was taken with, `{key, state, words}`, or null;
 * - `start(key)`: it is sent, with this key, before it is;
 * - `end(key, state, words)`: what it came to. Nothing is kept once it is no longer
 *   `principal` who is signed in, or the conversation is gone;
 * - `drop(words)`: the person wants none of it: nothing was sent, and nothing will be;
 * - `watch(show, signal)`: `show` runs at each change, until the signal.
 */
export function suggested(principal, answer, i, opts) {
  const of = suggestionOf(answer, i);
  const mine = () =>
    held.principal === principal ? [...held.actions].find(([, one]) => one.of === of) : undefined;
  const note = (key, state, words) => {
    held.actions.set(key, { of, state, words });
    const kept = entryOf(TRANSCRIPT, principal, opts);
    if (kept !== null) keepEntry({ ...kept, turns: kept.turns ?? [] }, opts);
    changes.dispatchEvent(new Event("change"));
  };
  return {
    now() {
      const [key, one] = mine() ?? [];
      return one === undefined ? null : { key, state: one.state, words: one.words };
    },
    start(key) {
      if (held.principal === null) holdFor(principal, opts);
      if (held.principal !== principal) return;
      // One that was refused gives its place to the one sent after it.
      const before = mine();
      if (before !== undefined) held.actions.delete(before[0]);
      note(key, "sending", "Sending…");
    },
    drop(words) {
      if (held.principal === null) holdFor(principal, opts);
      if (held.principal !== principal) return;
      const before = mine();
      if (before !== undefined) held.actions.delete(before[0]);
      note(`dropped/${of}`, "ended", words);
    },
    end(key, state, words) {
      if (held.principal === principal && held.actions.has(key)) note(key, state, words);
    },
    watch(show, signal) {
      changes.addEventListener("change", show, { signal });
    },
  };
}

/**
 * End the plans of a conversation's earlier answers that nobody pressed: Home drops a plan
 * when the next question is asked. One that was sent keeps what came of it.
 */
export function endEarlierPlans(principal, turns, answer, words) {
  for (const { answer: one } of turns) {
    if (one === undefined || one === null || one.conversation !== answer.conversation) continue;
    if (one.turn === answer.turn || !(one.plan?.operations?.length > 0)) continue;
    const plan = suggested(principal, one, "plan");
    if ([undefined, "refused"].includes(plan.now()?.state)) plan.drop(words);
  }
}

/** The question `principal` was typing, or "". */
export function readQuestion(principal, opts) {
  const kept = entryOf(QUESTION_DRAFT, principal, opts);
  return typeof kept?.text === "string" ? kept.text : "";
}

/** Keep the question being typed; an empty one is forgotten. */
export function keepQuestion(principal, text, opts) {
  if (text === "") forget(QUESTION_DRAFT, opts);
  else keep(QUESTION_DRAFT, { principal, text }, opts);
}

/** Drop what this tab keeps for anyone but `principal`, what names nobody included. */
export function forgetOthers(principal, opts) {
  for (const key of [TRANSCRIPT, QUESTION_DRAFT]) {
    if (entryOf(key, principal, opts) === null) forget(key, opts);
  }
  if (held.principal !== principal) held = { principal: null, actions: new Map() };
}

/** Forget the conversation and the question being typed: on sign-out. */
export function clearTranscript(opts) {
  held = { principal: null, actions: new Map() };
  forget(TRANSCRIPT, opts);
  forget(QUESTION_DRAFT, opts);
}
