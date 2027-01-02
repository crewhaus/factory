/**
 * Every change a person makes to what a harness knows: one dialog helper, and the dialogs
 * built on it.
 *
 * - A dialog says what will happen and shows its command. It stays open while the change is
 *   made and when Home refuses, with what was typed still in it, Home's sentence in a status
 *   line and focus on what to change.
 * - One `Idempotency-Key` per request: pressing again with the same answers asks about the
 *   same change, and a changed answer is a new change.
 * - Success is what the receipt says, not that Home answered. A change nobody saw land says
 *   so, and is never called saved.
 * - What moved since it was read is shown before anything is sent against it: a changed
 *   article, a changed plan of a clear or of a deletion each wait for a second press.
 *
 * DOM by `createElement` and `textContent` only; nothing runs at import.
 */

import { api } from "../api.js";
import { clear, el } from "../dom.js";
import { fill } from "../inspect/run/common.js";
import { hrefHarness } from "../router.js";
import { confirmReady, openDialog } from "../ui/dialog.js";
import { bindDraft, draftKey } from "../ui/draft.js";
import { announce } from "../ui/live.js";
import { markIn } from "../ui/marks.js";
import { call, createAction, wasMade, whyNotMade } from "../v1.js";
import { cliTwin, noteTwin } from "./control.js";
import {
  CLEAR_SCOPES,
  OFFERS,
  actionsOf,
  clearScopeOf,
  erasePlanModel,
  erasureNote,
  isArchived,
  itemHref,
  notErased,
  requestOf,
  searchNote,
  stampOf,
  versionsOf,
  workingBody,
} from "./knowledge-models.js";
import { editorGate } from "./memory-fabric.js";
import { NOT_UPDATED, dayWords } from "./project-live.js";

const NOT_MADE = "It did not go through.";
/** A receipt Home could not settle: the change may or may not be there. */
export const UNSEEN = "Home could not see whether this went through. Look again in a moment.";
const HIDDEN = "Part of this is hidden here, so it can't be changed from Home.";
const CHANGED_SINCE = "This changed since you opened it.";
/** The longest value that is said as part of what describes its field. */
const SHORT = 200;

/** When a change a person made was last said. */
let saidAt = Number.NEGATIVE_INFINITY;
/** How long the words about it take to be heard. */
const HEARD_MS = 5_000;
/** Say how a change went. What the page under it says of its own redraw waits for that. */
export function tellChange(words) {
  saidAt = Date.now();
  announce(words);
}
/** Whether a change was just said: a page that redraws for it has nothing to add. */
export const justTold = () => Date.now() - saidAt < HEARD_MS;

/** The page's address as it is now, for a link that opens an item over it. */
export const pageNow = () =>
  typeof window === "undefined" ? "#/" : (window.location?.hash ?? "#/") || "#/";

const textOf = (value) => (typeof value === "string" ? value : "");

/**
 * What a field may hold, asked when a dialog opens and again for every value a later read
 * brings: `{kind}`, the control it gets, or `{why}`, why it has none. A value with a hidden
 * part, or one that was cut, is a view of what is stored and never goes back as the value.
 * `mayBeCut` is for what Home shows the beginning of.
 */
export function fieldOf(value, { mayBeCut = false } = {}) {
  if (typeof value === "boolean") return { kind: "check" };
  if (typeof value === "number") return { kind: "number" };
  if (value !== null && typeof value !== "string") {
    return { why: "Home can't change this one. Change it where it is kept." };
  }
  const text = value ?? "";
  if (markIn(text) !== null) return { why: HIDDEN };
  if (mayBeCut && text.endsWith("…")) {
    return { why: "Only the beginning of this is shown here, so it can't be changed from Home." };
  }
  return { kind: text.includes("\n") ? "lines" : "line" };
}

