/**
 * The assistant's panel: a question about the object a person is viewing, and its answer
 * with what it was made from.
 *
 * - Beside the page on a wide screen, a full-screen dialog under the narrow breakpoint, as
 *   the inspector is, and never at the same time as it (`ui/side.js`). It stands outside
 *   `#view`, so going to another page keeps the conversation and the question being typed.
 * - An answer is text and nothing else: no link and no markup is made of it, so an address
 *   in it is read in full. What it was made from is listed by kind and id, each a link to
 *   the object; what was withheld says why.
 * - Enter sends and Shift+Enter breaks the line. While an answer is made the button reads
 *   Stop, focus stays in the field, and a reader who has scrolled up is left there; one at
 *   the end is brought to the start of the new answer, whether the conversation scrolls or,
 *   on a short screen, the whole panel. A finished answer is announced once.
 * - Where a question goes is read again before each one is sent: when that is another provider
 *   than the panel says, it says so first and sends nothing.
 * - The conversation is this tab's and one person's: nothing kept is shown until Home has said
 *   who is signed in, it is asked again before each question, and the panel closes when that
 *   is someone else.
 * - What a person is typing is never replaced: words from the command menu go into an empty
 *   field, and are offered beside one that is not.
 *
 * The DOM is built with `el` only; nothing runs at import.
 */

import { copyBtn, el } from "../dom.js";
import { hrefInspect, refShape } from "../router.js";
import { openDialog } from "../ui/dialog.js";
import { announce } from "../ui/live.js";
import { takeSide } from "../ui/side.js";
import { call } from "../v1.js";
import { personNow, readAssistant } from "./ask.js";
import {
  INTRO,
  QUESTION_MAX,
  aboutHeading,
  costWords,
  endEarlierPlans,
  footerWords,
  keepQuestion,
  keepTranscript,
  movedWords,
  objectWords,
  readQuestion,
  readTranscript,
  replyLabel,
  stateWords,
  suggested,
  usedWords,
  withheldWords,
} from "./model.js";
import { PLAN_COPY, actWithheld, planAnnounced, renderPlan } from "./plan.js";
import { renderSuggestion } from "./suggestion.js";

/** Below this width the panel is a full-screen dialog (the stylesheet's breakpoint). */
const NARROW = "(max-width: 860px)";
/** How near the end of the list counts as reading its end, in pixels. */
const AT_END = 48;

let open = null;

/** Close the panel, if it is open. */
export function closeAssistant() {
  if (open !== null) open.close();
}

/**
 * Close the panel unless it is open for this person: anyone else, or nobody known, closes
 * it. One that is still loading shows nothing yet, and asks who it is for itself. One that
 * opened while Home did not say who is here is for who it says now.
 */
export function keepAssistantFor(person) {
  if (open === null || open.person === undefined) return;
  if (person !== null && open.person === null) void open.take(person);
  else if (person === null || open.person !== person) open.close();
}

/** The harness an object is in: its own scope, itself, or the one its page named. */
function harnessIn(refText, harness) {
  const ref = refShape(refText);
  if (ref === null) return null;
  if (ref.scope !== "home") return ref.scope;
  return ref.kind === "harness" ? ref.id : (harness ?? null);
}

/** What an answer was made from, folded: each item a link, each withheld one its reason. */
function evidence(answer) {
  const used = Array.isArray(answer.used) ? answer.used : [];
  const withheld = Array.isArray(answer.withheld) ? answer.withheld : [];
  const rows = [
    ...used.map((item) =>
      el("li", null, [
        el("a", { href: hrefInspect(String(item.ref)), text: objectWords(item.ref) }),
        el("span", { class: "muted", text: ` · ${String(item.label ?? "")}` }),
      ]),
    ),
    ...withheld.map((item) =>
      el("li", { class: "muted" }, [
        el("span", { text: typeof item.ref === "string" ? objectWords(item.ref) : "A record" }),
        el("span", { text: ` withheld: ${withheldWords(item.reason)}` }),
      ]),
    ),
  ];
  return el("details", { class: "assistant-used" }, [
    el("summary", { text: usedWords(answer) }),
    rows.length === 0 ? null : el("ul", null, rows),
  ]);
}

/**
 * One reply: its label, its text as text, what it was made from, its cost, its suggestions,
 * and the plan it proposes.
 * `person` is who reads it, whose actions the cards show.
 */
export function renderReply(answer, { person, ...opts } = {}) {
  const suggestions = Array.isArray(answer.suggestions) ? answer.suggestions : [];
  return el("div", { class: "assistant-reply" }, [
    el("p", { class: "assistant-label", text: replyLabel(answer) }),
    el("p", { class: "assistant-text", text: String(answer.text ?? "") }),
    ...suggestions.map((suggestion, i) =>
      renderSuggestion(suggestion, { ...opts, action: suggested(person, answer, i) }),
    ),
    answer.plan !== null && typeof answer.plan === "object"
      ? renderPlan(answer.plan, {
          ...opts,
          conversation: answer.conversation,
          action: suggested(person, answer, "plan"),
        })
      : null,
    answer.actWithheld === true ? actWithheld() : null,
    evidence(answer),
    el("p", { class: "muted small", text: costWords(answer.usage?.costUsdMicros) }),
  ]);
}

/** What a refused or stopped question says in its place. */
function renderRefusal(error) {
  return el("p", {
    class: "assistant-refused",
    text: String(error?.message ?? "Home could not answer."),
  });
}

/** One exchange. */
function renderTurn(turn, opts) {
  return el("li", { class: "assistant-turn" }, [
    el("p", { class: "assistant-question" }, [
      el("span", { class: "sr-only", text: "You asked: " }),
      turn.question,
    ]),
    turn.answer !== undefined && turn.answer !== null
      ? renderReply(turn.answer, opts)
      : turn.error !== undefined
        ? renderRefusal(turn.error)
        : null,
  ]);
}

/**
 * Open the assistant about `ref`. `question` is put in the field when that is empty, and
 * never sent. `harness` is the one an inbox item is about. `opener` gets focus back when the
 * panel closes. `deps` stands in for the API in a test.
 */