/** Add one id to what describes a control, or take it away. */
function describe(control, id, on) {
  const ids = (control.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter((each) => each !== "" && each !== id);
  if (on) ids.push(id);
  if (ids.length === 0) control.removeAttribute("aria-describedby");
  else control.setAttribute("aria-describedby", ids.join(" "));
}

/**
 * One field of a dialog: its control, or the reason it has none. It was changed when it reads
 * other than it did when it was opened, whatever the browser made of the value it was given;
 * until then it reads as the value itself. `problem()` is why what it holds can't be sent, as
 * words in a number's field, which a browser reads as nothing.
 *
 * `take(value)` is for a newer version, and answers whether the value is another one: a field
 * nobody changed takes it; a changed one keeps what was typed and shows the new value beside
 * it; one that may not hold it is read only from then on, and is in no request. `hidden` is for
 * a field whose own name has a hidden part, and `isShown` for one whose new value the dialog
 * shows itself. A long value stands beside the field to be read, and does not describe it: a
 * description is read out whole each time the reader comes to the field.
 */
export function editable(
  name,
  given,
  { mayBeCut = false, hidden = false, isShown = false, control } = {},
) {
  const node = el("div", { class: "know-editable" });
  fields += 1;
  const beside = el("p", { class: "muted", id: `know-beside-${fields}`, hidden: true });
  const long = readable(`${name}, as it is there now`);
  long.hidden = true;
  let value = given;
  let kind = null;
  let input = null;
  /** What the control reads while nobody has changed it. */
  let opened = null;
  const mayHold = () => (hidden ? { why: HIDDEN } : fieldOf(value, { mayBeCut }));
  const readOnly = (shown, why) => {
    input = null;
    fill(node, [
      el("p", {}, [
        el("strong", { text: name }),
        shown === "" ? ": " : `: ${shown}. `,
        el("span", { class: "muted", text: why }),
      ]),
    ]);
  };
  const put = (into, next) => {
    if (kind === "check") into.checked = next === true;
    else into.value = String(next ?? "");
    return into;
  };
  const read = (from) => {
    if (kind === "check") return from.checked;
    if (kind === "number") return from.value.trim() === "" ? null : Number(from.value);
    return from.value === "" && value === null ? null : from.value;
  };
  const problem = () => {
    if (input === null || kind !== "number") return null;
    const typed = read(input);
    const isRead = input.validity?.badInput !== true && (typed === null || Number.isFinite(typed));
    return isRead ? null : "Type a number.";
  };
  const changed = () => input !== null && (problem() !== null || read(input) !== opened);
  /** Say beside the field what is known of its value, or nothing; `whole` is a long one. */
  const note = (words, whole = "") => {
    beside.textContent = words ?? "";
    beside.hidden = words === null;
    long.textContent = whole;
    long.hidden = whole === "";
    if (input !== null) describe(input, beside.id, words !== null);
  };
  const draw = () => {
    const may = mayHold();
    if (may.why !== undefined) {
      readOnly(typeof value === "string" ? value : "", may.why);
      return;
    }
    kind = may.kind;
    input = put(control ?? controlOf(kind), value);
    opened = read(input);
    fill(node, [labelled(name, input), beside, long]);
  };
  draw();
  return {
    node,
    get input() {
      return input;
    },
    /** What it reads now: the stored value itself, unless somebody changed it. */
    read: () => (changed() ? read(input) : value),
    changed,
    problem,
    /** Put back what is stored: what was typed goes. */
    reset() {
      draw();
      note(null);
    },
    take(next) {
      const before = value;
      const typed = changed();
      if (next === undefined && !typed) {
        readOnly("", "This is not there any more.");
        return true;
      }
      value = next ?? null;
      const isOther = JSON.stringify(value) !== JSON.stringify(before);
      if (!typed || mayHold().why !== undefined) {
        draw();
        note(isOther ? CHANGED_SINCE : null);
      } else {
        opened = typeof value === "string" ? read(put(controlOf(kind), value)) : value;
        const now = value === null || value === "" ? "nothing" : String(value);
        const isLong = now.length > SHORT || now.includes("\n");
        if (!isOther) note(null);
        else if (isShown) note(CHANGED_SINCE);
        else if (isLong) note(`${CHANGED_SINCE} What is there now is under the field.`, now);
        else note(`There now: ${now}`);
      }
      return isOther;
    },
  };
}

/** A place for a text to read, with a name, that a keyboard can reach and scroll. */
const readable = (label, text = "") =>
  el("pre", { class: "know-text", tabindex: "0", role: "region", "aria-label": label, text });

let fields = 0;
/** A control with its label, and what to know about it under it. */
function labelled(label, control, hint) {
  fields += 1;
  const id = `know-field-${fields}`;
  control.setAttribute("id", id);
  if (hint !== undefined) describe(control, `${id}-hint`, true);
  return el("div", { class: "know-field" }, [
    el("label", { for: id, text: label }),
    control,
    hint === undefined ? null : el("p", { class: "muted", id: `${id}-hint`, text: hint }),
  ]);
}

const area = (rows, value = "") => {
  const node = el("textarea", { class: "input", rows: String(rows) });
  node.value = value;
  return node;
};
const line = (value = "") => {
  const node = el("input", { class: "input", type: "text", autocomplete: "off" });
  node.value = value;
  return node;
};
const choice = (options, value) => {
  const node = el(
    "select",
    { class: "input" },
    options.map(([id, words]) => el("option", { value: String(id), text: words })),
  );
  node.value = String(value ?? options[0]?.[0] ?? "");
  return node;
};
/** The control for one kind of value. */
function controlOf(kind) {
  if (kind === "check") return el("input", { type: "checkbox" });
  if (kind === "number") return el("input", { class: "input", type: "number", step: "any" });
  return kind === "lines" ? area(4) : line();
}
/** The heading of what a person is asked to read before they go on: focus goes to it. */
const planHeading = (text) => el("h3", { tabindex: "-1", text });
const NOTHING_CHANGED = "Nothing was changed yet.";
const button = (text, onClick, tone = "") =>
  el("button", { class: `btn${tone === "" ? "" : ` ${tone}`}`, type: "button", text, onClick });

/** What makes the same change outside this page: its command, or the request behind it. */
export function twinOf({ command, operation }, label = null) {
  if (command !== null) return cliTwin(command, null, label);
  return operation === undefined
    ? null
    : noteTwin(
        `No command of its own. \`crewhaus api ${operation} --body-file <file>\` sends the same request.`,
        label,
      );
}

/**
 * Open the one dialog. Options:
 *
 *   title, says, body, go (the button), command   what it shows
 *   busy            what it says while the change is made
 *   lead            a button before that one, for a change that is looked at first
 *   request()       the call to make, or what is missing: `{problem, at}`, where `at` is the
 *                   field that is wrong, or `{problem, focus}` when no field is
 *   refused(answer, d)   may answer true: the dialog dealt with this refusal itself
 *   made(answer, d, words)   may answer true: the dialog goes on showing something
 *   done            what is said when it worked
 *   host            `{opener, began(), ended({made, item}), stale(words)}`: the page it is over.
 *                   `item` is the one to show now: another id when the change gave it one, null
 *                   when it is gone. `ended` answers false when the page could not be read
 *                   again, and `stale` is then given what to say on it
 *
 * Answers `{node, say, stage, close, send, go}`.
 */
export function changeDialog(opts) {
  const { title, says, request, refused, made, done, host } = opts;
  fields += 1;
  const status = el("p", { class: "know-status", role: "status", id: `know-status-${fields}` });
  const body = el("div", { class: "know-dialog-body" });
  const row = el("div", { class: "know-dialog-actions" });
  const go = button(
    opts.go,
    () => void d.send(),
    opts.danger === true ? "btn-danger" : "btn-primary",
  );
  let sent = null;
  let running = false;
  let outcome = { made: false };
  /** The field the status line is about, while it is wrong. */
  let wrong = null;
  const right = () => {
    if (wrong === null) return;
    wrong.removeAttribute("aria-invalid");
    describe(wrong, status.id, false);
    wrong = null;
  };

  /** Nothing closes it while a change is on its way: nobody would hear how it went. */
  const leave = (words) =>
    button(words, () => {
      if (!running) d.close();
    });
  const d = {
    go,
    /** Say one thing in the status line, and put the reader on what it is about. */
    say(message, at, more = []) {
      fill(status, [document.createTextNode(message), ...more]);
      (at ?? go).focus();
    },
    /** What the status line said is about something else by now. */
    hush() {
      if (!running) status.textContent = "";
    },
    /** Say what is wrong with one field: it says so itself until it is changed. */
    wrong(message, field) {
      right();
      wrong = field;
      field.setAttribute("aria-invalid", "true");
      describe(field, status.id, true);
      field.addEventListener("input", () => {
        if (wrong === field) right();
      });
      d.say(message, field);
    },
    /**
     * What the dialog shows now: its parts, and its buttons beside Cancel. `say` is for the
     * status line, which was there before the words: they are heard wherever focus goes.
     */
    stage(parts, buttons, { closing = "Cancel", focus, say = "" } = {}) {
      right();
      fill(body, parts);
      fill(row, [...buttons, leave(closing)]);
      status.textContent = say;
      (focus ?? buttons[0] ?? row.children[0]).focus();
    },
    /** How it went, when there is more to do or to read than one line: said, and it stays. */
    result(words, parts, buttons, { closing, focus } = {}) {
      d.stage([el("p", { text: words }), ...parts], buttons, { closing, focus });
      tellChange(words);
    },
    /** Something changed, or may have: the page under the dialog is read again. */
    changed(more = {}) {
      outcome = { ...outcome, made: true, ...more };
    },
    /** Hold the dialog while something is asked, and say what. */
    busy(words, pressed = go) {
      running = words !== null;
      status.textContent = words ?? "";
      if (running) pressed.setAttribute("aria-disabled", "true");
      else pressed.removeAttribute("aria-disabled");
    },
    get running() {
      return running;
    },
    close: () => dialog.close(),
    async send() {
      if (running) return;
      right();
      const asked = request();
      if (asked.problem !== undefined) {
        if (asked.at === undefined) d.say(asked.problem, asked.focus);
        else d.wrong(asked.problem, asked.at);
        return;
      }
      const same = JSON.stringify([asked.operation, asked.params, asked.body]);
      if (sent?.same !== same) {
        const { operation, params, body: given } = asked;
        sent = { same, action: createAction(operation, { params, body: given }) };
      }
      d.busy(opts.busy);
      const answer = await sent.action.run();
      d.busy(null);
      d.settle(answer);
    },
    settle(answer) {
      const closed = !dialog.node.isConnected;
      if (!wasMade(answer)) {
        const why = whyNotMade(answer) ?? NOT_MADE;
        if (closed) announce(why, { assertive: true });
        else if (refused?.(answer, d) !== true) d.refuse(answer, why);
        return;
      }
      const receipt = answer.body?.receipt;
      d.changed({ item: textOf(answer.body?.item) || undefined });
      if (receipt?.state === "unknown") {
        if (closed) announce(UNSEEN);
        else d.say(UNSEEN);
        return;
      }
      const words = [done, searchNote(receipt)].filter((part) => part !== null).join(" ");
      if (!closed && made?.(answer, d, words) === true) return;
      outcome = { ...outcome, words };
      if (closed) tellChange(words);
      else d.close();
    },
    /** What a refusal says, and the way on from it. */
    refuse(answer, why) {
      const next = answer.error?.current?.supersededBy;
      if (typeof next === "string") {
        const link = el("a", {
          href: itemHref(pageNow(), opts.harness, next),
          text: "Open the one that replaced it",
          onClick: () => d.close(),
        });
        d.say(`${why} `, undefined, [link]);
        return;
      }
      if (answer.status !== 412) {
        d.say(why);
        return;
      }
      // Nothing is sent against a version the reader has not seen: the way on is to look.
      d.changed();
      const look = button("See it as it is now", () => d.close(), "btn-primary");
      fill(row, [look, leave("Cancel")]);
      d.say(why, look);
    },
  };

  host?.began?.();
  const dialog = openDialog({
    title,
    className: "modal card know-dialog",
    returnFocus: host?.opener,
    initialFocus: "heading",
    body: [el("p", { text: says }), body, opts.command ?? null, status],
    actions: [row],
    onClose: () => {
      const { words, ...rest } = outcome;
      // The page draws first, so what is said is the last thing said.
      void Promise.resolve(host?.ended?.(rest)).then((drew) => {
        const isStale = rest.made && drew === false;
        const told = [words, isStale ? NOT_UPDATED : undefined].filter((w) => w !== undefined);
        if (told.length === 0) return;
        if (isStale) host.stale?.(told.join(" "));
        tellChange(told.join(" "));
      });
    },
  });
  dialog.node.addEventListener("cancel", (event) => {
    if (running) event.preventDefault();
  });
  d.node = dialog.node;
  fill(body, opts.body ?? []);
  fill(row, [opts.lead, go, leave("Cancel")]);
  opts.focus?.focus();
  return d;
}

// ---------------------------------------------------------------------------
// Small changes: a reason, a mark, a state
// ---------------------------------------------------------------------------

/** What a dialog of {@link OFFERS} starts from. */
function offered(kind, { item, harness, action, host }, more) {
  const row = OFFERS[kind];
  return changeDialog({
    title: row.title,
    says: row.says,
    go: row.go,
    busy: row.busy,
    done: row.done,
    harness,
    host,
    command: twinOf(action),
    request: () => requestOf(kind, item, {}, harness),
    ...more,
  });
}

/** A change that can't be started, and why: said, since focus goes to the way out. */
function cannot(kind, at, why) {
  offered(kind, at, { command: null }).stage([el("p", { text: why })], [], { closing: "Close" });
  announce(why);
}

/** A reason, kept with the history. */
function reasonField(kind, { required }) {
  const node = line();
  if (required) node.setAttribute("aria-required", "true");
  return { node, field: labelled(OFFERS[kind].reason, node) };
}

const SAY_WHY = "Say why. It is kept with the history.";

function correct(at) {
  const said = textOf(at.detail?.text);
  const whole = said !== "" && fieldOf(said).why === undefined;
  const text = area(5, whole ? said : "");
  // As the field reads it: a browser writes line ends its own way.
  const opened = text.value.trim();
  text.setAttribute("aria-required", "true");
  const why = reasonField("correct", { required: true });
  offered("correct", at, {
    body: [
      labelled(
        "What's true now",
        text,
        said !== "" && !whole
          ? "Part of this fact is hidden here, so write the whole of it again."
          : undefined,
      ),
      why.field,
    ],
    focus: text,
    request: () => {
      const values = { text: text.value.trim(), reason: why.node.value.trim() };
      if (values.text === "") return { problem: "Say what is true now.", at: text };
      if (values.text === opened) {
        return { problem: "This is what the fact says already. Say what is true now.", at: text };
      }
      if (values.reason === "") return { problem: SAY_WHY, at: why.node };
      return requestOf("correct", at.item, values, at.harness);
    },
  });
}

/** Forget a fact or retire a lesson: the same dialog, one with a reason it needs. */
function withReason(kind, at, required) {
  const why = reasonField(kind, { required });
  offered(kind, at, {
    body: [why.field],
    focus: why.node,
    request: () => {
      const reason = why.node.value.trim();
      if (required && reason === "") return { problem: SAY_WHY, at: why.node };
      return requestOf(kind, at.item, { reason }, at.harness);
    },
  });
}

function putBack(at) {
  const stamp = stampOf(at.action.command);
  offered("restore", at, {
    request: () => requestOf("restore", at.item, { stamp }, at.harness),
    // What was in the trash has an id of its own there.
    made: (_answer, d) => {
      d.changed({ item: null });
      return false;
    },
  });
}

async function rollBack(at) {
  const { item, harness } = at;
  let read = at.history;
  if (read === undefined) {
    const answer = await call("knowledge.items.history", { params: paramsOf(at) });
    if (isLeft(at)) return;
    if (!answer.ok) {
      cannot("rollback", at, `Home could not read its versions. ${answer.error.message}`);
      return;
    }
    read = answer.body;
  }
  const rows = Array.isArray(read?.rows) ? read.rows : [];
  let versions = versionsOf(read, item);
  // Thredz keeps its own history and numbers it without a gap. Home reads none of it here.
  if (versions.length === 0 && item.ref?.backend === "thredz" && Number.isSafeInteger(item.version))
    versions = Array.from(
      { length: Math.min(item.version - 1, 50) },
      (_, i) => item.version - 1 - i,
    );
  if (versions.length === 0) {
    cannot("rollback", at, "There is no earlier version.");
    return;
  }
  const pick = choice(
    versions.map((v) => [v, `Version ${v}`]),
    at.toVersion ?? versions[0],
  );
  const shown = readable("That version's text");
  const show = () => {
    const body = rows.find((row) => String(row?.version) === pick.value)?.body;
    shown.hidden = typeof body !== "string" || body === "";
    shown.textContent = textOf(body);
  };
  pick.addEventListener("change", show);
  show();
  offered("rollback", at, {
    body: [labelled("Version to go back to", pick), shown],
    focus: pick,
    request: () => requestOf("rollback", item, { toVersion: Number(pick.value) }, harness),
  });
}

const paramsOf = ({ item, harness }) => ({ h: harness, item: item.id });

// ---------------------------------------------------------------------------
// An article's text
// ---------------------------------------------------------------------------

/** Why an article's text can't be edited here, or null when it can. */
const noEdit = (read) => {
  const gate = editorGate({
    existing: true,
    article: { title: "", body: read.ok ? read.body?.body : undefined },
  });
  return gate.canSave ? null : read.ok ? gate.why : (read.error?.message ?? gate.why);
};

/**
 * Edit one article. Its text, title and version come from one read, never from the row it was
 * opened from. A draft is kept with the version it was typed against, so when the article has
 * moved since, both texts are shown, and saving is a choice made in front of them. The title is
 * sent only when the person changed it; the text always is, since a version is its text.
 */
async function edit(at) {
  const { item, harness } = at;
  const readNow = () => call("knowledge.items.get", { params: paramsOf(at) });
  const found = await readNow();
  if (isLeft(at)) return;
  const why = noEdit(found);
  if (why !== null) {
    cannot("revise", at, why);
    return;
  }
  /** The version the reader has in front of them. */
  let version = found.body.item.version;
  const text = area(14);
  text.setAttribute("spellcheck", "true");
  const title = editable("Title", textOf(found.body.item.title), { mayBeCut: true });
  const body = editable("Text", found.body.body, { control: text, isShown: true });
  const key = draftKey(`${harness}/knowledge`, item.id);
  const draft = bindDraft(text, key, { base: () => version, late: (kept) => putBack(kept) });

  const editing = (say) => d.stage([title.node, body.node], [d.go], { focus: text, say });
  /**
   * Both texts, each under its name, and the reader on the one they have not read. What is sent
   * from here replaces it.
   */
  const conflict = (say, theirs) => {
    const named = `Version ${version}, which is there now`;
    const heading = planHeading(named);
    d.stage(
      [
        heading,
        readable(named, theirs),
        el("h3", { text: "What you wrote" }),
        title.node,
        body.node,
      ],
      [
        button("Save mine as the next version", () => void d.send(), "btn-primary"),
        button("Use the version that is there", () => {
          title.reset();
          body.reset();
          draft.clear();
          editing("This is the version that is there now.");
        }),
      ],
      { focus: heading, say },
    );
  };
  /** The article moved: what nobody changed is the new version's, and the rest is a choice. */
  const moved = async (words) => {
    d.busy("Reading the newer version…");
    const next = await readNow();
    d.busy(null);
    if (!d.node.isConnected) return;
    if (!next.ok) {
      d.say("This article changed, and Home could not read it again. Try once more.", text);
      return;
    }
    const no = noEdit(next);
    if (no !== null) {
      // What was typed stays in front of the reader, and there is nothing to send it with.
      d.stage([title.node, body.node], [], {
        closing: "Close",
        focus: text,
        say: `${words} ${no}`,
      });
      return;
    }
    version = next.body.item.version;
    title.take(textOf(next.body.item.title));
    body.take(next.body.body);
    if (body.changed()) conflict(words, next.body.body);
    else editing(`${words} What you see is the newer one, with what you changed.`);
  };

  const d = offered("revise", at, {
    request: () => {
      if (!body.changed() && !title.changed()) return { problem: NOTHING_CHANGED, focus: text };
      if (body.read().trim() === "") return { problem: "An article needs a text.", at: text };
      const named = title.changed() ? title.read().trim() : undefined;
      if (named === "") return { problem: "An article needs a title.", at: title.input };
      const values = {
        body: body.read(),
        version,
        ...(named === undefined ? {} : { title: named }),
      };
      return requestOf("revise", item, values, harness);
    },
    refused: (answer, here) => {
      if (answer.status === 400) {
        here.wrong(whyNotMade(answer) ?? NOT_MADE, text);
        return true;
      }
      if (answer.status !== 412) return false;
      void moved(whyNotMade(answer) ?? "This article changed since you opened it.");
      return true;
    },
    made: () => {
      draft.clear();
      return false;
    },
  });
  /** What was typed before: in the field again, or beside the text that is there by now. */
  function putBack(kept) {
    if (!d.node.isConnected || kept.body === text.value) return;
    const theirs = text.value;
    text.value = kept.body;
    if (kept.base === version) editing("What you typed before is back. It isn't saved yet.");
    else conflict("This article changed since you wrote this. Nothing of yours is lost.", theirs);
  }
  editing();
  if (draft.kept !== null) putBack(draft.kept);
}

// ---------------------------------------------------------------------------
// Thredz
// ---------------------------------------------------------------------------

/** Send a local article there. One that is there already is replaced only after a second press. */
function saveToThredz(at) {
  const { item, harness } = at;
  let there;
  offered("save-to-thredz", at, {
    request: () =>
      requestOf(
        "save-to-thredz",
        item,
        there === undefined ? {} : { thredzVersion: there },
        harness,
      ),
    refused: (answer, d) => {
      const current = answer.error?.current;
      if (
        answer.status !== 412 ||
        current === undefined ||
        !Object.hasOwn(current, "thredzVersion")
      )
        return false;
      const why = whyNotMade(answer) ?? NOT_MADE;
      if (!Number.isSafeInteger(current.thredzVersion)) {
        there = undefined;
        d.go.textContent = OFFERS["save-to-thredz"].go;
        d.say(why);
        return true;
      }
      there = current.thredzVersion;
      d.go.textContent = `Replace version ${there}`;
      d.say(`Thredz has version ${there} of this article already. `, undefined, [
        el("a", {
          href: hrefHarness(harness, "knowledge", "thredz", "wiki", item.ref?.localId ?? ""),
          onClick: () => d.close(),
          text: "Read it in Thredz",
        }),
      ]);
      return true;
    },
  });
}

/** What a dialog shows when its change can be taken back from right there. */
function withUndo(d, { words, label, done, request }) {
  const undo = createAction(request.operation, { params: request.params, body: request.body });
  const back = button(label, async () => {
    if (d.running) return;
    d.busy(OFFERS.restore.busy, back);
    const answer = await undo.run();
    d.busy(null, back);
    if (!wasMade(answer)) {
      d.say(whyNotMade(answer) ?? NOT_MADE, back);
      return;
    }
    if (answer.body?.receipt?.state === "unknown") {
      d.say(UNSEEN, back);
      return;
    }
    d.changed({ words: done, item: undefined });
    d.close();
  });
  d.result(words, [], [back], { closing: "Done" });
}

function trash(at) {
  const { item, harness } = at;
  offered("trash", at, {
    made: (_answer, d, words) => {
      d.changed({ item: null });
      withUndo(d, {
        words: `${words} Thredz keeps it for 30 days.`,
        label: "Put it back",
        done: "It is back in the wiki.",
        request: {
          operation: "knowledge.thredz.untrash",
          params: { h: harness, item: item.id },
          body: {},
        },
      });
      return true;
    },
  });
}

/** A record as the harness's own key reads it: its title, its status and its other fields. */
async function recordNow({ item, harness }) {
  const answer = await api.thredzRecord({ id: harness, recordId: item.ref?.localId ?? "" }).then(
    (res) => res?.body,
    () => null,
  );
  let record = answer?.record;
  if (record !== null && typeof record === "object" && typeof record.record === "object") {
    record = record.record;
  }
  if (record === null || typeof record !== "object" || typeof record.updatedAt !== "string") {
    return { why: textOf(answer?.note) || "Home could not read this record from Thredz." };
  }
  const custom = record.customFields;
  const own = ["title", "status"];
  return {
    updatedAt: record.updatedAt,
    fields: [
      ...own.filter((name) => Object.hasOwn(record, name)).map((n) => [n, record[n]]),
      // One of its own with such a name can't be told from the record's in a change.
      ...Object.entries(custom !== null && typeof custom === "object" ? custom : {}).filter(
        ([name]) => !own.includes(name),
      ),
    ],
  };
}

async function editFields(at) {
  const { item, harness } = at;
  const first = await recordNow(at);
  if (isLeft(at)) return;
  if (first.why !== undefined) {
    cannot("revise-fields", at, first.why);
    return;
  }
  let { updatedAt } = first;
  // A name with a hidden part is not the field's name: a value sent under it makes another field.
  const rowOf = (name, value) => editable(name, value, { hidden: markIn(name) !== null });
  const rows = new Map(first.fields.map(([name, value]) => [name, rowOf(name, value)]));
  const firstField = () => [...rows.values()].find((row) => row.input !== null)?.input;
  const list = el("div", {});
  const draw = () =>
    fill(
      list,
      [...rows.values()].map((row) => row.node),
    );
  draw();
  offered("revise-fields", at, {
    body: [list],
    focus: firstField(),
    request: () => {
      const changed = [...rows].filter(([, row]) => row.changed());
      if (changed.length === 0) return { problem: NOTHING_CHANGED, focus: firstField() };
      const unread = changed.find(([, row]) => row.problem() !== null)?.[1];
      if (unread !== undefined) return { problem: unread.problem(), at: unread.input };
      const fields = Object.fromEntries(changed.map(([name, row]) => [name, row.read()]));
      return requestOf("revise-fields", item, { fields, updatedAt }, harness);
    },
    refused: (answer, d) => {
      if (answer.status !== 412) return false;
      d.busy("Reading the record again…");
      void recordNow(at).then((next) => {
        d.busy(null);
        if (!d.node.isConnected) return undefined;
        if (next.why !== undefined) return d.say(next.why);
        ({ updatedAt } = next);
        const values = new Map(next.fields);
        const others = [...rows].filter(([name, row]) => row.take(values.get(name)));
        const names = others.map(([name]) => name);
        for (const [name, value] of values) {
          if (rows.has(name)) continue;
          rows.set(name, rowOf(name, value));
          names.push(name);
        }
        draw();
        const which = names.length === 0 ? "" : `: ${names.join(", ")}`;
        return d.say(
          `This record changed since you opened it${which}. Look at the fields again, then save.`,
        );
      });
      return true;
    },
  });
}

// ---------------------------------------------------------------------------
// Clearing working memory
// ---------------------------------------------------------------------------

const size = (bytes) =>
  bytes < 1024 ? `${bytes} bytes` : `${Math.round(bytes / 1024).toLocaleString("en-US")} KB`;

/** A harness's whole working memory, as the button above the Memory list clears it. */
export const CLEAR_ALL = Object.freeze({
  kind: "clear",
  operation: OFFERS.clear.operation,
  label: OFFERS.clear.label,
  command: null,
});

const SPEC_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
/** The command that clears the same things: what is chosen, and whose. */
export const clearCommand = ({ scope, session, spec }) =>
  [
    `crewhaus state clear --scope ${scope}`,
    ...(session === "" ? [] : [`--session ${session}`]),
    ...(SPEC_NAME.test(spec) ? [`--spec ${spec}`] : []),
  ].join(" ");

/** Move working memory to the trash, after a list of what would move. */
function clearWorking(at) {
  const { item, harness } = at;
  const session = item?.scope?.kind === "session" ? textOf(item.scope.id) : "";
  const spec = { given: item === null || item.ref?.spec === "-" ? "" : textOf(item?.ref?.spec) };
  const what = choice(CLEAR_SCOPES, clearScopeOf(item));
  const whose = choice(
    [["", "This harness"], ...(session === "" ? [] : [[session, "The conversation this is from"]])],
    session,
  );
  const named = line();
  // The names, as Home gave them: they stay with the field whatever is said of an answer later.
  const names = el("p", { class: "muted", id: "know-spec-names" });
  describe(named, names.id, true);
  const nameField = labelled("Which spec", named);
  nameField.appendChild(names);
  nameField.hidden = true;
  const listed = el("div", {});
  let plan = null;
  const chosen = () => ({
    scope: what.value,
    session: whose.value,
    spec: named.value.trim() || spec.given,
  });
  const parts = [
    labelled("What to clear", what),
    session === "" ? null : labelled("Whose", whose),
    nameField,
    listed,
  ];
  const twin = el("div", {});
  /**
   * Draw a list of files, and the button that goes with it: look first, then move. Answers
   * where the reader goes on: the list's heading, and never the button that moves.
   */
  const drawPlan = (next) => {
    plan = next;
    fill(twin, cliTwin(clearCommand(chosen())));
    const files = Array.isArray(plan?.files) ? plan.files : [];
    const heading = files.length === 0 ? null : planHeading("What would move");
    fill(
      listed,
      heading === null
        ? []
        : [
            heading,
            el(
              "ul",
              { class: "know-files" },
              files.map((file) =>
                el("li", {}, [el("code", { text: String(file.path) }), ` ${size(file.size)}`]),
              ),
            ),
            el("p", { text: `You can restore them for ${plan.restorableDays} days.` }),
          ],
    );
    d.go.hidden = files.length === 0;
    look.hidden = files.length > 0;
    return heading ?? look;
  };
  /** What the list comes to. */
  const planWords = () => {
    const n = Array.isArray(plan?.files) ? plan.files.length : 0;
    return n === 0
      ? "There is nothing here to clear."
      : `${n} ${n === 1 ? "file" : "files"} would move. Nothing has moved yet.`;
  };
  const see = async () => {
    if (d.running) return;
    const asked = chosen();
    d.busy("Looking…", look);
    const answer = await call("knowledge.working.plan", {
      params: { h: harness },
      body: workingBody(asked),
    });
    d.busy(null, look);
    if (!d.node.isConnected) return;
    // A choice made while Home looked is about something else.
    if (JSON.stringify(asked) !== JSON.stringify(chosen())) {
      d.say("You chose something else meanwhile. Look again.", look);
      return;
    }
    if (!answer.ok) {
      if (answer.error?.reason === "which_spec") {
        nameField.hidden = false;
        names.textContent = answer.error.message;
        d.say("Type one of the names, then look again.", named);
        return;
      }
      d.say(answer.error?.message ?? "Home could not look.", nameField.hidden ? look : named);
      return;
    }
    const place = drawPlan(answer.body);
    d.say(planWords(), place);
  };
  const look = button("See what would move", () => void see(), "btn-primary");
  const d = offered("clear", at, {
    danger: true,
    lead: look,
    command: twin,
    body: parts,
    focus: what,
    request: () =>
      requestOf("clear", item, { ...chosen(), fingerprint: plan?.fingerprint }, harness),
    refused: (answer, here) => {
      if (answer.status !== 412) return false;
      const next = answer.error?.current ?? null;
      const place = drawPlan(next);
      here.say(
        `Something changed since you looked. ${next === null ? "Look again." : planWords()}`,
        place,
      );
      return true;
    },
    made: (answer, here, words) => {
      const stamp = textOf(answer.body?.stamp);
      const days = Number(plan?.restorableDays) || 0;
      const until = dayWords(new Date(Date.now() + days * 86_400_000).toISOString());
      here.changed({ item: null });
      if (stamp === "") return false;
      withUndo(here, {
        words: `${words} You can restore it until ${until}.`,
        label: "Restore",
        done: "Working memory restored.",
        request: requestOf("restore", null, { stamp }, harness),
      });
      return true;
    },
  });
  drawPlan(null);
  for (const field of [what, whose, named]) {
    field.addEventListener(field === named ? "input" : "change", () => {
      drawPlan(null);
      d.hush();
    });
  }
}

// ---------------------------------------------------------------------------
// Deleting personal data
// ---------------------------------------------------------------------------

/** Delete what is marked personal: a dry run first, then the harness's name, typed. */
function erase(at) {
  const { item, harness } = at;
  const name = textOf(at.registryName);
  if (name === "") {
    cannot("erase", at, "Home could not say this harness's name, which is typed here. Try again.");
    return;
  }
  const also = el("input", { type: "checkbox" });
  const typed = line();
  typed.setAttribute("spellcheck", "false");
  const shown = el("div", {});
  const typedField = labelled(`Type ${name} to confirm`, typed);
  let plan = null;
  const list = (title, lines) =>
    lines.length === 0
      ? []
      : [
          planHeading(title),
          el(
            "ul",
            {},
            lines.map((words) => el("li", { text: words })),
          ),
        ];
  const model = () => erasePlanModel(plan, Date.now());
  const sync = () => {
    const ready =
      plan !== null &&
      model().ready &&
      confirmReady({ level: "typed", confirmName: name, typed: typed.value }).ready;
    d.go.hidden = !ready;
  };
  /** Draw the dry run. Answers where the reader goes on: its first heading. */
  const drawPlan = (next) => {
    plan = next;
    typed.value = "";
    const m = model();
    const lists =
      plan === null
        ? []
        : [
            ...list(
              "Refused",
              m.refusals.map((r) => `${r.item}: ${r.reason}`),
            ),
            ...list("Will delete", m.will),
            ...list("Can't delete", m.cannot),
          ];
    fill(shown, lists);
    typedField.hidden = !(plan !== null && m.ready);
    look.hidden = plan !== null;
    sync();
    return lists[0] ?? also;
  };
  /** What the dry run comes to. */
  const planWords = () => {
    const m = model();
    if (m.refusals.length > 0) return "Some of this can't be deleted, so nothing will be.";
    if (m.will.length === 0) return "There is nothing here to delete.";
    return `It would delete ${m.will.join(", ")}. Nothing is deleted yet.`;
  };
  const see = async () => {
    if (d.running) return;
    const includeSources = also.checked;
    d.busy("Looking…", look);
    const answer = await call("knowledge.erase.plan", {
      params: { h: harness },
      body: { items: [item.id], includeSources },
    });
    d.busy(null, look);
    if (!d.node.isConnected) return;
    if (includeSources !== also.checked) {
      d.say("You chose something else meanwhile. Look again.", look);
      return;
    }
    if (!answer.ok) {
      d.say(answer.error?.message ?? "Home could not look.", look);
      return;
    }
    const place = drawPlan(answer.body);
    d.say(planWords(), place);
  };
  const look = button("See what it would delete", () => void see(), "btn-primary");
  const d = offered("erase", at, {
    danger: true,
    lead: look,
    body: [
      el("label", { class: "check" }, [
        also,
        el("span", { text: "Also delete what the conversation it came from left behind" }),
      ]),
      shown,
      typedField,
    ],
    focus: also,
    request: () =>
      requestOf(
        "erase",
        item,
        { includeSources: also.checked, digest: plan?.digest, name: typed.value.trim() },
        harness,
      ),
    refused: (answer, here) => {
      if (answer.ok === true) {
        // It ran and did not finish. What is left is named, and it is not "deleted". Where
        // Home names no place that still holds any, its own sentence says what is wrong.
        const receipt = answer.body?.receipt;
        const left = notErased(receipt);
        const whole = erasureNote(receipt);
        const lists =
          left.length === 0 && whole !== null
            ? []
            : list("Still there", left.length === 0 ? ["Home could not say what."] : left);
        here.changed();
        here.result(
          lists.length === 0
            ? "The deletion did not finish as it should."
            : "Not everything was deleted.",
          [...(whole === null ? [] : [el("p", { text: whole })]), ...lists],
          [],
          { closing: "Close", focus: lists[0] },
        );
        if (whole !== null) tellChange(`The deletion did not finish as it should. ${whole}`);
        return true;
      }
      const next = answer.error?.current;
      if (next === undefined || !Array.isArray(next.targets)) return false;
      const place = drawPlan(next);
      here.say(`${whyNotMade(answer) ?? NOT_MADE} ${planWords()}`, place);
      return true;
    },
    made: (_answer, here, words) => {
      const { will, cannot } = model();
      here.changed({ item: null });
      const lists = [...list("Deleted", will), ...list("Still there", cannot)];
      here.result(words, lists, [], { closing: "Close", focus: lists[0] });
      return true;
    },
  });
  drawPlan(null);
  also.addEventListener("change", () => {
    drawPlan(null);
    d.hush();
  });
  typed.addEventListener("input", sync);
}

// ---------------------------------------------------------------------------
// From an offer to its dialog
// ---------------------------------------------------------------------------

/** Those that read what they show before they can show it. */
const READS_FIRST = new Set(["rollback", "revise", "revise-fields"]);
/** The one being opened, while that read runs. */
let opening = null;

/**
 * Open the dialog of one action. `at` is `{action, item, harness, host}`, and what some of them
 * need: `detail` (`items.get`), `history`, `toVersion`, `registryName` (the name Home compares
 * before it deletes).
 *
 * One that reads first answers a promise of its opening. Until then no other opens, however
 * often a button is pressed, and the page under it stays as it is.
 */
export function openChange(at) {
  const held = opening !== null && opening.opener?.isConnected !== false;
  if (held) return opening.done;
  if (!READS_FIRST.has(at.action.kind)) return show(at);
  at.host?.began?.();
  const mine = { opener: at.host?.opener, done: null };
  opening = mine;
  mine.done = Promise.resolve(show(at)).finally(() => {
    if (opening === mine) opening = null;
  });
  return mine.done;
}

/** Whether the page a dialog was asked for on has gone while it was read for. */
function isLeft({ host }) {
  if (host?.opener?.isConnected !== false) return false;
  void host.ended?.({ made: false });
  return true;
}

function show(at) {
  switch (at.action.kind) {
    case "correct":
      return correct(at);
    case "forget":
      return withReason("forget", at, true);
    case "retire":
      return withReason("retire", at, false);
    case "restore":
      return putBack(at);
    case "rollback":
      return rollBack(at);
    case "revise":
      return edit(at);
    case "revise-fields":
      return editFields(at);
    case "save-to-thredz":
      return saveToThredz(at);
    case "trash":
      return trash(at);
    case "clear":
      return clearWorking(at);
    case "erase":
      return erase(at);
    default:
      return offered(at.action.kind, at);
  }
}

/**
 * A dialog's host on a live page: nothing is redrawn under it while it is open, and what it did
 * is drawn when it closes, with focus back on the control that opened it. `focus` names that
 * control (`data-focus`), since a redraw replaces it.
 */
export function pageHost(page, opener, focus) {
  return {
    opener,
    began: () => page.began(focus),
    ended: ({ made }) =>
      page.ended(focus, { redraw: made, from: opener, focus: `[data-focus="${focus}"]` }),
    stale: (words) => page.tell(words),
  };
}

/** How long an opening may take before the button says so. */
const SLOW_MS = 300;

/**
 * A button that opens an action's dialog. It names its item, for a reader who hears it alone.
 * `open(button)` may answer a promise of the opening: the button is held until then, and says so
 * when it takes long.
 */
export function changeButton(action, { named, focus, open }) {
  const label = action.label;
  const node = el("button", { class: "btn", type: "button", dataset: { focus } }, [
    label,
    named === undefined ? null : el("span", { class: "sr-only", text: `: ${named}` }),
  ]);
  node.addEventListener("click", async () => {
    if (node.getAttribute("aria-disabled") === "true") return;
    const opened = open(node);
    if (typeof opened?.then !== "function") return;
    node.setAttribute("aria-disabled", "true");
    const wait = el("span", { text: " Opening…" });
    const slow = setTimeout(() => {
      node.appendChild(wait);
      announce("Opening…");
    }, SLOW_MS);
    try {
      await opened;
    } finally {
      clearTimeout(slow);
      wait.remove();
      node.removeAttribute("aria-disabled");
    }
  });
  return node;
}

/**
 * Everything one item offers: a button with its command, a link, or the reason there is
 * neither. What is refused for one reason is said once. `hostOf(opener, focus)` answers the
 * dialog's host.
 */
export function offersNode(item, { harness, hostOf, ...more }) {
  const actions = actionsOf(item, harness);
  const named = textOf(item.title) || undefined;
  const usable = actions.filter((a) => a.button || (a.link ?? null) !== null);
  const reasons = new Map();
  for (const a of actions.filter((each) => !usable.includes(each) && each.kind !== null)) {
    const why = reasons.get(a.reason) ?? { labels: [], commands: [] };
    const label = a.label.replace(/…$/, "");
    why.labels.push(label);
    if (a.command !== null) why.commands.push([a.command, label]);
    reasons.set(a.reason, why);
  }
  const rows = [
    ...usable.map((action) => {
      if (!action.button) return el("a", { href: action.link.href, text: action.link.label });
      const focus = `${action.kind}-${item.id}`;
      return [
        changeButton(action, {
          named,
          focus,
          open: (opener) =>
            openChange({ action, item, harness, host: hostOf(opener, focus), ...more }),
        }),
        twinOf(action, action.label.replace(/…$/, "")),
      ];
    }),
    ...[...reasons].map(([reason, { labels, commands }]) => [
      el("span", {}, [el("strong", { text: labels.join(", ") }), `: ${reason}`]),
      ...commands.map(([command, label]) => cliTwin(command, null, label)),
    ]),
    // What this console does not know yet: its command when it has one, else why not.
    ...actions
      .filter((a) => a.kind === null && (a.command !== null || a.reason !== null))
      .map((a) =>
        a.command !== null ? cliTwin(a.command, null, a.op) : el("span", { text: a.reason }),
      ),
  ];
  return rows.length === 0
    ? null
    : el(
        "ul",
        { class: "know-offers", "aria-label": "What you can do" },
        rows.map((row) => el("li", {}, row)),
      );
}

/** Whether an article is out of use, in the words its page leads with. */
export const archivedLine = (item) =>
  isArchived(item) ? "This article is archived. The harness doesn't read it." : null;