export function openAssistant({ ref, harness, harnessName, question, opener, deps = {} } = {}) {
  const d = { call, readAssistant, personNow, announce, ...deps };
  if (open !== null && open.ref === ref && open.connected()) {
    open.fill(question);
    return open;
  }
  if (open !== null) open.close();
  let close = () => {};
  const release = takeSide("assistant", () => close());
  // What held the place gave focus back: the button in it that opened this is gone.
  const returnTo =
    opener instanceof HTMLElement && opener.isConnected ? opener : document.activeElement;

  let name = harnessName;
  const heading = aboutHeading(ref, name);
  // Whose conversation this is, once Home has said who is signed in.
  let person = null;
  let transcript = readTranscript(ref, person);
  // Its cards hear what their actions came to until it closes.
  const shut = new AbortController();
  const shape = refShape(ref);
  const drawn = (turn) =>
    renderTurn(turn, {
      harnessName: name,
      // The one harness everything it proposes is on.
      harness:
        harness ??
        (shape?.kind === "harness" ? shape.id : shape?.scope === "home" ? undefined : shape?.scope),
      person,
      signal: shut.signal,
    });
  const turns = el("ol", { class: "assistant-turns" });
  const intro = el("p", { class: "muted", text: INTRO, hidden: true });
  const reading = el("p", { class: "muted assistant-reading", role: "status" });
  const list = el(
    "div",
    { class: "assistant-list", tabindex: "0", role: "region", "aria-label": "Conversation" },
    [intro, turns, reading],
  );
  const foot = el("div", { class: "assistant-foot" });
  const content = el("div", { class: "assistant-body" }, [list, foot]);

  let running = null;
  let closed = false;
  const field = el("textarea", {
    class: "input assistant-field",
    id: "assistant-question",
    rows: "3",
    maxlength: String(QUESTION_MAX),
  });
  field.addEventListener("input", () => keepQuestion(person, field.value));
  // Words from the command menu, while something else is being typed.
  const offered = el("div", { class: "assistant-offer", role: "status" });
  const send = el("button", { class: "btn btn-primary", type: "submit", text: "Ask" });

  // The panel or the dialog itself, once it is made.
  let frame = null;
  const top = (node) => node.getBoundingClientRect().top;
  const bottom = (node) => node.getBoundingClientRect().bottom;
  /** What scrolls: the conversation, or on a short screen the panel it stands in. */
  const scroller = () =>
    frame !== null &&
    list.scrollHeight <= list.clientHeight &&
    frame.scrollHeight > frame.clientHeight
      ? frame
      : list;
  /** Whether the reader is at the end of the conversation, and so is moved along with it. */
  const atEnd = () =>
    scroller() === list
      ? list.scrollHeight - list.scrollTop - list.clientHeight <= AT_END
      : bottom(list) - bottom(frame) <= AT_END;
  const toEnd = () => {
    if (scroller() === list) list.scrollTop = list.scrollHeight;
    else frame.scrollTop += bottom(list) - bottom(frame);
  };
  const add = (node) => {
    const follow = atEnd();
    turns.appendChild(node);
    if (!follow) return;
    // To where the new exchange starts: its end may be a screen further down.
    const moves = scroller();
    moves.scrollTop += top(node) - top(moves);
  };

  const submit = async () => {
    if (running !== null) {
      running.abort();
      return;
    }
    const asked = field.value.trim();
    if (asked === "") {
      field.focus();
      return;
    }
    running = new AbortController();
    send.textContent = "Stop";
    reading.textContent = "Reading records…";
    intro.hidden = true;
    // Since the panel opened someone else may have signed in, or an owner agreed to another
    // provider: nothing is asked in this conversation for them, or sent where it does not say.
    const [who, now] = await Promise.all([d.personNow(), d.readAssistant()]);
    if (closed) return;
    const unsent = (why) => {
      running = null;
      send.textContent = "Ask";
      reading.textContent = why;
    };
    if (who !== person) {
      if (who !== null) return close();
      return unsent("Home could not say who is signed in. Try again.");
    }
    if (now === null) return unsent(stateWords(now).text);
    if (now.state !== "on") {
      unsent("");
      drawFoot(now);
      titleNode?.focus();
      return;
    }
    if (footerWords(now) !== sentTo.textContent) {
      sentTo.textContent = footerWords(now);
      return unsent(movedWords(now));
    }
    const answer = await d.call("assistant.ask", {
      body: {
        question: asked,
        about: ref,
        ...(transcript.conversation !== null ? { conversation: transcript.conversation } : {}),
      },
      signal: running.signal,
    });
    const stopped = running.signal.aborted;
    running = null;
    if (closed) return;
    send.textContent = "Ask";
    reading.textContent = "";
    if (stopped) {
      // The question stays in the field, to send again or to change.
      d.announce("Stopped.");
      return;
    }
    const turn = answer.ok
      ? { question: asked, answer: answer.body }
      : { question: asked, error: { message: answer.error?.message } };
    if (answer.ok) transcript.conversation = String(answer.body?.conversation ?? "") || null;
    else if (answer.error?.reason === "conversation_gone") transcript.conversation = null;
    transcript.turns.push(turn);
    keepTranscript(transcript);
    if (answer.ok) endEarlierPlans(person, transcript.turns, answer.body, PLAN_COPY.superseded);
    add(drawn(turn));
    if (answer.ok && field.value.trim() === asked) {
      field.value = "";
      keepQuestion(person, "");
    }
    d.announce(
      answer.ok
        ? `${replyLabel(answer.body)}: ${String(answer.body?.text ?? "")}${planAnnounced(answer.body)}`
        : String(answer.error?.message ?? "Home could not answer."),
    );
  };
  field.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing === true) return;
    event.preventDefault();
    if (running === null) void submit();
  });
  const form = el("form", { class: "assistant-form" }, [
    el("label", { for: "assistant-question", text: "Your question" }),
    field,
    offered,
    el("div", { class: "assistant-actions" }, [send]),
  ]);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit();
  });

  // There from the start, so what is written into it is announced.
  const state = el("p", { class: "assistant-state", role: "status" });
  const helps = el("div");
  const sentTo = el("p", { class: "muted small" });
  foot.append(state, helps);

  /** The question field, or why nothing can be asked now. */
  const drawFoot = (status) => {
    const words = stateWords(person === null ? null : status);
    state.textContent = words === null ? "" : words.text;
    if (words === null) {
      sentTo.textContent = footerWords(status);
      helps.replaceChildren(form, sentTo);
      return true;
    }
    helps.replaceChildren(
      ...(words.command === undefined
        ? []
        : [
            el("div", { class: "twin" }, [
              el("code", { class: "twin-cmd mono", tabindex: "0", text: words.command }),
              copyBtn(words.command),
            ]),
          ]),
    );
    return false;
  };
  const write = (text) => {
    field.value = text;
    keepQuestion(person, text);
  };
  /** Put words in the field; beside a question being typed, offer them instead. */
  const fill = (text, { focus = true } = {}) => {
    // Nothing is in the field before Home has said whose it is.
    if (typeof me.person !== "string") {
      question = text ?? question;
      return;
    }
    offered.replaceChildren();
    const given = typeof text === "string" ? text.trim() : "";
    if (given !== "" && field.value.trim() === "") write(given);
    else if (given !== "" && field.value.trim() !== given) {
      const done = (use) => () => {
        if (use) write(given);
        offered.replaceChildren();
        field.focus();
      };
      const button = (words, use) =>
        el("button", { class: "btn btn-ghost", type: "button", text: words, onClick: done(use) });
      offered.append(
        el("p", { text: `You are still writing a question. Replace it with “${given}”?` }),
        button("Replace it", true),
        button("Keep mine", false),
      );
    }
    if (focus && field.isConnected) field.focus();
  };

  const finish = () => {
    closed = true;
    shut.abort();
    running?.abort();
    release();
    if (open === me) open = null;
  };
  const me = { ref, fill, person: undefined };
  const narrow = window.matchMedia?.(NARROW).matches === true;
  let titleNode;
  if (narrow) {
    const dialog = openDialog({
      title: heading,
      body: content,
      className: "modal card assistant-full",
      dataset: { assistant: "" },
      initialFocus: "heading",
      returnFocus: returnTo,
      actions: [
        el("button", { class: "btn", type: "button", text: "Close", onClick: () => close() }),
      ],
      onClose: finish,
    });
    close = () => dialog.close();
    titleNode = dialog.node.querySelector(".modal-title");
    frame = dialog.node;
    // A link to what an answer was made from goes to its page, which a dialog would hide.
    content.addEventListener("click", (event) => {
      if (event.target instanceof HTMLElement && event.target.closest("a[href]")) close();
    });
    me.connected = () => dialog.node.isConnected;
  } else {
    titleNode = el("h2", { id: "assistant-title", tabindex: "-1", text: heading });
    const panel = el(
      "aside",
      { class: "assistant card", "aria-labelledby": "assistant-title", dataset: { assistant: "" } },
      [
        el("div", { class: "inspector-head" }, [
          titleNode,
          el("button", {
            class: "btn btn-ghost",
            type: "button",
            text: "Close",
            "aria-label": "Close the assistant",
            onClick: () => close(),
          }),
        ]),
        content,
      ],
    );
    close = () => {
      if (closed) return;
      // Focus goes back only when it is still in here, or nowhere.
      const active = document.activeElement;
      const ours = active === null || active === document.body || panel.contains(active);
      panel.remove();
      finish();
      if (ours && returnTo instanceof HTMLElement && returnTo.isConnected) {
        returnTo.focus({ preventScroll: true });
      }
    };
    // Escape from the page closes it too: the app's one key layer calls closeAssistant.
    panel.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    });
    document.body.appendChild(panel);
    frame = panel;
    me.connected = () => panel.isConnected;
  }
  me.close = () => close();
  open = me;
  titleNode?.focus();
  reading.textContent = "Loading…";
  /** What the assistant could do when it was last read. */
  let status = null;
  /** Show whose conversation this is. Answers whether something can be asked. */
  const show = (who) => {
    person = who;
    me.person = who;
    transcript = readTranscript(ref, person);
    turns.replaceChildren(...transcript.turns.map(drawn));
    intro.hidden = transcript.turns.length > 0;
    toEnd();
    field.value = readQuestion(person);
    return drawFoot(status);
  };
  me.take = async (who) => {
    me.person = who;
    status ??= await d.readAssistant();
    if (closed || me.person !== who) return;
    // Nobody asked for this now: focus stays where it is, and in the panel it is not moved.
    if (show(who) && typeof question === "string") fill(question, { focus: false });
  };
  const within = harnessIn(ref, harness);
  // Read again here: an owner may have turned it on or off since this tab signed in.
  me.ready = Promise.all([
    d.readAssistant(),
    d.personNow(),
    typeof name === "string" || within === null
      ? null
      : d.call("harnesses.get", { params: { h: within } }),
  ]).then(([read, who, overview]) => {
    if (closed) return;
    reading.textContent = "";
    status = read;
    if (overview?.ok === true && typeof overview.body?.slug === "string") {
      name = overview.body.slug;
      if (titleNode !== null) titleNode.textContent = aboutHeading(ref, name);
    }
    const asks = show(who);
    const active = document.activeElement;
    const free = active === titleNode || active === null || active === document.body;
    if (asks && (free || typeof question === "string")) fill(question);
  });
  return me;
}
